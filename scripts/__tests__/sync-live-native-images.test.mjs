import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyNativeImagePatch, assertBridgeStopped, expectedCandidates, verifyNativeImagePatch } from '../sync-live-native-images.mjs';

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const names = [
  ['runtime', 'src/codex-provider.ts'], ['runtime', 'src/codex-native-image-artifacts.ts'],
  ['core', 'src/lib/bridge/application/delivery-preparation.ts'], ['core', 'dist/lib/bridge/application/delivery-preparation.js'], ['runtime', 'dist/daemon.mjs'],
];
async function put(file, bytes) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); }
async function writePlan(f) {
  const { planHash: ignored, ...plan } = f.plan;
  await put(f.planFile, JSON.stringify({ ...plan, planHash: digest(JSON.stringify(plan)) }));
}
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-native-image-sync-'));
  const f = { root, liveCore: path.join(root, 'core'), liveRuntime: path.join(root, 'runtime'), planFile: path.join(root, 'prepared', 'plan.json') };
  f.plan = { schema: 'codex-im-suite/native-image-patch/v1', generatedAt: '2026-11-13T00:00:00Z', files: [] };
  for (const [area, relative] of names) {
    const before = relative === 'src/codex-native-image-artifacts.ts' ? null : `original ${area}/${relative}`;
    const bytes = `candidate ${area}/${relative}`;
    if (before) {
      await put(path.join(area === 'core' ? f.liveCore : f.liveRuntime, relative), before);
      await put(path.join(root, 'prepared/before', area, relative), before);
    }
    await put(path.join(root, 'prepared/candidate', area, relative), bytes);
    f.plan.files.push({ area, relative, beforeHash: before ? digest(before) : null, afterHash: digest(bytes) });
  }
  await writePlan(f);
  return f;
}

async function applicableFixture() {
  const f = await fixture();
  const payload = 'function payloadFromEnvelope(envelope, workingDirectory, additionalDirectories) { return { text: envelope.text, parseMode: "plain", images: [], files: [], cardHero: envelope.cardHero, speech: envelope.speech, singing: envelope.singing }; }';
  const before = new Map([
    ['runtime/src/codex-provider.ts', 'class CodexProvider {\n  streamChat(params: StreamChatParams): ReadableStream<string> { return new ReadableStream(); }\n}\n'],
    ['runtime/dist/daemon.mjs', "import { createRequire } from 'module'; const require = createRequire(import.meta.url);\n// src/codex-provider.ts\nvar CodexProvider = class { streamChat(params) { return new ReadableStream(); } };\n// independent-feature.js\n" + payload + '\nfunction independentFeature() { return "retained"; }\n'],
    ['core/src/lib/bridge/application/delivery-preparation.ts', payload + '\n'],
    ['core/dist/lib/bridge/application/delivery-preparation.js', payload + '\n'],
  ]);
  const candidates = await expectedCandidates(before);
  for (const item of f.plan.files) {
    const name = `${item.area}/${item.relative}`;
    const original = before.get(name), candidate = candidates.get(name);
    item.beforeHash = original ? digest(original) : null;
    item.afterHash = digest(candidate);
    if (original) {
      await put(path.join(item.area === 'core' ? f.liveCore : f.liveRuntime, item.relative), original);
      await put(path.join(f.root, 'prepared/before', item.area, item.relative), original);
    }
    await put(path.join(f.root, 'prepared/candidate', item.area, item.relative), candidate);
  }
  await put(path.join(f.root, 'prepared/integration-receipt.json'), JSON.stringify({ ok: true, check: 'actual-candidate-wrapper-original-rollout', newGeneration: false, platformSend: false, originalProviderPreserved: true, imageCount: 1, sha256: digest('fixture-only') }));
  await put(path.join(f.liveRuntime, '.suite-release.json'), 'release fingerprint');
  await writePlan(f);
  return { ...f, before, ctiHome: path.join(f.root, 'cti-home') };
}

test('changed live baseline fails before replacement', async () => {
  const f = await fixture();
  try {
    await put(path.join(f.liveRuntime, 'src/codex-provider.ts'), 'concurrent live edit');
    await assert.rejects(verifyNativeImagePatch(f), /baseline changed/u);
    assert.equal(await fs.readFile(path.join(f.liveCore, 'src/lib/bridge/application/delivery-preparation.ts'), 'utf8'), 'original core/src/lib/bridge/application/delivery-preparation.ts');
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'src/codex-provider.ts'), 'utf8'), 'concurrent live edit');
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('unexpected or duplicate target fails even with a recomputed plan hash', async () => {
  const f = await fixture();
  try {
    const original = f.plan.files[0];
    f.plan.files[0] = { ...original, relative: '../config.env' };
    await writePlan(f);
    await assert.rejects(verifyNativeImagePatch(f), /Unexpected\/duplicate/u);
    f.plan.files[0] = f.plan.files[2];
    await writePlan(f);
    await assert.rejects(verifyNativeImagePatch(f), /Unexpected\/duplicate/u);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), 'original runtime/dist/daemon.mjs');
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('changed candidate, backup and plan hash fail closed', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, 'prepared/candidate/runtime/src/codex-provider.ts');
    await put(file, 'tampered');
    await assert.rejects(verifyNativeImagePatch(f), /baseline changed/u);
    await put(file, 'candidate runtime/src/codex-provider.ts');
    await put(path.join(f.root, 'prepared/before/runtime/src/codex-provider.ts'), 'tampered backup');
    await assert.rejects(verifyNativeImagePatch(f), /baseline changed/u);
    const plan = JSON.parse(await fs.readFile(f.planFile, 'utf8'));
    plan.schema = 'other';
    await fs.writeFile(f.planFile, JSON.stringify(plan));
    await assert.rejects(verifyNativeImagePatch(f), /Invalid native image patch plan/u);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('bridge and supervisor PID gates refuse a running process', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-native-image-pid-'));
  try {
    for (const name of ['bridge.pid', 'bridge-supervisor.pid']) {
      await put(path.join(root, 'runtime', name), String(process.pid));
      await assert.rejects(assertBridgeStopped(root), /is running/u);
      await fs.rm(path.join(root, 'runtime', name));
    }
    await put(path.join(root, 'runtime/bridge.pid'), 'invalid');
    await assert.rejects(assertBridgeStopped(root), /Invalid Bridge PID/u);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('unprepared mode is explicitly rejected', async () => {
  await assert.rejects(verifyNativeImagePatch({}), /PreparedNativeImages plan is required/u);
});

test('isolated apply keeps unrelated files and a partial write failure restores every target', async () => {
  const f = await applicableFixture();
  try {
    await assert.rejects(applyNativeImagePatch({ ...f, beforeWrite: (_, count) => { if (count === 2) throw new Error('injected write failure'); } }), /injected write failure/u);
    for (const [name, bytes] of f.before) assert.equal(await fs.readFile(path.join(f.root, name), 'utf8'), bytes);
    await assert.rejects(fs.stat(path.join(f.liveRuntime, 'src/codex-native-image-artifacts.ts')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(f.liveRuntime, 'native-image-deployment-receipt.json')), { code: 'ENOENT' });
    const receipt = await applyNativeImagePatch(f);
    assert.equal(receipt.mode, 'native-image-only');
    assert.equal(receipt.files.length, 5);
    for (const item of receipt.files) assert.equal(digest(await fs.readFile(path.join(f.root, item.area, item.relative))), item.afterHash);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, '.suite-release.json'), 'utf8'), 'release fingerprint');
    assert.match(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), /function independentFeature\(\) \{ return "retained"; \}/u);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('rehashed arbitrary bundle mutation is rejected by exact approved-injection reconstruction', async () => {
  const f = await applicableFixture();
  try {
    const item = f.plan.files.find((entry) => entry.relative === 'dist/daemon.mjs');
    const file = path.join(f.root, 'prepared/candidate/runtime/dist/daemon.mjs');
    const changed = (await fs.readFile(file, 'utf8')).replace('return "retained";', 'return "unexpected";');
    await fs.writeFile(file, changed);
    item.afterHash = digest(changed);
    await writePlan(f);
    await assert.rejects(verifyNativeImagePatch(f), /Unexpected code outside approved/u);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8'), f.before.get('runtime/dist/daemon.mjs'));
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});
