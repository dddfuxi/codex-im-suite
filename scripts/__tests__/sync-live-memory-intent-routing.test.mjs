import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { prepareMemoryRoutingPatch, verifyMemoryRoutingPatch, applyMemoryRoutingPatch, wireMemoryIntentRouting, assertMemoryRoutingBridgeStopped, routingTargets } from '../sync-live-memory-intent-routing.mjs';

const baseline = `
function isExplicitMemoryWriteRequestText(text3) { return text3.includes('remember'); }
function preflight(rawText, decision) {
  if (!decision || decision.action === 'ignore') return null;
  return decision;
}
function route(rawText, decision, directFeishuDocRequest = false) {
  const memoryIntentPreflight = preflight(rawText, decision);
  const preparedMemoryWrite = memoryIntentPreflight?.preparedWrite;
  const first = { memoryIntentHandled: Boolean(memoryIntentPreflight) };
  const providerPromptText = memoryIntentPreflight ? 'memory-only' : rawText;
  return { first, preparedMemoryWrite, providerPromptText,
    memoryIntentHandled: Boolean(memoryIntentPreflight),
    responseOnly: Boolean(memoryIntentPreflight || directFeishuDocRequest),
  };
}
const unrelatedFeature = 'must survive';
export { route, unrelatedFeature };
`;
const put = async (file, bytes) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); };
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-memory-routing-test-'));
  const options = { root, suiteRoot: path.resolve(import.meta.dirname, '../..'), liveCore: path.join(root, 'core'), liveRuntime: path.join(root, 'live'), ctiHome: path.join(root, 'home'), outputRoot: path.join(root, 'prepared') };
  for (const name of routingTargets.slice(2)) {
    const [area, ...parts] = name.split('/');
    await put(path.join(area === 'core' ? options.liveCore : options.liveRuntime, ...parts), baseline);
  }
  await put(path.join(options.liveRuntime, '.suite-release.json'), 'release sentinel');
  return options;
}

test('fixed routing deployment preserves other live features and executes the actual compiled policy', async () => {
  const f = await fixture();
  try {
    const prepared = await prepareMemoryRoutingPatch(f);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), baseline);
    const receipt = await applyMemoryRoutingPatch({ ...f, ...prepared });
    assert.equal(receipt.files.length, 5);
    const loaded = await import(pathToFileURL(path.join(f.liveRuntime, 'dist/daemon.mjs')).href);
    const result = loaded.route('你查一下', { action: 'clarify', scope: 'temporary', confidence: 0.99, candidates: [], clarification: '你想让我查什么？' });
    assert.equal(result.providerPromptText, '你查一下');
    assert.equal(result.responseOnly, false);
    assert.equal(result.memoryIntentHandled, false);
    assert.equal(loaded.route('记住这个命名', { action: 'clarify', scope: 'group', confidence: 0.9 }).responseOnly, true);
    const compound = loaded.route('检查当前目录，并记住结果', { action: 'write', scope: 'group', confidence: 0.9 });
    assert.equal(compound.responseOnly, false);
    assert.equal(compound.providerPromptText, '检查当前目录，并记住结果');
    assert.equal(loaded.route('你查一下', { action: 'ignore' }, true).responseOnly, true, 'retain independent trusted-document restriction');
    assert.equal(loaded.unrelatedFeature, 'must survive');
    assert.equal(await fs.readFile(path.join(f.liveRuntime, '.suite-release.json'), 'utf8'), 'release sentinel');
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('baseline drift and candidate tampering are rejected even when candidate hash is recomputed', async () => {
  const f = await fixture();
  try {
    const prepared = await prepareMemoryRoutingPatch(f);
    const daemon = path.join(f.liveRuntime, 'dist/daemon.mjs');
    await fs.appendFile(daemon, '// drift');
    await assert.rejects(verifyMemoryRoutingPatch({ ...f, ...prepared }), /baseline or candidate changed/);
    await fs.writeFile(daemon, baseline);
    const candidate = path.join(f.outputRoot, 'candidate/runtime/dist/daemon.mjs');
    await fs.appendFile(candidate, '// unapproved change');
    const plan = JSON.parse(await fs.readFile(prepared.planFile, 'utf8'));
    plan.files.at(-1).afterHash = createHash('sha256').update(await fs.readFile(candidate)).digest('hex');
    await fs.writeFile(prepared.planFile, JSON.stringify(plan));
    await assert.rejects(applyMemoryRoutingPatch({ ...f, ...prepared }), /Unapproved routing candidate/);
    assert.equal(await fs.readFile(daemon, 'utf8'), baseline);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('write failures roll back previous files including newly created policy files', async () => {
  const f = await fixture();
  try {
    const prepared = await prepareMemoryRoutingPatch(f);
    await assert.rejects(applyMemoryRoutingPatch({ ...f, ...prepared, beforeWrite: (_, count) => { if (count === 4) throw new Error('injected failure'); } }), /injected failure/);
    for (const name of routingTargets.slice(0, 2)) await assert.rejects(fs.stat(path.join(f.liveCore, name.slice(5))), /ENOENT/);
    assert.equal(await fs.readFile(path.join(f.liveCore, 'src/lib/bridge/bridge-manager.ts'), 'utf8'), baseline);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), baseline);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('unknown, duplicate or already patched wiring is refused', () => {
  assert.throws(() => wireMemoryIntentRouting('unknown'), /Unknown\/duplicate/);
  assert.throws(() => wireMemoryIntentRouting(baseline + baseline), /Unknown\/duplicate/);
  assert.throws(() => wireMemoryIntentRouting('const memoryOnlyTurn = true;' + baseline), /already present/);
});

test('apply refuses a running Bridge or supervisor', async () => {
  const f = await fixture();
  try {
    await put(path.join(f.ctiHome, 'runtime/bridge-supervisor.pid'), String(process.pid));
    await assert.rejects(assertMemoryRoutingBridgeStopped(f.ctiHome), /Stop Bridge/);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});
