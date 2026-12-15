import assert from 'node:assert/strict';
import fs from 'node:fs';
import http, { type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { StreamChatParams } from 'claude-to-im/host';
import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import { loadConfig, saveConfig, type Config } from '../config.js';
import { ModelApiTransport } from '../model-api-transport.js';
import { readWorkflowStatus } from '../workflow-status.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function directory(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-api-stream-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function serve(t: TestContext, handler: (response: ServerResponse, index: number) => void) {
  const requests: Array<{ accept?: string; body: Record<string, unknown> }> = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ accept: request.headers.accept, body: JSON.parse(body) });
      handler(response, requests.length);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close(error => error ? reject(error) : resolve());
  }));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests };
}

function config(root: string, base: string): Config {
  return { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root,
    allowedWorkspaceRoots: [root], codexModelSource: 'local_api', localAiKind: 'custom',
    localAiBaseUrl: base, localAiModel: 'stream-fixture', localAiTimeoutMs: 5000, localAiStream: true };
}

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const delta = (content: string) => frame({ choices: [{ index: 0, delta: { content } }] });
const stop = frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
const done = 'data: [DONE]\r\n\r\n';
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };

function decode(chunk: string) {
  return JSON.parse(chunk.slice(6)) as { type: string; data: string };
}

async function collect(stream: ReadableStream<string>) {
  const events = [];
  for await (const chunk of stream) events.push(decode(chunk));
  return events;
}

async function resolveConfiguredHub(t: TestContext, settings: Config) {
  const previousHome = process.env.CTI_HOME;
  process.env.CTI_HOME = directory(t);
  t.after(() => {
    if (previousHome === undefined) delete process.env.CTI_HOME;
    else process.env.CTI_HOME = previousHome;
  });
  const [{ resolveProvider }, { PendingPermissions }, { JsonFileStore }, { createRuntimeTurnStorage }] = await Promise.all([
    import('../main.js'), import('../permission-gateway.js'), import('../store.js'), import('../turn-storage.js'),
  ]);
  return resolveProvider(settings, new PendingPermissions(), new JsonFileStore(new Map()), createRuntimeTurnStorage(settings));
}

function resolveHub(t: TestContext, root: string, base: string, mode: 'hybrid' | 'local_only', patch: Partial<Config> = {}) {
  return resolveConfiguredHub(t, { ...config(root, base), localLlmEnabled: true, localLlmRouterEnabled: true, localLlmRouterMode: mode, ...patch });
}

describe('compatible model API streaming', () => {
  it('sends a live preview before the peer finishes; publishes terminal text and usage once', { timeout: 8000 }, async t => {
    const root = directory(t);
    const allowDone = deferred();
    const disconnected = deferred();
    const f = await serve(t, response => {
      response.on('close', disconnected.resolve);
      response.writeHead(200, headers);
      const bytes = Buffer.from(': heartbeat\r\n\r\n' + delta('中文'), 'utf8');
      const split = bytes.indexOf(Buffer.from('中')) + 1;
      response.write(bytes.subarray(0, split));
      setImmediate(() => response.write(bytes.subarray(split, -1)));
      setImmediate(() => response.write(bytes.subarray(-1)));
      void allowDone.promise.then(() => {
        response.write(delta('预览') + stop + frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }) + done);
        // Leave the socket open: a completed SSE boundary must not wait on EOF.
      });
    });
    const configPath = path.join(root, 'config.env');
    saveConfig(config(root, f.base), configPath);
    const current = loadConfig(configPath);
    assert.equal(current.localAiStream, true);
    const reader = new CodexLocalCliProvider(current).streamChat({ sessionId: 'stream', prompt: '请回答' }).getReader();
    t.after(() => reader.cancel());
    assert.equal(decode((await reader.read()).value!).type, 'status');
    assert.deepEqual(decode((await reader.read()).value!), { type: 'preview_delta', data: '中文' });
    assert.equal(f.requests[0].body.stream, true);
    assert.match(f.requests[0].accept || '', /text\/event-stream/);
    allowDone.resolve();
    const events = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      events.push(decode(next.value));
    }
    await disconnected.promise;
    assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.data), ['中文预览']);
    assert.deepEqual(JSON.parse(events.find(e => e.type === 'result')!.data).usage, { input_tokens: 10, output_tokens: 2 });
    assert.equal(f.requests.length, 1);
  });

  it('reads a complete JSON response from the same request when the gateway ignores streaming', async t => {
    const f = await serve(t, response => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: '正常响应' } }] }));
    });
    const result = await new ModelApiTransport(config(directory(t), f.base)).complete([], { stream: true });
    assert.equal(result.text, '正常响应');
    assert.equal(f.requests.length, 1);
  });

  for (const mode of ['hybrid', 'local_only'] as const) {
    it(`keeps the selected compatible provider through the production ${mode} Hub`, { timeout: 8000 }, async t => {
      const allowDone = deferred();
      const partial = 'Codex Exec exited with code 5 只是示例';
      const f = await serve(t, response => {
        response.writeHead(200, headers);
        response.write(delta(partial));
        void allowDone.promise.then(() => response.end(stop + done));
      });
      const provider = await resolveHub(t, directory(t), f.base, mode);
      const reader = provider.streamChat({ sessionId: mode, prompt: '你好', lightChatEligible: true,
        executionRequirement: { kind: 'none', reason: 'chat', requiredToolFamilies: [] } }).getReader();
      t.after(() => reader.cancel());
      let event: ReturnType<typeof decode>;
      do {
        const next = await reader.read();
        assert.equal(next.done, false);
        event = decode(next.value!);
      } while (event.type === 'status');
      assert.deepEqual(event, { type: 'preview_delta', data: partial });
      assert.equal(f.requests[0].body.stream, true);
      allowDone.resolve();
      const events = [];
      for (let next = await reader.read(); !next.done; next = await reader.read()) events.push(decode(next.value));
      assert.deepEqual(events.map(event => event.type), ['text', 'result']);
      assert.equal(events[0].data, partial);
      assert.equal(f.requests.length, 1);
      assert.equal(readWorkflowStatus().runs.find(run => run.sessionId === mode)?.status, 'succeeded');
    });
  }

  for (const mode of ['hybrid', 'local_only'] as const) {
    it(`uses the manually selected compatible provider without streaming in ${mode}`, async (t) => {
      const f = await serve(t, (response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '来自已选模型。' } }] }));
      });
      const provider = await resolveHub(t, directory(t), f.base, mode, { localAiStream: false, lightChatFastPathTimeoutMs: 25 });
      const sessionId = `manual-json-${mode}`;
      const events = await collect(provider.streamChat({ sessionId, prompt: '你好', lightChatEligible: true,
        systemPrompt: 'Channel assistant identity:\nbot\n\nFeishu emoji presentation:\nchat',
        executionRequirement: { kind: 'none', reason: 'chat', requiredToolFamilies: [] } }));
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].body.stream, false);
      assert.ok(events.some(({ type, data }) => type === 'status' && JSON.parse(data).localProviderCapabilities?.inferenceTransport === 'chat_completions'));
      assert.deepEqual(events.filter(({ type }) => type === 'text').map(({ data }) => data), ['来自已选模型。']);
      assert.equal(events.some(({ type }) => type === 'preview_delta'), false);
      assert.equal(readWorkflowStatus().runs.find((run) => run.sessionId === sessionId)?.status, 'succeeded');
    });
  }

  it('records an actual refusal from the selected non-streaming API without a legacy fallback or success', async (t) => {
    const f = await serve(t, (response) => { response.writeHead(503); response.end('private upstream error'); });
    const provider = await resolveHub(t, directory(t), f.base, 'local_only', { localAiStream: false });
    const sessionId = 'manual-json-failed';
    const events = await collect(provider.streamChat({ sessionId, prompt: '你好', lightChatEligible: true }));
    assert.equal(f.requests.length, 1);
    assert.deepEqual(events.filter(({ type }) => ['error', 'text', 'result', 'tool_use'].includes(type)).map(({ type }) => type), ['error']);
    assert.match(events.find(({ type }) => type === 'error')!.data, /503/u);
    assert.doesNotMatch(JSON.stringify(events), /private upstream error/u);
    const run = readWorkflowStatus().runs.find((item) => item.sessionId === sessionId);
    assert.equal(run?.status, 'failed');
    assert.equal(run?.retry?.attempts, 0);
  });

  it('uses the saved Codex runtime and custom source together after reload', async (t) => {
    const f = await serve(t, (response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '来自配置指定的模型。' } }] }));
    });
    const root = directory(t);
    const configPath = path.join(root, 'config.env');
    saveConfig({ ...config(root, f.base), runtime: 'claude', localAiStream: false }, configPath);
    const original = loadConfig(configPath);
    assert.equal(original.runtime, 'claude');
    assert.equal(original.codexModelSource, 'local_api');
    saveConfig({ ...original, runtime: 'codex' }, configPath);
    const provider = await resolveConfiguredHub(t, loadConfig(configPath));
    const events = await collect(provider.streamChat({ sessionId: 'configured-codex', prompt: '你好' }));
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].body.model, 'stream-fixture');
    assert.deepEqual(events.filter(({ type }) => type === 'text').map(({ data }) => data), ['来自配置指定的模型。']);
  });

  it('forwards a post-preview disconnect and persists a failed production workflow without retrying', { timeout: 8000 }, async t => {
    const allowDisconnect = deferred();
    const f = await serve(t, response => {
      response.writeHead(200, headers);
      response.write(delta('不完整的预览'));
      void allowDisconnect.promise.then(() => response.end());
    });
    const provider = await resolveHub(t, directory(t), f.base, 'hybrid');
    const reader = provider.streamChat({ sessionId: 'hub-disconnected', prompt: '你好', lightChatEligible: true }).getReader();
    t.after(() => reader.cancel());
    let event: ReturnType<typeof decode>;
    do {
      const next = await reader.read();
      assert.equal(next.done, false);
      event = decode(next.value!);
    } while (event.type === 'status');
    assert.deepEqual(event, { type: 'preview_delta', data: '不完整的预览' });
    allowDisconnect.resolve();
    event = decode((await reader.read()).value!);
    assert.equal(event.type, 'error');
    assert.match(event.data, /未正常结束/);
    assert.equal((await reader.read()).done, true);
    const run = readWorkflowStatus().runs.find(item => item.sessionId === 'hub-disconnected');
    assert.equal(run?.status, 'failed');
    assert.equal(run?.retry?.status, 'none');
    assert.equal(run?.retry?.attempts, 0);
    assert.equal(run?.delivery, undefined);
    assert.doesNotMatch(JSON.stringify(run), /不完整的预览/);
    assert.equal(f.requests.length, 1);
  });

  for (const [name, data, message] of [
    ['missing terminal', delta('私密部分'), /未正常结束/],
    ['peer error', 'event: error\r\ndata: {"message":"private-peer"}\r\n\r\n', /无效/],
    ['tool delta', frame({ choices: [{ delta: { tool_calls: [{ function: { name: 'private-tool' } }] } }] }) + done, /不支持/],
    ['truncated finish', delta('私密部分') + frame({ choices: [{ delta: {}, finish_reason: 'length' }] }) + done, /未完成/],
    ['invalid UTF-8', Buffer.from([0xff]), /无效 UTF-8/],
    ['oversized body', delta('私密部分'.repeat(256)), /超过大小限制/],
  ] as const) {
    it(`fails closed for ${name} without returning peer content`, async t => {
      const f = await serve(t, response => { response.writeHead(200, headers); response.end(data); });
      const provider = new ModelApiTransport(config(directory(t), f.base));
      await assert.rejects(provider.complete([], { stream: true, maxResponseBytes: 512 }), (error: Error) => {
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /私密部分|private-peer|private-tool/);
        return true;
      });
      assert.equal(f.requests.length, 1);
    });
  }

  it('cancels the actual socket after a preview and never commits terminal text', { timeout: 8000 }, async t => {
    const disconnected = deferred();
    const f = await serve(t, response => {
      response.on('close', disconnected.resolve);
      response.writeHead(200, headers);
      response.write(delta('不完整'));
    });
    const abortController = new AbortController();
    const reader = new CodexLocalCliProvider(config(directory(t), f.base))
      .streamChat({ sessionId: 'cancel', prompt: '你好', abortController }).getReader();
    t.after(() => reader.cancel());
    assert.equal(decode((await reader.read()).value!).type, 'status');
    assert.equal(decode((await reader.read()).value!).type, 'preview_delta');
    abortController.abort();
    assert.equal(decode((await reader.read()).value!).type, 'error');
    assert.equal((await reader.read()).done, true);
    await disconnected.promise;
    assert.equal(f.requests.length, 1);
  });

  for (const [name, ending, terminal] of [
    ['no terminal events', '', false],
    ['choice stop only', stop, false],
    ['stream marker only', done, false],
    ['explicit unfinished choice and stream marker', frame({ choices: [{ index: 0, delta: {}, finish_reason: null }] }) + done, false],
    ['choice stop and stream marker', stop + done, true],
  ] as const) {
    it(`uses a real tool with a streaming plan: ${name}`, async t => {
      const root = directory(t);
      fs.writeFileSync(path.join(root, 'demo.txt'), '真实内容', 'utf8');
      const plan = JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: 'demo.txt' } });
      const f = await serve(t, (response, index) => {
        response.writeHead(200, headers);
        if (index === 1) response.end(delta(plan.slice(0, 12)) + delta(plan.slice(12)) + ending);
        else response.end(delta('{"action":"final_response","text":"真实内容"}') + stop + done);
      });
      const provider = new CodexLocalCliProvider(config(root, f.base));
      const params: StreamChatParams = { sessionId: 'plan', prompt: '检查项目中实际存在的说明', workingDirectory: root,
        workspacePlan: { version: 'cti-turn-workspace/v1', primaryWorkspace: { path: root, accessMode: 'read_only',
          evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [],
          resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true },
        executionRequirement: { kind: 'local_read_required', reason: 'real file', requiredToolFamilies: ['read'] } };
      const events = await collect(provider.streamChat(params));
      assert.ok(!events.some(event => event.type === 'preview_delta'));
      assert.equal(events.filter(event => event.type === 'tool_use').length, Number(terminal), JSON.stringify(events));
      if (terminal) {
        assert.equal(f.requests.length, 2);
        assert.match(events.find(event => event.type === 'tool_result')!.data, /真实内容/u);
        assert.match(events.find(event => event.type === 'text')!.data, /真实内容/u);
        assert.ok(events.some(event => event.type === 'result'));
      } else {
        assert.equal(f.requests.length, 1);
        assert.match(events.find(event => event.type === 'error')!.data, /未正常结束/);
        assert.ok(!events.some(event => event.type === 'result' || event.type === 'tool_result' || event.type === 'text'));
      }
    });
  }
});
