import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { preparePolicyPatch, applyPolicyPatch, replacePolicyModule, wireCheckInDelivery, assertBridgeStopped } from '../sync-live-scheduled-task-read-policy.mjs';

const suiteRoot = path.resolve(import.meta.dirname, '../..');
const policy = 'lib/bridge/application/scheduled-task-read-policy';
const names = ['resolveScheduledTaskReadIntent', 'buildScheduledTaskReadEvidencePrompt', 'resolveCheckInHistoryWindow', 'buildScheduledTaskCheckInHistoryEvidencePrompt'];
const moduleBody = names.map(n => `function ${n}() { return 'baseline'; }`).join('\n');
const consumer = `function answerCandidate(evidencePrompt, modelText) {\nconst scheduledTaskReadIntent = resolveScheduledTaskReadIntent('谁打卡了');\nconst scheduledTaskReadEvidencePrompt = evidencePrompt;\nconst stickerCandidateAnalysisResult = { text: modelText };\nconst providerVisibleResponseText = stickerCandidateAnalysisResult.text;\nreturn providerVisibleResponseText;\n}\n`;
const baseline = consumer + `// ../bridge-core/dist/${policy}.js\n${moduleBody}\n// ../other-domain.js\nconst existingFeature = 'preserved';\nexport { ${names.join(', ')}, existingFeature, answerCandidate };\n`;
async function put(file, data) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); }
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-read-policy-test-'));
  const liveCore = path.join(root, 'core'), liveRuntime = path.join(root, 'runtime');
  for (const relative of [`src/${policy}.ts`, `dist/${policy}.js`, `dist/${policy}.js.map`]) await put(path.join(liveCore, relative), 'original ' + relative);
  for (const relative of ['src/lib/bridge/bridge-manager.ts', 'dist/lib/bridge/bridge-manager.js']) await put(path.join(liveCore, relative), `import { resolveScheduledTaskReadIntent } from './application/scheduled-task-read-policy.js';\n${consumer}`);
  await put(path.join(liveRuntime, 'dist/daemon.mjs'), baseline);
  await put(path.join(liveRuntime, 'dist/untouched.mjs'), 'unrelated bundle');
  await put(path.join(liveRuntime, '.suite-release.json'), 'full release fingerprint');
  await put(path.join(liveRuntime, 'config.env'), 'config sentinel');
  await put(path.join(liveCore, 'src/other-feature.ts'), 'independent live feature');
  return { root, suiteRoot, liveCore, liveRuntime, outputRoot: path.join(root, 'prepared') };
}
async function unchanged(f) {
  assert.equal(await fs.readFile(path.join(f.liveRuntime, '.suite-release.json'), 'utf8'), 'full release fingerprint');
  assert.equal(await fs.readFile(path.join(f.liveRuntime, 'config.env'), 'utf8'), 'config sentinel');
  assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/untouched.mjs'), 'utf8'), 'unrelated bundle');
  assert.equal(await fs.readFile(path.join(f.liveCore, 'src/other-feature.ts'), 'utf8'), 'independent live feature');
}

test('narrow patch builds and applies the real policy while retaining the other live modules and release metadata', async () => {
  const f = await fixture();
  try {
    const prepared = await preparePolicyPatch(f);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), baseline);
    const receipt = await applyPolicyPatch({ ...f, ...prepared });
    assert.equal(receipt.mode, 'scheduled-task-read-policy-only');
    const patched = await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8');
    assert.ok(patched.endsWith(baseline.slice(baseline.indexOf('// ../other-domain.js'))));
    const loaded = await import(pathToFileURL(path.join(f.liveRuntime, 'dist/daemon.mjs')).href);
    assert.equal(loaded.existingFeature, 'preserved');
    assert.equal(loaded.resolveScheduledTaskReadIntent('让你查你那个喝水任务的打卡记录'), 'check_in_history');
    assert.equal(loaded.resolveScheduledTaskReadIntent('你天天发的喝水打卡没记录？？'), 'check_in_history');
    assert.equal(loaded.resolveScheduledTaskReadIntent('查询上下班打卡记录'), null);
    const evidence = loaded.buildScheduledTaskCheckInHistoryEvidencePrompt({ ok: true, items: [{ task: { name: '运动签到', action: { kind: 'check_in' } }, runs: [{ queuedAt: '2026-11-11T11:00:00Z', checkInCount: 1, participants: [{ name: '甲', checkedInAt: '2026-11-11T11:01:00Z' }] }] }] }, { requestText: '谁打卡了' });
    const answer = loaded.answerCandidate(evidence, '没有可核实的实际打卡记录，记录里没显示姓名');
    assert.match(answer, /已打卡：甲/u);
    assert.doesNotMatch(answer, /没有可核实|没显示姓名/u);
    assert.throws(() => wireCheckInDelivery('unknown layout'), /Unrecognized/u);
    await unchanged(f);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('changed baseline is rejected before any replacement', async () => {
  const f = await fixture();
  try {
    const prepared = await preparePolicyPatch(f);
    await fs.appendFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), '// concurrent change');
    await assert.rejects(applyPolicyPatch({ ...f, ...prepared }), /baseline changed/u);
    assert.equal(await fs.readFile(path.join(f.liveCore, `src/${policy}.ts`), 'utf8'), `original src/${policy}.ts`);
    await unchanged(f);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('deployment failure rolls back every already replaced file', async () => {
  const f = await fixture();
  try {
    const prepared = await preparePolicyPatch(f);
    await assert.rejects(applyPolicyPatch({ ...f, ...prepared, beforeWrite: (_, count) => { if (count === 3) throw new Error('injected deployment failure'); } }), /injected deployment failure/u);
    for (const relative of [`src/${policy}.ts`, `dist/${policy}.js`, `dist/${policy}.js.map`]) assert.equal(await fs.readFile(path.join(f.liveCore, relative), 'utf8'), 'original ' + relative);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), baseline);
    await unchanged(f);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('tampered candidate and unknown module boundaries fail closed', async () => {
  const f = await fixture();
  try {
    const prepared = await preparePolicyPatch(f);
    await fs.appendFile(path.join(f.outputRoot, 'candidate/runtime/dist/daemon.mjs'), '// tampered');
    await assert.rejects(applyPolicyPatch({ ...f, ...prepared }), /input or live baseline changed/u);
    assert.throws(() => replacePolicyModule('no module', ''), /one identifiable/u);
    assert.throws(() => replacePolicyModule(baseline + baseline, ''), /one identifiable/u);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), baseline);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('apply gate refuses a live bridge PID', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-read-policy-gate-'));
  try {
    await put(path.join(root, 'runtime/bridge.pid'), String(process.pid));
    await assert.rejects(assertBridgeStopped(root), /is running/u);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
