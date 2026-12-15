import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import yauzl from 'yauzl';
import { TOOL_RUNTIME_SCHEMA } from '@codex-im-suite/contracts/tool-runtimes';
import type { Config } from '../config.js';
import { exportIsolatedAsset } from '../isolated-asset-export.js';
import { RuntimeTurnStorage } from '../turn-storage.js';

const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL;
const dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const blenderRoot = process.env.CTI_TEST_BLENDER_RUNTIME_ROOT;
const native = { skip: process.platform !== 'win32' || !hostDll || !dotnetExecutable || !blenderRoot, timeout: 300_000 };
const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
const texture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=', 'base64');
const results: Array<{ mode: string; passed: true; cleanupConfirmed: true; outputs: Record<string, string> }> = [];

// Synthetic textured triangle; no Unity, Ignis, remote API or user assets are needed.
function model(format: 'gltf' | 'glb'): Buffer {
  const binary = Buffer.alloc(60);
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1].forEach((value, index) => binary.writeFloatLE(value, index * 4));
  const embedded = format === 'gltf';
  const gltf = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'ProofTriangle', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    materials: [{ name: 'ProofMaterial', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ name: 'ProofImage', uri: 'data:image/png;base64,' + texture.toString('base64') }],
    buffers: [{ byteLength: binary.length, ...(embedded ? { uri: 'data:application/octet-stream;base64,' + binary.toString('base64') } : {}) }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
    ],
  };
  const json = Buffer.from(JSON.stringify(gltf), 'utf8');
  if (embedded) return json;
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 0x20);
  const head = Buffer.alloc(20);
  head.write('glTF'); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + json.length + padding.length + binary.length, 8);
  head.writeUInt32LE(json.length + padding.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
  const binHead = Buffer.alloc(8); binHead.writeUInt32LE(binary.length, 0); binHead.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, json, padding, binHead, binary]);
}

function readZip(file: string): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true }, (failure, zip) => {
    if (failure || !zip) { reject(failure); return; }
    const outputs = new Map<string, Buffer>();
    zip.on('error', reject);
    zip.on('end', () => resolve(outputs));
    zip.on('entry', (entry: yauzl.Entry) => zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) { zip.close(); reject(error); return; }
      const chunks: Buffer[] = [];
      stream.on('error', error_ => { zip.close(); reject(error_); });
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => { outputs.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry(); });
    }));
    zip.readEntry();
  }));
}

for (const format of ['glb', 'gltf'] as const) test(`official Blender exports a textured ${format.toUpperCase()} inside AppContainer`, native, async t => {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'cti-blender-'));
  t.after(() => {
    assert.equal(path.dirname(root), temp);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const tool = fs.realpathSync.native(blenderRoot!);
  const manifest = path.join(root, 'tool-runtimes.json');
  fs.writeFileSync(manifest, JSON.stringify({ schema: TOOL_RUNTIME_SCHEMA, preparationTimeoutMs: 180_000,
    runtimes: [{ id: 'blender', kind: 'executable', sourceDirectory: tool, entryPoint: 'blender.exe', pathDirectories: ['.'] }] }));
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root,
    toolIsolationMode: 'windows_appcontainer', toolIsolationHostDll: hostDll, toolIsolationDotnetExecutable: dotnetExecutable, toolRuntimeManifestPath: manifest };
  const storage = new RuntimeTurnStorage({ uploadRoot: path.join(root, 'upload'), artifactRoot: path.join(root, 'artifacts'), scratchRoot: path.join(root, 'scratch') });
  const scope = { sessionId: 'blender-proof', turnId: format };
  const incoming = path.join(storage.getArtifactDirectory(scope), 'ignis', 'download-proof');
  fs.mkdirSync(incoming, { recursive: true });
  const source = path.join(incoming, 'triangle.' + format), input = model(format);
  fs.writeFileSync(source, input);
  const scratch = storage.getScratchDirectory(scope);
  const expectedScratch = [...fs.readdirSync(scratch), 'isolation'].sort();
  const zipMode = format === 'glb';
  const result = await exportIsolatedAsset({ ...scope, config, storage, source, packageZip: zipMode, signal: t.signal });
  assert.equal(result.textureCount, 1);
  assert.ok(result.artifacts.every(item => item.source.toolName === 'isolated_blender_export'));
  assert.equal(result.artifacts.length, zipMode ? 1 : 2);
  const outputs = zipMode ? await readZip(result.artifacts[0].filePath)
    : new Map(result.artifacts.map(item => [item.relativePath.split('/').slice(1).join('/'), fs.readFileSync(item.filePath)]));
  assert.equal(outputs.size, 2);
  const [fbxName, fbx] = [...outputs].find(([name]) => name.endsWith('.fbx'))!;
  const [pngName, png] = [...outputs].find(([name]) => name.endsWith('.png'))!;
  assert.ok(fbx.length > 1024 && fbx.includes(Buffer.from('ProofTriangle')) && fbx.includes(Buffer.from('ProofMaterial')));
  assert.equal(fbxName, 'unity/Model/asset.fbx');
  assert.ok(pngName.startsWith('unity/Textures/'));
  assert.match(pngName, /^unity\/Textures\/[a-z0-9][a-z0-9._-]*\.png$/iu);
  const textureRef = Buffer.from('../Textures/' + pngName.split('/').pop());
  let position = -1;
  for (let index = 0; index < 4; index++) {
    position = fbx.indexOf(textureRef, position + 1);
    assert.ok(position >= 0, 'the texture and video FBX nodes both use package-relative paths');
  }
  assert.ok(!fbx.includes(Buffer.from(root)) && !fbx.includes(Buffer.from(root.replaceAll('\\', '/'))), 'FBX does not expose the projection path');
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 2);
  assert.deepEqual(fs.readFileSync(source), input);
  assert.deepEqual(fs.readdirSync(scratch).sort(), expectedScratch);
  const isolation = path.join(scratch, 'isolation');
  const owners = fs.readdirSync(isolation);
  assert.equal(owners.length, 1);
  const owner = path.join(isolation, owners[0]);
  const ledger = JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8'));
  assert.equal(ledger.phase, 'succeeded');
  assert.equal(ledger.diskCleanup, 'removed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  assert.equal(fs.existsSync(path.join(owner, 'lease', 'projection')), false);
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt) {
    const retained = path.join(path.dirname(receipt), format);
    fs.mkdirSync(retained);
    for (const [relative, bytes] of outputs) {
      const output = path.join(retained, ...relative.split('/'));
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, bytes, { flag: 'wx' });
    }
  }
  results.push({ mode: format.toUpperCase(), passed: true, cleanupConfirmed: true, outputs: { [fbxName]: digest(fbx), [pngName]: digest(png) } });
});

after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt && !native.skip) fs.writeFileSync(receipt, JSON.stringify({ protocol: 'cti-isolated-blender-export-proof/v1',
    passed: results.length === 2, results }), 'utf8');
});
