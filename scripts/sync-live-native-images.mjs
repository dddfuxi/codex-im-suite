import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import * as esbuild from 'esbuild';

const suiteRoot = path.resolve(import.meta.dirname, '..');
const targets = new Set([
  'runtime/src/codex-provider.ts', 'runtime/src/codex-native-image-artifacts.ts', 'runtime/dist/daemon.mjs',
  'core/src/lib/bridge/application/delivery-preparation.ts', 'core/dist/lib/bridge/application/delivery-preparation.js',
]);
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const key = (item) => `${item?.area}/${item?.relative}`;
const readJson = async (file) => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/u, ''));
const readOptional = async (file) => { try { return await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const once = (source, anchor, replacement) => {
  if (source.split(anchor).length !== 2) throw new Error(`Missing/duplicate approved injection: ${anchor.slice(0, 70)}`);
  return source.replace(anchor, replacement);
};

async function checkedPath(root, relative, optional = false) {
  root = path.resolve(root);
  const target = path.resolve(root, relative);
  if (!target.startsWith(root + path.sep)) throw new Error('Patch path escaped its root');
  for (let current = target; ; current = path.dirname(current)) {
    const stat = await fs.lstat(current).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw new Error('Symlink in patch path');
    if (current === target && stat && !stat.isFile()) throw new Error('Patch target is not a regular file');
    if (current === root) break;
    if (!stat && !optional) throw new Error('Missing patch file or parent');
  }
  return target;
}

function functionNode(source, name) {
  const tree = ts.createSourceFile('patch.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const matches = [];
  const visit = (node) => { if (ts.isFunctionDeclaration(node) && node.name?.getText(tree) === name) matches.push(node); ts.forEachChild(node, visit); };
  visit(tree);
  if (matches.length !== 1) throw new Error(`Expected one approved function: ${name}`);
  return { node: matches[0], tree };
}

function patchDelivery(source, guard) {
  if (source.includes('function enforceDeliveryArtifactPresence(')) throw new Error('Artifact guard already installed');
  const { node, tree } = functionNode(source, 'payloadFromEnvelope');
  const returns = node.body.statements.filter(ts.isReturnStatement);
  if (returns.length !== 1 || !returns[0].expression) throw new Error('Unrecognized live delivery return');
  const expression = returns[0].expression.getText(tree);
  const patched = once(node.getText(tree), `return ${expression}`, `return enforceDeliveryArtifactPresence(${expression}, envelope.kind !== "text")`);
  return source.slice(0, node.getStart(tree)) + guard + '\n' + patched + source.slice(node.end);
}

export async function expectedCandidates(before) {
  const nativePath = path.join(suiteRoot, 'packages/bridge-runtime/src/codex-native-image-artifacts.ts');
  const native = await fs.readFile(nativePath, 'utf8');
  const delivery = await fs.readFile(path.join(suiteRoot, 'packages/bridge-core/src/lib/bridge/application/delivery-preparation.ts'), 'utf8');
  const { node, tree } = functionNode(delivery, 'enforceDeliveryArtifactPresence');
  const guard = node.getText(tree).replace(/^export /u, '');
  const js = async (source) => (await esbuild.transform(source, { loader: 'ts', format: 'esm', target: 'node20', charset: 'utf8' })).code;
  const guardJs = await js(guard);
  // Read the two approved modules through Node; the compiler need not traverse
  // the user profile or discover unrelated packages/configuration.
  let nativeIife = (await esbuild.build({
    absWorkingDir: suiteRoot, entryPoints: [nativePath], bundle: true, write: false, platform: 'node', format: 'iife',
    globalName: '__ctiNativeImagePatch', target: 'node20', charset: 'utf8', tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
    plugins: [{ name: 'native-image-only', setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path.startsWith('node:')) return { path: args.path, external: true };
        if (args.kind === 'entry-point' && args.path === nativePath) return { path: nativePath };
        if (args.path === './sse-utils.js' && args.importer === nativePath) return { path: path.join(path.dirname(nativePath), 'sse-utils.ts') };
        throw new Error(`Unexpected native image dependency: ${args.path}`);
      });
      build.onLoad({ filter: /.*/ }, async (args) => ({ contents: await fs.readFile(args.path, 'utf8'), loader: 'ts' }));
    } }],
  })).outputFiles[0].text;
  // The reviewed file build inherits package.json type=module. In-memory
  // loading omits that metadata, so retain its two explicit Node ESM wrappers.
  for (const name of ['fs', 'path']) nativeIife = once(nativeIife,
    `__toESM(__require("node:${name}"))`, `__toESM(__require("node:${name}"), 1)`);
  const home = "this.options.codexHome || getCodexHomeForProfile(this.options.profile || 'primary')";
  const provider = "import { wrapCodexNativeImageStream } from './codex-native-image-artifacts.js';\n" + once(before.get('runtime/src/codex-provider.ts'),
    '  streamChat(params: StreamChatParams): ReadableStream<string> {',
    `  streamChat(params: StreamChatParams): ReadableStream<string> {\n    const attemptStartedAt = Date.now();\n    return wrapCodexNativeImageStream(this.streamChatWithoutNativeImages(params), params, {\n      codexHome: ${home}, attemptStartedAt,\n    });\n  }\n\n  private streamChatWithoutNativeImages(params: StreamChatParams): ReadableStream<string> {`);
  let daemon = before.get('runtime/dist/daemon.mjs');
  const marker = '// src/codex-provider.ts';
  if (daemon.split(marker).length !== 2) throw new Error('Unrecognized live provider module boundary');
  const start = daemon.indexOf(marker), end = daemon.indexOf('\n// ', start + marker.length);
  if (end < 0) throw new Error('Missing provider module boundary');
  const module = once(daemon.slice(start, end), 'streamChat(params) {',
    `streamChat(params) {\n    const attemptStartedAt = Date.now();\n    return __ctiNativeImagePatch.wrapCodexNativeImageStream(this.streamChatWithoutNativeImages(params), params, {\n      codexHome: ${home}, attemptStartedAt\n    });\n  }\n  streamChatWithoutNativeImages(params) {`);
  daemon = daemon.slice(0, start) + module + daemon.slice(end);
  daemon = patchDelivery(daemon, guardJs);
  const banner = "import { createRequire } from 'module'; const require = createRequire(import.meta.url);";
  if (!daemon.startsWith(banner)) throw new Error('Live daemon require banner changed');
  daemon = once(daemon, banner, banner + '\n' + nativeIife);
  const deliverySource = patchDelivery(before.get('core/src/lib/bridge/application/delivery-preparation.ts'), 'export ' + guard);
  return new Map([
    ['runtime/src/codex-provider.ts', provider], ['runtime/src/codex-native-image-artifacts.ts', native], ['runtime/dist/daemon.mjs', daemon],
    ['core/src/lib/bridge/application/delivery-preparation.ts', deliverySource], ['core/dist/lib/bridge/application/delivery-preparation.js', await js(deliverySource)],
  ]);
}

export async function assertBridgeStopped(ctiHome) {
  for (const name of ['bridge.pid', 'bridge-supervisor.pid']) {
    const bytes = await readOptional(path.join(ctiHome, 'runtime', name));
    if (!bytes) continue;
    const pid = Number(bytes.toString('utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Invalid Bridge PID file: ${name}`);
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') continue; throw error; }
    throw new Error('Bridge/supervisor is running; stop through daemon.ps1 before applying the native image patch');
  }
}

export async function verifyNativeImagePatch({ planFile, liveCore, liveRuntime }) {
  if (!planFile) throw new Error('PreparedNativeImages plan is required; preparation is intentionally disabled');
  const root = path.dirname(path.resolve(planFile));
  const { planHash, ...plan } = await readJson(await checkedPath(root, path.basename(planFile)));
  if (plan.schema !== 'codex-im-suite/native-image-patch/v1' || digest(JSON.stringify(plan)) !== planHash) throw new Error('Invalid native image patch plan');
  if (!Array.isArray(plan.files) || plan.files.length !== targets.size) throw new Error('Expected exactly five native image patch targets');
  const seen = new Set(), pending = [], before = new Map();
  for (const item of plan.files) {
    const name = key(item);
    if (!targets.has(name) || seen.has(name) || !/^[a-f0-9]{64}$/u.test(item.afterHash || '')
      || (name === 'runtime/src/codex-native-image-artifacts.ts' ? item.beforeHash !== null : !/^[a-f0-9]{64}$/u.test(item.beforeHash || ''))) throw new Error('Unexpected/duplicate native image patch target or hash');
    seen.add(name);
    const target = await checkedPath(item.area === 'core' ? liveCore : liveRuntime, item.relative, item.beforeHash === null);
    const candidatePath = await checkedPath(root, path.join('candidate', item.area, item.relative));
    const bytes = await fs.readFile(candidatePath);
    const backup = item.beforeHash === null ? null : await fs.readFile(await checkedPath(root, path.join('before', item.area, item.relative)));
    const current = await readOptional(target);
    if (digest(bytes) !== item.afterHash || (backup ? digest(backup) : null) !== item.beforeHash
      || (current ? digest(current) : null) !== item.beforeHash) throw new Error('Native image patch input or live baseline changed');
    before.set(name, current?.toString('utf8'));
    pending.push({ item, target, bytes, backup, candidatePath });
  }
  const expected = await expectedCandidates(before);
  for (const entry of pending) {
    if (!entry.bytes.equals(Buffer.from(expected.get(key(entry.item)), 'utf8'))) throw new Error(`Unexpected code outside approved native image injections: ${key(entry.item)}`);
  }
  const integration = await readJson(await checkedPath(root, 'integration-receipt.json'));
  if (integration.ok !== true || integration.check !== 'actual-candidate-wrapper-original-rollout'
    || integration.newGeneration !== false || integration.platformSend !== false || integration.originalProviderPreserved !== true
    || integration.imageCount !== 1 || !/^[a-f0-9]{64}$/u.test(integration.sha256 || '')) throw new Error('Missing/invalid native image integration receipt');
  const checked = spawnSync(process.execPath, ['--check', pending.find((entry) => key(entry.item) === 'runtime/dist/daemon.mjs').candidatePath], { encoding: 'utf8' });
  if (checked.status !== 0) throw new Error(`Native image candidate syntax failed: ${checked.stderr}`);
  return { root, plan, planHash, pending };
}

async function replace(file, bytes) {
  const temporary = `${file}.native-image-${crypto.randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, bytes, { flag: 'wx' }); await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

export async function applyNativeImagePatch(options) {
  const verified = await verifyNativeImagePatch(options);
  const { root, plan, planHash, pending } = verified;
  const ctiHome = options.ctiHome || path.join(os.homedir(), '.claude-to-im');
  await assertBridgeStopped(ctiHome);
  const written = [], receiptPath = await checkedPath(options.liveRuntime, 'native-image-deployment-receipt.json', true);
  const previousReceipt = await readOptional(receiptPath);
  let receiptWritten = false;
  try {
    for (const entry of pending) {
      await options.beforeWrite?.(entry.item, written.length);
      await assertBridgeStopped(ctiHome);
      await checkedPath(entry.item.area === 'core' ? options.liveCore : options.liveRuntime, entry.item.relative, entry.item.beforeHash === null);
      const current = await readOptional(entry.target);
      if ((current ? digest(current) : null) !== entry.item.beforeHash) throw new Error('Live target changed during native image deployment');
      written.push(entry);
      await replace(entry.target, entry.bytes);
      if (digest(await fs.readFile(entry.target)) !== entry.item.afterHash) throw new Error('Deployed native image hash mismatch');
    }
    const receipt = { ...plan, planHash, mode: 'native-image-only', appliedAt: new Date().toISOString(), backupRoot: path.join(root, 'before') };
    await replace(receiptPath, Buffer.from(JSON.stringify(receipt, null, 2), 'utf8'));
    receiptWritten = true;
    await replace(path.join(root, 'applied-receipt.json'), Buffer.from(JSON.stringify(receipt, null, 2), 'utf8'));
    return receipt;
  } catch (error) {
    const failures = [];
    if (receiptWritten) {
      try { if (previousReceipt) await replace(receiptPath, previousReceipt); else await fs.rm(receiptPath, { force: true }); }
      catch (failure) { failures.push(failure); }
    }
    for (const entry of written.reverse()) {
      try {
        const bytes = await readOptional(entry.target), currentHash = bytes ? digest(bytes) : null;
        if (![entry.item.beforeHash, entry.item.afterHash].includes(currentHash)) throw new Error('Concurrent edit blocks native image rollback');
        if (entry.backup) await replace(entry.target, entry.backup); else await fs.rm(entry.target, { force: true });
      } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Native image rollback needs attention; backups retained');
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!['verify', 'apply'].includes(process.argv[2]) || !process.argv[3]) throw new Error('Usage: verify|apply <PreparedNativeImages plan.json>; preparation is intentionally disabled');
  const options = { planFile: process.argv[3], liveCore: path.join(os.homedir(), '.codex/skills/claude-to-im-core'), liveRuntime: path.join(os.homedir(), '.codex/skills/claude-to-im'), ctiHome: process.env.CTI_HOME || path.join(os.homedir(), '.claude-to-im') };
  const result = process.argv[2] === 'apply' ? await applyNativeImagePatch(options) : await verifyNativeImagePatch(options);
  console.log(JSON.stringify({ ok: true, mode: process.argv[2], files: result.plan?.files.length || result.files.length, planHash: result.planHash }));
}
