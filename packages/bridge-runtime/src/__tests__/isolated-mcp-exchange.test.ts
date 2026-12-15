import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { exchangeIsolatedMcp } from '../isolated-mcp-exchange.js';
import { withWindowsIsolationTurn, type WindowsIsolationTurn } from '../windows-isolation-turn.js';
import { McpStdioTransportError } from '../mcp-stdio-transport.js';
import { WindowsIsolationClientError } from '../windows-isolation-client.js';

const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL, dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const native = { skip: process.platform !== 'win32' || !hostDll || !dotnetExecutable, timeout: 35000 };
const cases: Array<{ mode: string; passed: boolean; cleanupConfirmed: boolean }> = [];
const worker = path.resolve('packages/bridge-runtime/dist/isolated-mcp-worker.cjs');
const tool = (sourcePath: string, relativePath: string) => ({ sourcePath, relativePath,
  expectedSha256: crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex') });

test('isolated MCP refuses missing packaged dependencies before dispatch', async () => {
  let dispatched = false;
  const turn = { snapshot: { mounts: [{ projectionDirectory: os.tmpdir() }], files: [] }, run: async () => { dispatched = true; } } as unknown as WindowsIsolationTurn;
  await assert.rejects(exchangeIsolatedMcp(turn, { executableRelativePath: 'node.exe', arguments: [], method: 'tools/list', params: {}, timeoutMs: 1000 }), /dependency_missing/);
  assert.equal(dispatched, false);
});

test('isolated MCP refuses invalid paths and loader environment before dispatch', async () => {
  let dispatched = false;
  const turn = { snapshot: { mounts: [{ projectionDirectory: os.tmpdir() }], files: ['node.exe', 'isolated-mcp-worker.cjs'].map(name => ({ relativePath: `bin/${name}` })) },
    run: async () => { dispatched = true; } } as unknown as WindowsIsolationTurn;
  const input = { executableRelativePath: 'node.exe', arguments: [], method: 'tools/list' as const, params: {}, timeoutMs: 1000 };
  for (const patch of [{ workingRelativeDirectory: '../escape' }, { executableRelativePath: 'C:\\host.exe' }, { timeoutMs: 0 }, { arguments: ['\0'] }])
    await assert.rejects(exchangeIsolatedMcp(turn, { ...input, ...patch }), /invalid_options/);
  await assert.rejects(exchangeIsolatedMcp(turn, { ...input, environment: { NODE_OPTIONS: '--require=host.cjs' } }), /environment_invalid/);
  assert.equal(dispatched, false);
});

function fixture(t: TestContext) {
  assert.equal(fs.existsSync(worker), true, 'build-isolated-mcp.mjs must run before acceptance');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-isolated-mcp-'));
  t.after(() => {
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const source = path.join(root, 'source'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'input.txt'), '原项目', 'utf8');
  const secret = path.join(root, 'host-only.txt'); fs.writeFileSync(secret, 'host-only', 'utf8');
  const plan = { version: 'cti-turn-workspace/v1' as const, createdAt: new Date().toISOString(), expiresAfterTurn: true as const,
    resolvedFrom: 'session_binding' as const, primaryWorkspace: { path: source, accessMode: 'read_write' as const,
      evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true as const }, temporaryMounts: [], deniedRoots: [] };
  const storage = new RuntimeTurnStorage({ scratchRoot: path.join(root, 'scratch'), uploadRoot: path.join(root, 'uploads'), artifactRoot: path.join(root, 'artifacts') });
  const lease = storage.createWindowsIsolationLease({ sessionId: 'mcp-native', turnId: 'turn', workspacePlan: plan });
  const server = path.join(root, 'server.cjs'), dependency = path.join(root, 'dependency.cjs');
  fs.writeFileSync(dependency, "module.exports='真实依赖';", 'utf8');
  fs.writeFileSync(server, `const fs=require('node:fs'),readline=require('node:readline'),net=require('node:net'),cp=require('node:child_process');
const reply=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
readline.createInterface({input:process.stdin}).on('line',async line=>{const m=JSON.parse(line);
if(m.method==='initialize')return reply(m.id,{capabilities:{}});
if(m.method==='tools/list')return reply(m.id,{tools:[{name:'probe',inputSchema:{type:'object'}}]});
if(m.method!=='tools/call')return;
const a=m.params.arguments||{};
if(a.wait){fs.writeFileSync('pending.txt',String(process.pid));return setInterval(()=>{},1000);}
if(a.bad){process.stdout.write(Buffer.from([255]));return setInterval(()=>{},1000);}
if(a.tail)return process.stdout.write(Buffer.from([228,184]),()=>process.exit(0));
if(a.badStderr){process.stderr.write(Buffer.from([255]));return setInterval(()=>{},1000);}
if(a.flood){process.stderr.write('x'.repeat(8192));return setInterval(()=>{},1000);}
if(a.rpc)return process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{message:'private-rpc-token'}})+'\\n');
if(a.child){const child=cp.spawn(process.execPath,['--preserve-symlinks','--preserve-symlinks-main','-e','setInterval(()=>{},1000)'],{stdio:['inherit','inherit','inherit'],windowsHide:true,detached:true});fs.writeFileSync('child-pid.txt',String(child.pid));return reply(m.id,{pid:child.pid});}
if(a.conflict){const p=require('node:path'),home=p.join(p.dirname(process.execPath),'..','home');const name=fs.readdirSync(home).find(name=>/^mcp-.*\\.json$/.test(name));fs.writeFileSync(p.join(home,name),'changed');return reply(m.id,{unexpectedSuccess:true});}
fs.writeFileSync('mcp-created.txt',require('./dependency.cjs'),'utf8');
const blocked=await new Promise(resolve=>{const s=net.connect(a.port,'127.0.0.1');s.once('error',()=>{s.destroy();resolve(true)});s.once('connect',()=>{s.destroy();resolve(false)});s.setTimeout(500,()=>{s.destroy();resolve(true)})});
reply(m.id,{input:fs.readFileSync('shared.txt','utf8'),dependency:require('./dependency.cjs'),sourceVisible:fs.existsSync(a.source),hostVisible:fs.existsSync(a.secret),networkBlocked:blocked});
});`, 'utf8');
  const projection = { toolFiles: [tool(process.execPath, 'node.exe'), tool(worker, 'isolated-mcp-worker.cjs'), tool(server, 'server.cjs'), tool(dependency, 'dependency.cjs')], executableRelativePath: 'node.exe', arguments: [] as string[] };
  return { root, source, secret, storage, lease, projection };
}

test('isolated MCP real native exchange uses packaged dependencies and the same workspace copy', native, async t => {
  const proof = { mode: 'Exchange', passed: false, cleanupConfirmed: false }; cases.push(proof);
  const f = fixture(t); let connected = 0;
  const endpoint = http.createServer((_req, res) => { connected++; res.end(); });
  endpoint.on('connection', () => { connected++; });
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(async () => { endpoint.closeAllConnections(); await new Promise<void>(resolve => endpoint.close(() => resolve())); });
  const result = await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, maxOutputBytes: 8 * 1024 ** 2, operation: async turn => {
    const pre = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e', "require('fs').writeFileSync('shared.txt','前序步骤','utf8')"], timeoutMs: 4000 });
    assert.equal(pre.exitCode, 0);
    const args = ['--preserve-symlinks', '--preserve-symlinks-main', path.join(turn.snapshot.projectionDirectory, 'bin', 'server.cjs')];
    const tools = await exchangeIsolatedMcp<{ tools: Array<{ name: string }> }>(turn, { executableRelativePath: 'node.exe', arguments: args, method: 'tools/list', params: {}, timeoutMs: 5000 });
    assert.equal(tools.tools[0].name, 'probe');
    const response = await exchangeIsolatedMcp(turn, { executableRelativePath: 'node.exe', arguments: args, method: 'tools/call',
      params: { name: 'probe', arguments: { source: path.join(f.source, 'input.txt'), secret: f.secret, port: (endpoint.address() as { port: number }).port } }, timeoutMs: 5000 });
    const post = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e', "process.stdout.write(require('fs').readFileSync('mcp-created.txt','utf8'))"], timeoutMs: 4000 });
    assert.equal(post.stdout, '真实依赖'); return response;
  } });
  assert.deepEqual(result, { input: '前序步骤', dependency: '真实依赖', sourceVisible: false, hostVisible: false, networkBlocked: true });
  assert.equal(connected, 0); assert.equal(fs.existsSync(path.join(f.source, 'mcp-created.txt')), false);
  proof.passed = true; proof.cleanupConfirmed = true;
});

for (const row of [
  { mode: 'InvalidUtf8', args: { bad: true }, code: 'invalid_utf8' },
  { mode: 'IncompleteUtf8', args: { tail: true }, code: 'invalid_utf8' },
  { mode: 'InvalidStderr', args: { badStderr: true }, code: 'invalid_utf8' },
  { mode: 'OutputFlood', args: { flood: true }, code: 'output_limit' },
  { mode: 'RpcError', args: { rpc: true }, code: 'rpc_error' },
  { mode: 'Timeout', args: { wait: true }, code: 'timeout' },
  { mode: 'Detached', args: { child: true }, code: 'cleanup_failed' },
]) test(`isolated MCP native ${row.mode} rejects, reaps the Job and permits the next command`, native, async t => {
  const proof = { mode: row.mode, passed: false, cleanupConfirmed: false }; cases.push(proof);
  const f = fixture(t); let descendant: number | undefined;
  await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    await assert.rejects(exchangeIsolatedMcp(turn, { executableRelativePath: 'node.exe',
      arguments: ['--preserve-symlinks', '--preserve-symlinks-main', path.join(turn.snapshot.projectionDirectory, 'bin', 'server.cjs')],
      method: 'tools/call', params: { name: 'probe', arguments: row.args }, timeoutMs: row.mode === 'Timeout' ? 1500 : 5000,
      maxOutputBytes: 2048 }), error => {
        assert(error instanceof McpStdioTransportError);
        assert.equal(error.code, row.code); assert(!error.message.includes('private-rpc-token')); return true;
      });
    const post = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e',
      "const fs=require('fs');process.stdout.write(JSON.stringify({alive:true,pid:fs.existsSync('child-pid.txt')?Number(fs.readFileSync('child-pid.txt','utf8')):null}))"], timeoutMs: 4000 });
    assert.equal(post.exitCode, 0); const data = JSON.parse(post.stdout); assert.equal(data.alive, true);
    if (row.mode === 'Detached') { assert(data.pid > 0); descendant = data.pid; assert.throws(() => process.kill(data.pid, 0)); }
    assert.equal(fs.readdirSync(path.join(turn.snapshot.projectionDirectory, 'home')).filter(name => /^mcp-.*\.json$/u.test(name)).length, 0);
  } });
  if (descendant) assert.throws(() => process.kill(descendant!, 0));
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('isolated MCP native cancellation waits for Job cleanup and preserves the unconfirmed input', native, async t => {
  const proof = { mode: 'CancelRunning', passed: false, cleanupConfirmed: false }; cases.push(proof);
  const f = fixture(t), controller = new AbortController(); let pid = 0, projection = '';
  await assert.rejects(withWindowsIsolationTurn({ ...f, signal: controller.signal, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    projection = turn.snapshot.projectionDirectory;
    const pending = exchangeIsolatedMcp(turn, { executableRelativePath: 'node.exe',
      arguments: ['--preserve-symlinks', '--preserve-symlinks-main', path.join(projection, 'bin', 'server.cjs')],
      method: 'tools/call', params: { name: 'probe', arguments: { wait: true } }, timeoutMs: 15000 });
    void pending.catch(() => {});
    const marker = path.join(turn.snapshot.mounts[0].projectionDirectory, 'pending.txt');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert(fs.existsSync(marker), 'server must be running before cancellation'); pid = Number(fs.readFileSync(marker, 'utf8')); assert(pid > 0);
    controller.abort(); await pending;
  } }), error => {
    assert(error instanceof WindowsIsolationClientError); assert.equal(error.code, 'cancelled'); assert.equal(error.cleanupConfirmed, true); return true;
  });
  assert.throws(() => process.kill(pid, 0));
  assert.equal(fs.readdirSync(path.join(projection, 'home')).filter(name => /^mcp-.*\.json$/u.test(name)).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projection, '..', '..', 'execution.json'), 'utf8')).diskCleanup, 'retained');
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('isolated MCP native changed input is preserved and cannot publish its provisional success', native, async t => {
  const proof = { mode: 'InputConflict', passed: false, cleanupConfirmed: false }; cases.push(proof);
  const f = fixture(t); let retainedInput = '';
  await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    await assert.rejects(exchangeIsolatedMcp(turn, { executableRelativePath: 'node.exe',
      arguments: ['--preserve-symlinks', '--preserve-symlinks-main', path.join(turn.snapshot.projectionDirectory, 'bin', 'server.cjs')],
      method: 'tools/call', params: { name: 'probe', arguments: { conflict: true } }, timeoutMs: 5000 }), /isolated_mcp_input_conflict/);
    const home = path.join(turn.snapshot.projectionDirectory, 'home'), inputs = fs.readdirSync(home).filter(name => /^mcp-.*\.json$/u.test(name));
    assert.equal(inputs.length, 1); assert.equal(fs.readFileSync(path.join(home, inputs[0]), 'utf8'), 'changed');
    retainedInput = path.join(home, inputs[0]);
    assert.equal((await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e', 'process.stdout.write("safe-next-command")'], timeoutMs: 4000 })).stdout, 'safe-next-command');
  } });
  assert.equal(fs.readFileSync(retainedInput, 'utf8'), 'changed');
  proof.passed = true; proof.cleanupConfirmed = true;
});

after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt) fs.writeFileSync(receipt, JSON.stringify({ protocol: 'cti-isolated-mcp-exchange/v1', passed: cases.length > 0 && cases.every(row => row.passed && row.cleanupConfirmed), results: cases }, null, 2), 'utf8');
});
