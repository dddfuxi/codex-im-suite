import assert from 'node:assert/strict';
import fs from 'node:fs';
import http, { type RequestListener } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { LLMProvider } from 'claude-to-im/host';

import { loadConfig, saveConfig, type Config } from '../config.js';
import { getLocalCodexProviderAdapter } from '../local-codex-provider-registry.js';
import { getLocalModelBaseUrl, probeLocalModelCapabilities } from '../local-model-capability.js';
import { LocalModelRequestError, OllamaProvider } from '../local-llm-provider.js';
import { resolveModelApiEndpoint } from '../model-api-endpoints.js';
import { ModelApiTransport } from '../model-api-transport.js';
import { observeModelTurn } from '../turn-model-usage.js';
import { UsageMeter } from '../usage-meter.js';

async function serve(t: TestContext, handler: RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

function config(baseUrl: string): Config {
  return {
    runtime: 'codex', enabledChannels: [], defaultWorkDir: process.cwd(), defaultMode: 'code',
    localAiKind: 'custom', localAiBaseUrl: baseUrl, localAiModel: 'fixture-model',
    localAiApiKey: 'fixture-only-token', localAiTimeoutMs: 5000,
  };
}

describe('compatible model API transport', () => {
  it('records each actual model attempt with unknown totals and without endpoint, prompt, error or response text', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-turn-usage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let attempts = 0;
    const base = await serve(t, (request, response) => {
      request.resume();
      if (++attempts === 1) { response.writeHead(503); response.end('private-error'); return; }
      response.end(JSON.stringify({ choices: [{ message: { content: 'private-reply' } }], usage: { prompt_tokens: 17 } }));
    });
    const meter = new UsageMeter({ ctiHome: root });
    const api = new ModelApiTransport(config(base));
    await observeModelTurn({ sessionId: 'fixture', turnId: 'turn-test', prompt: 'private-input' }, async () => {
      await assert.rejects(api.complete([]));
      await api.complete([{ role: 'user', content: 'private-input' }]);
    }, meter);
    const records = new UsageMeter({ ctiHome: root }).getRecords();
    assert.equal(attempts, 2);
    assert.deepEqual(records.map(r => [r.status, r.routeDecision, r.fallbackReason]),
      [['failed', 'primary', null], ['succeeded', 'retry', 'failed']]);
    assert.equal(records[1].inputTokens, 17);
    assert.equal(records[1].totalTokens, null);
    assert.equal(records[1].outputTokens, null);
    assert.doesNotMatch(JSON.stringify(records), /private-|127\.0\.0\.1|fixture-only-token/u);
  });

  for (const declared of [false, true]) it(`bounds actual UTF-8 response bytes with ${declared ? 'declared' : 'chunked'} HTTP framing`, async (t) => {
    let closed!: () => void; const disconnected = new Promise<void>((resolve) => { closed = resolve; });
    const base = await serve(t, (request, response) => {
      request.resume(); response.on('close', closed);
      response.writeHead(200, { 'content-type': 'application/json', ...(declared ? { 'content-length': '1000000' } : {}) });
      response.write(JSON.stringify({ choices: [{ message: { content: '私密标记'.repeat(20) } }] }));
      // Keep the response open: a byte limit must abort it instead of waiting for EOF.
    });
    await assert.rejects(new ModelApiTransport(config(base)).complete([], { maxResponseBytes: 128 }), (error: Error) => {
      assert.match(error.message, /响应超过大小限制/u); assert.doesNotMatch(error.message, /私密标记|fixture-only-token/u); return true;
    });
    await disconnected;
  });

  it('rejects malformed UTF-8 instead of accepting replacement characters from a model endpoint', async (t) => {
    const base = await serve(t, (request, response) => {
      request.resume(); response.setHeader('content-type', 'application/json');
      response.end(Buffer.concat([Buffer.from('{"choices":[{"message":{"content":"'), Buffer.from([0xff]), Buffer.from('"}}]}')]));
    });
    await assert.rejects(new ModelApiTransport(config(base)).complete([]), /无效 UTF-8/u);
  });

  it('decodes Chinese codepoints split across network chunks at the exact response byte budget', async (t) => {
    const bytes = Buffer.from(JSON.stringify({ choices: [{ message: { content: '中文往返' } }] }), 'utf8');
    const base = await serve(t, (request, response) => {
      request.resume(); response.setHeader('content-type', 'application/json');
      const split = bytes.indexOf(Buffer.from('中')) + 1;
      response.write(bytes.subarray(0, split)); setImmediate(() => response.end(bytes.subarray(split)));
    });
    const result = await new ModelApiTransport(config(base)).complete([], { maxResponseBytes: bytes.length });
    assert.equal(result.text, '中文往返');
  });

  it('rejects masked catalog and capability responses on the same HTTP boundary', async (t) => {
    const hits: string[] = [];
    const base = await serve(t, (request, response) => {
      request.resume(); hits.push(request.method!);
      response.setHeader('content-type', 'application/json');
      response.end(request.method === 'GET' ? '{"data":[],"d\\u0061ta":[{"id":"fixture-model"}]}'
        : '{"choices":[{"finish_reason":"length","finish_reason":"tool_calls","message":{"tool_calls":[{"type":"function","function":{"name":"cti_probe_echo","arguments":"{\\"marker\\":\\"cti-tool-probe\\"}"}}]}}]}');
    });
    const settings = config(base);
    assert.equal((await getLocalCodexProviderAdapter('custom').healthCheck(settings)).ok, false);
    assert.notEqual((await probeLocalModelCapabilities(settings)).toolCallingState, 'passed');
    assert.deepEqual(hits, ['GET', 'POST']);
  });

  it('stops deeply nested HTTP metadata within the byte budget', async (t) => {
    const base = await serve(t, (request, response) => {
      request.resume(); response.setHeader('content-type', 'application/json');
      response.end(`{"choices":[{"message":{"content":"ordinary fixture text"}}],"metadata":${'['.repeat(64)}0${']'.repeat(64)}}`);
    });
    await assert.rejects(new ModelApiTransport(config(base)).complete([]), { code: 'invalid_json' });
  });

  it('uses the same API root for service, version, gateway and explicit endpoint inputs', () => {
    for (const [input, root] of [
      ['', '/v1'], ['/', '/v1'], ['/v1/', '/v1'],
      ['/gateway', '/gateway/v1'], ['/gateway/v1', '/gateway/v1'],
      ['/gateway/v2/', '/gateway/v2'], ['/v1beta1', '/v1beta1'],
      ['/gateway/v1/chat/completions/', '/gateway/v1'],
      ['/gateway/v1/models', '/gateway/v1'], ['/chat/completions', ''],
    ]) {
      for (const resource of ['models', 'chat/completions'] as const) {
        assert.equal(resolveModelApiEndpoint(`http://localhost:1234${input}`, resource), `http://localhost:1234${root}/${resource}`);
      }
    }
    assert.equal(resolveModelApiEndpoint('https://example.test/gateway/v1/?api-version=fixture', 'models'), 'https://example.test/gateway/v1/models?api-version=fixture');
  });

  it('rejects invalid schemes, embedded credentials and URL fragments without echoing input', () => {
    for (const value of ['not-a-url', 'file:///private-path', 'http://user:private-value@localhost', 'https://localhost/v1#private-value']) {
      assert.throws(() => resolveModelApiEndpoint(value, 'models'), (error: Error) => {
        assert.doesNotMatch(error.message, /private-value|private-path|not-a-url/);
        return true;
      });
    }
  });

  it('loads saved custom API settings and sends actual UTF-8 requests with model, bearer and usage', async (t) => {
    const requests: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const base = await serve(t, (request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        requests.push({ url: request.url || '', auth: request.headers.authorization || '', body: JSON.parse(body) });
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ choices: [{ message: { content: '中文往返成功' } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }));
      });
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-custom-api-config-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const configPath = path.join(directory, 'config.env');
    for (const suffix of ['', '/v1/', '/gateway/v1', '/gateway/v1/chat/completions']) {
      saveConfig(config(`${base}${suffix}`), configPath);
      const loaded = loadConfig({ configPath });
      const result = await new OllamaProvider(loaded).complete([{ role: 'user', content: '验证自定义接口' }]);
      assert.equal(result.text, '中文往返成功');
      assert.equal(result.usage?.total_tokens, 6);
      const captured = requests.at(-1)!;
      assert.equal(captured.url, suffix.startsWith('/gateway') ? '/gateway/v1/chat/completions' : '/v1/chat/completions');
      assert.equal(captured.auth, 'Bearer fixture-only-token');
      assert.equal(captured.body.model, 'fixture-model');
      assert.deepEqual(captured.body.messages, [{ role: 'user', content: '验证自定义接口' }]);
    }
    assert.equal(requests.length, 4);
  });

  it('uses the same real gateway paths for health checks and structured tool probes', async (t) => {
    const paths: string[] = [];
    const base = await serve(t, (request, response) => {
      paths.push(request.url || '');
      request.resume();
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(request.method === 'GET' ? { data: [{ id: 'fixture-model' }] } : {
        choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ type: 'function', function: { name: 'cti_probe_echo', arguments: '{"marker":"cti-tool-probe"}' } }] } }],
      }));
    });
    const settings = config(`${base}/gateway/v1/chat/completions`);
    assert.equal((await getLocalCodexProviderAdapter('custom').healthCheck(settings)).ok, true);
    assert.equal((await probeLocalModelCapabilities(settings)).toolCallingState, 'passed');
    assert.equal(getLocalModelBaseUrl(settings), `${base}/gateway/v1`);
    assert.deepEqual(paths, ['/gateway/v1/models', '/gateway/v1/chat/completions']);
  });

  it('does not send a request for an already cancelled turn', async (t) => {
    let calls = 0;
    const base = await serve(t, (_request, response) => { calls++; response.end('{}'); });
    const parent = new AbortController();
    parent.abort('private cancellation reason');
    await assert.rejects(new OllamaProvider(config(base)).complete([], { signal: parent.signal }), (error: LocalModelRequestError) => {
      assert.equal(error.code, 'cancelled');
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(calls, 0);
  });

  for (const stage of ['headers', 'body'] as const) {
    it(`cancels an actual pending HTTP ${stage} request from its parent turn`, async (t) => {
      let reached!: () => void;
      const arrived = new Promise<void>((resolve) => { reached = resolve; });
      let closed!: () => void;
      const disconnected = new Promise<void>((resolve) => { closed = resolve; });
      const base = await serve(t, (request, response) => {
        request.resume();
        response.on('close', closed);
        if (stage === 'body') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write('{"choices":');
        }
        reached();
      });
      const parent = new AbortController();
      const pending = new OllamaProvider(config(base)).complete([], { signal: parent.signal });
      const rejected = assert.rejects(pending, (error: LocalModelRequestError) => error.code === 'cancelled' && error.name === 'AbortError');
      await arrived;
      parent.abort();
      await rejected;
      await disconnected;
    });
  }

  it('distinguishes a real HTTP deadline from user cancellation', async (t) => {
    const base = await serve(t, (request) => { request.resume(); });
    await assert.rejects(new OllamaProvider(config(base)).complete([], { timeoutMs: 250 }), (error: LocalModelRequestError) => error.code === 'timeout' && error.name === 'TimeoutError');
  });

  it('does not follow redirects to another model route', async (t) => {
    let redirectedCalls = 0;
    const base = await serve(t, (request, response) => {
      request.resume();
      if (request.url === '/redirect-target') { redirectedCalls++; response.end('{}'); }
      else { response.writeHead(307, { location: '/redirect-target' }); response.end(); }
    });
    await assert.rejects(new OllamaProvider(config(base)).complete([]));
    assert.equal(redirectedCalls, 0);
  });

  it('cancels the real Hub HTTP path without fallback, circuit failure or Workflow retry', async (t) => {
    const { HubLlmProvider } = await import('../main.js');
    const { JsonFileStore } = await import('../store.js');
    const { readWorkflowStatus } = await import('../workflow-status.js');
    const { readLocalLlmStatus } = await import('../local-llm-status.js');
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const base = await serve(t, (request) => { request.resume(); reached(); });
    const settings = {
      ...config(`${base}/v1`), ollamaEnabled: true, localLlmEnabled: true,
      localLlmForceHub: true, localLlmRouterEnabled: true, localLlmRouterMode: 'hybrid' as const,
      lightChatFastPathEnabled: true,
    };
    let fallbackCalls = 0;
    const fallback: LLMProvider = { streamChat: () => {
      fallbackCalls++;
      return new ReadableStream({ start(controller) { controller.close(); } });
    } };
    const hub = new HubLlmProvider(settings, new JsonFileStore(new Map()), new OllamaProvider(settings), {
      canHandleMcpBridgeFastPathV2: () => false,
    } as never, fallback, null, 'codex');
    const parent = new AbortController();
    const sessionId = 'custom-api-cancelled-hub';
    const statusBefore = readLocalLlmStatus(settings);
    const reader = hub.streamChat({
      sessionId, prompt: '你好', lightChatEligible: true,
      systemPrompt: 'Channel assistant identity:\nbot\n\nFeishu emoji presentation:\nchat',
      abortController: parent,
    }).getReader();
    const pending = (async () => { while (!(await reader.read()).done) { /* drain real workflow SSE */ } })();
    const rejected = assert.rejects(pending, (error: LocalModelRequestError) => error.code === 'cancelled');
    await arrived;
    parent.abort();
    await rejected;
    assert.equal(fallbackCalls, 0);
    assert.equal(readLocalLlmStatus(settings).routeFailures, statusBefore.routeFailures);
    const run = readWorkflowStatus().runs.find((item) => item.sessionId === sessionId);
    assert.equal(run?.status, 'cancelled');
    assert.equal(run?.events.some((event) => event.type === 'workflow.retry.policy'), false);
  });
});
