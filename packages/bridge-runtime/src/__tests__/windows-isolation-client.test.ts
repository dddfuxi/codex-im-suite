import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { WINDOWS_ISOLATION_PROTOCOL, type WindowsIsolationReady, type WindowsIsolationResult } from '@codex-im-suite/contracts/windows-isolation';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { parseWindowsIsolationMessage, runWindowsIsolationHost } from '../windows-isolation-client.js';
import { runRuntimeProcess } from '../runtime-process.js';

const id = 'a'.repeat(32);
const ready: WindowsIsolationReady = { protocol: WINDOWS_ISOLATION_PROTOCOL, type: 'ready', requestId: id,
  packageSid: 'S-1-15-2-1-2-3-4-5-6-7', projectionDirectory: path.join(os.tmpdir(), 'projection'), maxActiveProcesses: 32, maxCommittedBytes: 1024 ** 3 };
const result: WindowsIsolationResult = { protocol: WINDOWS_ISOLATION_PROTOCOL, type: 'result', requestId: id, exitCode: 0,
  stdout: '中文', stderr: '', failureCode: null, nativeErrorCode: null, cleanupConfirmed: true, profileCreated: true, profileDeleted: true };

test('Host response parser rejects malformed UTF-8, duplicate/unknown fields, invalid SID and dishonest success', () => {
  assert.deepEqual(parseWindowsIsolationMessage(Buffer.from(JSON.stringify(ready))), ready);
  assert.deepEqual(parseWindowsIsolationMessage(Buffer.from(JSON.stringify(result))), result);
  const invalid = [Buffer.from([0xc3, 0x28]), Buffer.from('{"type":"result","type":"result"}'),
    ...[{ ...result, unknown: true }, { ...result, cleanupConfirmed: false }, { ...result, profileCreated: false },
      { ...result, failureCode: 'timeout' }, { ...result, stdout: '\ud800' }, { ...result, nativeErrorCode: 0.5 },
      { ...ready, packageSid: 'S-1-15-2-9999999999999-2-3-4-5-6-7' }].map(value => Buffer.from(JSON.stringify(value)))];
  for (const bytes of invalid) assert.throws(() => parseWindowsIsolationMessage(bytes), { code: 'protocol_failed', message: 'windows_isolation_client_protocol_failed' });
  assert.throws(() => parseWindowsIsolationMessage(Buffer.from(JSON.stringify(result).replace('"type":"result"', '"type":"result","type":"result"'))), { code: 'protocol_failed' });
});

function fixture(t: TestContext, ttlMs?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-native-client-'));
  t.after(async () => {
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    for (let attempt = 0; ; attempt++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt > 30) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
  });
  const workspace = path.join(root, 'project'); fs.mkdirSync(workspace);
  const storage = new RuntimeTurnStorage({ scratchRoot: path.join(root, 'scratch'), uploadRoot: path.join(root, 'uploads'), artifactRoot: path.join(root, 'artifacts') });
  const lease = storage.createWindowsIsolationLease({ sessionId: 'client-session', turnId: 'client-turn', ttlMs, workspacePlan: {
    version: 'cti-turn-workspace/v1', createdAt: new Date().toISOString(), expiresAfterTurn: true, resolvedFrom: 'session_binding', temporaryMounts: [], deniedRoots: [],
    primaryWorkspace: { path: workspace, accessMode: 'read_only', evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true },
  } });
  const owner = path.join(storage.getScratchDirectory({ sessionId: lease.sessionId, turnId: lease.turnId }), 'isolation', lease.requestId);
  return { root, workspace, lease, owner };
}

test('client pre-cancellation never consumes the lease or spawns an executor', async t => {
  const f = fixture(t), abort = new AbortController(); abort.abort();
  await assert.rejects(runWindowsIsolationHost({ lease: f.lease, dotnetExecutable: 'not-a-program', hostDll: 'must-not-load',
    signal: abort.signal, timeoutMs: 1000, prepareProjection: async () => { throw new Error('must-not-prepare'); } }), { code: 'cancelled', cleanupConfirmed: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8')).phase, 'issued');
});

// This peer tests the transport only. Real AppContainer proof is below and in
// scripts/test-windows-isolation.ps1; a simulated peer is never isolation proof.
const fakePeer = `
const fs=require('node:fs'),path=require('node:path'),rl=require('node:readline').createInterface({input:process.stdin});
const mode=fs.readFileSync(path.join(__dirname,'mode.txt'),'utf8');let open;
const protocol='cti-windows-isolation-host/v2';
function emit(value){process.stdout.write(JSON.stringify(value)+'\\n');}
function ledger(phase){fs.writeFileSync(path.join(open.leaseDirectory,'profile-owner.json'),JSON.stringify({protocol,requestId:open.requestId,profileName:'CodexImSuite.Execution.'+open.requestId,ownerPid:process.pid,ownerStartedAt:new Date().toISOString(),phase,profileCreated:true,profileDeleted:phase==='terminal'}));}
rl.on('line',line=>{const message=JSON.parse(line);if(message.type==='open'){
open=message;const projectionDirectory=path.join(open.leaseDirectory,'projection');fs.mkdirSync(projectionDirectory);ledger('prepared');
const ready={protocol,type:'ready',requestId:open.requestId,packageSid:'S-1-15-2-1-2-3-4-5-6-7',projectionDirectory,maxActiveProcesses:open.maxActiveProcesses,maxCommittedBytes:open.maxCommittedBytes};
if(mode==='InvalidUtf8'){process.stdout.write(Buffer.from([0xc3,0x28,10]));return;}
if(mode==='WrongProjection')ready.projectionDirectory=__dirname;
if(mode==='Flood'){process.stdout.write('x'.repeat(30000));return;}
emit(ready);if(mode==='ReadyTwice')emit(ready);
}else if(message.type==='run'){
fs.writeFileSync(path.join(__dirname,'run-count.txt'),'run');
ledger('terminal');const failureCode=mode==='NativeFailure'?'timeout':null;
emit({protocol,type:'result',requestId:open.requestId,exitCode:failureCode?null:0,stdout:failureCode?'':String(process.env.CTI_CLIENT_FIXTURE_SECRET),stderr:'',failureCode,cleanupConfirmed:true,nativeErrorCode:null,profileCreated:true,profileDeleted:true});
if(mode==='TrailingOutput')process.stdout.write('garbage');process.exit(mode==='BadExit'?7:failureCode?1:0);
}});rl.on('close',()=>process.exit(0));
`;

for (const mode of ['InvalidUtf8', 'WrongProjection', 'Flood', 'ReadyTwice', 'BadExit', 'TrailingOutput', 'NativeFailure', 'Normal']) {
  test(`private Node client transport: ${mode}`, { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
    const f = fixture(t), peer = path.join(f.root, 'peer.cjs'); fs.writeFileSync(peer, fakePeer, 'utf8'); fs.writeFileSync(path.join(f.root, 'mode.txt'), mode);
    let calls = 0;
    const previous = process.env.CTI_CLIENT_FIXTURE_SECRET; process.env.CTI_CLIENT_FIXTURE_SECRET = 'must-not-inherit-or-disclose';
    const run = runWindowsIsolationHost({ lease: f.lease, dotnetExecutable: process.execPath, hostDll: peer, timeoutMs: 2000, maxOutputBytes: 1024,
      prepareProjection: async (input) => {
        calls++; const bin = path.join(input.projectionDirectory, 'bin'), work = path.join(input.projectionDirectory, 'work');
        if (mode === 'ReadyTwice') await new Promise(resolve => setTimeout(resolve, 100));
        fs.mkdirSync(bin); fs.mkdirSync(work); const executable = path.join(bin, 'placeholder.exe'); fs.writeFileSync(executable, 'transport-fixture-only');
        return { executable, arguments: [], workingDirectory: work, environment: {} };
      } });
    try {
      if (mode === 'Normal' || mode === 'NativeFailure') {
        const received = await run;
        assert.equal(received.failureCode, mode === 'NativeFailure' ? 'timeout' : null);
        assert.equal(received.stdout, mode === 'NativeFailure' ? '' : 'undefined');
        assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8')).phase, mode === 'Normal' ? 'succeeded' : 'failed');
      } else {
        await assert.rejects(run, (error: unknown) => {
          const failure = error as { code: string; message: string; cleanupConfirmed: boolean };
          assert.equal(failure.code, mode === 'Flood' ? 'host_output_limit' : 'protocol_failed');
          assert.equal(failure.cleanupConfirmed, false); assert(!failure.message.includes(f.root)); assert(!failure.message.includes('must-not-inherit'));
          return true;
        });
        assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8')).phase, 'cleanup_required');
        if (['InvalidUtf8', 'WrongProjection', 'Flood'].includes(mode)) assert.equal(calls, 0);
        if (mode === 'ReadyTwice') { assert(calls <= 1); assert.equal(fs.existsSync(path.join(f.root, 'run-count.txt')), false); }
      }
      assert.deepEqual(fs.readdirSync(f.workspace), []);
    } finally {
      if (previous === undefined) delete process.env.CTI_CLIENT_FIXTURE_SECRET; else process.env.CTI_CLIENT_FIXTURE_SECRET = previous;
    }
  });
}

const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL;
const dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const realCases: Array<{ mode: string; passed: boolean; cleanupConfirmed?: boolean }> = [];
for (const mode of ['Normal', 'CancelRunning', 'CancelPreparation', 'PreparationFailure', 'LeaseConflict', 'CancelUnsettledPreparation', 'LeaseExpiryRunning']) {
  test(`real Native Host through Node client: ${mode}`, { skip: process.platform !== 'win32' || !hostDll || !dotnetExecutable, timeout: 25000 }, async t => {
    const f = fixture(t, mode === 'LeaseExpiryRunning' ? 5000 : undefined), abort = new AbortController();
    let marker = '', observedRunning = false, prepared = false, ownerFinished = false, nativeResult: WindowsIsolationResult | undefined;
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve; });
    t.after(() => releaseOwner());
    const record = { mode, passed: false, cleanupConfirmed: false }; realCases.push(record);
    const running = runWindowsIsolationHost({ lease: f.lease, dotnetExecutable: dotnetExecutable!, hostDll: hostDll!, signal: abort.signal, timeoutMs: 10000,
      prepareProjection: async input => {
        prepared = true;
        if (mode === 'CancelUnsettledPreparation') {
          abort.abort(); await ownerGate; ownerFinished = true;
          throw new Error('late-owner-must-not-run');
        }
        if (mode === 'LeaseConflict') {
          fs.appendFileSync(path.join(f.owner, 'execution.json'), '\n', 'utf8'); ownerFinished = true;
          return { executable: process.execPath, arguments: [], workingDirectory: f.workspace, environment: {} };
        }
        if (mode === 'PreparationFailure') { ownerFinished = true; throw new Error(`private-owner-path:${f.root}`); }
        if (mode === 'CancelPreparation') {
          abort.abort(); await new Promise(resolve => setTimeout(resolve, 100)); ownerFinished = true;
          throw new Error('cancelled-owner-must-not-run');
        }
        const bin = path.join(input.projectionDirectory, 'bin'), work = path.join(input.projectionDirectory, 'work');
        fs.mkdirSync(bin); fs.mkdirSync(work);
        const executable = path.join(bin, 'node.exe'); fs.copyFileSync(process.execPath, executable, fs.constants.COPYFILE_EXCL);
        const acl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
        for (const [target, rights] of [[bin, 'RX'], [work, 'M']] as const) {
          // Native ACL diagnostics use the host code page; only the exit code is
          // consumed here. Keep byte limits and validate the real isolated run.
          const granted = await runRuntimeProcess({ executable: acl, args: [target, '/grant', `*${input.packageSid}:(OI)(CI)${rights}`, '/Q'], cwd: f.root,
            timeoutMs: 3000, signal: input.signal, maxOutputBytes: 4096, discardOutput: true });
          assert.equal(granted.exitCode, 0);
        }
        marker = path.join(work, 'running.txt');
        const script = mode === 'CancelRunning' || mode === 'LeaseExpiryRunning' ? "require('node:fs').writeFileSync('running.txt','ready');setInterval(()=>{},1000);"
          : "const fs=require('node:fs');console.log(JSON.stringify({stdinClosed:fs.readFileSync(0).length===0,unicode:process.env.CTI_CLIENT_UNICODE,args:process.argv.slice(1),secret:process.env.CTI_CLIENT_FIXTURE_SECRET}));";
        const environment = { SystemRoot: process.env.SystemRoot || 'C:\\Windows', HOME: work, USERPROFILE: work, APPDATA: work, LOCALAPPDATA: work, TEMP: work, TMP: work, CTI_CLIENT_UNICODE: '中文' };
        ownerFinished = true;
        return { executable, arguments: ['-e', script, '', 'space value', '中文'], workingDirectory: work, environment };
      } });
    void running.catch(() => {});
    if (mode === 'CancelRunning' || mode === 'LeaseExpiryRunning') {
      const limit = Date.now() + 12000;
      while ((!marker || !fs.existsSync(marker)) && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 10));
      observedRunning = !!marker && fs.existsSync(marker);
      if (mode === 'CancelRunning') abort.abort();
      assert.equal(observedRunning, true);
    }
    if (mode === 'Normal') {
      nativeResult = await running; assert.equal(nativeResult.exitCode, 0); assert.equal(nativeResult.failureCode, null);
      assert.deepEqual(JSON.parse(nativeResult.stdout), { stdinClosed: true, unicode: '中文', args: ['', 'space value', '中文'] });
      record.cleanupConfirmed = nativeResult.cleanupConfirmed;
    } else {
      await assert.rejects(running, (error: unknown) => {
        const failure = error as { code: string; cleanupConfirmed: boolean; message: string };
        assert.equal(failure.code, mode === 'PreparationFailure' ? 'preparation_failed' : mode === 'LeaseConflict' ? 'lease_write_failed' : mode === 'LeaseExpiryRunning' ? 'lease_expired' : 'cancelled');
        assert.equal(failure.cleanupConfirmed, mode !== 'CancelUnsettledPreparation');
        assert(!failure.message.includes(f.root)); record.cleanupConfirmed = failure.cleanupConfirmed; return true;
      });
    }
    assert.equal(prepared, true);
    if (mode === 'CancelUnsettledPreparation') {
      assert.equal(ownerFinished, false, 'an outstanding owner prevents cleanup confirmation even after native cleanup');
      assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8')).phase, 'cleanup_required');
      releaseOwner(); await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(ownerFinished, true, 'the owner callback must settle before cleanup is confirmed');
    if (mode === 'LeaseConflict') {
      const machine = fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8');
      assert(machine.endsWith('\n\n'), 'conflicting bytes must be preserved');
      assert.equal(JSON.parse(machine).phase, 'claimed');
    }
    if (mode === 'LeaseExpiryRunning') {
      const leaseState = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
      assert.equal(leaseState.phase, 'failed'); assert.equal(leaseState.failureCode, 'lease_expired');
    }
    const ledger = JSON.parse(fs.readFileSync(path.join(f.owner, 'lease', 'profile-owner.json'), 'utf8'));
    assert.equal(ledger.phase, 'terminal'); assert.equal(ledger.profileDeleted, true);
    assert.deepEqual(fs.readdirSync(f.workspace), []); record.passed = true;
  });
}
after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt) fs.writeFileSync(receipt, JSON.stringify({ mode: 'node-client', passed: realCases.length === 7 && realCases.every(item => item.passed),
    results: realCases, productionExecutorIntegrated: false }, null, 2), 'utf8');
});
