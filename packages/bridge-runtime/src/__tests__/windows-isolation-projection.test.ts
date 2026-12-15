import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { WINDOWS_ISOLATION_PROTOCOL, WORKSPACE_PROTECTED_BASENAMES, type WindowsProjectionSnapshot } from '@codex-im-suite/contracts/windows-isolation';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { parseWindowsIsolationMessage, runWindowsIsolationHost } from '../windows-isolation-client.js';
import { bindProjectionCommand, buildProjectionRequest, projectionSnapshotDigest, validateProjectionSnapshot } from '../windows-isolation-projection.js';
import { claimRuntimeIsolationLease, recordRuntimeIsolationProjection, revalidateRuntimeIsolationLease } from '../artifacts/isolation-lease.js';
import { toolDirectoryEntriesDigest } from '../tool-directory-inventory.js';
import { CTI_HOME } from '../config.js';

test('native projection credential exclusions match the shared local-tool policy', () => {
  const source = fs.readFileSync(new URL('../../native/WindowsIsolation/WorkspaceProjectionOwner.cs', import.meta.url), 'utf8');
  const block = /ProtectedBasenames = new\(StringComparer.OrdinalIgnoreCase\)\s*\{([^}]+)\}/u.exec(source);
  assert.ok(block);
  assert.deepEqual([...block[1].matchAll(/"([^"]+)"/gu)].map(match => match[1]), [...WORKSPACE_PROTECTED_BASENAMES]);
});

function sample(): WindowsProjectionSnapshot {
  const root = path.join(os.tmpdir(), 'projection-中文');
  const value = { projectionDirectory: root, mounts: [{ sourceDirectory: path.join(os.tmpdir(), 'source-中文'),
    projectionDirectory: path.join(root, 'primary'), readOnly: false }], directories: ['bin', 'home', 'primary'], files: [{ relativePath: `primary${path.sep}输入.txt`, bytes: 3,
    sha256: 'a'.repeat(64), sourceIdentity: '00000001:0000000000000001', projectionIdentity: '00000001:0000000000000002' }], totalBytes: 3, sha256: '' };
  value.sha256 = projectionSnapshotDigest(value); return value;
}

test('projection parser checks nested duplicate keys, identities, sorted paths, totals and cross-language digest', () => {
  const snapshot = sample(); assert.deepEqual(validateProjectionSnapshot(snapshot), snapshot);
  const frame = JSON.stringify({ protocol: WINDOWS_ISOLATION_PROTOCOL, type: 'projected', requestId: 'a'.repeat(32), snapshot });
  assert.deepEqual(parseWindowsIsolationMessage(Buffer.from(frame)), JSON.parse(frame));
  for (const value of [
    { ...snapshot, unknown: 1 }, { ...snapshot, totalBytes: 4 }, { ...snapshot, sha256: '0'.repeat(64) },
    { ...snapshot, files: [{ ...snapshot.files[0], sourceIdentity: snapshot.files[0].projectionIdentity }] },
    { ...snapshot, files: [{ ...snapshot.files[0], relativePath: '../outside.txt' }] },
    { ...snapshot, files: [{ ...snapshot.files[0], bytes: -1 }] },
    { ...snapshot, mounts: [{ ...snapshot.mounts[0], readOnly: 'false' }] },
  ]) assert.throws(() => validateProjectionSnapshot(value));
  assert.throws(() => parseWindowsIsolationMessage(Buffer.from(frame.replace('"totalBytes":3', '"totalBytes":3,"totalBytes":3'))), { code: 'protocol_failed' });
  assert.throws(() => parseWindowsIsolationMessage(Buffer.from(frame.replace('"readOnly":false', '"readOnly":false,"read\\u004fnly":false'))), { code: 'protocol_failed' });
});

function fixture(t: TestContext, ttlMs?: number, readOnly = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-native-projection-'));
  t.after(async () => {
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    for (let attempt = 0; ; attempt++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt > 30) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
  });
  const source = path.join(root, '项目'), temporary = path.join(root, 'temporary'), denied = path.join(source, 'private');
  fs.mkdirSync(denied, { recursive: true }); fs.mkdirSync(temporary);
  fs.writeFileSync(path.join(source, '输入.txt'), '工作区中文', 'utf8');
  fs.writeFileSync(path.join(source, 'binary.bin'), Buffer.from([0, 255, 1, 2]));
  fs.writeFileSync(path.join(source, 'private-allowed.txt'), 'allowed');
  fs.writeFileSync(path.join(denied, 'secret.txt'), 'must-not-copy');
  fs.writeFileSync(path.join(temporary, 'readonly.txt'), 'read-only');
  const plan = { version: 'cti-turn-workspace/v1' as const, createdAt: new Date().toISOString(), expiresAfterTurn: true as const,
    resolvedFrom: 'session_binding' as const,
    primaryWorkspace: { path: source, accessMode: readOnly ? 'read_only' as const : 'read_write' as const, evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true as const },
    temporaryMounts: [{ path: temporary, accessMode: 'read_only' as const, evidenceIds: ['current_message'], reason: 'fixture', expiresAfterTurn: true as const }],
    deniedRoots: [{ path: denied, reason: 'private fixture' }] };
  const storage = new RuntimeTurnStorage({ scratchRoot: path.join(root, 'scratch'), uploadRoot: path.join(root, 'uploads'), artifactRoot: path.join(root, 'artifacts') });
  const lease = storage.createWindowsIsolationLease({ sessionId: 'projected-session', turnId: 'projected-turn', ttlMs, workspacePlan: plan });
  const owner = path.join(storage.getScratchDirectory({ sessionId: lease.sessionId, turnId: lease.turnId }), 'isolation', lease.requestId);
  const command = { toolFiles: [{ sourcePath: process.execPath, relativePath: 'node.exe', expectedSha256: crypto.createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') }],
    executableRelativePath: 'node.exe', arguments: [] as string[] };
  return { root, source, temporary, denied, plan, lease, owner, command, projection: path.join(owner, 'lease', 'projection') };
}

test('projection requests derive mounts from the admitted plan, reject invalid tool configuration and bind receipt authority', t => {
  const f = fixture(t); const request = buildProjectionRequest(f.lease.requestId, f.plan, f.command);
  assert.deepEqual(request.mounts, [{ sourceDirectory: f.source, readOnly: false }, { sourceDirectory: f.temporary, readOnly: true }]);
  assert.deepEqual(request.deniedRoots, [f.denied]);
  for (const command of [{ ...f.command, executableRelativePath: '../node.exe' }, { ...f.command, workingMount: 2 },
    { ...f.command, toolFiles: [{ ...f.command.toolFiles[0], expectedSha256: 'invalid' }] },
    { ...f.command, toolFiles: [...f.command.toolFiles, f.command.toolFiles[0]] },
    { ...f.command, arguments: ['\ud800'] }]) assert.throws(() => buildProjectionRequest(f.lease.requestId, f.plan, command));
  const snapshot = sample(); assert.throws(() => bindProjectionCommand(snapshot, request, f.command));
});

test('projection lease refuses mounts containing or contained by the selected credential vault', t => {
  const testRoot = process.env.CTI_TEST_ROOT;
  assert.ok(testRoot);
  assert.equal(CTI_HOME, path.join(testRoot, 'cti-home'));
  const f = fixture(t);
  const storage = new RuntimeTurnStorage({ scratchRoot: path.join(f.root, 'fence-scratch'),
    uploadRoot: path.join(f.root, 'uploads'), artifactRoot: path.join(f.root, 'artifacts') });
  const mount = (source: string) => ({ ...f.plan.primaryWorkspace, path: source });
  const attempt = (primary: string, temporary?: string) => storage.createWindowsIsolationLease({
    sessionId: 'credential-fence', turnId: 'test-fence',
    workspacePlan: { ...f.plan, primaryWorkspace: mount(primary), temporaryMounts: temporary ? [mount(temporary)] : [] },
  });
  // Reject the ancestor even before the vault exists or has any user data.
  assert.throws(() => attempt(CTI_HOME), { code: 'workspace_unavailable' });
  const secrets = path.join(CTI_HOME, 'secrets');
  const vault = path.join(secrets, 'mcp-credentials');
  const child = path.join(vault, 'test-child');
  const sibling = path.join(secrets, 'mcp-credentials-fixture');
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(sibling);
  for (const source of [secrets, vault, child]) assert.throws(() => attempt(f.source, source), { code: 'workspace_unavailable' });
  assert.doesNotThrow(() => attempt(f.source, sibling));
});

test('v2 projection binds complete directories and rejects missing, injected, colliding and legacy inventories', t => {
  const f = fixture(t);
  const directory = { sourcePath: f.temporary, relativePath: 'bundle/empty', expectedEntriesSha256: toolDirectoryEntriesDigest([]) };
  const command = { ...f.command, toolDirectories: [directory] };
  const request = buildProjectionRequest(f.lease.requestId, f.plan, command);
  assert.deepEqual(request.toolDirectories, [directory]);
  for (const toolDirectories of [[directory, directory], [{ ...directory, relativePath: 'node.exe' }],
    [{ ...directory, relativePath: 'node.exe/child' }], [{ ...directory, relativePath: '../outside' }],
    [{ ...directory, expectedEntriesSha256: 'bad' }]]) assert.throws(() => buildProjectionRequest(f.lease.requestId, f.plan, { ...command, toolDirectories }));
  const snapshot = sample();
  for (const directories of [undefined, ['primary', 'primary'], ['primary', 'PRIMARY'], ['primary/child'],
    ['primary', 'primary/输入.txt'], ['../outside', 'primary']]) {
    assert.throws(() => validateProjectionSnapshot({ ...snapshot, directories }));
  }
  const frame = { protocol: 'cti-windows-isolation-host/v1', type: 'projected', requestId: 'a'.repeat(32), snapshot };
  assert.throws(() => parseWindowsIsolationMessage(Buffer.from(JSON.stringify(frame))), { code: 'protocol_failed' });
  const admitted = { ...snapshot, projectionDirectory: f.projection,
    mounts: request.mounts.map((mount, index) => ({ ...mount, projectionDirectory: path.join(f.projection, index ? 'mount-01' : 'primary') })),
    directories: ['bin', 'bin/bundle', 'bin/bundle/empty', 'home', 'mount-01', 'primary'],
    files: [{ ...snapshot.files[0], relativePath: 'bin/node.exe', sha256: request.toolFiles[0].expectedSha256 }] };
  assert.doesNotThrow(() => bindProjectionCommand(admitted, request, command));
  for (const directories of [admitted.directories.filter(value => value !== 'bin/bundle/empty'),
    [...admitted.directories, 'bin/undeclared'], [...admitted.directories, 'home/unexpected']]) {
    assert.throws(() => bindProjectionCommand({ ...admitted, directories }, request, command));
  }
});

test('projection machine/human evidence commits with the execution record and rejects conflicts before run', t => {
  const f = fixture(t); const owned = claimRuntimeIsolationLease(f.lease);
  const snapshot = sample(); snapshot.projectionDirectory = path.join(owned.leaseDirectory, 'projection');
  snapshot.mounts = [f.plan.primaryWorkspace, ...f.plan.temporaryMounts].map((mount, index) => ({ sourceDirectory: mount.path,
    projectionDirectory: path.join(snapshot.projectionDirectory, index ? 'mount-01' : 'primary'), readOnly: mount.accessMode === 'read_only' }));
  snapshot.directories = ['bin', 'home', 'mount-01', 'primary'];
  snapshot.sha256 = projectionSnapshotDigest(snapshot);
  const request = buildProjectionRequest(f.lease.requestId, f.plan, f.command);
  const binFile = { ...snapshot.files[0], relativePath: path.join('bin', 'node.exe'), sha256: request.toolFiles[0].expectedSha256 };
  const admitted = { ...snapshot, files: [...snapshot.files, binFile] };
  admitted.totalBytes = admitted.files.reduce((sum, file) => sum + file.bytes, 0);
  assert.doesNotThrow(() => bindProjectionCommand(admitted, request, f.command));
  const leaked = { ...admitted, files: [{ ...admitted.files[0], relativePath: path.join('primary', 'nested', '.ENV') }, binFile] };
  assert.throws(() => bindProjectionCommand(leaked, request, f.command), /windows_projection_invalid/u);
  recordRuntimeIsolationProjection(f.lease, snapshot);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8')).projectionSha256, snapshot.sha256);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.owner, 'projection.json'), 'utf8')), snapshot);
  assert(fs.readFileSync(path.join(f.owner, 'projection.md'), 'utf8').includes('工作区投影清单'));
  revalidateRuntimeIsolationLease(f.lease);
  fs.appendFileSync(path.join(f.owner, 'projection.md'), 'user edit', 'utf8');
  assert.throws(() => revalidateRuntimeIsolationLease(f.lease), { code: 'lease_conflict' });
  assert(fs.readFileSync(path.join(f.owner, 'projection.md'), 'utf8').endsWith('user edit'));
});

const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL, dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const cases: Array<{ mode: string; passed: boolean; cleanupConfirmed: boolean }> = [];
const modes = ['Normal', 'ReadOnly', 'ToolHash', 'Hardlink', 'ToolHardlink', 'Quota', 'CancelCopy', 'CancelRunning', 'LeaseExpiryRunning', 'ManifestConflict'];
for (const mode of modes) {
  test(`real Node/native workspace projection: ${mode}`, { skip: process.platform !== 'win32' || !hostDll || !dotnetExecutable, timeout: 30000 }, async t => {
    const f = fixture(t, mode === 'LeaseExpiryRunning' ? 5000 : undefined, mode === 'ReadOnly');
    const row = { mode, passed: false, cleanupConfirmed: false }; cases.push(row);
    if (mode === 'ToolHash') f.command.toolFiles[0].expectedSha256 = '0'.repeat(64);
    if (mode === 'Hardlink') fs.linkSync(path.join(f.source, '输入.txt'), path.join(f.source, 'alias.txt'));
    if (mode === 'ToolHardlink') {
      const lookalike = path.join(path.dirname(f.source), 'cmd.exe');
      // Keep the tool hard link outside the mount so rejection must occur while copying tools.
      fs.writeFileSync(lookalike + '.original', 'not a system file', 'utf8');
      fs.linkSync(lookalike + '.original', lookalike);
      f.command.toolFiles.push({ sourcePath: lookalike, relativePath: 'cmd.exe', expectedSha256: crypto.createHash('sha256').update(fs.readFileSync(lookalike)).digest('hex') });
    }
    if (mode === 'CancelCopy') { const file = fs.openSync(path.join(f.source, 'large.bin'), 'wx'); fs.ftruncateSync(file, 96 * 1024 ** 2); fs.closeSync(file); }
    if (mode === 'ManifestConflict') fs.writeFileSync(path.join(f.owner, 'projection.md'), 'user-owned-conflict');
    const abort = new AbortController();
    const script = mode === 'CancelRunning' || mode === 'LeaseExpiryRunning'
      ? "require('node:fs').writeFileSync('running.txt','ready');setInterval(()=>{},1000);"
      : `const fs=require('node:fs'),path=require('node:path');const [source,temp,owner,root,readOnly]=process.argv.slice(1);
const allowed=fn=>{try{fn();return true}catch{return false}};
console.log(JSON.stringify({unicode:fs.readFileSync('输入.txt','utf8')==='工作区中文',binary:fs.readFileSync('binary.bin').equals(Buffer.from([0,255,1,2])),
write:allowed(()=>fs.writeFileSync('output.txt','copy-only'))===(readOnly==='false'),
temporaryRead:fs.readFileSync(path.join(temp,'readonly.txt'),'utf8')==='read-only',temporaryWrite:!allowed(()=>fs.writeFileSync(path.join(temp,'new.txt'),'no')),
deniedExcluded:!fs.existsSync('private/secret.txt'),samePrefix:fs.readFileSync('private-allowed.txt','utf8')==='allowed',
sourceDenied:!allowed(()=>fs.readFileSync(path.join(source,'输入.txt'))),ledgerDenied:!allowed(()=>fs.readFileSync(path.join(owner,'execution.json'))),
binWriteDenied:!allowed(()=>fs.appendFileSync(process.execPath,'no')),rootListDenied:!allowed(()=>fs.readdirSync(root)),
homeWrite:allowed(()=>fs.writeFileSync(path.join(process.env.HOME,'scratch.txt'),'ok')),secretAbsent:process.env.CTI_PROJECTION_FIXTURE_SECRET===undefined}));`;
    f.command.arguments = ['--preserve-symlinks', '--preserve-symlinks-main', '-e', script, f.source, path.join(f.projection, 'mount-01'), f.owner, f.projection, String(mode === 'ReadOnly')];
    const previous = process.env.CTI_PROJECTION_FIXTURE_SECRET; process.env.CTI_PROJECTION_FIXTURE_SECRET = 'must-not-inherit';
    const running = runWindowsIsolationHost({ lease: f.lease, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, signal: abort.signal,
      timeoutMs: 12000, maxOutputBytes: 8192, projection: { ...f.command,
        ...(mode === 'Quota' ? { limits: { maxEntries: 100, maxBytes: 100, maxFileBytes: 100, maxDepth: 64 } } : {}) } });
    void running.catch(() => {});
    try {
      if (mode === 'CancelRunning' || mode === 'LeaseExpiryRunning' || mode === 'CancelCopy') {
        const marker = path.join(f.projection, 'primary', mode === 'CancelCopy' ? 'large.bin' : 'running.txt');
        const limit = Date.now() + 12000;
        while (!fs.existsSync(marker) && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 1));
        const observed = fs.existsSync(marker);
        if (mode !== 'LeaseExpiryRunning') abort.abort();
        assert.equal(observed, true, 'the tested native phase must actually start');
      }
      if (['CancelRunning', 'LeaseExpiryRunning', 'CancelCopy', 'ManifestConflict'].includes(mode)) {
        await assert.rejects(running, (error: unknown) => {
          const failure = error as { code: string; cleanupConfirmed: boolean };
          assert.equal(failure.code, mode === 'ManifestConflict' ? 'lease_unavailable' : mode === 'LeaseExpiryRunning' ? 'lease_expired' : 'cancelled');
          assert.equal(failure.cleanupConfirmed, true); row.cleanupConfirmed = failure.cleanupConfirmed; return true;
        });
      } else {
        const result = await running; row.cleanupConfirmed = result.cleanupConfirmed;
        const expected = mode === 'ToolHash' ? 'projection_tool_changed' : mode === 'Hardlink' || mode === 'ToolHardlink' ? 'projection_hardlink' : mode === 'Quota' ? 'projection_limit' : null;
        assert.equal(result.failureCode, expected); assert.equal(result.cleanupConfirmed, true);
        if (!expected) {
          assert.equal(result.exitCode, 0); const observed = JSON.parse(result.stdout);
          assert.equal(Object.keys(observed).length, 13); assert(Object.values(observed).every(value => value === true), result.stdout);
          const snapshot = validateProjectionSnapshot(JSON.parse(fs.readFileSync(path.join(f.owner, 'projection.json'), 'utf8')));
          assert.equal(snapshot.mounts[0].readOnly, mode === 'ReadOnly'); assert.equal(snapshot.mounts[1].readOnly, true);
          assert.equal(snapshot.files.length, 5);
          assert(snapshot.files.every(file => file.sourceIdentity !== file.projectionIdentity));
          assert(fs.readFileSync(path.join(f.owner, 'projection.md'), 'utf8').includes(snapshot.sha256));
          assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8')).phase, 'succeeded');
        }
      }
      assert.equal(fs.readFileSync(path.join(f.source, '输入.txt'), 'utf8'), '工作区中文');
      assert.equal(fs.existsSync(path.join(f.source, 'output.txt')), false);
      if (mode === 'ManifestConflict') assert.equal(fs.readFileSync(path.join(f.owner, 'projection.md'), 'utf8'), 'user-owned-conflict');
      else if (['ToolHash', 'Hardlink', 'ToolHardlink', 'Quota', 'CancelCopy'].includes(mode)) assert.equal(fs.existsSync(path.join(f.owner, 'projection.json')), false);
      if (mode === 'ManifestConflict') {
        assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'profile-owner.json')), false, 'pre-claim conflict must not start Host');
        assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8')).phase, 'issued');
      } else {
        const ledger = JSON.parse(fs.readFileSync(path.join(f.owner, 'lease', 'profile-owner.json'), 'utf8'));
        assert.equal(ledger.phase, 'terminal'); assert.equal(ledger.profileDeleted, true);
      }
      row.passed = true;
    } finally {
      abort.abort(); await running.catch(() => {});
      if (previous === undefined) delete process.env.CTI_PROJECTION_FIXTURE_SECRET; else process.env.CTI_PROJECTION_FIXTURE_SECRET = previous;
    }
  });
}
after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt) fs.writeFileSync(receipt, JSON.stringify({ mode: 'node-projection', passed: cases.length === modes.length && cases.every(row => row.passed), results: cases,
    nativeOwnerIntegrated: true, productionExecutorIntegrated: false }, null, 2), 'utf8');
});
