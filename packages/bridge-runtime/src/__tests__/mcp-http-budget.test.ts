import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { McpBridge } from '../mcp-bridge.js';

const initResult = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };

async function fixture(t: TestContext, respond: (method: string, response: http.ServerResponse, frame: (value: unknown) => string,
  id: string, headers: http.IncomingHttpHeaders) => boolean) {
  const calls: string[] = [];
  const server = http.createServer((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const message = JSON.parse(body); calls.push(message.method);
      response.setHeader('content-type', 'application/json');
      if (message.method === 'initialize') response.setHeader('mcp-session-id', 'budget-fixture');
      const frame = (value: unknown) => JSON.stringify({ jsonrpc: '2.0', id: message.id, result: value });
      if (respond(message.method, response, frame, message.id, request.headers)) return;
      if (message.method === 'notifications/initialized') { response.statusCode = 202; response.end(); }
      else response.end(frame(message.method === 'initialize' ? initResult
        : message.method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'done' }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const cwd = process.cwd();
  const bridge = new McpBridge({ runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: cwd, allowedWorkspaceRoots: [cwd] });
  const manifest = { id: 'http-budget', type: 'http' as const, cwd, manifestPath: path.join(cwd, 'http-budget.json'), healthCheck: { url: `http://127.0.0.1:${address.port}` } };
  return { bridge, manifest, calls, call: (maxOutputBytes = 2048) => bridge.callTool(manifest, 'create_report', {}, { maxOutputBytes, timeoutMs: 1500 }) };
}

for (const stage of ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']) {
  test(`HTTP MCP bounds and closes an oversized ${stage} response without replay`, async t => {
    let closed!: () => void; const disconnected = new Promise<void>(resolve => { closed = resolve; });
    const f = await fixture(t, (method, response) => {
      if (method !== stage) return false;
      response.on('close', closed); response.write('x'.repeat(4096)); return true;
    });
    const operation = stage === 'tools/list' ? f.bridge.listToolDetails(f.manifest, { maxOutputBytes: 2048, timeoutMs: 1500 }) : f.call();
    await assert.rejects(operation, { code: 'response_limit' });
    await disconnected;
    assert.equal(f.calls.filter(method => method === stage).length, 1);
    if (stage === 'initialize' || stage === 'notifications/initialized') assert.equal(f.calls.includes('tools/call'), false);
  });
}

for (const stage of ['initialize', 'notifications/initialized', 'tools/call']) {
  test(`HTTP MCP rejects invalid UTF-8 in ${stage} instead of continuing`, async t => {
    const f = await fixture(t, (method, response, frame) => {
      if (method !== stage) return false;
      if (stage === 'tools/call') {
        const text = frame({ content: [{ type: 'text', text: 'MARKER' }] });
        const [before, after] = text.split('MARKER');
        response.end(Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]));
      } else response.end(Buffer.from([0xff]));
      return true;
    });
    await assert.rejects(f.call(), { code: 'invalid_utf8' });
    assert.equal(f.calls.filter(method => method === stage).length, 1);
  });
}

test('HTTP MCP shares one actual-byte budget across initialize, notification and request', async t => {
  const f = await fixture(t, (method, response, frame) => {
    if (method === 'initialize') { response.end(frame({ ...initResult, padding: 'x'.repeat(1300) })); return true; }
    if (method === 'tools/call') { response.end(frame({ content: [{ type: 'text', text: 'x'.repeat(1300) }] })); return true; }
    return false;
  });
  await assert.rejects(f.call(), { code: 'response_limit' });
  assert.equal(f.calls.filter(method => method === 'tools/call').length, 1);
});

test('HTTP MCP refuses a failed initialized notification before sending the tool', async t => {
  const f = await fixture(t, (method, response) => {
    if (method !== 'notifications/initialized') return false;
    response.writeHead(500, 'private-status-details'); response.end('private-body-details'); return true;
  });
  await assert.rejects(f.call(), (error: unknown) => {
    assert.equal((error as { code: string }).code, 'http_error');
    assert.doesNotMatch((error as Error).message, /private-status|private-body/u); return true;
  });
  assert.equal(f.calls.includes('tools/call'), false);
});

test('HTTP MCP checks declared size before waiting for the remaining response', async t => {
  let closed!: () => void; const disconnected = new Promise<void>(resolve => { closed = resolve; });
  const f = await fixture(t, (method, response) => {
    if (method !== 'tools/call') return false;
    response.on('close', closed); response.setHeader('content-length', '1000000'); response.write('x'); return true;
  });
  await assert.rejects(f.call(), { code: 'response_limit' });
  await disconnected;
  assert.equal(f.calls.filter(method => method === 'tools/call').length, 1);
});

test('HTTP MCP session refresh cannot renew the byte budget of read-only discovery', async t => {
  const f = await fixture(t, (method, response, frame) => {
    if (method === 'initialize') { response.end(frame({ ...initResult, padding: 'x'.repeat(1100) })); return true; }
    if (method === 'tools/list') { response.statusCode = 404; response.end(); return true; }
    return false;
  });
  await assert.rejects(f.bridge.listToolDetails(f.manifest, { maxOutputBytes: 2048, timeoutMs: 1500 }), { code: 'response_limit' });
  assert.equal(f.calls.filter(method => method === 'initialize').length, 2);
  assert.equal(f.calls.filter(method => method === 'tools/list').length, 1);
});

test('HTTP MCP accepts a stateless handshake and sends its negotiated version, without inventing a session ID', async t => {
  const ids = new Set<string>();
  const f = await fixture(t, (method, response, frame, id, headers) => {
    if (method === 'initialize') {
      assert.equal(headers['mcp-protocol-version'], undefined);
      ids.add(id);
      response.removeHeader('mcp-session-id');
      response.end(frame(initResult));
      return true;
    }
    assert.equal(headers['mcp-session-id'], undefined);
    assert.equal(headers['mcp-protocol-version'], initResult.protocolVersion);
    if (method === 'tools/call') ids.add(id);
    return false;
  });
  const calls = await Promise.all([f.call(), f.call()]);
  assert.deepEqual(calls.map(call => call.content), ['done', 'done']);
  assert.equal(ids.size, f.calls.filter(method => method === 'initialize' || method === 'tools/call').length);
  const handshakes = f.calls.filter(method => method === 'initialize').length;
  assert.ok(handshakes >= 1 && handshakes <= 2);
  assert.equal((await f.call()).content, 'done');
  assert.equal(f.calls.at(-1), 'tools/call');
  assert.equal(f.calls.filter(method => method === 'initialize').length, handshakes);
});

for (const scenario of ['wrong-id', 'rpc-error', 'unknown-version', 'missing-version', 'ack-body'] as const) {
  test(`HTTP MCP gates tool dispatch on its own successful handshake: ${scenario}`, async t => {
    const f = await fixture(t, (method, response, frame, id) => {
      if (scenario === 'ack-body' && method === 'notifications/initialized') { response.statusCode = 202; response.end('{}'); return true; }
      if (method !== 'initialize' || scenario === 'ack-body') return false;
      if (scenario === 'wrong-id') response.end(JSON.stringify({ jsonrpc: '2.0', id: `${id}-other`, result: initResult }));
      if (scenario === 'rpc-error') response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: 'private init failure' } }));
      if (scenario === 'unknown-version') response.end(frame({ ...initResult, protocolVersion: '9999-12-31' }));
      if (scenario === 'missing-version') response.end(frame({ capabilities: {} }));
      return true;
    });
    await assert.rejects(f.call(), error => {
      assert.equal((error as { code: string }).code, scenario === 'rpc-error' ? 'rpc_error' : 'protocol_error');
      assert.doesNotMatch((error as Error).message, /private init failure/u);
      return true;
    });
    assert.deepEqual(f.calls, scenario === 'ack-body' ? ['initialize', 'notifications/initialized'] : ['initialize']);
  });
}

test('HTTP MCP assembles multiline SSE events and ignores progress and logging while accepting only the bound tool result', async t => {
  const f = await fixture(t, (method, response, frame, id, headers) => {
    if (method !== 'tools/call') return false;
    assert.equal(headers['mcp-protocol-version'], initResult.protocolVersion);
    assert.equal(headers['mcp-session-id'], 'budget-fixture');
    const notify = (method: string) => `data: ${JSON.stringify({ jsonrpc: '2.0', method, params: { secret: 'internal payload' } })}\r\n\r\n`;
    const valid = frame({ content: [{ type: 'text', text: '回执 ok' }] }).replace(',"result"', ',\r\ndata: "result"');
    assert.ok(valid.includes(id));
    response.setHeader('content-type', 'text/event-stream; charset=utf-8');
    response.write(': keep-alive\r\nid: cursor\r\ndata:\r\n\r\n' + notify('notifications/progress'));
    response.end(`event: message\r\ndata: ${valid}\r\n\r\n` + notify('notifications/message'));
    return true;
  });
  assert.equal((await f.call()).content, '回执 ok');
  assert.deepEqual(f.calls, ['initialize', 'notifications/initialized', 'tools/call']);
});

for (const scenario of ['wrong-id', 'missing-id', 'duplicate-keys', 'duplicate-event', 'incomplete-event', 'wrong-event', 'text-pretending-json'] as const) {
  test(`HTTP MCP refuses ambiguous or unbound tool receipts without replay: ${scenario}`, async t => {
    const f = await fixture(t, (method, response, frame, id) => {
      if (method !== 'tools/call') return false;
      const result = { content: [{ type: 'text', text: 'foreign private payload' }] };
      const normal = frame(result);
      const wrong = JSON.stringify({ jsonrpc: '2.0', id: `${id}-other`, result });
      if (scenario === 'wrong-id') response.end(wrong);
      if (scenario === 'missing-id') response.end(JSON.stringify({ jsonrpc: '2.0', result }));
      if (scenario === 'duplicate-keys') response.end(normal.replace('"id":', `"\\u0069d":"other","id":`));
      if (scenario === 'text-pretending-json') { response.setHeader('content-type', 'text/plain'); response.end(normal); }
      if (['duplicate-event', 'incomplete-event', 'wrong-event'].includes(scenario)) {
        response.setHeader('content-type', 'text/event-stream');
        response.end(scenario === 'incomplete-event' ? `data: ${normal}\n`
          : `data: ${normal}\n\ndata: ${scenario === 'wrong-event' ? wrong : normal}\n\n`);
      }
      return true;
    });
    await assert.rejects(f.call(), error => {
      assert.equal((error as { code: string }).code, 'protocol_error');
      assert.doesNotMatch((error as Error).message, /foreign private payload/u);
      return true;
    });
    assert.deepEqual(f.calls, ['initialize', 'notifications/initialized', 'tools/call']);
  });
}

test('a session-looking error string does not drive rediscovery', async t => {
  const f = await fixture(t, (method, response, _, id) => {
    if (method !== 'tools/list') return false;
    response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'secret session details' } }));
    return true;
  });
  await assert.rejects(f.bridge.listToolDetails(f.manifest), { code: 'rpc_error' });
  assert.deepEqual(f.calls, ['initialize', 'notifications/initialized', 'tools/list']);
});

test('HTTP MCP will not confirm an SSE result followed by a long unterminated line', async t => {
  const f = await fixture(t, (method, response, frame) => {
    if (method !== 'tools/call') return false;
    response.setHeader('content-type', 'text/event-stream');
    response.end(`data: ${frame({ content: [{ type: 'text', text: 'not confirmed' }] })}\n\n:${'x'.repeat(512 * 1024)}`);
    return true;
  });
  await assert.rejects(f.call(1024 * 1024), { code: 'protocol_error' });
  assert.deepEqual(f.calls, ['initialize', 'notifications/initialized', 'tools/call']);
});
