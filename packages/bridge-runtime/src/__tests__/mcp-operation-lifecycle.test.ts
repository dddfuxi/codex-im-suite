import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { McpBridge, type McpManifestRecord } from '../mcp-bridge.js';

async function httpFixture(t: TestContext, respond: (method: string, response: http.ServerResponse, result: (value: unknown) => void, id: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcp-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    request.on('end', () => {
      const message = JSON.parse(raw);
      calls.push(message.method);
      response.setHeader('content-type', 'application/json');
      const result = (value: unknown) => response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: value }));
      respond(message.method, response, result, message.id);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const manifest: McpManifestRecord = { id: 'fixture', type: 'http', cwd: root, manifestPath: path.join(root, 'fixture.json'), healthCheck: { url: `http://127.0.0.1:${address.port}` } };
  return { bridge: new McpBridge({ runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root, allowedWorkspaceRoots: [root] }), manifest, calls };
}

function handshake(method: string, response: http.ServerResponse, result: (value: unknown) => void) {
  if (method === 'initialize') { response.setHeader('mcp-session-id', 'fixture'); result({ protocolVersion: '2025-11-25', capabilities: {} }); }
  else if (method === 'notifications/initialized') { response.statusCode = 202; response.end(); }
  else result({ tools: [], content: [{ type: 'text', text: 'done' }] });
}

describe('MCP operation lifecycle', () => {
  for (const stage of ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'] as const) {
    it(`aborts the real HTTP request pending at ${stage} and never replays`, async (t) => {
      let arrived!: () => void;
      let closed!: () => void;
      const pending = new Promise<void>((resolve) => { arrived = resolve; });
      const disconnected = new Promise<void>((resolve) => { closed = resolve; });
      const f = await httpFixture(t, (method, response, result) => {
        if (method === stage) { response.on('close', closed); arrived(); return; }
        handshake(method, response, result);
      });
      const parent = new AbortController();
      const operation = stage === 'tools/list'
        ? f.bridge.listToolDetails(f.manifest, { signal: parent.signal })
        : f.bridge.callTool(f.manifest, 'create_report', {}, { signal: parent.signal });
      const rejected = assert.rejects(operation, { code: 'cancelled' });
      await pending;
      parent.abort(new Error('private cancellation details'));
      await rejected;
      await disconnected;
      assert.equal(f.calls.filter((method) => method === stage).length, 1);
      if (stage !== 'tools/call') assert.equal(f.calls.includes('tools/call'), false);
    });
  }

  it('refuses an already cancelled operation before network discovery', async (t) => {
    const f = await httpFixture(t, handshake);
    const parent = new AbortController(); parent.abort();
    await assert.rejects(f.bridge.callTool(f.manifest, 'create_report', {}, { signal: parent.signal }), { code: 'cancelled' });
    await assert.rejects(f.bridge.listToolDetails(f.manifest, { signal: parent.signal }), { code: 'cancelled' });
    assert.deepEqual(f.calls, []);
  });

  it('bounds an unresponsive HTTP tool without replaying the action', async (t) => {
    const f = await httpFixture(t, (method, response, result) => { if (method !== 'tools/call') handshake(method, response, result); });
    await assert.rejects(f.bridge.callTool(f.manifest, 'create_report', {}, { timeoutMs: 100 }), { code: 'timeout' });
    assert.equal(f.calls.filter((method) => method === 'tools/call').length, 1);
  });

  it('never repeats a side-effecting tools/call after a JSON-RPC session error', async (t) => {
    const f = await httpFixture(t, (method, response, result, id) => {
      if (method !== 'tools/call') { handshake(method, response, result); return; }
      response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session failed after action started' } }));
    });
    await assert.rejects(f.bridge.callTool(f.manifest, 'create_report', {}), { code: 'session_error' });
    assert.equal(f.calls.filter((method) => method === 'tools/call').length, 1);
    assert.equal(f.calls.filter((method) => method === 'initialize').length, 1);
  });

  it('retains one session refresh retry for read-only schema discovery', async (t) => {
    let reads = 0;
    const f = await httpFixture(t, (method, response, result) => {
      if (method === 'tools/list' && reads++ === 0) { response.statusCode = 404; response.end(); return; }
      handshake(method, response, result);
    });
    assert.deepEqual(await f.bridge.listToolDetails(f.manifest), []);
    assert.equal(f.calls.filter((method) => method === 'initialize').length, 2);
    assert.equal(reads, 2);
  });

  it('cancels a real stdio tool and terminates its Node descendant', { skip: process.platform !== 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-stdio-cancel-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, 'started.json');
    const script = path.join(root, 'server.mjs');
    const launcher = path.join(root, 'launcher.ps1');
    fs.writeFileSync(script, `import fs from 'node:fs'; import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } }));
  if (message.method === 'tools/call') { fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid })); setInterval(() => {}, 1000); }
});`, 'utf8');
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    fs.writeFileSync(launcher, [
      '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      `& ${quote(process.execPath)} ${quote(script)}`,
    ].join('\r\n'), 'utf8');
    const bridge = new McpBridge({ runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root, allowedWorkspaceRoots: [root] });
    const parent = new AbortController();
    const operation = bridge.callTool({ id: 'fixture-stdio', type: 'stdio', cwd: root, launcher, manifestPath: path.join(root, 'manifest.json') }, 'create_report', {}, { signal: parent.signal });
    const rejected = assert.rejects(operation, { code: 'cancelled' });
    t.after(() => parent.abort());
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fs.existsSync(marker), true, 'the real stdio descendant must reach tools/call');
    const { pid } = JSON.parse(fs.readFileSync(marker, 'utf8'));
    parent.abort();
    await rejected;
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  });
});
