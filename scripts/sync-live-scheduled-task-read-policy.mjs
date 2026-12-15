import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const policyPath = 'lib/bridge/application/scheduled-task-read-policy';
const baselineExports = ['resolveScheduledTaskReadIntent', 'buildScheduledTaskReadEvidencePrompt', 'resolveCheckInHistoryWindow', 'buildScheduledTaskCheckInHistoryEvidencePrompt'];
const exportsList = [...baselineExports, 'buildScheduledTaskCheckInHistoryAnswer', 'resolveScheduledTaskCheckInDeliveryText'];
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const readJson = async (file) => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/u, ''));

// A deployment from a different development baseline must not replace the rest
// of the running application. Recompile this dependency-free policy, then build
// each affected runtime bundle with only its uniquely identified module replaced.
export function replacePolicyModule(bundle, replacement) {
  const markers = [...bundle.matchAll(/^\/\/ [^\r\n]*bridge-core\/dist\/lib\/bridge\/application\/scheduled-task-read-policy\.js\r?$/gmu)];
  if (markers.length !== 1) throw new Error('Expected one identifiable scheduled-task read policy module');
  const start = markers[0].index + markers[0][0].length;
  const tail = bundle.slice(start);
  const next = /\n\/\/ [^\r\n]+\.(?:js|ts)\r?\n/u.exec(tail);
  if (!next) throw new Error('Cannot find the policy module boundary');
  const end = start + next.index;
  const oldModule = bundle.slice(start, end);
  for (const name of baselineExports) {
    if (!new RegExp(`function ${name}\\(`, 'u').test(oldModule)) throw new Error(`Policy export missing from baseline: ${name}`);
  }
  return { contents: bundle.slice(0, start) + '\n' + replacement + '\n' + bundle.slice(end), oldModule, start, end };
}

// The established live manager already owns trusted history/roster reads. Only
// replace its final model candidate with the deterministic, same-turn projection.
export function wireCheckInDelivery(contents, { bundled = false } = {}) {
  const integration = `const providerVisibleResponseText = scheduledTaskReadIntent === 'check_in_history'\n      ? resolveScheduledTaskCheckInDeliveryText(scheduledTaskReadEvidencePrompt)\n      : stickerCandidateAnalysisResult.text;`;
  const anchor = 'const providerVisibleResponseText = stickerCandidateAnalysisResult.text;';
  if (contents.includes(integration)) return contents;
  if (contents.split(anchor).length !== 2 || !contents.includes('const scheduledTaskReadIntent = resolveScheduledTaskReadIntent(')) throw new Error('Unrecognized live manager delivery integration');
  let updated = contents.replace(anchor, integration);
  if (!bundled) {
    const importRe = /import \{[^}]*\} from '\.\/application\/scheduled-task-read-policy\.js';/gu;
    const imports = [...updated.matchAll(importRe)];
    if (imports.length !== 1) throw new Error('Missing unique live manager policy import');
    const original = imports[0][0];
    if (!original.includes('resolveScheduledTaskCheckInDeliveryText')) updated = updated.replace(original, original.replace('import {', 'import { resolveScheduledTaskCheckInDeliveryText,'));
  }
  return updated;
}

async function regularFile(file) {
  if (!(await fs.lstat(file)).isFile()) throw new Error(`Expected a regular file: ${file}`);
}

async function checkedTarget(root, relative) {
  const target = path.resolve(root, relative);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error('Target escaped deployment root');
  let current = target;
  while (current !== path.dirname(root)) {
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new Error('Symlink in deployment target');
    if (current === root) break;
    current = path.dirname(current);
  }
  await regularFile(target);
  return target;
}

function allowedFile(item) {
  if (item.area === 'core') return [`src/${policyPath}.ts`, `dist/${policyPath}.js`, `dist/${policyPath}.js.map`, 'src/lib/bridge/bridge-manager.ts', 'dist/lib/bridge/bridge-manager.js'].includes(item.relative);
  return item.area === 'runtime' && /^dist\/(?:daemon|agent-worker|memory-optimizer-cli|skill-lifecycle-cli|memory-layout-migration-cli|scheduled-task-cli|active-reply-control-cli|codex-model-catalog-cli|memory-item-cli|sticker-semantic-cli|cleanup-cli|speech-control-cli)\.mjs$/u.test(item.relative);
}

export async function preparePolicyPatch({ suiteRoot, liveCore, liveRuntime, outputRoot }) {
  const root = outputRoot || await fs.mkdtemp(path.join(os.tmpdir(), 'cti-read-policy-'));
  await fs.mkdir(root, { recursive: true });
  const source = await fs.readFile(path.join(suiteRoot, 'packages/bridge-core/src', policyPath + '.ts'), 'utf8');
  const compiled = await esbuild.transform(source, { loader: 'ts', format: 'esm', target: 'node20', sourcemap: 'external', sourcefile: policyPath + '.ts', charset: 'utf8' });
  const policyBundle = await esbuild.build({ stdin: { contents: source, loader: 'ts', sourcefile: policyPath + '.ts' }, bundle: true, format: 'iife', globalName: '__ctiScheduledReadPolicyPatch', platform: 'node', target: 'node20', charset: 'utf8', write: false });
  const replacement = policyBundle.outputFiles[0].text + `\nvar { ${exportsList.join(', ')} } = __ctiScheduledReadPolicyPatch;\n`;
  const files = [];
  const add = async (area, relative, bytes) => {
    const item = { area, relative };
    if (!allowedFile(item)) throw new Error('File is outside the policy patch allowlist');
    const target = await checkedTarget(area === 'core' ? liveCore : liveRuntime, relative);
    const before = await fs.readFile(target);
    const output = path.join(root, 'candidate', area, relative);
    const backup = path.join(root, 'before', area, relative);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.writeFile(output, bytes);
    await fs.writeFile(backup, before);
    files.push({ ...item, beforeHash: digest(before), afterHash: digest(bytes) });
  };
  await add('core', `src/${policyPath}.ts`, source);
  await add('core', `dist/${policyPath}.js`, compiled.code + '\n//# sourceMappingURL=scheduled-task-read-policy.js.map\n');
  await add('core', `dist/${policyPath}.js.map`, compiled.map);
  for (const relative of ['src/lib/bridge/bridge-manager.ts', 'dist/lib/bridge/bridge-manager.js']) {
    const original = await fs.readFile(await checkedTarget(liveCore, relative), 'utf8');
    await add('core', relative, wireCheckInDelivery(original));
  }
  let patchedDaemon = false;
  for (const name of await fs.readdir(path.join(liveRuntime, 'dist'))) {
    if (!name.endsWith('.mjs')) continue;
    const target = await checkedTarget(liveRuntime, `dist/${name}`);
    const original = await fs.readFile(target, 'utf8');
    if (!original.includes('bridge-core/dist/' + policyPath + '.js')) continue;
    const patched = replacePolicyModule(original, replacement);
    if (name === 'daemon.mjs') patched.contents = wireCheckInDelivery(patched.contents, { bundled: true });
    // Parse and compile the complete established runtime, without resolving or
    // replacing its SDKs, manifests, provider implementation or other modules.
    const rebuilt = await esbuild.transform(patched.contents, { loader: 'js', format: 'esm', target: 'node20', charset: 'utf8' });
    const checked = path.join(root, `check-${name}`);
    await fs.writeFile(checked, rebuilt.code);
    const result = spawnSync(process.execPath, ['--check', checked], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`Runtime syntax check failed: ${name}: ${result.stderr}`);
    // Keep the exact compiled baseline outside the replacement. This also keeps
    // stack locations and external module evaluation unchanged in other domains.
    await add('runtime', `dist/${name}`, patched.contents);
    patchedDaemon ||= name === 'daemon.mjs';
  }
  if (!patchedDaemon) throw new Error('Live daemon does not contain the established policy integration');
  const plan = { schema: 'codex-im-suite/read-policy-patch/v1', generatedAt: new Date().toISOString(), sourceHash: digest(source), files };
  const planFile = path.join(root, 'plan.json');
  await fs.writeFile(planFile, JSON.stringify({ ...plan, planHash: digest(JSON.stringify(plan)) }, null, 2), 'utf8');
  return { planFile, files: files.length, sourceHash: plan.sourceHash };
}

async function atomicReplace(file, bytes) {
  const temporary = file + '.read-policy-' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function applyPolicyPatch({ planFile, liveCore, liveRuntime, beforeWrite }) {
  const root = path.dirname(path.resolve(planFile));
  const { planHash, ...plan } = await readJson(planFile);
  if (plan.schema !== 'codex-im-suite/read-policy-patch/v1' || digest(JSON.stringify(plan)) !== planHash) throw new Error('Invalid patch plan');
  if (!plan.files.some(f => f.area === 'runtime' && f.relative === 'dist/daemon.mjs')) throw new Error('Incomplete patch plan');
  const seen = new Set();
  const pending = [];
  for (const item of plan.files) {
    if (!allowedFile(item) || seen.has(`${item.area}/${item.relative}`)) throw new Error('Unexpected patch target');
    seen.add(`${item.area}/${item.relative}`);
    const target = await checkedTarget(item.area === 'core' ? liveCore : liveRuntime, item.relative);
    const bytes = await fs.readFile(path.join(root, 'candidate', item.area, item.relative));
    const backup = await fs.readFile(path.join(root, 'before', item.area, item.relative));
    if (digest(bytes) !== item.afterHash || digest(backup) !== item.beforeHash || digest(await fs.readFile(target)) !== item.beforeHash) throw new Error('Patch input or live baseline changed; prepare again');
    pending.push({ item, target, bytes, backup });
  }
  const written = [];
  try {
    for (const entry of pending) {
      await beforeWrite?.(entry.item, written.length);
      // Recheck immediately before each replace; never overwrite intervening work.
      if (digest(await fs.readFile(entry.target)) !== entry.item.beforeHash) throw new Error('Live target changed during deployment');
      written.push(entry);
      await atomicReplace(entry.target, entry.bytes);
      if (digest(await fs.readFile(entry.target)) !== entry.item.afterHash) throw new Error('Deployed hash mismatch');
    }
    const receipt = { ...plan, planHash, mode: 'scheduled-task-read-policy-only', appliedAt: new Date().toISOString(), backupRoot: path.join(root, 'before') };
    await atomicReplace(path.join(liveRuntime, 'read-policy-deployment-receipt.json'), Buffer.from(JSON.stringify(receipt, null, 2)));
    return receipt;
  } catch (error) {
    const failures = [];
    for (const entry of written.reverse()) {
      try {
        const hash = digest(await fs.readFile(entry.target));
        if (hash !== entry.item.beforeHash && hash !== entry.item.afterHash) throw new Error('Concurrent edit blocks rollback');
        await atomicReplace(entry.target, entry.backup);
      } catch (rollbackError) { failures.push(rollbackError); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Deployment failed and rollback needs attention; backup retained');
    throw error;
  }
}

export async function assertBridgeStopped(ctiHome) {
  for (const name of ['bridge.pid', 'bridge-supervisor.pid']) {
    const pid = Number((await fs.readFile(path.join(ctiHome, 'runtime', name), 'utf8').catch(() => '')).trim());
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') continue; throw error; }
    throw new Error('Bridge/supervisor is running; stop through daemon.ps1 before applying this patch');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const suiteRoot = path.resolve(import.meta.dirname, '..');
  const liveCore = path.join(os.homedir(), '.codex/skills/claude-to-im-core');
  const liveRuntime = path.join(os.homedir(), '.codex/skills/claude-to-im');
  if (process.argv[2] === 'prepare') console.log(JSON.stringify(await preparePolicyPatch({ suiteRoot, liveCore, liveRuntime })));
  else if (process.argv[2] === 'apply' && process.argv[3]) {
    await assertBridgeStopped(process.env.CTI_HOME || path.join(os.homedir(), '.claude-to-im'));
    const receipt = await applyPolicyPatch({ planFile: process.argv[3], liveCore, liveRuntime });
    console.log(JSON.stringify({ mode: receipt.mode, files: receipt.files.length, backupRoot: receipt.backupRoot }));
  } else throw new Error('Usage: prepare | apply <plan.json>');
}
