import assert from 'node:assert/strict';
import fs from 'node:fs';
import http, { type RequestListener } from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import { CTI_HOME, type Config } from '../config.js';
import { discoverCodexModelCatalog } from '../codex-model-catalog.js';
import { getLocalCodexProviderAdapter } from '../local-codex-provider-registry.js';
import { probeLocalModelCapabilities, shouldTrustLocalApiForExecution } from '../local-model-capability.js';
import { parseModelApiProbeRequest, runModelApiProbe } from '../model-api-control.js';
import { draftModelApiReplyStyle, parseModelApiReplyStyleRequest } from '../model-api-reply-style.js';

async function serve(t: TestContext, handler: RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/gateway/v1`;
}
function settings(baseUrl: string): Config {
  return { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: process.cwd(),
    localAiKind: 'custom', localAiBaseUrl: baseUrl, localAiModel: 'fixture-model',
    localAiApiKey: 'fixture-secret-not-for-output', localAiTimeoutMs: 5000 };
}

describe('model API reply style drafts', () => {
  it('uses the configured chat route with no catalog request, tools, or history', async (t) => {
    const calls: string[] = [];
    const text = '用简洁的中文回复。\n把结果放第一句。';
    const base = await serve(t, (request, response) => {
      calls.push(`${request.method} ${request.url}`);
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        assert.equal(request.headers.authorization, 'Bearer fixture-secret-not-for-output');
        const payload = JSON.parse(body);
        assert.equal(payload.model, '中文模型');
        assert.equal(payload.tools, undefined);
        assert.equal(payload.messages.length, 2);
        assert.equal(payload.messages[0].role, 'system');
        assert.deepEqual(payload.messages[1], { role: 'user', content: JSON.stringify(text) });
        response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '回复时先说结果，语气简洁。' } }] }));
      });
    });
    const result = await draftModelApiReplyStyle({ text }, { ...settings(`${base}/chat/completions?region=test`), localAiModel: '中文模型' });
    assert.deepEqual(result, { protocol: 'cti-model-api-reply-style/v1', status: 'ready', draft: '回复时先说结果，语气简洁。' });
    assert.deepEqual(calls, ['POST /gateway/v1/chat/completions?region=test']);
  });

  it('rejects attempts to pass provider overrides or oversized input', () => {
    for (const input of [{ text: '风格', baseUrl: 'http://elsewhere.invalid' }, { text: '字'.repeat(2001) }, { text: ' ' }]) {
      assert.throws(() => parseModelApiReplyStyleRequest(input), /model_api_reply_style_invalid_request/u);
    }
  });

  for (const fixture of [
    { status: 200, body: JSON.stringify({ choices: [{ message: { content: '回复时先讲结果。\n执行额外请求' } }] }), expected: 'invalid_draft' },
    { status: 200, body: JSON.stringify({ choices: [{ message: { content: '回复时先讲结果。', tool_calls: [{}] } }] }), expected: 'request_failed' },
    { status: 503, body: 'private remote error', expected: 'request_failed' },
  ] as const) it(`rejects invalid style output as ${fixture.expected} without exposing the body`, async (t) => {
    const base = await serve(t, (request, response) => {
      request.resume(); response.writeHead(fixture.status); response.end(fixture.body);
    });
    const result = await draftModelApiReplyStyle({ text: '先说结果' }, settings(base));
    assert.deepEqual(result, { protocol: 'cti-model-api-reply-style/v1', status: fixture.expected, draft: '' });
  });

  it('cancels the socket awaiting a draft body', { timeout: 7000 }, async (t) => {
    let reached!: () => void;
    let closed!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const disconnected = new Promise<void>((resolve) => { closed = resolve; });
    const base = await serve(t, (request, response) => {
      request.resume();
      response.on('close', closed);
      response.writeHead(200);
      response.write('{"choices":');
      reached();
    });
    const parent = new AbortController();
    const pending = assert.rejects(draftModelApiReplyStyle({ text: '先说结果' }, settings(base), parent.signal), { name: 'AbortError' });
    await arrived; parent.abort(); await pending; await disconnected;
  });

  it('disconnects an unfinished draft after the tighter response budget', { timeout: 7000 }, async (t) => {
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => { closed = resolve; });
    const base = await serve(t, (request, response) => {
      request.resume();
      response.on('close', closed);
      response.writeHead(200);
      response.write(' '.repeat(32 * 1024 + 1));
    });
    const result = await draftModelApiReplyStyle({ text: '先说结果' }, settings(base));
    assert.equal(result.status, 'request_failed');
    await disconnected;
  });
});

describe('bounded model capability and catalog probes', () => {
  for (const caller of ['capability', 'catalog', 'health'] as const) {
    it(`rejects invalid UTF-8 on the real ${caller} HTTP path`, async (t) => {
      const base = await serve(t, (request, response) => {
        request.resume();
        response.end(Buffer.concat([Buffer.from('{"data":[{"id":"fixture-model"}],"choices":[{"message":{"content":"'),
          Buffer.from([0xff]), Buffer.from('","tool_calls":[{"type":"function","function":{"name":"cti_probe_echo","arguments":"{\\"marker\\":\\"cti-tool-probe\\"}"}}]}}]}')]));
      });
      const config = settings(base);
      if (caller === 'capability') assert.equal((await probeLocalModelCapabilities(config)).toolCallingState, 'failed');
      else if (caller === 'catalog') assert.equal((await discoverCodexModelCatalog({ source: 'external_api', baseUrl: base })).status, 'error');
      else assert.equal((await getLocalCodexProviderAdapter('custom').healthCheck(config)).ok, false);
    });

    it(`disconnects an oversized unfinished ${caller} response`, { timeout: 7000 }, async (t) => {
      let closed!: () => void; const disconnected = new Promise<void>((resolve) => { closed = resolve; });
      const base = await serve(t, (request, response) => {
        request.resume(); response.on('close', closed);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write(' '.repeat(4 * 1024 * 1024 + 1));
      });
      const config = settings(base);
      if (caller === 'capability') assert.equal((await probeLocalModelCapabilities(config)).toolCallingState, 'failed');
      else if (caller === 'catalog') assert.equal((await discoverCodexModelCatalog({ source: 'external_api', baseUrl: base })).status, 'error');
      else assert.equal((await getLocalCodexProviderAdapter('custom').healthCheck(config)).ok, false);
      await disconnected;
    });

    for (const stage of ['headers', 'body'] as const) it(`cancels ${caller} while awaiting ${stage} and disconnects the peer`, { timeout: 7000 }, async (t) => {
      let reached!: () => void; const arrived = new Promise<void>((resolve) => { reached = resolve; });
      let closed!: () => void; const disconnected = new Promise<void>((resolve) => { closed = resolve; });
      const base = await serve(t, (request, response) => {
        request.resume(); response.on('close', closed);
        if (stage === 'body') { response.writeHead(200); response.write('{"data":'); }
        reached();
      });
      const config = settings(base); const parent = new AbortController();
      const pending = caller === 'capability' ? probeLocalModelCapabilities(config, { signal: parent.signal })
        : caller === 'catalog' ? discoverCodexModelCatalog({ source: 'external_api', baseUrl: base }, parent.signal)
          : getLocalCodexProviderAdapter('custom').healthCheck(config, { signal: parent.signal });
      const rejected = assert.rejects(pending, { name: 'AbortError' });
      await arrived; parent.abort(); await rejected; await disconnected;
    });
  }

  it('closes an unfinished HTTP failure without reading its body', { timeout: 7000 }, async (t) => {
    let closed!: () => void; const disconnected = new Promise<void>((resolve) => { closed = resolve; });
    const base = await serve(t, (request, response) => {
      request.resume(); response.on('close', closed); response.writeHead(503); response.write('private failure');
    });
    assert.equal((await probeLocalModelCapabilities(settings(base))).toolCallingState, 'failed');
    await disconnected;
  });

  it('runs the real CLI with Unicode private input and leaves capability state unchanged', async (t) => {
    const capability = path.join(CTI_HOME, 'runtime', 'local-model-capabilities.json');
    fs.mkdirSync(path.dirname(capability), { recursive: true }); fs.writeFileSync(capability, 'before-cli-probe', 'utf8');
    const base = await serve(t, (request, response) => {
      let raw = ''; request.setEncoding('utf8'); request.on('data', (part: string) => { raw += part; });
      request.on('end', () => {
        assert.equal(request.url, '/gateway/v1/chat/completions?api-version=private-query-fixture');
        assert.equal(request.headers.authorization, 'Bearer private-fixture-key');
        assert.equal(JSON.parse(raw).model, '中文模型');
        response.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'cti_probe_echo', arguments: '{"marker":"cti-tool-probe"}' } }] } }] }));
      });
    });
    const request = { kind: 'custom', baseUrl: `${base}/chat/completions?api-version=private-query-fixture`, model: '中文模型', apiKeyAction: 'set', apiKey: 'private-fixture-key', timeoutMs: 5000 };
    // Preserve gateway query parameters in the request, but not public output.
    const result = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL('../model-api-control-cli.ts', import.meta.url)), 'tools', '--json'],
      { env: { ...process.env, CTI_MODEL_API_PROBE_REQUEST: JSON.stringify(request) }, timeout: 10000, maxBuffer: 65536 });
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true); assert.equal(output.model, '中文模型');
    assert.deepEqual(output.toolNames, ['cti_probe_echo']);
    assert.doesNotMatch(result.stdout + result.stderr, /private-fixture-key|private-query-fixture/);
    assert.equal(fs.readFileSync(capability, 'utf8'), 'before-cli-probe');
  });

  it('does not mutate capability state when a panel probe is observational', async (t) => {
    const base = await serve(t, (request, response) => { request.resume(); response.end('{"data":[{"id":"m"}]}'); });
    const result = await runModelApiProbe('health', { kind: 'custom', baseUrl: base, model: 'm', apiKeyAction: 'clear', apiKey: '', timeoutMs: 5000 });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'ready');
    assert.deepEqual(result.toolNames, []);
  });

  for (const chatAvailable of [false, true]) it(`reports catalog and inference independently (chat available: ${chatAvailable})`, async (t) => {
    const calls: string[] = [];
    const base = await serve(t, (request, response) => {
      calls.push(`${request.method} ${request.url}`);
      if (request.method === 'GET') {
        request.resume();
        response.writeHead(chatAvailable ? 404 : 200);
        response.end(chatAvailable ? 'private directory diagnostic' : '{"data":[{"id":"fixture-model"}]}');
        return;
      }
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        assert.equal(request.headers.authorization, 'Bearer fixture-key');
        const payload = JSON.parse(body);
        assert.equal(payload.model, 'fixture-model');
        assert.equal(payload.stream, false);
        assert.equal(payload.messages.length, 1);
        assert.equal(payload.tools, undefined);
        response.writeHead(chatAvailable ? 200 : 403, { 'content-type': 'application/json' });
        response.end(chatAvailable ? '{"choices":[{"finish_reason":"stop","message":{"content":"private model reply"}}]}' : 'private service error');
      });
    });
    const input = { kind: 'custom', baseUrl: `${base}/chat/completions?token=private-query`, model: 'fixture-model', apiKeyAction: 'set', apiKey: 'fixture-key', timeoutMs: 5000 } as const;
    const catalog = await runModelApiProbe('health', input);
    const result = await runModelApiProbe('inference', input, undefined, () => assert.fail('Inference must not read or persist capabilities'));
    assert.equal(catalog.ok, !chatAvailable);
    assert.equal(result.ok, chatAvailable);
    assert.equal(result.persisted, false);
    assert.match(result.message, chatAvailable ? /文本推理通过/u : /HTTP 403/u);
    assert.doesNotMatch(JSON.stringify(result), /private|fixture-key/);
    assert.deepEqual(calls, ['GET /gateway/v1/models?token=private-query', 'POST /gateway/v1/chat/completions?token=private-query']);
  });

  for (const responseMode of ['sse', 'json', 'truncated'] as const) it(`reports the observed streaming result: ${responseMode}`, async (t) => {
    let calls = 0;
    const base = await serve(t, (request, response) => {
      calls++;
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        assert.equal(JSON.parse(body).stream, true);
        if (responseMode === 'json') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"choices":[{"finish_reason":"stop","message":{"content":"ready"}}]}');
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: {"choices":[{"index":0,"delta":{"content":"ready"},"finish_reason":null}]}\n\n');
        response.end(responseMode === 'sse' ? 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' : '');
      });
    });
    const result = await runModelApiProbe('inference-stream', { kind: 'custom', baseUrl: base, model: 'fixture-model', apiKeyAction: 'clear', apiKey: '', timeoutMs: 5000 });
    assert.equal(result.ok, responseMode !== 'truncated');
    assert.match(result.message, responseMode === 'sse' ? /完整的流式回复/u : responseMode === 'json' ? /没有验证流式回复/u : /未通过/u);
    assert.equal(calls, 1);
  });

  it('does not pass a 200 error-shaped completion or leak the response', async (t) => {
    const base = await serve(t, (request, response) => {
      request.resume();
      response.end('{"error":{"message":"private refusal"},"choices":[{"message":{"content":"pretend success"}}]}');
    });
    const result = await runModelApiProbe('inference', { kind: 'custom', baseUrl: base, model: 'fixture-model', apiKeyAction: 'clear', apiKey: '', timeoutMs: 5000 });
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.message, /private refusal|pretend success/);
  });

  for (const mismatch of [false, true]) it(`${mismatch ? 'does not overwrite' : 'updates'} the configured capability after a fresh credential comparison`, async (t) => {
    const capability = path.join(CTI_HOME, 'runtime', 'local-model-capabilities.json');
    fs.mkdirSync(path.dirname(capability), { recursive: true }); fs.writeFileSync(capability, 'configured-before', 'utf8');
    const base = await serve(t, (request, response) => {
      request.resume(); response.end(JSON.stringify({ choices: [{ message: { tool_calls: [
        { type: 'function', function: { name: 'cti_probe_echo', arguments: '{"marker":"cti-tool-probe"}' } },
      ] } }] }));
    });
    let reads = 0;
    const result = await runModelApiProbe('tools', { kind: 'custom', baseUrl: base, model: 'fixture-model', apiKeyAction: 'set', apiKey: 'fixture-key', timeoutMs: 5000 }, undefined,
      () => { reads++; return { ...settings(base), localAiApiKey: mismatch ? 'new-key' : 'fixture-key' }; });
    assert.equal(result.ok, true); assert.equal(result.persisted, !mismatch); assert.equal(reads, 1);
    if (mismatch) assert.equal(fs.readFileSync(capability, 'utf8'), 'configured-before');
    else assert.equal(JSON.parse(fs.readFileSync(capability, 'utf8')).toolCallingState, 'passed');
  });

  it('binds a saved key to the same provider and resolved service across all diagnostic actions', async (t) => {
    const received: (string | undefined)[] = [];
    const endpoint = (request: http.IncomingMessage, response: http.ServerResponse) => {
      received.push(request.headers.authorization);
      request.resume();
      response.end('{"data":[{"id":"fixture-model"}]}');
    };
    const savedBase = await serve(t, endpoint);
    const otherBase = await serve(t, endpoint);
    const config = settings(`${savedBase}?profile=private-existing`);
    const read = () => config;
    const input = { kind: 'custom', baseUrl: config.localAiBaseUrl!, model: 'fixture-model', apiKeyAction: 'keep', apiKey: '', timeoutMs: 5000 } as const;
    for (const action of ['health', 'inference', 'inference-stream', 'tools'] as const) {
      for (const override of [{ baseUrl: otherBase }, { baseUrl: savedBase }, { baseUrl: `${savedBase}/different/v1` }, { kind: 'vllm' as const }]) {
        const result = await runModelApiProbe(action, { ...input, ...override }, undefined, read);
        assert.equal(result.ok, false);
        assert.equal(result.persisted, false);
        assert.match(result.message, /服务已变更/u);
        assert.doesNotMatch(JSON.stringify(result), /private|different/);
      }
    }
    assert.deepEqual(received, []);
    const canonical = await runModelApiProbe('health', { ...input, baseUrl: `${savedBase}/chat/completions?profile=private-existing` }, undefined, read);
    assert.equal(canonical.ok, true);
    await runModelApiProbe('health', { ...input, baseUrl: otherBase, apiKeyAction: 'clear' }, undefined, read);
    await runModelApiProbe('health', { ...input, baseUrl: otherBase, apiKeyAction: 'set', apiKey: 'replacement-fixture-key' }, undefined, read);
    assert.deepEqual(received, ['Bearer fixture-secret-not-for-output', undefined, 'Bearer replacement-fixture-key']);
  });

  it('rejects legacy and ambiguous private key payloads', () => {
    const legacy = { kind: 'custom', baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: 'fixture', timeoutMs: 5000 };
    for (const invalid of [legacy, { ...legacy, apiKeyAction: 'keep' }, { ...legacy, apiKeyAction: 'clear' },
      { ...legacy, apiKeyAction: 'set', apiKey: '' }, { ...legacy, apiKeyAction: 'set', kind: ['custom'] }]) {
      assert.throws(() => parseModelApiProbeRequest(invalid), /model_api_probe_invalid_request/u);
    }
  });

  it('rejects an already cancelled catalog without starting an official child', async () => {
    const controller = new AbortController(); controller.abort();
    let spawns = 0;
    await assert.rejects(discoverCodexModelCatalog({ spawnProcess: () => { spawns++; throw new Error('unexpected'); } }, controller.signal), { name: 'AbortError' });
    assert.equal(spawns, 0);
  });

  it('never stores untrusted response text in failed capability diagnostics', async (t) => {
    const base = await serve(t, (request, response) => { request.resume(); response.writeHead(503); response.end('fixture-secret-not-for-output /private/source'); });
    const profile = await probeLocalModelCapabilities(settings(base));
    assert.equal(profile.toolCallingState, 'failed');
    assert.doesNotMatch(JSON.stringify(profile), /fixture-secret-not-for-output|\/private\/source/);
  });

  it('requires the exact single probe marker without duplicate keys or extra arguments', async (t) => {
    let args = '{ "ma\\u0072ker": "cti-tool-probe" }';
    const base = await serve(t, (request, response) => {
      request.resume(); response.end(JSON.stringify({ choices: [{ message: { tool_calls: [
        { type: 'function', function: { name: 'cti_probe_echo', arguments: args } },
      ] } }] }));
    });
    assert.equal((await probeLocalModelCapabilities(settings(base), { persist: false })).toolCallingState, 'passed');
    for (args of ['{"marker":"wrong"}', '{"marker":"wrong","marker":"cti-tool-probe"}', '{"marker":"cti-tool-probe","extra":true}']) {
      const result = await probeLocalModelCapabilities(settings(base), { persist: false });
      assert.equal(result.toolCallingState, 'text_only');
      assert.deepEqual(result.evidence?.toolNames, []);
    }
  });

  it('rejects ambiguous or incomplete tool probes through the panel route and does not retain a previous pass', async (t) => {
    const call = { type: 'function', function: { name: 'cti_probe_echo', arguments: '{"marker":"cti-tool-probe"}' } };
    const choice = { index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [call] } };
    const accepted = { choices: [choice] };
    let payload: unknown = accepted;
    const base = await serve(t, (request, response) => {
      request.resume();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
    const configured = settings(base);
    const input = { kind: 'custom', baseUrl: base, model: 'fixture-model', apiKeyAction: 'keep', apiKey: '', timeoutMs: 5000 } as const;
    const probe = () => runModelApiProbe('tools', input, undefined, () => configured);
    assert.equal((await probe()).ok, true);
    assert.equal(shouldTrustLocalApiForExecution(configured), true);
    const capabilityPath = path.join(CTI_HOME, 'runtime', 'local-model-capabilities.json');
    const before = fs.readFileSync(capabilityPath, 'utf8');
    const oldBinding = createHash('sha256').update(JSON.stringify([
      'codex-im-suite/local-model-capabilities/v2', 'chat-completions/single-tool-probe/v1', 'custom',
      `${base}/chat/completions`, configured.localAiModel, configured.localAiApiKey,
    ])).digest('hex');
    fs.writeFileSync(capabilityPath, JSON.stringify({ ...JSON.parse(before), bindingSha256: oldBinding }), 'utf8');
    assert.equal(shouldTrustLocalApiForExecution(configured), false, 'an older pass must be revalidated under the strict rule');
    fs.writeFileSync(capabilityPath, before, 'utf8');

    const invalid = [
      ['duplicate error field', `{"error":{"message":"private-peer-payload"},"error":null,"choices":[${JSON.stringify(choice)}]}`],
      ['multiple choices', { choices: [choice, { ...choice, index: 1 }] }],
      ['nonzero index', { choices: [{ ...choice, index: 1 }] }],
      ['response error', { ...accepted, error: { message: 'private-peer-payload' } }],
      ...[null, 'length', 'content_filter', 'stop'].map((finish_reason) => [`finish ${String(finish_reason)}`, { choices: [{ ...choice, finish_reason }] }]),
      ...[{ refusal: 'private-peer-payload' }, { role: 'user' }, { function_call: call.function }, { tool_calls: [] }]
        .map((patch) => [Object.keys(patch)[0], { choices: [{ ...choice, message: { ...choice.message, ...patch } }] }]),
    ] as const;
    for (const [reason, fixture] of invalid) {
      payload = fixture;
      const result = await probe();
      assert.equal(result.state, 'failed', String(reason));
      assert.equal(result.ok, false, String(reason));
      assert.equal(result.recommendedMode, 'text_only', String(reason));
      assert.equal(result.persisted, true, String(reason));
      assert.deepEqual(result.toolNames, [], String(reason));
      assert.equal(shouldTrustLocalApiForExecution(configured), false, String(reason));
      assert.doesNotMatch(JSON.stringify(result), /private-peer-payload/u);
    }
    const capability = fs.readFileSync(path.join(CTI_HOME, 'runtime', 'local-model-capabilities.json'), 'utf8');
    assert.equal(JSON.parse(capability).toolCallingState, 'failed');
    assert.doesNotMatch(capability, /private-peer-payload/u);
  });

  it('does not probe a fallback model when the panel has not selected one', async (t) => {
    let requests = 0;
    const base = await serve(t, (request, response) => { requests++; request.resume(); response.end('{}'); });
    const result = await runModelApiProbe('tools', { kind: 'custom', baseUrl: base, model: ' ', apiKeyAction: 'clear', apiKey: '', timeoutMs: 5000 });
    assert.equal(result.ok, false);
    assert.match(result.message, /填写要测试的模型/u);
    assert.equal(result.persisted, false);
    assert.equal(requests, 0);
  });

  it('does not start a cancelled capability probe or overwrite its persisted result', async (t) => {
    let calls = 0;
    const base = await serve(t, (request, response) => { request.resume(); calls++; response.end('{}'); });
    const capability = path.join(CTI_HOME, 'runtime', 'local-model-capabilities.json');
    fs.mkdirSync(path.dirname(capability), { recursive: true });
    fs.writeFileSync(capability, 'existing-probe-state', 'utf8');
    const controller = new AbortController(); controller.abort();
    const probe = probeLocalModelCapabilities as (config: Config, options: { signal: AbortSignal }) => Promise<unknown>;
    await assert.rejects(probe(settings(base), { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(capability, 'utf8'), 'existing-probe-state');
  });
});
