import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const schema = 'codex-im-suite/memory-intent-routing-patch/v1';
const modulePath = 'lib/bridge/application/memory-intent-routing-policy';
const helperNames = ['hasExplicitMemoryWriteIntent', 'isMemoryOnlyTurn', 'normalizeMemoryIntentForTurn'];
export const routingTargets = Object.freeze([
  `core/src/${modulePath}.ts`, `core/dist/${modulePath}.js`,
  'core/src/lib/bridge/bridge-manager.ts', 'core/dist/lib/bridge/bridge-manager.js',
  'runtime/dist/daemon.mjs',
]);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const optional = async file => fs.readFile(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
const same = (left, right) => left === null ? right === null : right !== null && left.equals(right);
const readJson = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/u, ''));
const inside = (root, file) => file.startsWith(path.resolve(root) + path.sep);
const compile = async source => (await esbuild.transform(source, { loader: 'ts', format: 'esm', target: 'node20', charset: 'utf8' })).code;

async function checked(root, relative) {
  root = path.resolve(root);
  const file = path.resolve(root, relative);
  if (!inside(root, file)) throw new Error('Routing target escaped root');
  for (let current = file; ; current = path.dirname(current)) {
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw new Error('Symlink in routing target');
    if (current === file && stat && !stat.isFile()) throw new Error('Routing target is not a file');
    if (current === path.dirname(current)) break;
  }
  return file;
}

/** Only this fixed set of manager expressions may change. Keep all other bytes. */
export function wireMemoryIntentRouting(source, { bundled = false, injection = '' } = {}) {
  const edits = [];
  let value = source;
  const replace = (pattern, replacement, count = 1) => {
    const matches = [...value.matchAll(pattern)];
    if (matches.length !== count) throw new Error(`Unknown/duplicate memory routing wiring: ${pattern}`);
    for (const match of matches.reverse()) {
      const after = typeof replacement === 'function' ? replacement(match) : replacement;
      edits.push({ start: match.index, before: match[0], after });
      value = value.slice(0, match.index) + after + value.slice(match.index + match[0].length);
    }
  };
  if (helperNames.some(name => value.includes(`function ${name}(`)) || value.includes('const memoryOnlyTurn =')) throw new Error('Routing patch already present or ambiguous');
  replace(/if \(!decision \|\| decision\.action === ['"]ignore['"]\)/gu,
    match => `decision = normalizeMemoryIntentForTurn(rawText, decision);\n  ${match[0]}`);
  replace(/const preparedMemoryWrite = memoryIntentPreflight\?\.preparedWrite;/gu,
    match => `const memoryOnlyTurn = isMemoryOnlyTurn(rawText, Boolean(memoryIntentPreflight));\n  ${match[0]}`);
  const handledCount = [...value.matchAll(/memoryIntentHandled: Boolean\(memoryIntentPreflight\)/gu)].length;
  if (handledCount < 2 || handledCount > 3) throw new Error('Unknown memory handled integration count');
  replace(/memoryIntentHandled: Boolean\(memoryIntentPreflight\)/gu, 'memoryIntentHandled: memoryOnlyTurn', handledCount);
  replace(/const providerPromptText = memoryIntentPreflight/gu, 'const providerPromptText = memoryOnlyTurn');
  replace(/responseOnly: Boolean\(\s*memoryIntentPreflight/gu, 'responseOnly: Boolean(memoryOnlyTurn');
  // Undo in reverse application order to prove unrelated bytes are unchanged.
  let restored = value;
  for (const edit of [...edits].reverse()) {
    if (restored.slice(edit.start, edit.start + edit.after.length) !== edit.after) throw new Error('Routing reverse proof failed');
    restored = restored.slice(0, edit.start) + edit.before + restored.slice(edit.start + edit.after.length);
  }
  if (restored !== source) throw new Error('Routing patch changed unrelated bytes');
  if (bundled) {
    const anchor = /function isExplicitMemoryWriteRequestText\([A-Za-z_$][\w$]*\) \{/gu;
    if ([...value.matchAll(anchor)].length !== 1 || !injection) throw new Error('Missing unique manager injection boundary');
    value = value.replace(anchor, `${injection}\n$&`);
  } else {
    value = `import { ${helperNames.join(', ')} } from './application/memory-intent-routing-policy.js';\n` + value;
  }
  return value;
}

async function candidates(before, suiteRoot) {
  const source = await fs.readFile(path.join(suiteRoot, 'packages/bridge-core/src', modulePath + '.ts'), 'utf8');
  const manager = await fs.readFile(path.join(suiteRoot, 'packages/bridge-core/src/lib/bridge/bridge-manager.ts'), 'utf8');
  if (!manager.includes('decision = normalizeMemoryIntentForTurn(rawText, decision);') || !manager.includes('responseOnly: memoryOnlyTurn')) throw new Error('Suite routing integration is missing');
  const built = await esbuild.build({ stdin: { contents: source, loader: 'ts', sourcefile: modulePath + '.ts' }, bundle: true, format: 'iife', globalName: '__ctiMemoryIntentRoutingPatch', platform: 'node', target: 'node20', charset: 'utf8', write: false });
  const injection = built.outputFiles[0].text + `\nvar { ${helperNames.join(', ')} } = __ctiMemoryIntentRoutingPatch;\n`;
  const result = new Map([
    [routingTargets[0], Buffer.from(source)],
    [routingTargets[1], Buffer.from(await compile(source))],
  ]);
  for (const name of routingTargets.slice(2)) {
    const bytes = before.get(name);
    if (!bytes) throw new Error('Missing live manager baseline');
    result.set(name, Buffer.from(wireMemoryIntentRouting(bytes.toString('utf8'), { bundled: name.endsWith('.mjs'), injection })));
  }
  return { result, sourceHashes: { policy: hash(source), manager: hash(manager) } };
}

function targetFor(name, options) {
  const [area, ...parts] = name.split('/');
  return checked(area === 'core' ? options.liveCore : options.liveRuntime, parts.join('/'));
}

export async function prepareMemoryRoutingPatch(options) {
  const root = path.resolve(options.outputRoot || await fs.mkdtemp(path.join(os.tmpdir(), 'cti-memory-routing-')));
  if ([options.liveCore, options.liveRuntime].some(live => root === path.resolve(live) || inside(live, root) || inside(root, path.resolve(live)))) throw new Error('Preparation overlaps live');
  await fs.mkdir(root, { recursive: true });
  if ((await fs.readdir(root)).length) throw new Error('Preparation directory must be empty');
  const before = new Map();
  for (const name of routingTargets) before.set(name, await optional(await targetFor(name, options)));
  if (before.get(routingTargets[0]) || before.get(routingTargets[1])) throw new Error('Policy file already exists; refusing overwrite');
  const { result, sourceHashes } = await candidates(before, options.suiteRoot);
  const files = [];
  for (const name of routingTargets) {
    for (const [folder, bytes] of [['before', before.get(name)], ['candidate', result.get(name)]]) {
      if (bytes === null) continue;
      const file = await checked(root, `${folder}/${name}`);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes, { flag: 'wx' });
    }
    files.push({ name, beforeHash: before.get(name) === null ? null : hash(before.get(name)), afterHash: hash(result.get(name)) });
  }
  const plan = { schema, createdAt: new Date().toISOString(), sourceHashes, files };
  const planFile = path.join(root, 'plan.json');
  await fs.writeFile(planFile, JSON.stringify(plan, null, 2), { flag: 'wx' });
  await verifyMemoryRoutingPatch({ ...options, planFile });
  return { planFile, plan };
}

export async function verifyMemoryRoutingPatch(options) {
  const root = path.dirname(path.resolve(options.planFile)), plan = await readJson(options.planFile);
  if (plan.schema !== schema || JSON.stringify(plan.files?.map(item => item.name)) !== JSON.stringify(routingTargets)) throw new Error('Invalid fixed routing target set');
  const before = new Map(), pending = [];
  for (const item of plan.files) {
    const backup = await optional(await checked(root, `before/${item.name}`));
    const bytes = await fs.readFile(await checked(root, `candidate/${item.name}`));
    const target = await targetFor(item.name, options), current = await optional(target);
    if ((backup === null ? null : hash(backup)) !== item.beforeHash || !same(current, backup) || hash(bytes) !== item.afterHash) throw new Error('Routing baseline or candidate changed');
    before.set(item.name, backup);
    pending.push({ item, target, backup, bytes });
  }
  const expected = await candidates(before, options.suiteRoot);
  if (JSON.stringify(expected.sourceHashes) !== JSON.stringify(plan.sourceHashes)) throw new Error('Suite routing source changed');
  for (const entry of pending) {
    if (!entry.bytes.equals(expected.result.get(entry.item.name))) throw new Error('Unapproved routing candidate bytes');
    if (/\.m?js$/u.test(entry.item.name)) {
      const check = spawnSync(process.execPath, ['--check', path.join(root, 'candidate', entry.item.name)], { encoding: 'utf8' });
      if (check.status !== 0) throw new Error(`Candidate syntax failed: ${entry.item.name}: ${check.stderr}`);
    }
  }
  return { root, plan, planHash: hash(JSON.stringify(plan)), pending };
}

export async function assertMemoryRoutingBridgeStopped(ctiHome) {
  for (const name of ['bridge.pid', 'bridge-supervisor.pid']) {
    const pid = Number((await optional(path.join(ctiHome, 'runtime', name)))?.toString('utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') continue; throw error; }
    throw new Error('Stop Bridge/supervisor through daemon.ps1 before applying');
  }
}

async function atomic(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, bytes, { flag: 'wx' }); await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

export async function applyMemoryRoutingPatch(options) {
  await assertMemoryRoutingBridgeStopped(options.ctiHome);
  const lockFile = await checked(options.liveRuntime, '.memory-intent-routing.lock');
  const lock = await fs.open(lockFile, 'wx');
  const written = [];
  try {
    const { root, plan, planHash, pending } = await verifyMemoryRoutingPatch(options);
    for (const entry of pending) {
      await options.beforeWrite?.(entry.item, written.length);
      await assertMemoryRoutingBridgeStopped(options.ctiHome);
      await targetFor(entry.item.name, options);
      if (!same(await optional(entry.target), entry.backup)) throw new Error('Concurrent routing target change');
      written.push(entry);
      await atomic(entry.target, entry.bytes);
      if (hash(await fs.readFile(entry.target)) !== entry.item.afterHash) throw new Error('Deployed routing hash mismatch');
    }
    const receipt = { ...plan, planHash, mode: 'memory-intent-routing-only', appliedAt: new Date().toISOString(), backupRoot: path.join(root, 'before') };
    const receiptFile = await checked(options.liveRuntime, 'memory-intent-routing-deployment-receipt.json');
    const bytes = Buffer.from(JSON.stringify(receipt, null, 2));
    written.push({ target: receiptFile, backup: await optional(receiptFile), bytes });
    await assertMemoryRoutingBridgeStopped(options.ctiHome);
    await atomic(receiptFile, bytes);
    return receipt;
  } catch (error) {
    const failures = [];
    for (const entry of written.reverse()) {
      try {
        const current = await optional(entry.target);
        if (!same(current, entry.bytes) && !same(current, entry.backup)) throw new Error('Concurrent change prevents rollback');
        if (entry.backup === null) await fs.rm(entry.target, { force: true });
        else await atomic(entry.target, entry.backup);
      } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Routing rollback needs attention; backups retained');
    throw error;
  } finally { await lock.close(); await fs.rm(lockFile, { force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const options = { suiteRoot: path.resolve(import.meta.dirname, '..'), liveCore: path.join(os.homedir(), '.codex/skills/claude-to-im-core'), liveRuntime: path.join(os.homedir(), '.codex/skills/claude-to-im'), ctiHome: process.env.CTI_HOME || path.join(os.homedir(), '.claude-to-im') };
  let result;
  if (process.argv[2] === 'prepare' && !process.argv[3]) result = await prepareMemoryRoutingPatch(options);
  else if (['verify', 'apply'].includes(process.argv[2]) && process.argv[3] && !process.argv[4]) {
    const input = { ...options, planFile: process.argv[3] };
    result = process.argv[2] === 'apply' ? await applyMemoryRoutingPatch(input) : await verifyMemoryRoutingPatch(input);
  } else throw new Error('Usage: prepare | verify|apply <plan.json>');
  console.log(JSON.stringify({ ok: true, planFile: result.planFile, planHash: result.planHash, files: result.plan?.files.length || result.files?.length }));
}
