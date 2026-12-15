import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { after, test, type TestContext } from 'node:test';
import { WINDOWS_ISOLATION_PROTOCOL, type WindowsProjectionToolDirectory } from '@codex-im-suite/contracts/windows-isolation';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { runWindowsIsolationHost } from '../windows-isolation-client.js';
import { validateProjectionSnapshot, type WindowsProjectedCommand } from '../windows-isolation-projection.js';
import { inventoryToolDirectory } from '../tool-directory-inventory.js';

const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL, dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const native = { skip: process.platform !== 'win32' || !hostDll || !dotnetExecutable, timeout: 60000 };
const results: Array<{ mode: string; passed: boolean; cleanupConfirmed: boolean }> = [];
async function fixture(t: TestContext, many = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-tool-directories-'));
  t.after(() => { assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }); });
  const source = path.join(root, 'source'), tools = path.join(root, 'tools'), empty = path.join(tools, '空目录');
  fs.mkdirSync(source); fs.mkdirSync(empty, { recursive: true });
  fs.writeFileSync(path.join(tools, '配置.json'), 'configuration', 'utf8');
  if (many) for (let index = 0; index < 1200; index++) fs.mkdirSync(path.join(tools, `directory-${String(index).padStart(5, '0')}`));
  const toolDirectories: WindowsProjectionToolDirectory[] = [];
  for (const directory of [tools, ...fs.readdirSync(tools).filter(name => fs.statSync(path.join(tools, name)).isDirectory()).map(name => path.join(tools, name))]) {
    const inventory = await inventoryToolDirectory(directory);
    toolDirectories.push({ sourcePath: directory, relativePath: ['bundle', path.relative(tools, directory)].filter(Boolean).join('/'), expectedEntriesSha256: inventory.expectedEntriesSha256 });
  }
  const plan = { version: 'cti-turn-workspace/v1' as const, createdAt: new Date().toISOString(), expiresAfterTurn: true as const, resolvedFrom: 'session_binding' as const,
    primaryWorkspace: { path: source, accessMode: 'read_only' as const, evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true as const }, temporaryMounts: [], deniedRoots: [] };
  const storage = new RuntimeTurnStorage({ scratchRoot: path.join(root, 'scratch'), uploadRoot: path.join(root, 'uploads'), artifactRoot: path.join(root, 'artifacts') });
  const lease = storage.createWindowsIsolationLease({ sessionId: 'directories', turnId: path.basename(root), workspacePlan: plan });
  const owner = path.join(storage.getScratchDirectory({ sessionId: lease.sessionId, turnId: lease.turnId }), 'isolation', lease.requestId);
  const command: WindowsProjectedCommand = { toolFiles: [
    { sourcePath: process.execPath, relativePath: 'node.exe', expectedSha256: crypto.createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') },
    { sourcePath: path.join(tools, '配置.json'), relativePath: 'bundle/配置.json', expectedSha256: crypto.createHash('sha256').update('configuration').digest('hex') },
  ], toolDirectories, executableRelativePath: 'node.exe', arguments: [] };
  return { root, source, tools, empty, owner, lease, command, projection: path.join(owner, 'lease', 'projection') };
}

for (const mode of ['EmptyReadOnly', 'ChangedInventory', 'RedirectedDirectory', 'DirectoryQuota', 'CancelDirectoryCopy'] as const) {
  test(`real native tool directory projection: ${mode}`, native, async t => {
    const row = { mode, passed: false, cleanupConfirmed: false }; results.push(row);
    const f = await fixture(t, mode === 'CancelDirectoryCopy'), abort = new AbortController();
    if (mode === 'ChangedInventory') fs.writeFileSync(path.join(f.empty, 'late.txt'), 'changed');
    if (mode === 'RedirectedDirectory') { fs.rmdirSync(f.empty); fs.symlinkSync(f.source, f.empty, 'junction'); }
    f.command.arguments = ['-e', `const fs=require('node:fs'),path=require('node:path');const directory=path.join(path.dirname(process.execPath),'bundle','空目录');
const denied=fn=>{try{fn();return false}catch{return true}};console.log(JSON.stringify({empty:fs.statSync(directory).isDirectory()&&fs.readdirSync(directory).length===0,
readOnly:denied(()=>fs.writeFileSync(path.join(directory,'new.txt'),'no')),sourceDenied:denied(()=>fs.readdirSync(process.argv[1])),
workspaceReadOnly:denied(()=>fs.writeFileSync('new.txt','no')),config:fs.readFileSync(path.join(directory,'..','配置.json'),'utf8')==='configuration'}));`, f.tools];
    const running = runWindowsIsolationHost({ lease: f.lease, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, signal: abort.signal, timeoutMs: 12000,
      maxOutputBytes: 4096, projection: { ...f.command, ...(mode === 'DirectoryQuota' ? { limits: { maxEntries: 5, maxBytes: 512 * 1024 ** 2, maxFileBytes: 128 * 1024 ** 2, maxDepth: 64 } } : {}) } });
    void running.catch(() => {});
    try {
      if (mode === 'CancelDirectoryCopy') {
        const marker = path.join(f.projection, 'bin', 'bundle', 'directory-00005'), deadline = Date.now() + 15000;
        while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 1));
        assert(fs.existsSync(marker), 'native directory preparation must actually start'); abort.abort();
        await assert.rejects(running, { code: 'cancelled', cleanupConfirmed: true });
        assert.equal(fs.existsSync(path.join(f.owner, 'projection.json')), false);
      } else {
        const value = await running;
        assert.equal(value.cleanupConfirmed, true);
        assert.equal(value.failureCode, mode === 'ChangedInventory' ? 'projection_tool_directory_changed' : mode === 'RedirectedDirectory' ? 'projection_redirected' : mode === 'DirectoryQuota' ? 'projection_limit' : null);
        if (mode === 'EmptyReadOnly') {
          assert.equal(value.exitCode, 0); const observed = JSON.parse(value.stdout);
          assert.equal(Object.keys(observed).length, 5); assert(Object.values(observed).every(item => item === true), value.stdout);
          const snapshot = validateProjectionSnapshot(JSON.parse(fs.readFileSync(path.join(f.owner, 'projection.json'), 'utf8')));
          assert(snapshot.directories.includes(path.join('bin', 'bundle', '空目录')));
          assert(fs.readFileSync(path.join(f.owner, 'projection.md'), 'utf8').includes('空目录'));
          const tampered = { ...snapshot, directories: snapshot.directories.filter(name => !name.endsWith('空目录')) };
          assert.throws(() => validateProjectionSnapshot(tampered));
        } else assert.equal(fs.existsSync(path.join(f.owner, 'projection.json')), false);
      }
      const ledger = JSON.parse(fs.readFileSync(path.join(f.owner, 'lease', 'profile-owner.json'), 'utf8'));
      assert.equal(ledger.phase, 'terminal'); assert.equal(ledger.profileDeleted, true);
      assert.equal(fs.existsSync(path.join(f.source, 'new.txt')), false);
      row.passed = true; row.cleanupConfirmed = true;
    } finally { abort.abort(); await running.catch(() => {}); }
  });
}

test('v2 native owner rejects an old protocol before creating any profile', native, async t => {
  const row = { mode: 'LegacyProtocol', passed: false, cleanupConfirmed: false }; results.push(row);
  const f = await fixture(t);
  const child = spawn(dotnetExecutable!, [hostDll!], { windowsHide: true, stdio: 'pipe' });
  const terminal = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let stdout = '', stderr = ''; child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
  const timer = setTimeout(() => child.kill(), 10000);
  try {
    child.stdin.end(JSON.stringify({ protocol: 'cti-windows-isolation-host/v1', type: 'open', requestId: f.lease.requestId,
      leaseDirectory: f.root, maxActiveProcesses: 2, maxCommittedBytes: 128 * 1024 ** 2 }) + '\n');
    const result = await terminal, value = JSON.parse(result.stdout.trim());
    assert.equal(value.protocol, WINDOWS_ISOLATION_PROTOCOL); assert.equal(value.failureCode, 'invalid_request');
    assert.equal(value.profileCreated, false); assert.equal(value.cleanupConfirmed, true); assert.equal(result.stderr, '');
    assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'profile-owner.json')), false);
    row.passed = true; row.cleanupConfirmed = true;
  } finally { clearTimeout(timer); if (child.exitCode === null) child.kill(); await terminal; }
});

after(() => {
  if (process.env.CTI_WINDOWS_ISOLATION_RECEIPT) fs.writeFileSync(process.env.CTI_WINDOWS_ISOLATION_RECEIPT, JSON.stringify({
    protocol: 'cti-tool-directory-proof/v1', isolationProtocol: WINDOWS_ISOLATION_PROTOCOL,
    passed: results.length === 6 && results.every(row => row.passed && row.cleanupConfirmed), results,
  }, null, 2), 'utf8');
});
