import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test, type TestContext } from 'node:test';
import { TOOL_RUNTIME_SCHEMA } from '@codex-im-suite/contracts/tool-runtimes';
import type { Config } from '../config.js';
import { exportIsolatedAsset } from '../isolated-asset-export.js';
import { RuntimeTurnStorage } from '../turn-storage.js';

const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL;
const dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const native = { skip: process.platform !== 'win32' || !hostDll || !dotnetExecutable, timeout: 90000 };
const results: Array<{ mode: string; passed: true; cleanupConfirmed: true }> = [];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5ZkAAAAASUVORK5CYII=';
const archive = 'UEsDBBQAAAAIAEYNc12cxz0gIAAAAB4AAAAVAAAAdW5pdHkvTW9kZWwvYXNzZXQuZmJ4806sTEksSlRwc4pQcMrMSyyqVFBgkGJIy6woKS1KBQBQSwMEFAAAAAgARg1zXU6Iwew/AAAARAAAABgAAAB1bml0eS9UZXh0dXJlcy9jb2xvci5wbmfrDPBz5+WS4mJgYOD19HAJAtKMIMzBAiS3yvAwASluTxfHkIpbyX/+yzMwMzMxvF/8dCZQmMHT1c9lnVNCEwBQSwECFAAUAAAACABGDXNdnMc9ICAAAAAeAAAAFQAAAAAAAAAAAAAAgAEAAAAAdW5pdHkvTW9kZWwvYXNzZXQuZmJ4UEsBAhQAFAAAAAgARg1zXU6Iwew/AAAARAAAABgAAAAAAAAAAAAAAIABUwAAAHVuaXR5L1RleHR1cmVzL2NvbG9yLnBuZ1BLBQYAAAAAAgACAIkAAADIAAAAAAA=';
const outputFbx = 'Kaydara FBX Binary  \0\x1a\0fixture';

function fixture(t: TestContext) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'cti-asset-'));
  t.after(() => {
    assert.equal(path.dirname(root), temp);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const storage = new RuntimeTurnStorage({ uploadRoot: path.join(root, 'upload'), artifactRoot: path.join(root, 'artifacts'), scratchRoot: path.join(root, 'scratch') });
  const scope = { sessionId: 'session', turnId: 'turn' };
  const artifactDir = storage.getArtifactDirectory(scope);
  const sourceDir = path.join(artifactDir, 'ignis', 'download-valid'); fs.mkdirSync(sourceDir, { recursive: true });
  const source = path.join(sourceDir, 'model.glb');
  const bytes = Buffer.alloc(24); bytes.write('glTF'); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
  fs.writeFileSync(source, bytes);
  const fakeProject = path.join(root, 'project-secret.txt'); fs.writeFileSync(fakeProject, 'must-not-be-readable');
  const toolDir = path.join(root, 'tool'); fs.mkdirSync(toolDir); fs.copyFileSync(process.execPath, path.join(toolDir, 'blender.exe'));
  const manifestPath = path.join(root, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ schema: TOOL_RUNTIME_SCHEMA,
    runtimes: [{ id: 'blender', kind: 'executable', sourceDirectory: toolDir, entryPoint: 'blender.exe', pathDirectories: ['.'] }] }));
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root,
    toolIsolationMode: 'windows_appcontainer', toolIsolationHostDll: hostDll, toolIsolationDotnetExecutable: dotnetExecutable, toolRuntimeManifestPath: manifestPath };
  const scratch = storage.getScratchDirectory(scope), leases = path.join(scratch, 'isolation');
  const expectedScratch = [...new Set([...fs.readdirSync(scratch), 'isolation'])].sort();
  const lease = () => path.join(leases, fs.readdirSync(leases)[0]);
  const options = { ...scope, config, storage, source, packageZip: false };
  const exporter = (mode: string) => ({ source, script, output }: { source: string; script: string; output: string }) => ['-e', `
const a=require('node:assert/strict'),fs=require('node:fs'),p=require('node:path');
const [source, script, output, secret]=process.argv.slice(1);
a.deepEqual(fs.readdirSync(process.cwd()),[]);
a.throws(()=>fs.readFileSync(secret));
a.throws(()=>fs.writeFileSync(p.join(process.cwd(),'forbidden.txt'),''));
a.equal(fs.readFileSync(source).toString('ascii',0,4),'glTF');
a.match(fs.readFileSync(script,'utf8'),/import bpy/);
if (${JSON.stringify(mode)}==='Cancel') {
  fs.writeFileSync(p.join(p.dirname(output),'started.json'),JSON.stringify({pid:process.pid}));
  setInterval(()=>{},1000);
} else if (${JSON.stringify(mode)}!=='MissingOutput') {
  fs.mkdirSync(p.join(output,'unity/Model'),{recursive:true});
  fs.mkdirSync(p.join(output,'unity/Textures'),{recursive:true});
  fs.writeFileSync(p.join(output,'unity/Model/asset.fbx'),${JSON.stringify(outputFbx)});
  fs.writeFileSync(p.join(output,'unity/Textures/color.png'),Buffer.from(${JSON.stringify(png)},'base64'));
  if (${JSON.stringify(mode)}==='Zip') fs.writeFileSync(p.join(output,'asset.zip'),Buffer.from(${JSON.stringify(archive)},'base64'));
  if (${JSON.stringify(mode)}==='ZipMismatch') {
    fs.writeFileSync(p.join(output,'asset.zip'),Buffer.from(${JSON.stringify(archive)},'base64'));
    const changed=Buffer.from(${JSON.stringify(png)},'base64'); changed[changed.length-1]^=1;
    fs.writeFileSync(p.join(output,'unity/Textures/color.png'),changed);
  }
}`, source, script, output, fakeProject];
  const verifyClean = (mode: string, produced: boolean) => {
    const owner = lease();
    const ledger = JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8'));
    assert.equal(ledger.diskCleanup, 'removed');
    assert.equal(fs.existsSync(path.join(owner, 'lease', 'projection')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
    assert.deepEqual(fs.readdirSync(scratch).sort(), expectedScratch);
    assert.deepEqual(fs.readFileSync(source), bytes);
    assert.equal(fs.readFileSync(fakeProject, 'utf8'), 'must-not-be-readable');
    assert.equal(fs.existsSync(path.join(artifactDir, '产物清单.json')), produced);
    results.push({ mode, passed: true, cleanupConfirmed: true });
  };
  return { options, exporter, verifyClean, lease };
}

for (const mode of ['Files', 'Zip'] as const) test(`AppContainer exporter validates ${mode} and publishes durable artifacts only after cleanup`, native, async t => {
  const f = fixture(t);
  const result = await exportIsolatedAsset({ ...f.options, packageZip: mode === 'Zip' }, f.exporter(mode));
  assert.equal(result.textureCount, 1);
  assert.ok(result.artifacts.every(item => item.source.toolName === 'isolated_blender_export'));
  if (mode === 'Zip') assert.deepEqual(fs.readFileSync(result.artifacts[0].filePath), Buffer.from(archive, 'base64'));
  else {
    assert.equal(result.artifacts.length, 2);
    assert.equal(fs.readFileSync(result.artifacts[0].filePath, 'utf8'), outputFbx);
    assert.deepEqual(fs.readFileSync(result.artifacts[1].filePath), Buffer.from(png, 'base64'));
  }
  f.verifyClean(mode, true);
});

for (const mode of ['MissingOutput', 'ZipMismatch'] as const) test(`AppContainer export rejects ${mode} despite successful exit`, native, async t => {
  const f = fixture(t);
  await assert.rejects(exportIsolatedAsset({ ...f.options, packageZip: mode === 'ZipMismatch' }, f.exporter(mode)), { code: 'invalid_output' });
  f.verifyClean(mode, false);
});

test('AppContainer exporter cancellation terminates a started process and does not publish a result', native, async t => {
  const f = fixture(t), parent = new AbortController(); t.after(() => parent.abort());
  const run = exportIsolatedAsset({ ...f.options, signal: parent.signal }, f.exporter('Cancel'));
  void run.catch(() => {});
  let pid: number | undefined;
  const started = async () => {
    for (let i = 0; i < 500; i++) {
      try { return JSON.parse(fs.readFileSync(path.join(f.lease(), 'lease', 'projection', 'home', 'started.json'), 'utf8')).pid as number; }
      catch { await delay(20); }
    }
    throw new Error('projected exporter did not start');
  };
  pid = await Promise.race([started(), run.then(() => { throw new Error('export completed before cancellation'); })]);
  parent.abort();
  await assert.rejects(run, { code: 'cancelled' });
  assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
  f.verifyClean('Cancel', false);
});

after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt && !native.skip) fs.writeFileSync(receipt, JSON.stringify({ protocol: 'cti-isolated-asset-export-proof/v1',
    passed: results.length === 5, results }), 'utf8');
});
