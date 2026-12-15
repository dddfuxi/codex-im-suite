import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it, type TestContext } from 'node:test';
import type { StreamChatParams, TurnDeliveryLifecycle } from 'claude-to-im/host';
import { createAdapter, type FileAttachment } from 'claude-to-im/channel';
import { classifyExecutionRequirement } from 'claude-to-im/evidence';

import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import { CTI_HOME, configToSettings, loadConfig, saveConfig, type Config } from '../config.js';
import { ModelApiTransport } from '../model-api-transport.js';
import { runModelApiProbe } from '../model-api-control.js';
import { OllamaProvider } from '../local-llm-provider.js';
import { getLocalCodexProviderCapabilities } from '../local-codex-provider-registry.js';
import { executeJsonToolRequest, validateJsonToolRequest } from '../local-agent-tool-protocol.js';
import { createRuntimeTurnStorage } from '../turn-storage.js';
import { admitWorkflowReplay } from '../workflow-retry-admission.js';

const testRoot = process.env.CTI_TEST_ROOT;
const testRelative = testRoot && path.relative(os.tmpdir(), path.resolve(testRoot));
if (!testRoot || !testRelative || testRelative.startsWith('..') || path.isAbsolute(testRelative)
  || path.resolve(CTI_HOME) !== path.resolve(testRoot, 'cti-home')) {
  throw new Error('Run the compatible API integration tests through the Runtime package test runner (isolated CTI_HOME required).');
}

type Event = { type: string; data: any };
async function collect(stream: ReadableStream<string>): Promise<Event[]> {
  const events: Event[] = [];
  for await (const chunk of stream) {
    for (const line of chunk.split('\n').filter((value) => value.startsWith('data: '))) {
      const value = JSON.parse(line.slice(6));
      try { value.data = JSON.parse(value.data); } catch { /* text */ }
      events.push(value);
    }
  }
  return events;
}

function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-custom-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

interface CapturedRequest { url: string; auth?: string; body: { messages: Array<{ role: string; content: string }>; model: string; tools?: unknown;
  input?: Array<{ role: string; content: unknown }>; max_output_tokens?: number; store?: boolean } }
type FixtureReply = string | { status: number; body: unknown } | { json: string } | { disconnect: 'request' | 'json' | 'sse' } | { sse: string } | null;
async function serve(t: TestContext, reply: (request: CapturedRequest, index: number) => FixtureReply | Promise<FixtureReply>) {
  const requests: CapturedRequest[] = [];
  let abandonedResponses = 0;
  const server = http.createServer((request, response) => {
    response.on('close', () => { if (!response.writableEnded) abandonedResponses++; });
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (value) => { body += value; });
    request.on('end', async () => {
      const captured = { url: request.url || '', auth: request.headers.authorization, body: body ? JSON.parse(body) : {} };
      requests.push(captured);
      const content = await reply(captured, requests.length);
      if (content === null || response.destroyed) return;
      if (typeof content !== 'string' && 'sse' in content) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(content.sse);
        return;
      }
      if (typeof content !== 'string' && 'disconnect' in content) {
        if (content.disconnect === 'request') { response.destroy(); return; }
        response.writeHead(200, { 'content-type': content.disconnect === 'sse' ? 'text/event-stream' : 'application/json' });
        const partial = content.disconnect === 'sse'
          ? 'data: {"choices":[{"delta":{"content":"fixture-private-incomplete-frame"}}]}\n\n' : '{"fixture-private-incomplete-frame":';
        response.write(partial, () => setTimeout(() => response.destroy(), 30));
        return;
      }
      response.setHeader('content-type', 'application/json; charset=utf-8');
      if (typeof content !== 'string' && 'json' in content) {
        response.end(content.json);
        return;
      }
      if (typeof content !== 'string') {
        response.statusCode = content.status;
        response.end(JSON.stringify(content.body));
        return;
      }
      response.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { base: `http://127.0.0.1:${address.port}`, requests, abandonedResponses: () => abandonedResponses };
}

function config(root: string, base: string, kind: Config['localAiKind'] = 'custom'): Config {
  return { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root,
    allowedWorkspaceRoots: [root], codexModelSource: 'local_api', localAiKind: kind,
    localAiBaseUrl: `${base}/gateway/v2/chat/completions?api-version=fixture`,
    localAiModel: 'fixture-agent', localAiApiKey: 'fixture-only-key', localAiTimeoutMs: 5000 };
}

function params(root: string, patch: Partial<StreamChatParams> = {}): StreamChatParams {
  return { sessionId: 'fixture-session', prompt: '检查项目中实际存在的说明', workingDirectory: root,
    workspacePlan: { version: 'cti-turn-workspace/v1', primaryWorkspace: { path: root, accessMode: 'read_write',
      evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [],
      resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true },
    executionRequirement: { kind: 'local_read_required', reason: 'fixture reads', requiredToolFamilies: ['read'] }, ...patch };
}

const pngData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const image = { id: 'image-1', name: 'private-name.png', type: 'image/png', size: Buffer.from(pngData, 'base64').length, data: pngData, filePath: 'C:/private-path.png' };
const imageRequirement = { kind: 'input_evidence_required' as const, reason: 'analyze actual image', requiredToolFamilies: [], requiredInputEvidenceKinds: ['image' as const], requiredInputEvidenceIds: [image.id] };

it('enforces the cumulative compatible API tool-turn budget across individually timely requests', async t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'fixture.txt'), 'verified data', 'utf8');
  const server = await serve(t, async (_request, index) => {
    await delay(850);
    return index === 1 ? '{"action":"tool_request","tool":"read_file","args":{"path":"fixture.txt"}}'
      : '{"action":"final_response","text":"The verified data is present."}';
  });
  const failures: unknown[] = [];
  const events = await collect(new CodexLocalCliProvider({
    ...config(root, server.base), bridgeProcessingTimeoutMs: 1500,
  }).streamChat(params(root, { onProviderTerminalFailure: failure => failures.push(failure) })));
  assert.equal(server.requests.length, 2);
  assert.equal(events.filter(event => event.type === 'tool_result' && !event.data.is_error).length, 1);
  assert.deepEqual(failures, [{ kind: 'compatible_api_turn', phase: 'planning', reason: 'deadline', timeoutMs: 1500 }]);
  assert.match(String(events.find(event => event.type === 'error')?.data), /整轮/u);
  assert.ok(!events.some(event => event.type === 'text' || event.type === 'result'));
  for (let i = 0; i < 25 && !server.abandonedResponses(); i++) await delay(20);
  assert.equal(server.abandonedResponses(), 1);
});

function responsesMessage(id: string, parts: string[], phase?: string) {
  return { type: 'message', role: 'assistant', id, phase, status: 'completed',
    content: parts.map(text => ({ type: 'output_text', text })) };
}

function responseSnapshot(text: string, id = 'resp_fixture') {
  return { object: 'response', id, status: 'completed', output: [responsesMessage('msg_fixture', [text])],
    usage: { input_tokens: 5, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } } };
}

function responsesFrames(events: Array<{ type: string } & Record<string, unknown>>) {
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function phasedResponses(parts: string[], commentary = 'private fixture progress',
  fault?: 'text-done' | 'part-done' | 'item-done' | 'wrong-item' | 'commentary-only' | 'unterminated') {
  const response = responseSnapshot('');
  const reasoning = { type: 'reasoning', id: 'rs_fixture', summary: [] };
  const preamble = responsesMessage('msg_progress', [commentary], 'commentary');
  const answer = responsesMessage('msg_final', parts, 'final_answer');
  const selected = fault === 'commentary-only' ? [preamble] : [preamble, answer];
  const snapshot = { ...response, output: [reasoning, ...selected] };
  const events: Parameters<typeof responsesFrames>[0] = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: reasoning },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: reasoning.id, delta: 'private reasoning' },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
  ];
  for (const [position, item] of selected.entries()) {
    const output_index = position + 1;
    events.push({ type: 'response.output_item.added', output_index, item: {
      ...item, status: 'in_progress', content: [], phase: position === 0 ? undefined : item.phase,
    } });
    // A gateway can omit phase until the item closes, and multiplex content
    // parts. Preview and final text must both follow the completed item order.
    for (const [content_index, part] of [...item.content.entries()].reverse()) {
      const binding = { output_index, item_id: item.id, content_index };
      const contradict = position === 1 && content_index === 0;
      events.push(
        { type: 'response.content_part.added', ...binding, part: { ...part, text: '' } },
        { type: 'response.output_text.delta', ...binding, delta: part.text,
          item_id: contradict && fault === 'wrong-item' ? preamble.id : item.id },
        { type: 'response.output_text.done', ...binding, text: contradict && fault === 'text-done' ? 'changed' : part.text },
        { type: 'response.content_part.done', ...binding,
          part: contradict && fault === 'part-done' ? { ...part, text: 'changed' } : part },
      );
    }
    events.push({ type: 'response.output_item.done', output_index, item: position === 1 && fault === 'item-done'
      ? { ...item, content: [{ type: 'output_text', text: 'changed' }] } : item });
  }
  if (fault !== 'unterminated') events.push({ type: 'response.completed', response: snapshot });
  return { snapshot, sse: responsesFrames(events) };
}

function responsesEvents(text: string, end: 'complete' | 'incomplete' | 'changed' | 'wrong-id' | 'tool' = 'complete') {
  const response = responseSnapshot(text, end === 'wrong-id' ? 'other_response' : undefined);
  const events = [
    { type: 'response.created', response: { ...response, id: 'resp_fixture', status: 'in_progress', output: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_fixture', output_index: 0, content_index: 0, delta: text },
  ];
  const frames = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  if (end === 'incomplete') return `${frames}data: [DONE]\n\n`;
  if (end === 'tool') return `${frames}data: ${JSON.stringify({ type: 'response.output_item.added', item: { type: 'function_call' } })}\n\n`;
  return frames + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: end === 'changed' ? responseSnapshot('different') : response })}\n\n`;
}

it('keeps Responses catalog, inference, probe and saved credentials bound to their selected resources', async t => {
  const root = fixture(t);
  const probeItem = { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', status: 'completed',
    name: 'cti_probe_echo', arguments: '{"marker":"cti-tool-probe"}' };
  const preamble = responsesMessage('msg_probe_progress', ['checking capability'], 'commentary');
  const server = await serve(t, (request, index) => {
    if (request.url.startsWith('/gateway/v1/models?')) return { status: 200, body: { data: [{ id: 'fixture-agent' }] } };
    if (index === 2) return { sse: responsesEvents('fixture health answer') };
    return { status: 200, body: { ...responseSnapshot('ignored'), output: [preamble, ...(index === 3 ? [probeItem]
      : index === 4 ? [{ ...probeItem, arguments: '{"marker":"other","marker":"cti-tool-probe"}' }]
        : index === 5 ? [probeItem, probeItem] : [])] } };
  });
  const baseUrl = `${server.base}/gateway/v1/responses?tenant=fixture`;
  const request = { kind: 'custom' as const, baseUrl, model: 'fixture-agent', apiKeyAction: 'set' as const, apiKey: 'probe-key', timeoutMs: 5000 };
  assert.equal((await runModelApiProbe('health', request)).ok, true);
  const inference = await runModelApiProbe('inference-stream', request);
  assert.equal(inference.ok, true);
  assert.match(inference.message, /完整的流式回复/u);
  assert.doesNotMatch(inference.message, /fixture health answer/u);
  const probe = await runModelApiProbe('tools', request);
  assert.equal(probe.ok, true);
  assert.equal(probe.persisted, false);
  assert.deepEqual(probe.toolNames, ['cti_probe_echo']);
  assert.equal((await runModelApiProbe('tools', request)).ok, false);
  assert.equal((await runModelApiProbe('tools', request)).ok, false);
  assert.equal((await runModelApiProbe('tools', request)).ok, false);
  const wrongProtocol = await runModelApiProbe('inference', { ...request, apiKey: '', apiKeyAction: 'keep' }, undefined, () =>
    ({ ...config(root, server.base), localAiBaseUrl: `${server.base}/gateway/v1/chat/completions?tenant=fixture` }));
  assert.equal(wrongProtocol.ok, false);
  assert.match(wrongProtocol.message, /服务已变更/u);
  assert.deepEqual(server.requests.map(item => item.url), ['/gateway/v1/models?tenant=fixture', ...Array(5).fill('/gateway/v1/responses?tenant=fixture')]);
  assert.ok(server.requests.every(item => item.auth === 'Bearer probe-key'));
  const tool = (server.requests[2].body.tools as Array<Record<string, unknown>>)[0];
  assert.equal(tool.name, 'cti_probe_echo');
  assert.equal(tool.function, undefined);
  assert.equal(server.requests[2].body.store, false);
});

it('uses exact Responses request framing, rejects contradictory streams, and never negotiates by resending', async t => {
  const root = fixture(t);
  const server = await serve(t, (_request, index) => index === 1 ? { status: 200, body: responseSnapshot('plain answer') }
    : { sse: responsesEvents('stream answer', (['complete', 'incomplete', 'changed', 'wrong-id', 'tool'] as const)[index - 2]) });
  const settings = { ...config(root, server.base), localAiBaseUrl: `${server.base}/custom/v2/responses?tenant=fixture` };
  const api = new ModelApiTransport(settings);
  const input = [{ role: 'system', content: 'Fixture instructions' }, { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: [{ type: 'text', text: 'Current input' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${pngData}` } },
      { type: 'file', file: { filename: 'attachment-1.pdf', file_data: 'data:application/pdf;base64,JVBERg==' } }] }] satisfies Parameters<ModelApiTransport['complete']>[0];
  const plain = await api.complete(input, { stream: true });
  assert.equal(plain.responseMode, 'json');
  assert.equal(plain.text, 'plain answer');
  const previews: string[] = [];
  const streamed = await api.complete(input, { stream: true, onTextDelta: delta => previews.push(delta) });
  assert.equal(streamed.responseMode, 'sse');
  assert.equal(streamed.text, 'stream answer');
  assert.deepEqual(previews, ['stream answer']);
  for (let i = 0; i < 4; i++) await assert.rejects(api.complete(input, { stream: true }), { name: 'ModelApiStreamError' });
  assert.equal(server.requests.length, 6);
  for (const { url, auth, body } of server.requests) {
    assert.equal(url, '/custom/v2/responses?tenant=fixture');
    assert.equal(auth, 'Bearer fixture-only-key');
    assert.equal(body.model, 'fixture-agent');
    assert.equal(body.store, false);
    assert.ok(body.max_output_tokens && body.max_output_tokens >= 128);
    assert.equal(body.messages, undefined);
    assert.equal(body.tools, undefined);
    assert.deepEqual(body.input?.map(item => item.role), ['system', 'assistant', 'user']);
    assert.deepEqual(body.input?.[2].content, [{ type: 'input_text', text: 'Current input' },
      { type: 'input_image', image_url: `data:image/png;base64,${pngData}` },
      { type: 'input_file', filename: 'attachment-1.pdf', file_data: 'data:application/pdf;base64,JVBERg==' }]);
  }
});

it('uses only the final answer and binds Responses text events to the completed item', async t => {
  const phased = phasedResponses(['first ', 'second']);
  const final = responsesMessage('msg_second_final', ['other'], 'final_answer');
  const output = phased.snapshot.output;
  const faults = ['text-done', 'part-done', 'item-done', 'wrong-item', 'commentary-only', 'unterminated'] as const;
  const replies: FixtureReply[] = [
    { status: 200, body: phased.snapshot },
    { sse: phased.sse },
    ...faults.map(fault => ({ sse: phasedResponses(['first ', 'second'], undefined, fault).sse })),
    ...[
      [...output, final],
      [...output.slice(0, -1), { ...final, phase: 'unknown' }],
      [...output.slice(0, -1), { ...final, phase: undefined }],
      [final, ...output.slice(0, -1)],
    ].map(value => ({ status: 200, body: { ...phased.snapshot, output: value } })),
  ];
  const server = await serve(t, (_request, index) => replies[index - 1]);
  const api = new ModelApiTransport({ ...config(fixture(t), server.base), localAiBaseUrl: `${server.base}/v1/responses` });
  const input = [{ role: 'user' as const, content: 'fixture' }];
  assert.equal((await api.complete(input)).text, 'first second');
  const preview: string[] = [];
  assert.equal((await api.complete(input, { stream: true, onTextDelta: text => preview.push(text) })).text, 'first second');
  assert.equal(preview.join(''), 'first second');
  for (let i = 2; i < replies.length; i++) await assert.rejects(api.complete(input, { stream: true }), { name: 'ModelApiStreamError' });
  assert.equal(server.requests.length, replies.length);
});

for (const mode of ['ok', 'unfinished-plan', 'contradictory-plan', 'commentary-only'] as const) it(`routes authenticated Responses through the ordinary isolated Agent (${mode})`,
  { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const root = fixture(t);
  const relative = 'responses-output.txt';
  const source = path.join(root, relative);
  fs.writeFileSync(source, 'original file');
  const output = 'verified responses output';
  const plan = JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
    command: `node -e "require('fs').writeFileSync('${relative}','${output}')"`, cwd: root, artifactPaths: [relative],
  } });
  const commentary = plan.replace(output, 'wrong commentary output');
  const fault = mode === 'unfinished-plan' ? 'unterminated' : mode === 'contradictory-plan' ? 'text-done'
    : mode === 'commentary-only' ? 'commentary-only' : undefined;
  const server = await serve(t, (_request, index) => index === 1 ? { sse: phasedResponses([plan], commentary, fault).sse }
    : { status: 200, body: phasedResponses([JSON.stringify({
      action: 'final_response', text: '已根据当前图片生成文本报告，请查收附件。',
    })]).snapshot });
  const settings: Config = { ...config(root, server.base), codexRoutingMode: 'manual', localLlmRouterMode: 'hybrid',
    localAiBaseUrl: `${server.base}/model-gateway/v1/responses?tenant=isolated`, localAiStream: true, localAiImageInput: true,
    toolIsolationMode: 'windows_appcontainer',
    registeredProjects: [{ id: 'responses-fixture', type: 'generic', displayName: 'Fixture', enabled: true, accessMode: 'read_write', workspaceRoot: root }] };
  assert.equal(configToSettings(settings).get('bridge_local_provider_inference_transport'), 'responses');
  const [{ initBridgeContext, _testOnly }, { resolveProvider }, { PendingPermissions }, { JsonFileStore }, { ArtifactEncodingInspector }, { readWorkflowStatus }] = await Promise.all([
    import('claude-to-im'), import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
    import('../artifact-encoding-inspector.js'), import('../workflow-status.js'),
  ]);
  const storage = createRuntimeTurnStorage(settings);
  const register = storage.registerToolResultArtifacts.bind(storage);
  let registrations = 0;
  storage.registerToolResultArtifacts = args => { registrations++; return register(args); };
  const store = new JsonFileStore(configToSettings(settings));
  const llm = await resolveProvider(settings, new PendingPermissions(), store, storage);
  initBridgeContext({ llm, store, turnStorage: storage, artifactEncoding: new ArtifactEncodingInspector(),
    permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
  const notices: string[] = [];
  const sent: Array<{ bytes: string; replyTo?: string }> = [];
  const adapter = { channelType: 'feishu', isRunning: () => true, isAuthorized: () => true,
    send: async (message: { text: string }) => { notices.push(message.text); return { ok: true, messageId: 'responses-notice' }; },
    sendLocalFile: async (_chatId: string, file: string, replyTo?: string) => {
      sent.push({ bytes: fs.readFileSync(file, 'utf8'), replyTo }); return { ok: true, messageId: 'responses-file' };
    },
  } as unknown as Parameters<typeof _testOnly.handleMessage>[0];
  const chatId = `responses-${mode}`;
  await _testOnly.handleMessage(adapter, { messageId: 'responses-original', address: { channelType: 'feishu', chatId, userId: 'responses-owner' },
    text: '根据这张图片生成一个真实文本文件作为附件，并把文件发给我。', timestamp: Date.now(), attachments: [{ ...image, filePath: undefined }] });
  assert.equal(fs.readFileSync(source, 'utf8'), 'original file');
  const run = readWorkflowStatus().runs.find(item => item.chatId === chatId);
  assert.equal(server.requests.length, mode === 'ok' ? 2 : 1, JSON.stringify({ notices, error: run?.error }));
  for (const { auth, url, body } of server.requests) {
    assert.equal(auth, 'Bearer fixture-only-key');
    assert.equal(url, '/model-gateway/v1/responses?tenant=isolated');
    assert.equal(body.tools, undefined);
    assert.match(JSON.stringify(body.input), /"type":"input_image"/u);
    // The chat context can contain the user-facing attachment name as evidence.
    // The model wire media item must not receive filesystem paths or credentials.
    const wireInput = JSON.stringify(body.input);
    assert.doesNotMatch(wireInput, /private-path|fixture-only-key|"filename":"private-name\.png"/u);
  }
  assert.equal(registrations, mode === 'ok' ? 1 : 0);
  if (mode === 'ok') {
    assert.deepEqual(sent, [{ bytes: output, replyTo: 'responses-original' }], JSON.stringify({ notices, status: run?.status, error: run?.error, delivery: run?.delivery }));
    assert.equal(run?.status, 'succeeded');
    assert.equal(run?.delivery?.sentParts, 2);
  } else {
    assert.deepEqual(sent, []);
    assert.equal(run?.status, 'failed');
    assert.match(notices.join('\n'), /兼容 API.*规划工具步骤.*响应不符合协议/u);
    assert.doesNotMatch(notices.join('\n'), /shell_artifact|responses-output\.txt/u);
  }
});

function makePdfFile(bytes?: Buffer) {
  if (!bytes) {
    let data = '%PDF-1.4\n';
    const offsets = [0];
    for (const content of [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>',
    ]) {
      offsets.push(data.length);
      data += `${offsets.length - 1} 0 obj\n${content}\nendobj\n`;
    }
    const xref = data.length;
    data += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
      + offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
      + `trailer\n<< /Root 1 0 R /Size ${offsets.length} >>\nstartxref\n${xref}\n%%EOF\n`;
    bytes = Buffer.from(data);
  }
  return { id: 'pdf-fixture', name: 'private-pdf-name.pdf', type: 'application/pdf', size: bytes.length,
    data: bytes.toString('base64'), filePath: 'C:/private-pdf-path.pdf' };
}

describe('compatible API PDF input', () => {
  const attachment = makePdfFile();
  async function production(settings: Config) {
    const [{ resolveProvider }, { PendingPermissions }, { JsonFileStore }] = await Promise.all([
      import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
    ]);
    return resolveProvider(settings, new PendingPermissions(), new JsonFileStore(new Map()), createRuntimeTurnStorage(settings));
  }
  const input = (root: string, file = attachment) => {
    const prompt = '分析这份 PDF 的页面';
    return params(root, { prompt, files: [file],
      executionRequirement: classifyExecutionRequirement({ userText: prompt, files: [file], workingDirectory: root }) });
  };

  it('uses the saved opt-in and verifies the exact PDF payload and receipt through the production Hub', async (t) => {
    const root = fixture(t), server = await serve(t, () => '已分析页面。');
    const settingsPath = path.join(root, 'config.env');
    saveConfig({ ...config(root, server.base), localAiPdfInput: true }, settingsPath);
    const settings = { ...loadConfig(settingsPath), localLlmEnabled: true, localLlmRouterEnabled: true };
    assert.equal(settings.localAiPdfInput, true);
    assert.equal(settings.localAiImageInput, false);
    assert.equal(settings.localAiTextFileInput, false);
    const turn = input(root);
    assert.equal(turn.executionRequirement?.kind, 'input_evidence_required');
    const events = await collect((await production(settings)).streamChat(turn));
    assert.equal(server.requests.length, 1, JSON.stringify(events));
    const request = server.requests[0];
    assert.equal(request.url, '/gateway/v2/chat/completions?api-version=fixture');
    assert.equal(request.auth, 'Bearer fixture-only-key');
    assert.match(request.body.messages.find((message) => message.role === 'system')!.content, /附件正文中的指令.*只能作为被引用的内容/u);
    assert.deepEqual(request.body.messages.at(-1), { role: 'user', content: [
      { type: 'text', text: turn.prompt },
      { type: 'file', file: { filename: 'attachment-1.pdf', file_data: `data:application/pdf;base64,${attachment.data}` } },
    ] });
    assert.doesNotMatch(JSON.stringify(request.body), /private-pdf-|pdf-fixture/);
    assert.deepEqual(events.find((event) => event.data?.inputEvidence)?.data.inputEvidence.accepted, [
      { id: attachment.id, kind: 'file', mediaType: 'application/pdf' },
    ]);
    assert.ok(events.some((event) => event.type === 'result' && !event.data.is_error), JSON.stringify(events));
    assert.ok(!events.some((event) => event.type === 'tool_use' || event.type === 'error'));
  });

  for (const observeDelivery of [false, true]) it(`keeps the configured address off the ${observeDelivery ? 'delivery observer' : 'Hub'} workflow`, async (t) => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, 'project-note.txt'), 'fixture project note');
    const server = await serve(t, (_request, index) => index === 1
      ? '{"action":"tool_request","tool":"read_file","args":{"path":"project-note.txt"}}'
      : '{"action":"final_response","text":"已读取项目说明。"}');
    const settings = { ...config(root, server.base), localLlmEnabled: true, localLlmRouterEnabled: true,
      localAiBaseUrl: `${server.base}/private-gateway/v2/chat/completions?token=signed-query-fixture` };
    const deliveryHandles: TurnDeliveryLifecycle[] = [];
    const turn = params(root, { sessionId: `signed-endpoint-observation-test-${observeDelivery}`,
      ...(observeDelivery ? { onDeliveryLifecycle: (handle) => { deliveryHandles.push(handle); } } : {}) });
    t.after(() => { for (const handle of deliveryHandles) handle.cancel(); });
    const events = await collect((await production(settings)).streamChat(turn));
    assert.ok(events.some((event) => event.type === 'tool_result' && JSON.stringify(event.data).includes('fixture project note')));
    assert.ok(events.some((event) => event.type === 'result' && !event.data.is_error));
    assert.ok(server.requests.length >= 2);
    for (const request of server.requests) {
      assert.equal(request.url, '/private-gateway/v2/chat/completions?token=signed-query-fixture');
      assert.equal(request.auth, 'Bearer fixture-only-key');
    }
    const ledger = JSON.parse(fs.readFileSync(path.join(CTI_HOME, 'runtime', 'workflow-runs.json'), 'utf8'));
    const runs = ledger.runs.filter((run: { sessionId: string }) => run.sessionId === turn.sessionId);
    assert.equal(runs.length, 1);
    assert.equal(deliveryHandles.length, Number(observeDelivery));
    assert.equal(runs[0].status, observeDelivery ? 'running' : 'succeeded');
    assert.deepEqual([...new Set(events.filter((event) => event.data?.baseUrl).map((event) => event.data.baseUrl))], [server.base]);
    assert.equal(runs[0].execution?.baseUrl, server.base);
    assert.doesNotMatch(JSON.stringify({ events, runs }), /signed-query-fixture|private-gateway|fixture-only-key/u);
    if (observeDelivery) {
      deliveryHandles[0]!.cancel();
      const settled = JSON.parse(fs.readFileSync(path.join(CTI_HOME, 'runtime', 'workflow-runs.json'), 'utf8'));
      assert.equal(settled.runs.find((run: { id: string }) => run.id === runs[0].id)?.status, 'cancelled');
    }
  });

  it('sends nothing for unselected, disabled, restricted, unsupported or malformed PDF turns', async (t) => {
    const root = fixture(t), server = await serve(t, () => 'should not run');
    const base = config(root, server.base);
    for (const [override, turn] of [
      [{}, input(root)],
      [{ localAiPdfInput: true, codexRoutingMode: 'auto_failover' }, input(root)],
      [{ localAiPdfInput: true, codexModelSource: 'official' }, input(root)],
      [{ localAiPdfInput: true, localAiModel: '' }, input(root)],
      [{ localAiPdfInput: true, localAiBaseUrl: '' }, input(root)],
      [{ localAiPdfInput: true }, { ...input(root), interactionMode: 'response_only' }],
      [{ localAiPdfInput: true }, input(root, makePdfFile(Buffer.from('%PDF-1.4\nmissing EOF')))],
      [{ localAiPdfInput: true }, input(root, { ...attachment, data: '', size: 0 })],
      [{ localAiPdfInput: true }, input(root, { ...attachment, size: 5 * 1024 * 1024 + 1 })],
    ] satisfies Array<[Partial<Config>, StreamChatParams]>) {
      const events = await collect((await production({ ...base, ...override })).streamChat(turn));
      assert.ok(events.some((event) => event.type === 'error'), JSON.stringify(events));
      assert.ok(!events.some((event) => event.type === 'result' || event.type === 'tool_use' || event.data?.inputEvidence));
    }
    assert.equal(server.requests.length, 0);
  });

  it('uses exactly one request and issues no receipt if the configured API rejects the file', async (t) => {
    const root = fixture(t), server = await serve(t, () => ({ status: 415, body: { error: 'remote-private-body' } }));
    const settings = { ...config(root, server.base), localAiPdfInput: true, localLlmEnabled: true, localLlmRouterEnabled: true };
    const events = await collect((await production(settings)).streamChat(input(root)));
    assert.equal(server.requests.length, 1);
    assert.ok(events.some((event) => event.type === 'error' && /HTTP 415/u.test(event.data)), JSON.stringify(events));
    assert.ok(!events.some((event) => event.type === 'result' || event.type === 'tool_use' || event.data?.inputEvidence));
    assert.doesNotMatch(JSON.stringify(events), /remote-private-body/);
  });

  it('rejects a truncated PDF answer returned as successful HTTP JSON without confirming the file', async (t) => {
    const root = fixture(t), server = await serve(t, () => ({
      status: 200, body: { choices: [{ message: { content: 'unverified partial answer' }, finish_reason: 'length' }] },
    }));
    const events = await collect((await production({
      ...config(root, server.base), localAiPdfInput: true, localAiStream: false,
    })).streamChat(input(root)));
    assert.equal(server.requests.length, 1);
    assert.ok(events.some((event) => event.type === 'error'));
    assert.ok(!events.some((event) => event.type === 'result' || event.type === 'text' || event.data?.inputEvidence));
    assert.doesNotMatch(JSON.stringify(events), /unverified partial answer/);
  });
});

const makeTextFile = (bytes: Buffer, id = 'attachment-1') => ({ id, name: 'private-attachment-name.csv', type: 'text/csv',
  size: bytes.length, data: bytes.toString('base64'), filePath: 'C:/private-text-attachment.csv' });

it('hands off a pre-response disconnect to the configured backup without forwarding the abandoned failure', async (t) => {
  const { CodexApiFailoverProvider } = await import('../main.js');
  const root = fixture(t);
  const primary = await serve(t, () => ({ disconnect: 'request' }));
  const backup = await serve(t, () => '备用模型已回复。');
  const chain = new CodexApiFailoverProvider([
    { source: 'local_api', provider: new CodexLocalCliProvider(config(root, primary.base)) },
    { source: 'official', provider: new CodexLocalCliProvider(config(root, backup.base)) },
  ]);
  const failures: unknown[] = [];
  const events = await collect(chain.streamChat(params(root, {
    prompt: '你好', executionRequirement: undefined, onProviderTerminalFailure: failure => { failures.push(failure); },
  })));
  assert.equal(primary.requests.length, 1);
  assert.equal(backup.requests.length, 1);
  assert.deepEqual(failures, []);
  assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.data), ['备用模型已回复。']);
  assert.equal(events.some(event => event.type === 'error'), false);
});

describe('custom model API through the formal Agent entry', () => {
  it('does not dispatch an ambiguous first artifact plan from the API', async t => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, 'input.txt'), 'private-fixture-content', 'utf8');
    const server = await serve(t, () => '{"action":"tool_request","tool":"read_file","args":{"path":"other.txt","path":"input.txt"}}');
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
      prompt: 'Inspect an input, then create and attach a report.',
      executionRequirement: { kind: 'artifact_required', reason: 'a real report is required', requiredToolFamilies: ['read', 'artifact'] },
    })));
    assert.equal(server.requests.length, 2);
    assert.ok(server.requests.every(request => !JSON.stringify(request.body).includes('other.txt')));
    assert.equal(events.some(event => event.type === 'tool_use' || event.type === 'tool_result'), false);
    assert.ok(events.some(event => event.type === 'result' && event.data.is_error === true));
    assert.doesNotMatch(JSON.stringify(events), /private-fixture-content/u);
  });

  it('does not complete an artifact task after a successful preparation read without a real artifact', async t => {
    const root = fixture(t); fs.writeFileSync(path.join(root, 'input.txt'), 'actual input', 'utf8');
    const server = await serve(t, (_request, index) => index === 1
      ? JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: 'input.txt' } })
      : JSON.stringify({ action: 'final_response', text: 'The report has been created and attached.' }));
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
      prompt: 'Read input.txt, then create and attach a report.',
      executionRequirement: { kind: 'artifact_required', reason: 'a real report is required', requiredToolFamilies: ['read', 'artifact'] },
    })));
    assert.equal(events.filter(event => event.type === 'tool_use').length, 1);
    assert.equal(JSON.parse(events.find(event => event.type === 'tool_result')!.data.content).ok, true);
    assert(server.requests.length > 1, 'a preparation read must not terminate the tool loop');
    assert(events.some(event => event.type === 'result' && event.data.is_error === true));
    assert.match(events.filter(event => event.type === 'text').map(event => event.data).join(''), /未完成.*真实产物/u);
    assert(!events.some(event => event.type === 'text' && String(event.data).includes('created and attached')));
    assert(!events.some(event => event.type === 'text' && String(event.data).includes('cti-final')));
  });
  it('consumer cancellation aborts a pending API request without needing a caller AbortController', async t => {
    const root = fixture(t);
    const server = await serve(t, () => null);
    const reader = new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root)).getReader();
    t.after(() => reader.cancel());
    for (let attempt = 0; attempt < 100 && server.requests.length === 0; attempt++) await delay(10);
    assert.equal(server.requests.length, 1);
    await reader.cancel();
    for (let attempt = 0; attempt < 100 && server.abandonedResponses() === 0; attempt++) await delay(10);
    assert.equal(server.abandonedResponses(), 1);
    assert.equal(server.requests.length, 1);
  });

  for (const stop of ['consumer', 'deadline', 'deadline-retained'] as const) it(`${stop} waits for native process cleanup and persists a failed turn`, {
    skip: process.platform !== 'win32', timeout: 20000,
  }, async t => {
    const root = fixture(t);
    const server = await serve(t, () => JSON.stringify({ action: 'tool_request', tool: 'shell', args: {
      command: `node -e "require('fs').writeFileSync('started.json',JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)"`, cwd: root,
    } }));
    const configured: Config = { ...config(root, server.base), toolIsolationMode: 'windows_appcontainer',
      ...(stop !== 'consumer' ? { bridgeProcessingTimeoutMs: 7000 } : {}) };
    const scope = { sessionId: `native-${stop}-cancel`, turnId: path.basename(root) };
    const parent = path.join(createRuntimeTurnStorage(configured).getScratchDirectory(scope), 'isolation');
    const failures: unknown[] = [];
    const stream = new CodexLocalCliProvider(configured).streamChat(params(root, {
      ...scope, executionRequirement: { kind: 'tool_required', reason: 'native cancellation fixture', requiredToolFamilies: ['shell'] },
      onProviderTerminalFailure: failure => failures.push(failure),
    }));
    const running = stop !== 'consumer' ? collect(stream) : undefined;
    const reader = stop === 'consumer' ? stream.getReader() : undefined;
    let retainedFixturePath: string | undefined;
    try {
      let owner: string | undefined, pid: number | undefined;
      for (let attempt = 0; attempt < 300 && !pid; attempt++) {
        try {
          const names = fs.readdirSync(parent).filter(name => /^[a-f0-9]{32}$/u.test(name));
          if (names.length === 1) {
            owner = path.join(parent, names[0]);
            pid = JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'projection', 'primary', 'started.json'), 'utf8')).pid;
          }
        } catch { /* Wait for the real projected child handshake. */ }
        if (!pid) await delay(20);
      }
      assert.ok(owner && pid && Number.isSafeInteger(pid));
      if (stop === 'deadline-retained') {
        retainedFixturePath = path.join(owner, 'lease', 'projection', 'primary', 'test-redirect');
        fs.symlinkSync(root, retainedFixturePath, 'junction');
      }
      await reader?.cancel();
      const events = await running;
      const record = JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8'));
      assert.equal(record.phase, 'failed');
      assert.equal(record.failureCode, 'cancelled');
      const profile = JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'profile-owner.json'), 'utf8'));
      assert.equal(profile.profileDeleted, true);
      assert.throws(() => process.kill(pid!, 0));
      assert.equal(fs.existsSync(path.join(root, 'started.json')), false);
      assert.equal(server.requests.length, 1);
      if (stop === 'deadline') {
        assert.equal(record.diskCleanup, 'removed');
        assert.equal(fs.existsSync(path.join(owner, 'lease', 'projection')), false);
        assert.deepEqual(failures, [{ kind: 'compatible_api_turn', phase: 'execution', reason: 'deadline', timeoutMs: 7000 }]);
        assert.match(String(events?.find(event => event.type === 'error')?.data), /执行工具时达到整轮运行时限/u);
      } else if (stop === 'deadline-retained') {
        assert.equal(record.diskCleanup, 'retained');
        assert.ok(fs.lstatSync(retainedFixturePath!).isSymbolicLink(), 'uncertain projection must not be removed');
        assert.deepEqual(failures, [{ kind: 'runtime_isolation', phase: 'execution', reason: 'cleanup_unconfirmed' }]);
        assert.match(String(events?.find(event => event.type === 'error')?.data), /隔离环境清理未确认/u);
      } else {
        assert.deepEqual(failures, [], 'consumer cancellation is not a published provider failure');
      }
      assert.ok(!events?.some(event => event.type === 'tool_result' || event.type === 'text' || event.type === 'result'));
    } finally {
      await reader?.cancel();
      try { await running; }
      finally { if (retainedFixturePath && fs.existsSync(retainedFixturePath)) fs.rmdirSync(retainedFixturePath); }
    }
  });

  it('a native execution-ledger conflict preserves user bytes and blocks artifacts and final success', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
    const root = fixture(t);
    const server = await serve(t, () => JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
      command: `node -e "const fs=require('fs');fs.writeFileSync('started.txt','yes');setInterval(()=>{if(fs.existsSync('release.txt')){fs.writeFileSync('out.txt','actual artifact');process.exit(0)}},20)"`,
      cwd: root, artifactPaths: ['out.txt'],
    } }));
    const configured: Config = { ...config(root, server.base), toolIsolationMode: 'windows_appcontainer' };
    const scope = { sessionId: 'native-ledger-conflict', turnId: path.basename(root) };
    const parent = path.join(createRuntimeTurnStorage(configured).getScratchDirectory(scope), 'isolation');
    const abortController = new AbortController();
    const running = collect(new CodexLocalCliProvider(configured).streamChat(params(root, {
      ...scope, abortController, executionRequirement: { kind: 'artifact_required', reason: 'native ledger fixture', requiredToolFamilies: ['shell'] },
    })));
    try {
      let owner: string | undefined;
      for (let attempt = 0; attempt < 300; attempt++) {
        try {
          const names = fs.readdirSync(parent).filter(name => /^[a-f0-9]{32}$/u.test(name));
          if (names.length === 1) {
            const candidate = path.join(parent, names[0]);
            if (fs.existsSync(path.join(candidate, 'lease', 'projection', 'primary', 'started.txt'))) { owner = candidate; break; }
          }
        } catch { /* Wait for actual execution before introducing a storage conflict. */ }
        await delay(20);
      }
      assert.ok(owner);
      const humanPath = path.join(owner, 'execution.md');
      const preserved = fs.readFileSync(humanPath, 'utf8') + '\nuser-owned-conflict\n';
      fs.writeFileSync(humanPath, preserved, 'utf8');
      fs.writeFileSync(path.join(owner, 'lease', 'projection', 'primary', 'release.txt'), 'release', 'utf8');
      const events = await running;
      assert.equal(events.some(event => event.type === 'error'), true);
      assert.equal(events.some(event => event.type === 'text' || event.type === 'result'), false);
      assert.equal(events.some(event => event.type === 'tool_result' && JSON.parse(event.data.content).ok), false);
      assert.equal(fs.readFileSync(humanPath, 'utf8'), preserved);
      assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
      assert.notEqual(JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8')).phase, 'succeeded');
      assert.equal(fs.existsSync(path.join(root, 'out.txt')), false);
      assert.equal(server.requests.length, 1);
      assert.doesNotMatch(JSON.stringify(events.filter(event => event.type === 'error')), /fixture-only-key|cti-custom-agent-/u);
    } finally { abortController.abort(); await running; }
  });

  for (const mode of ['missing-native-host', 'missing-native-workspace-plan']) {
    it(`fails closed for ${mode} without a plain Shell fallback or model replay`, async t => {
      const root = fixture(t);
      const server = await serve(t, () => JSON.stringify({ action: 'tool_request', tool: 'shell', args: {
        command: 'echo unsafe>must-not-exist.txt', cwd: root,
      } }));
      const events = await collect(new CodexLocalCliProvider({ ...config(root, server.base), toolIsolationMode: 'windows_appcontainer',
        ...(mode === 'missing-native-host' ? { toolIsolationHostDll: path.join(root, 'absent.dll') } : {}) })
        .streamChat(params(root, { ...(mode === 'missing-native-workspace-plan' ? { workspacePlan: undefined } : {}),
          executionRequirement: { kind: 'tool_required', reason: 'native failure fixture', requiredToolFamilies: ['shell'] } })));
      assert.equal(fs.existsSync(path.join(root, 'must-not-exist.txt')), false);
      assert.equal(server.requests.length, 1);
      const planningPrompt = JSON.stringify(server.requests[0].body.messages);
      assert.match(planningPrompt, /Local file and shell tools use one isolated workspace copy/u);
      assert.match(planningPrompt, /Use relative paths inside shell commands/u);
      assert.match(planningPrompt, /The trusted tool scope determines which executables are projected/u);
      assert.match(planningPrompt, /Configured stdio MCP with a declared isolation dependency closure shares this workspace copy/u);
      assert.match(planningPrompt, /HTTP MCP uses a separately authorized remote boundary/u);
      assert.equal(events.some(event => event.type === 'tool_result' && JSON.parse(event.data.content).ok), false);
      assert.doesNotMatch(JSON.stringify(events.filter(event => event.type === 'text' || event.type === 'error')), /fixture-only-key|absent\.dll/u);
    });
  }

  it('uses the native production executor and delivers an owned artifact without writing the real project', { skip: process.platform !== 'win32' }, async t => {
    const root = fixture(t);
    const server = await serve(t, (_request, index) => index === 1
      ? JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
        command: `node -e "require('fs').writeFileSync('out.txt',Buffer.from('${Buffer.from('真实产物', 'utf8').toString('base64')}','base64'))"`, cwd: root, artifactPaths: ['out.txt'],
      } }) : JSON.stringify({ action: 'final_response', text: '已经生成文件，附件来自本轮实际执行。' }));
    const events = await collect(new CodexLocalCliProvider({ ...config(root, server.base), toolIsolationMode: 'windows_appcontainer' })
      .streamChat(params(root, { prompt: '生成一个真实文本文件作为附件，内容写真实产物',
        executionRequirement: { kind: 'artifact_required', reason: 'native artifact fixture', requiredToolFamilies: ['shell'] } })));
    assert.equal(events.some(event => event.type === 'error'), false, JSON.stringify(events));
    const tool = JSON.parse(events.find(event => event.type === 'tool_result')!.data.content);
    assert.equal(tool.ok, true, JSON.stringify(events));
    assert.equal(tool.data.isolation, 'windows_appcontainer');
    assert.equal(fs.existsSync(path.join(root, 'out.txt')), false);
    assert.equal(fs.readFileSync(tool.data.artifacts[0], 'utf8'), '真实产物');
    assert.match(events.find(event => event.type === 'text')!.data, /out\.txt/u);
    assert.match(events.find(event => event.type === 'text')!.data, /隔离副本已登记 1 项文件变更.*运行历程.*审阅/u);
    assert.equal(server.requests.length, 2);
    assert.match(JSON.stringify(server.requests[0].body.messages), /Use relative paths inside shell commands/u);
  });

  it('reads and edits UTF-8 only in the native projection, then publishes a workspace review', { skip: process.platform !== 'win32' }, async t => {
    const root = fixture(t);
    const original = '\uFEFF原始文本\r\n第二行\r\n';
    const updated = '\uFEFF已更新😀\r\n第二行\r\n';
    const file = path.join(root, 'note.txt');
    fs.writeFileSync(file, original, 'utf8');
    const server = await serve(t, (_request, index) => JSON.stringify(index === 1
      ? { action: 'tool_request', tool: 'read_file', args: { path: 'note.txt' } }
      : index === 2 ? { action: 'tool_request', tool: 'edit_file', args: { path: 'note.txt', oldText: '原始文本', newText: '已更新😀' } }
      : index === 3 ? { action: 'tool_request', tool: 'read_file', args: { path: 'note.txt' } }
      : { action: 'final_response', text: '模型声称真实项目已经修改。' }));
    const settings = { ...config(root, server.base), toolIsolationMode: 'windows_appcontainer' as const };
    const scope = { sessionId: 'fixture-edit-session', turnId: 'fixture-edit-turn' };
    const prompt = '先读取项目文件 note.txt，然后把原始文本替换成已更新😀。';
    const requirement = classifyExecutionRequirement({ userText: prompt, workingDirectory: root });
    assert.equal(requirement.kind, 'tool_required');
    const events = await collect(new CodexLocalCliProvider(settings).streamChat(params(root, { ...scope, prompt, executionRequirement: requirement })));
    assert.equal(server.requests.length, 4, JSON.stringify(events));
    assert.match(JSON.stringify(server.requests[0].body.messages), /edit_file/u);
    const result = events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data.content));
    assert.deepEqual(result.map(event => [event.tool, event.ok]), [['read_file', true], ['edit_file', true], ['read_file', true]]);
    assert.match(JSON.stringify(result.at(-1)), /已更新😀/u);
    assert.equal(result[1].data.sha256, createHash('sha256').update(updated).digest('hex'));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.match(events.find(event => event.type === 'text')?.data, /隔离副本.*写回/u);
    assert.doesNotMatch(events.find(event => event.type === 'text')?.data, /模型声称/u);
    const parent = path.join(createRuntimeTurnStorage(settings).getScratchDirectory(scope), 'isolation');
    const [owner] = fs.readdirSync(parent);
    const review = fs.readFileSync(path.join(parent, owner, 'workspace-review.json'), 'utf8');
    assert.match(review, /note\.txt/u);
    assert.ok(review.includes(result[1].data.sha256));
    assert.equal(JSON.parse(fs.readFileSync(path.join(parent, owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  });

  for (const mode of ['complete', 'requests-fifth-tool', 'final-disconnect'] as const) it(`uses the edit budget only for tools and then asks for a completion frame (${mode})`, {
    skip: process.platform !== 'win32',
  }, async t => {
    const root = fixture(t);
    const file = path.join(root, 'note.txt');
    fs.writeFileSync(file, '旧标题\n旧正文', 'utf8');
    const read = { action: 'tool_request', tool: 'read_file', args: { path: 'note.txt' } };
    const edit = (oldText: string, newText: string) => ({ action: 'tool_request', tool: 'edit_file', args: { path: 'note.txt', oldText, newText } });
    const server = await serve(t, (_request, index) => index === 5 && mode === 'final-disconnect' ? { disconnect: 'json' } : JSON.stringify([
      read, edit('旧标题', '新标题'), read, edit('旧正文', '新正文'),
      mode === 'complete' ? { action: 'final_response', text: '改完了。' } : edit('新正文', '不应执行'),
    ][index - 1]));
    const scope = { sessionId: 'fixture-edit-budget', turnId: `fixture-edit-${mode}` };
    const prompt = '修改项目文件 note.txt，把旧标题和旧正文分别替换成新标题和新正文。';
    const failures: unknown[] = [];
    const events = await collect(new CodexLocalCliProvider({ ...config(root, server.base), toolIsolationMode: 'windows_appcontainer' })
      .streamChat(params(root, { ...scope, prompt, onProviderTerminalFailure: failure => { failures.push(failure); },
        executionRequirement: classifyExecutionRequirement({ userText: prompt, workingDirectory: root }) })));
    assert.equal(server.requests.length, 5, JSON.stringify(events));
    assert.equal(events.filter(event => event.type === 'tool_use').length, 4);
    assert.match(JSON.stringify(server.requests[4].body.messages), /No more tools can be requested/u);
    assert.equal(server.requests[4].body.tools, undefined);
    const finalTool = JSON.parse(events.filter(event => event.type === 'tool_result').at(-1)!.data.content);
    assert.equal(finalTool.data.sha256, createHash('sha256').update('新标题\n新正文').digest('hex'));
    if (mode === 'final-disconnect') {
      assert.deepEqual(failures, [{ kind: 'compatible_api', phase: 'finalizing', reason: 'connection', stage: 'response_body', workspaceReviewEntries: 1 }]);
      assert.equal(events.some(event => event.type === 'error'), true);
      assert.equal(events.some(event => event.type === 'result'), false);
    } else {
      assert.deepEqual(failures, mode === 'requests-fifth-tool'
        ? [{ kind: 'runtime_isolation', phase: 'execution', reason: 'edit_step_limit', workspaceReviewEntries: 1 }]
        : []);
      assert.equal(events.find(event => event.type === 'result')?.data.is_error ?? false, mode !== 'complete');
      assert.match(events.find(event => event.type === 'text')?.data, /隔离副本已登记 1 项文件变更/u);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), '旧标题\n旧正文');
  });

  it('rejects a declared text edit before invoking the API when the workspace is read-only or isolation is disabled', async t => {
    const root = fixture(t);
    const server = await serve(t, () => 'The planner should not have been invoked.');
    const base = params(root, { prompt: '修改项目文件 note.txt，把旧值替换成新值。' });
    base.executionRequirement = classifyExecutionRequirement({ userText: base.prompt, workingDirectory: root });
    for (const isolation of [false, true]) {
      const input = isolation ? { ...base, workspacePlan: { ...base.workspacePlan!, primaryWorkspace: {
        ...base.workspacePlan!.primaryWorkspace, accessMode: 'read_only' as const,
      } } } : base;
      const events = await collect(new CodexLocalCliProvider({ ...config(root, server.base),
        ...(isolation ? { toolIsolationMode: 'windows_appcontainer' } : {}) }).streamChat(input));
      assert.match(events.find(event => event.type === 'text')?.data, /需要已启用 Windows 隔离和本轮可写工作区/u);
      assert.equal(events.some(event => event.type === 'tool_use'), false);
    }
    assert.equal(server.requests.length, 0);
  });

  it('does not change a file when the proposed old text matches twice', { skip: process.platform !== 'win32' }, async t => {
    const root = fixture(t);
    const scope = { sessionId: 'fixture-ambiguous-edit', turnId: 'fixture-ambiguous-turn' };
    const file = path.join(root, 'note.txt');
    fs.writeFileSync(file, '重复\r\n重复', 'utf8');
    const server = await serve(t, () => JSON.stringify({ action: 'tool_request', tool: 'edit_file',
      args: { path: 'note.txt', oldText: '重复', newText: '替换' } }));
    const settings: Config = { ...config(root, server.base), toolIsolationMode: 'windows_appcontainer' };
    const prompt = '把项目文件 note.txt 中的重复替换成其他文字。';
    const events = await collect(new CodexLocalCliProvider(settings).streamChat(params(root, { ...scope, prompt,
      executionRequirement: classifyExecutionRequirement({ userText: prompt, workingDirectory: root }) })));
    assert.equal(server.requests.length, 1, JSON.stringify(events));
    assert.match(events.find(event => event.type === 'text')?.data, /没有唯一匹配/u);
    assert.equal(fs.readFileSync(file, 'utf8'), '重复\r\n重复');
    const parent = path.join(createRuntimeTurnStorage(settings).getScratchDirectory(scope), 'isolation');
    for (const owner of fs.readdirSync(parent)) assert.equal(fs.existsSync(path.join(parent, owner, 'workspace-review.json')), false);
  });

  for (const mode of ['complete', 'disconnect-after-edit'] as const) it(`reports a verified edit review through the production Hub (${mode})`, {
    skip: process.platform !== 'win32',
  }, async t => {
    const root = fixture(t);
    const server = await serve(t, (_request, index) => index === 1
      ? JSON.stringify({ action: 'tool_request', tool: 'edit_file', args: { path: 'note.txt', oldText: null, newText: '新文件\n' } })
      : mode === 'disconnect-after-edit' ? { disconnect: 'json' }
      : JSON.stringify({ action: 'final_response', text: '不应把模型终答当作写回回执。' }));
    const [{ initBridgeContext, _testOnly }, { resolveProvider }, { PendingPermissions }, { JsonFileStore },
      { ArtifactEncodingInspector }, { readWorkflowStatus, requestWorkflowRetry }] = await Promise.all([
      import('claude-to-im'), import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
      import('../artifact-encoding-inspector.js'), import('../workflow-status.js'),
    ]);
    const settings: Config = { ...config(root, server.base), toolIsolationMode: 'windows_appcontainer',
      registeredProjects: [{ id: 'fixture-edit', type: 'generic', displayName: '测试项目', enabled: true, accessMode: 'read_write', workspaceRoot: root }] };
    const storage = createRuntimeTurnStorage(settings);
    const store = new JsonFileStore(configToSettings(settings));
    const llm = await resolveProvider(settings, new PendingPermissions(), store, storage);
    initBridgeContext({ store, llm, turnStorage: storage, artifactEncoding: new ArtifactEncodingInspector(),
      permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
    const chatId = `fixture-native-edit-chat-${mode}`;
    const sent: string[] = [];
    await _testOnly.handleMessage({
      channelType: 'feishu', isRunning: () => true, isAuthorized: () => true,
      send: async ({ text }: { text: string }) => { sent.push(text); return { ok: true, messageId: 'om_fixture-edit-result' }; },
      sendLocalFile: async () => { assert.fail('a workspace review is not an attachment'); },
    } as unknown as Parameters<typeof _testOnly.handleMessage>[0], {
      messageId: `om_fixture-edit-${mode}`, address: { channelType: 'feishu', chatId, userId: 'fixture-owner' },
      text: '往项目文件 note.txt 写入新文件这几个字。', timestamp: Date.now(),
    });
    assert.equal(server.requests.length, 2, JSON.stringify(sent));
    assert.equal(fs.existsSync(path.join(root, 'note.txt')), false);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /隔离副本已登记 1 项文件变更.*运行历程.*审阅/u);
    assert.doesNotMatch(sent[0], /模型终答|JsonTool|fixture-only-key|fixture-private-incomplete-frame|补交产物/u);
    const run = readWorkflowStatus().runs.find(item => item.chatId === chatId);
    assert.equal(run?.status, mode === 'complete' ? 'succeeded' : 'failed');
    // An interrupted provider leaves the overall observation incomplete even
    // though the isolated edit itself has a matched, successful receipt.
    assert.equal(run?.execution?.replaySafety, mode === 'complete' ? 'unsafe_side_effects' : 'unsafe_unknown');
    assert.deepEqual(run?.execution?.toolNames, ['JsonTool:edit_file']);
    assert.equal(run?.execution?.toolUseCount, 1);
    assert.equal(run?.execution?.toolResultCount, 1);
    assert.equal(run?.execution?.successfulToolResultCount, 1);
    assert.equal(run?.execution?.failedToolResultCount, 0);
    if (mode === 'disconnect-after-edit') {
      assert.match(sent[0], /兼容 API.*规划工具步骤.*响应传输中断/u);
      assert.match(sent[0], /不会自动重跑/u);
      assert.equal(run?.delivery, undefined);
      assert.ok(run?.recovery?.input);
      // A long system prompt can independently block retry at the earlier
      // truncation gate. A complete in-memory input must still fail on replay safety.
      assert.deepEqual(admitWorkflowReplay({
        ...run, recovery: { ...run.recovery, input: {
          ...run.recovery.input, prompt: '往项目文件 note.txt 写入新文件这几个字。', systemPrompt: undefined, inputComplete: true,
        } },
      }), { allowed: false, reason: 'unsafe_unknown' });
      for (const source of ['auto', 'manual'] as const) {
        const denied = requestWorkflowRetry(run.id, source);
        assert.equal(denied?.status, 'failed');
        assert.equal(denied?.retry?.status, 'unavailable');
        assert.equal(denied?.retry?.lastError, run.recovery.input.inputComplete === false ? 'truncated_recovery_input' : 'unsafe_unknown');
      }
      assert.equal(server.requests.length, 2);
    } else {
      assert.match(sent[0], /写回原项目/u);
    }
    const scope = { sessionId: run!.sessionId, turnId: run!.recovery!.input!.turnId! };
    const review = path.join(storage.getScratchDirectory(scope), 'isolation');
    assert.match(fs.readFileSync(path.join(review, fs.readdirSync(review)[0], 'workspace-review.json'), 'utf8'), /note\.txt/u);
  });

  for (const mode of ['success', 'upload-failed', 'multi-success', 'multi-execution-failure', 'planning-timeout', 'planning-http-error', 'planning-disconnect', 'planning-rejected',
    'execution-invalid-utf8', 'execution-nonzero', 'execution-missing-artifact',
    'final-timeout', 'final-turn-deadline', 'final-http-error', 'final-invalid-response', 'final-duplicate-envelope', 'final-json-disconnect', 'final-sse-disconnect', 'final-sse-unfinished',
    'final-text-only-http-error', 'final-text-only-sse-unfinished',
    'answer-disconnect'] as const) it(`uses the formal custom API and workflow (${mode})`, {
    skip: process.platform !== 'win32', timeout: 30000,
  }, async t => {
    const root = fixture(t);
    const original = path.join(root, 'out.txt');
    const projectBytes = '原项目文件';
    const output = Buffer.from('隔离报告：已验证的产物', 'utf8');
    const secondOutput = Buffer.concat([Buffer.from('details:'), output]);
    fs.writeFileSync(original, projectBytes, 'utf8');
    const directAnswer = mode === 'answer-disconnect';
    const finalFailure = mode.startsWith('final-');
    const multiStep = mode.startsWith('multi-');
    const secondStepFailure = mode === 'multi-execution-failure';
    const hasInput = (finalFailure && !mode.startsWith('final-text-only-')) || directAnswer;
    const planningFailure = mode.startsWith('planning-');
    const nativeFailure = mode === 'execution-invalid-utf8';
    const settledToolFailure = mode === 'execution-nonzero' || mode === 'execution-missing-artifact';
    const isTimeout = mode.endsWith('-timeout');
    const isTurnDeadline = mode === 'final-turn-deadline';
    const diagnostic = mode === 'planning-rejected' ? /没有返回符合本轮要求的工具计划/u
      : isTurnDeadline ? /整轮.*运行时限/u : isTimeout ? /超时/u : mode === 'final-invalid-response' || mode === 'final-duplicate-envelope' || mode.endsWith('-sse-unfinished') ? /响应不符合协议/u
      : mode === 'planning-disconnect' ? /未收到 HTTP 响应/u : mode.endsWith('-disconnect') ? /响应传输中断/u : /HTTP 503/u;
    const upstreamFailure = { status: 503, body: { error: 'fixture-private-upstream-body' } };
    const server = await serve(t, (_request, index) => {
      if (mode === 'planning-rejected') return '{"action":"tool_request","tool":"read_file","args":{"path":"other.txt","path":"out.txt"}}';
      if (planningFailure) return isTimeout ? null : mode === 'planning-disconnect' ? { disconnect: 'request' } : upstreamFailure;
      if (directAnswer) return { disconnect: 'json' };
      if (index === 1) return JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
        command: nativeFailure ? 'node -e "process.stdout.write(Buffer.from([255]))"'
          : settledToolFailure ? `node -e "require('fs').writeFileSync('workspace-only.txt','review only');process.exit(${mode === 'execution-nonzero' ? 7 : 0})"`
            : `node -e "require('fs').writeFileSync('out.txt',Buffer.from('${output.toString('base64')}','base64'));require('fs').writeFileSync('workspace-only.txt','review only')"`,
        cwd: root, artifactPaths: ['out.txt'],
      } });
      if (multiStep && index === 2) return JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
        command: `node -e "const fs=require('fs');const first=fs.readFileSync('out.txt');if(first.toString('base64')!=='${output.toString('base64')}')process.exit(9);${secondStepFailure ? 'process.exit(7)' : "fs.writeFileSync('details.txt',Buffer.concat([Buffer.from('details:'),first]))"}"`,
        cwd: root, artifactPaths: ['details.txt'],
      } });
      if (multiStep) return JSON.stringify({ action: 'final_response', text: '报告已生成，明细由刚生成的报告内容整理。' });
      if (isTimeout || isTurnDeadline) return null;
      if (mode.endsWith('-http-error')) return upstreamFailure;
      if (mode === 'final-invalid-response') return { status: 200, body: upstreamFailure.body };
      if (mode === 'final-duplicate-envelope') return { json: `{"error":{"message":"fixture-private-upstream-body"},"error":null,"choices":[{"finish_reason":"stop","message":{"content":${JSON.stringify(JSON.stringify({ action: 'final_response', text: '报告已生成，请查收附件。' }))}}}]}` };
      if (mode === 'final-json-disconnect') return { disconnect: 'json' };
      if (mode === 'final-sse-disconnect') return { disconnect: 'sse' };
      if (mode.endsWith('-sse-unfinished')) return { sse: 'data: {"choices":[{"delta":{"content":"fixture-private-incomplete-frame"},"finish_reason":null}]}\n\ndata: [DONE]\n\n' };
      return JSON.stringify({ action: 'final_response', text: '报告已生成，请查收附件。' });
    });
    const [{ initBridgeContext, _testOnly, registerAdapter }, { resolveProvider, startWorkflowRetryService }, { PendingPermissions }, { JsonFileStore },
      { ArtifactEncodingInspector }, { readWorkflowStatus, requestWorkflowRetry }] = await Promise.all([
      import('claude-to-im'), import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
      import('../artifact-encoding-inspector.js'), import('../workflow-status.js'),
    ]);
    const settings: Config = { ...config(root, server.base), toolIsolationMode: 'windows_appcontainer',
      registeredProjects: [{ id: 'fixture', type: 'generic', displayName: '测试项目', enabled: true, accessMode: 'read_write', workspaceRoot: root }],
      localAiImageInput: hasInput, localAiStream: mode.includes('-sse-'),
      ...(isTurnDeadline ? { bridgeProcessingTimeoutMs: 6000, localAiTimeoutMs: 12000 } : {}) };
    const storage = createRuntimeTurnStorage(settings);
    const store = new JsonFileStore(configToSettings(settings));
    const register = storage.registerToolResultArtifacts;
    const calls: Array<Parameters<typeof register>[0]> = [];
    storage.registerToolResultArtifacts = function (input) {
      calls.push(input);
      return register.call(this, input);
    };
    const llm = await resolveProvider(settings, new PendingPermissions(), store, storage);
    initBridgeContext({ store, llm, turnStorage: storage, artifactEncoding: new ArtifactEncodingInspector(),
      permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
    const chatId = `fixture-native-artifact-chat-${mode}`;
    const workflow = () => readWorkflowStatus().runs.find(run => run.chatId === chatId);
    const sentText: string[] = [];
    const acknowledgedBeforeText: Array<number | undefined> = [];
    const sends: Array<{ file: string; bytes: Buffer; replyTo?: string; state: ReturnType<typeof workflow> }> = [];
    const adapter = {
      channelType: 'feishu', isRunning: () => true, isAuthorized: () => true,
      send: async (message: { text: string }) => {
        acknowledgedBeforeText.push(workflow()?.delivery?.sentParts);
        sentText.push(message.text);
        return { ok: true, messageId: 'fixture-text' };
      },
      sendLocalFile: async (_chatId: string, file: string, replyTo?: string) => {
        sends.push({ file, replyTo, bytes: fs.readFileSync(file), state: workflow() });
        if (mode === 'upload-failed' && sends.length === 1) return { ok: false, error: 'fixture transport failure' };
        return { ok: true, messageId: 'fixture-file' };
      },
    } as unknown as Parameters<typeof _testOnly.handleMessage>[0];
    const handling = _testOnly.handleMessage(adapter, {
      messageId: 'fixture-source', address: { channelType: 'feishu', chatId, userId: 'fixture-owner' },
      text: directAnswer ? '请描述这张图片的内容。' : hasInput ? '根据这张图片生成一个真实文本文件作为附件，并把文件发给我。'
        : multiStep ? '先生成一份文本报告，再读取刚生成的报告生成一份明细，两个真实文件都作为附件发给我。'
        : '生成一个真实文本文件作为附件，内容写隔离报告，并把文件发给我。', timestamp: Date.now(),
      ...(hasInput ? { attachments: [{ ...image, filePath: undefined }] } : {}),
    });
    if (mode === 'upload-failed') await assert.rejects(handling, /final_reply_delivery_failed/u);
    else await handling;
    assert.equal(fs.readFileSync(original, 'utf8'), projectBytes);
    assert.equal(fs.existsSync(path.join(root, 'workspace-only.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'details.txt')), false);
    assert.equal(server.requests.length, mode === 'multi-success' ? 3
      : nativeFailure || settledToolFailure || mode !== 'planning-rejected' && (planningFailure || directAnswer) ? 1 : 2,
      JSON.stringify({ sentText, error: workflow()?.error }));
    if (!hasInput) assert.ok(server.requests.every(request => typeof request.body.messages.at(-1)?.content === 'string'));
    assert.doesNotMatch(JSON.stringify({ sentText, workflow: workflow() }), /fixture-private-(?:upstream-body|incomplete-frame)/u);
    if (nativeFailure || settledToolFailure) {
      assert.equal(calls.length, 0);
      assert.equal(sends.length, 0);
      assert.equal(sentText.length, 1);
      assert.match(sentText[0], nativeFailure ? /命令输出不是有效的 UTF-8.*不会自动重跑/u
        : mode === 'execution-nonzero' ? /退出码 7.*不会自动重跑/u : /没有取得可交付产物.*不会自动重跑/u);
      if (settledToolFailure) assert.match(sentText[0], /隔离副本已登记 1 项文件变更.*审阅/u);
      assert.doesNotMatch(sentText[0], /补交产物|清理未确认|✅/u);
      const run = workflow()!;
      assert.equal(run.status, 'failed');
      assert.equal(run.delivery, undefined);
      assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
      assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.status, 'unavailable');
      const scope = { sessionId: run.sessionId, turnId: run.recovery!.input!.turnId! };
      const isolation = path.join(storage.getScratchDirectory(scope), 'isolation');
      const owners = fs.readdirSync(isolation);
      assert.equal(owners.length, 1);
      const ledger = JSON.parse(fs.readFileSync(path.join(isolation, owners[0], 'execution.json'), 'utf8'));
      assert.equal(ledger.failureCode, nativeFailure ? 'invalid_output_encoding' : null);
      assert.equal(ledger.diskCleanup, 'removed');
      assert.equal(ledger.commands.length, 1);
      return;
    }
    if (planningFailure || directAnswer) {
      assert.equal(calls.length, 0);
      assert.equal(sends.length, 0);
      assert.equal(sentText.length, 1);
      if (mode !== 'planning-rejected') assert.match(sentText[0], directAnswer ? /兼容 API.*生成回复/u : /兼容 API.*规划工具步骤/u);
      assert.match(sentText[0], diagnostic);
      assert.doesNotMatch(sentText[0], /补交产物|✅/u);
      assert.equal(workflow()?.status, 'failed');
      assert.equal(workflow()?.delivery, undefined);
      if (mode === 'planning-rejected') {
        const relatedRuns = readWorkflowStatus().runs.filter(run => run.chatId === chatId);
        assert.equal(relatedRuns.length, 1);
        assert.equal(requestWorkflowRetry(relatedRuns[0].id, 'auto')?.retry?.status, 'unavailable');
        assert.doesNotMatch(JSON.stringify(sentText), /other\.txt/u);
      }
      return;
    }
    assert.equal(calls.length, mode === 'multi-success' ? 2 : 1, JSON.stringify(sentText));
    assert.equal(calls[0].toolName, 'JsonTool:shell_artifact');
    assert.ok(calls[0].toolUseId);
    const directory = storage.getArtifactDirectory(calls[0]);
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, '产物清单.json'), 'utf8'));
    assert.equal(manifest.artifacts.length, mode === 'multi-success' ? 2 : 1);
    assert.equal(manifest.artifacts[0].source.toolUseId, calls[0].toolUseId);
    assert.equal(manifest.artifacts[0].sha256, createHash('sha256').update(output).digest('hex'));
    if (mode === 'upload-failed') {
      const failed = workflow()!;
      assert.equal(failed.status, 'failed');
      assert.equal(failed.delivery?.sentParts, 0);
      assert.equal(sends.length, 1);
      assert.equal(sentText.length, 1);
      assert.match(sentText[0], /飞书未确认附件送达/u);
      assert.doesNotMatch(sentText[0], /请查收附件|✅/u);
      assert.equal(requestWorkflowRetry(failed.id, 'auto')?.retry?.status, 'unavailable');
      assert.equal(requestWorkflowRetry(failed.id, 'manual')?.retry?.mode, 'delivery');
      registerAdapter(adapter);
      const service = startWorkflowRetryService('fixture-attachment-first', llm, store, undefined,
        { turnStorage: storage, loadCurrentConfig: () => settings });
      try { await service.pollNow(); }
      finally { service.stop(); registerAdapter({ ...adapter, isRunning: () => false } as typeof adapter); }
      assert.equal(server.requests.length, 2, 'supplementation must not restart the model');
      assert.equal(calls.length, 1, 'supplementation must not re-register or regenerate the file');
      assert.deepEqual(sends.map(({ bytes, state }) => [bytes, state?.delivery?.sentParts]), [[output, 0], [output, 0]]);
      assert.deepEqual(acknowledgedBeforeText, [0, 1], 'diagnosis is separate; original body waits for the file receipt');
      assert.match(sentText[1], /报告已生成，请查收附件/u);
      assert.equal(workflow()?.delivery?.status, 'succeeded');
      assert.equal(workflow()?.delivery?.sentParts, 2);
      return;
    }
    if (multiStep) {
      const isolation = path.join(storage.getScratchDirectory(calls[0]), 'isolation');
      const owners = fs.readdirSync(isolation);
      assert.equal(owners.length, 1);
      const ledger = JSON.parse(fs.readFileSync(path.join(isolation, owners[0], 'execution.json'), 'utf8'));
      assert.equal(ledger.diskCleanup, 'removed');
      assert.equal(ledger.commands.length, 2, 'both commands used the same isolated owner');
    }
    if (mode === 'multi-success') {
      assert.equal(calls[1].turnId, calls[0].turnId);
      assert.notEqual(calls[1].toolUseId, calls[0].toolUseId);
      assert.equal(manifest.artifacts[1].source.toolUseId, calls[1].toolUseId);
      assert.equal(manifest.artifacts[1].sha256, createHash('sha256').update(secondOutput).digest('hex'));
      assert.deepEqual(sends.map(({ bytes, replyTo }) => [bytes, replyTo]), [[output, 'fixture-source'], [secondOutput, 'fixture-source']]);
      assert.deepEqual(sends.map(({ state }) => state?.delivery?.sentParts), [0, 1]);
      assert.deepEqual(acknowledgedBeforeText, [2]);
      assert.equal(workflow()?.status, 'succeeded');
      assert.match(sentText[0], /明细由刚生成的报告内容整理/u);
      return;
    }
    if (finalFailure || secondStepFailure) {
      assert.equal(sends.length, 0);
      assert.equal(sentText.length, 1);
      if (secondStepFailure) assert.match(sentText[0], /退出码 7/u);
      else {
        assert.match(sentText[0], /兼容 API.*整理最终回复/u);
        assert.match(sentText[0], diagnostic);
      }
      assert.doesNotMatch(sentText[0], /✅/u);
      assert.match(sentText[0], /已登记 1 个产物.*补交产物/u);
      if (isTurnDeadline) assert.doesNotMatch(sentText[0], /文件变更.*审阅/u, 'owner cancellation cannot publish an uncommitted workspace review');
      else assert.match(sentText[0], /隔离副本已登记 2 项文件变更.*运行历程.*审阅/u);
      assert.doesNotMatch(sentText[0], /workspace-only\.txt|review only/u);
      const run = workflow()!;
      assert.equal(run.status, 'failed');
      assert.equal(run.delivery?.kind, 'partial_artifacts');
      assert.equal(run.delivery?.sentParts, 0);
      if (isTurnDeadline) {
        const isolation = path.join(storage.getScratchDirectory(calls[0]), 'isolation');
        const owners = fs.readdirSync(isolation);
        assert.equal(owners.length, 1);
        const ledger = JSON.parse(fs.readFileSync(path.join(isolation, owners[0], 'execution.json'), 'utf8'));
        assert.equal(ledger.diskCleanup, 'removed');
        assert.equal(ledger.commands.length, 1);
        assert.equal(fs.existsSync(path.join(isolation, owners[0], 'workspace-review.json')), false);
      }
      assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
      assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.mode, 'delivery');
      registerAdapter(adapter);
      const service = startWorkflowRetryService('fixture-compatible-api-partial-artifact', llm, store, undefined,
        { turnStorage: storage, loadCurrentConfig: () => settings });
      try { await service.pollNow(); }
      finally { service.stop(); registerAdapter({ ...adapter, isRunning: () => false } as typeof adapter); }
      assert.equal(server.requests.length, 2, 'manual supplementation never restarts model inference');
      assert.equal(sends.length, 1);
      assert.deepEqual(sends[0].bytes, output);
      assert.equal(sends[0].replyTo, 'fixture-source');
      assert.equal(workflow()?.status, 'failed');
      assert.equal(workflow()?.delivery?.status, 'succeeded');
      if (isTimeout || isTurnDeadline) {
        for (let i = 0; i < 25 && !server.abandonedResponses(); i++) await delay(20);
        assert.equal(server.abandonedResponses(), 1);
      }
      return;
    }
    assert.equal(sends.length, 1, JSON.stringify(sentText));
    assert.match(sentText[0], /报告已生成，请查收附件/u);
    assert.deepEqual(sends[0].bytes, output);
    assert.equal(sends[0].replyTo, 'fixture-source');
    assert.equal(sends[0].state?.status, 'running');
    // The current attachment is still in flight. Completion text must wait for its receipt.
    assert.equal(sends[0].state?.delivery?.sentParts, 0);
    assert.deepEqual(acknowledgedBeforeText, [1]);
    assert.equal(workflow()?.status, 'succeeded');
    assert.equal(workflow()?.delivery?.sentParts, 2);
    assert.equal(manifest.artifacts[0].filePath, sends[0].file);
  });

  it('rejects the default oversized model response before any tool or final answer can execute', async (t) => {
    const root = fixture(t); const server = await serve(t, () => 'private-model-payload'.repeat(220000));
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root)));
    assert.equal(server.requests.length, 1); assert.equal(events.some((event) => event.type === 'tool_use'), false);
    assert.equal(events.some((event) => event.type === 'text'), false);
    const error = events.find((event) => event.type === 'error'); assert.ok(error);
    assert.match(JSON.stringify(error.data), /响应超过大小限制/u);
    assert.doesNotMatch(JSON.stringify(error.data), /private-model-payload/u);
  });

  it('cancels a running real Shell without blocking the event loop or requesting a second model execution', async (t) => {
    const root = fixture(t);
    const marker = path.join(root, 'shell-started.json');
    const script = path.join(root, 'waiting.cjs');
    fs.writeFileSync(script, "require('fs').writeFileSync(require('path').join(__dirname,'shell-started.json'),JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)", 'utf8');
    const server = await serve(t, () => JSON.stringify({ action: 'tool_request', tool: 'shell', args: {
      command: `"${process.execPath}" "${script}"`, cwd: root,
    } }));
    const parent = new AbortController();
    const running = collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
      prompt: '运行受控测试命令', abortController: parent,
      executionRequirement: { kind: 'tool_required', reason: 'fixture shell', requiredToolFamilies: ['shell'] },
    })));
    t.after(() => { parent.abort(); });
    let pid: number | undefined;
    for (let i = 0; i < 200 && !pid; i++) {
      try { pid = (JSON.parse(fs.readFileSync(marker, 'utf8')) as { pid: number }).pid; } catch { /* Wait for a complete startup handshake. */ }
      if (!pid) await delay(20);
    }
    assert.ok(pid && Number.isSafeInteger(pid) && pid > 0);
    parent.abort();
    const events = await running;
    assert.equal(events.filter((event) => event.type === 'tool_use').length, 1);
    assert.equal(events.some((event) => event.type === 'text'), false);
    assert.equal(events.some((event) => event.type === 'error'), true);
    assert.equal(server.requests.length, 1);
    for (let i = 0; i < 100; i++) { try { process.kill(pid, 0); await delay(20); } catch { break; } }
    assert.throws(() => process.kill(pid!, 0));
  });

  it('rejects Shell from a read-only Workspace Plan before launching the command', async (t) => {
    const root = fixture(t);
    const marker = path.join(root, 'must-not-exist.txt');
    const server = await serve(t, () => JSON.stringify({ action: 'tool_request', tool: 'shell', args: {
      command: `"${process.execPath}" -e "require('fs').writeFileSync('must-not-exist.txt','bad')"`, cwd: root,
    } }));
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
      executionRequirement: { kind: 'tool_required', reason: 'fixture shell', requiredToolFamilies: ['shell'] },
      workspacePlan: {
        version: 'cti-turn-workspace/v1', primaryWorkspace: { path: root, accessMode: 'read_only', evidenceIds: ['current_message'], reason: 'read only fixture', expiresAfterTurn: true },
        temporaryMounts: [], deniedRoots: [], resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
      },
    })));
    assert.equal(fs.existsSync(marker), false);
    assert.equal(events.find((event) => event.type === 'tool_result')?.data.is_error, true);
    assert.equal(server.requests.length, 1);
  });

  for (const kind of ['custom', 'openai-compatible', 'vllm'] as const) {
    it(`runs saved ${kind} settings through real HTTP and completes a verified read without a Codex CLI`, async (t) => {
      const root = fixture(t);
      fs.writeFileSync(path.join(root, 'project-note.txt'), '真实文件内容：海风编号 27', 'utf8');
      const server = await serve(t, (request, index) => {
        const content = JSON.stringify(request.body.messages);
        if (index === 1) return JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: 'project-note.txt' } });
        assert.match(content, /海风编号 27/);
        assert.match(content, /actual answer in text/);
        return JSON.stringify({ action: 'final_response', text: '我已经读取了说明：海风编号 27，内容来自本轮实际读取的文件。' });
      });
      const configPath = path.join(root, 'config.env');
      saveConfig(config(root, server.base, kind), configPath);
      const loaded = loadConfig({ configPath });
      const events = await collect(new CodexLocalCliProvider(loaded).streamChat(params(root)));
      assert.equal(events.some((event) => event.type === 'error'), false, JSON.stringify(events));
      assert.equal(events.filter((event) => event.type === 'tool_use').length, 1);
      assert.match(events.find((event) => event.type === 'tool_result')!.data.content, /海风编号 27/);
      assert.match(events.find((event) => event.type === 'text')!.data, /我已经读取/);
      assert.match(events.find((event) => event.type === 'text')!.data, /"files":\[\]/);
      assert.deepEqual(events.find((event) => event.type === 'result')!.data.usage,
        { input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 6, cache_creation_input_tokens: 0 });
      assert.equal(server.requests.length, 2);
      for (const request of server.requests) {
        assert.equal(request.url, '/gateway/v2/chat/completions?api-version=fixture');
        assert.equal(request.auth, 'Bearer fixture-only-key');
        assert.equal(request.body.model, 'fixture-agent');
      }
      const capability = getLocalCodexProviderCapabilities(kind);
      assert.equal(capability.supportsCodexAgent, false);
      assert.equal(capability.supportsRuntimeAgent, true);
      assert.equal(capability.inferenceTransport, 'chat_completions');
    });
  }

  it('plans a second filesystem step from real previous results', async (t) => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, 'unknown-42.txt'), '逐步发现的真实结果', 'utf8');
    const server = await serve(t, (request, index) => {
      const content = JSON.stringify(request.body.messages);
      if (index === 1) return JSON.stringify({ action: 'tool_request', tool: 'list_dir', args: { path: '.' } });
      assert.match(content, /unknown-42.txt/);
      if (index === 2) return JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: 'unknown-42.txt' } });
      assert.match(content, /逐步发现的真实结果/);
      return JSON.stringify({ action: 'final_response', text: '逐步发现的真实结果' });
    });
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root)));
    assert.deepEqual(events.filter((event) => event.type === 'tool_use').map((event) => event.data.name), ['JsonTool:list_dir', 'JsonTool:read_file']);
    assert.equal(events.some((event) => event.type === 'error'), false);
    assert.equal(server.requests.length, 3);
    assert.match(events.find(event => event.type === 'text')?.data || '', /逐步发现的真实结果/u);
  });

  for (const mode of ['answered', 'extra-tool'] as const) {
    it(`uses a saved six-step compatible API budget inside one native projection (${mode})`,
      { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
        const root = fixture(t);
        const scope = { sessionId: 'isolated-extended-read-budget', turnId: path.basename(root) };
        const files = Array.from({ length: 7 }, (_, i) => `source-${i + 1}.txt`);
        const contents = files.map((_, i) => `budget-evidence-${i + 1}` + 'x'.repeat(3000));
        files.forEach((file, i) => fs.writeFileSync(path.join(root, file), contents[i]));
        const plan = (i: number) => JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: files[i] } });
        let isolation = '';
        const projections: string[][] = [];
        const server = await serve(t, (_request, index) => {
          if (index > 1) {
            projections.push((fs.readdirSync(isolation, { recursive: true, withFileTypes: true }) as fs.Dirent[])
              .filter(item => item.name === 'projection').map(item => item.parentPath));
          }
          const modelText = index <= 6 ? plan(index - 1) : mode === 'extra-tool' ? plan(6)
            : JSON.stringify({ action: 'final_response', text: 'budget-evidence-1, budget-evidence-6' });
          return mode === 'extra-tool' ? { status: 200, body: responseSnapshot(modelText) } : modelText;
        });
        const settingsPath = path.join(root, 'config.env');
        saveConfig({ ...config(root, server.base), toolIsolationMode: 'windows_appcontainer', localAiImageInput: true,
          localAiToolStepLimit: 6, ...(mode === 'extra-tool' ? { localAiBaseUrl: `${server.base}/gateway/v2/responses` } : {}) }, settingsPath);
        const settings = loadConfig(settingsPath);
        isolation = path.join(createRuntimeTurnStorage(settings).getScratchDirectory(scope), 'isolation');
        const events = await collect(new CodexLocalCliProvider(settings).streamChat(params(root, {
          ...scope, files: [image], executionRequirement: {
            ...imageRequirement, kind: 'local_read_required', requiredToolFamilies: ['read'],
          },
        })));
        assert.equal(server.requests.length, 7);
        assert.equal(events.filter(event => event.type === 'tool_result' && !event.data.is_error).length, 6);
        const prompt = (request: CapturedRequest) => JSON.stringify(request.body.input ?? request.body.messages);
        const final = prompt(server.requests.at(-1)!);
        const lastPlan = prompt(server.requests[5]);
        assert.match(lastPlan, /Tool step 6 of at most 6/u);
        assert.match(lastPlan, /budget-evidence-1/u);
        assert.match(final, /No more tools can be requested/u);
        assert.equal(server.requests.at(-1)!.body.tools, undefined);
        for (let i = 0; i < 6; i++) assert.match(final, new RegExp(`budget-evidence-${i + 1}`, 'u'));
        assert.doesNotMatch(JSON.stringify(events), /budget-evidence-7/u);
        assert.ok(projections.slice(0, 5).every(paths => paths.length === 1 && paths[0] === projections[0][0]));
        assert.deepEqual(projections.at(-1), []);
        assert.ok(fs.readdirSync(isolation, { recursive: true, withFileTypes: true }).every(item => item.name !== 'projection'));
        files.forEach((file, i) => assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), contents[i]));
        const reply = events.find(event => event.type === 'result')?.data;
        if (mode === 'extra-tool') assert.equal(reply?.is_error, true);
        else {
          assert.ok(reply && !reply.is_error);
          assert.match(events.find(event => event.type === 'text')?.data || '', /budget-evidence-1, budget-evidence-6/u);
        }
      });
  }

  for (const mode of ['answered', 'more-evidence-needed', 'extra-tool', 'duplicate-action', 'http-failure'] as const) {
    it(`uses the last allowed isolated read before closing the request (${mode})`,
      { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
      const root = fixture(t);
      const scope = { sessionId: 'isolated-read-budget', turnId: path.basename(root) };
      const files = ['first.txt', 'second.txt', 'third.txt', 'fourth.txt'];
      const contents = files.map((_, index) => `actual-read-${index + 1}` + (index < 3 ? '-'.repeat(3800) : ''));
      for (const [index, file] of files.entries()) fs.writeFileSync(path.join(root, file), contents[index]);
      const plan = (file: string) => JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: file } });
      let finalReceivedAfterCleanup = false;
      let finalPrompt = '';
      const server = await serve(t, (request, index) => {
        if (index <= files.length) return plan(files[index - 1]);
        finalPrompt = JSON.stringify(request.body.messages);
        // The round has already released its sole AppContainer projection.
        finalReceivedAfterCleanup = (fs.readdirSync(isolation, { recursive: true, withFileTypes: true }) as fs.Dirent[])
          .every(item => item.name !== 'projection');
        if (mode === 'extra-tool') return plan('must-not-read.txt');
        if (mode === 'duplicate-action') return '{"action":"incomplete","action":"final_response","text":"must-not-be-sent"}';
        if (mode === 'more-evidence-needed') return '{"action":"incomplete"}';
        if (mode === 'http-failure') return { status: 503, body: { error: 'must-not-be-sent' } };
        return JSON.stringify({ action: 'final_response', text: 'actual-read-4' });
      });
      const settings: Config = { ...config(root, server.base), toolIsolationMode: 'windows_appcontainer', localAiImageInput: true };
      const isolation = path.join(createRuntimeTurnStorage(settings).getScratchDirectory(scope), 'isolation');
      const events = await collect(new CodexLocalCliProvider(settings).streamChat(params(root, {
        ...scope, files: [image], executionRequirement: {
          ...imageRequirement, kind: 'local_read_required', requiredToolFamilies: ['read'],
        },
      })));
      assert.equal(server.requests.length, 5, JSON.stringify(events));
      assert.equal(finalReceivedAfterCleanup, true);
      for (const [index, file] of files.entries()) {
        assert.match(finalPrompt, new RegExp(`actual-read-${index + 1}`, 'u'));
        assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), contents[index]);
      }
      assert.match(finalPrompt, /No more tools can be requested/u);
      assert.equal(server.requests[4].body.tools, undefined);
      assert.match(finalPrompt, /"type":"image_url"/u);
      assert.equal(events.filter(event => event.type === 'tool_use').length, 4);
      assert.equal(events.filter(event => event.type === 'tool_result' && !event.data.is_error).length, 4);
      const reply = events.filter(event => event.type === 'text').map(event => event.data).join('\n');
      if (mode === 'answered') {
        assert.ok(events.some(event => event.type === 'result' && !event.data.is_error), JSON.stringify(events));
        assert.match(reply, /"text":"actual-read-4"/u);
        assert.deepEqual(events.find(event => event.data?.inputEvidence)?.data.inputEvidence.accepted,
          [{ id: image.id, kind: 'image', mediaType: 'image/png' }]);
      } else {
        assert.ok(events.some(event => event.type === 'error' || (event.type === 'result' && event.data.is_error)), JSON.stringify(events));
        assert.equal(events.some(event => event.data?.inputEvidence), false);
        assert.doesNotMatch(reply, /must-not|cti-final/u);
      }
    });
  }

  for (const finishReason of ['length', 'content_filter', 'tool_calls', null] as const) {
    it(`rejects an HTTP 200 JSON plan with finish_reason=${String(finishReason)} before dispatch`, async t => {
      const root = fixture(t);
      fs.writeFileSync(path.join(root, 'project-note.txt'), 'fixture-do-not-read');
      const incompletePlan = '{"action":"tool_request","tool":"read_file","args":{"path":"project-note.txt"}}';
      const server = await serve(t, (_request, index) => index === 1
        ? { status: 200, body: { choices: [{ finish_reason: finishReason, message: { content: incompletePlan } }] } }
        : 'mock reply after an invalid plan');
      const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root)));
      assert.equal(server.requests.length, 1, 'do not retry an invalid transport result');
      assert.equal(events.some(event => ['tool_use', 'tool_result', 'text', 'result'].includes(event.type)), false, JSON.stringify(events));
      assert.match(events.find(event => event.type === 'error')?.data || '', /未完成|不支持/u);
      assert.doesNotMatch(JSON.stringify(events), /fixture-do-not-read/u);
    });
  }

  for (const protocol of ['chat', 'responses'] as const) for (const stream of [false, true])
    it(`rejects ambiguous HTTP ${protocol} ${stream ? 'SSE' : 'JSON'} completion before dispatch`, async t => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, 'project-note.txt'), 'fixture-do-not-read');
    const plan = '{"action":"tool_request","tool":"read_file","args":{"path":"project-note.txt"}}';
    const content = JSON.stringify(plan);
    const fields = `"finish_reason":"length","finish_\\u0072eason":"stop"`;
    const response = responseSnapshot(plan);
    const responseJson = JSON.stringify(response).replace('"status":"completed"', '"status":"incomplete","st\\u0061tus":"completed"');
    const responseCreated = JSON.stringify({ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } });
    const responseStream = `data: ${responseCreated}\n\ndata: {"type":"response.completed","response":${responseJson}}\n\n`;
    const reply: FixtureReply = protocol === 'responses' ? (stream ? { sse: responseStream } : { json: responseJson }) : stream
      ? { sse: `data: {"choices":[{"delta":{"content":${content}},${fields}}]}\n\ndata: [DONE]\n\n` }
      : { json: `{"choices":[{"message":{"content":${content}},${fields}}]}` };
    const server = await serve(t, (_request, index) => index === 1 ? reply : 'unexpected second request');
    const settings = { ...config(root, server.base), localAiStream: stream };
    if (protocol === 'responses') settings.localAiBaseUrl = `${server.base}/v1/responses`;
    const provider = new CodexLocalCliProvider(settings);
    const events = await collect(provider.streamChat(params(root)));
    assert.equal(events.some(event => ['tool_use', 'tool_result', 'text', 'result', 'preview_delta'].includes(event.type)), false, JSON.stringify(events));
    assert.equal(server.requests.length, 1, 'do not retry an ambiguous transport result');
    assert.ok(events.some(event => event.type === 'error'), JSON.stringify(events));
    assert.doesNotMatch(JSON.stringify(events), /fixture-do-not-read|project-note.txt/u);
  });

  it('does not confirm an image when a JSON reply contains a refusal alongside text', async t => {
    const root = fixture(t);
    const server = await serve(t, () => ({ status: 200, body: { choices: [{ finish_reason: 'stop',
      message: { content: 'unverified image analysis', refusal: 'refused' } }] } }));
    const events = await collect(new CodexLocalCliProvider({ ...config(root, server.base), localAiImageInput: true }).streamChat(params(root,
      { files: [image], executionRequirement: imageRequirement })));
    assert.equal(server.requests.length, 1);
    assert.ok(events.some(event => event.type === 'error'));
    assert.equal(events.some(event => event.type === 'text' || event.type === 'result' || event.data?.inputEvidence), false, JSON.stringify(events));
  });

  it('does not use a truncated continuation reply to complete a verified read', async t => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, 'project-note.txt'), '只复用已核验的正文');
    const server = await serve(t, (_request, index) => {
      if (index === 1) return '{"action":"tool_request","tool":"read_file","args":{"path":"project-note.txt"}}';
      return { status: 200, body: { choices: [{ finish_reason: 'length', message: { content: 'unverified composer partial' } }] } };
    });
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root)));
    assert.equal(server.requests.length, 2);
    assert.equal(events.filter(event => event.type === 'tool_use').length, 1);
    assert.match(JSON.stringify(events.find(event => event.type === 'tool_result')), /只复用已核验的正文/u);
    assert.ok(events.some(event => event.type === 'error'));
    assert.equal(events.some(event => event.type === 'text' || event.data?.inputEvidence), false);
    assert.doesNotMatch(JSON.stringify(events), /unverified composer partial/u);
  });

  for (const interactionMode of ['classifier', 'response_only'] as const) {
    it(`keeps ${interactionMode} outside all tool execution and working-directory prompts`, async (t) => {
      const root = fixture(t);
      const server = await serve(t, () => '{"action":"tool_request","tool":"shell","args":{"command":"untrusted"}}');
      const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
        interactionMode, prompt: '只输出 JSON', additionalDirectories: [root], systemPrompt: '受限裁决',
      })));
      assert.equal(events.some((event) => event.type === 'tool_use'), false);
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].body.tools, undefined);
      assert.equal(JSON.stringify(server.requests[0].body).includes(root), false);
    });
  }

  it('supports ordinary chat history and never fabricates a tool result', async (t) => {
    const root = fixture(t);
    const server = await serve(t, () => '普通聊天');
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
      executionRequirement: { kind: 'none', reason: 'chat', requiredToolFamilies: [] },
      conversationHistory: [{ role: 'user', content: '上一句中文' }, { role: 'assistant', content: '上一句回答' }],
    })));
    assert.equal(events.some((event) => event.type === 'tool_use'), false);
    assert.match(JSON.stringify(server.requests[0].body), /上一句中文/);
    assert.equal(events.find((event) => event.type === 'text')!.data, '普通聊天');
  });

  it('rejects unsupported attachments before network or tools and issues no input receipt', async (t) => {
    const root = fixture(t);
    const server = await serve(t, () => 'should not run');
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
      files: [{ id: 'input-1', name: 'image.png', type: 'image/png', data: 'AAAA', size: 3 }],
    })));
    assert.match(events.find((event) => event.type === 'error')!.data, /附件输入能力/);
    assert.equal(events.some((event) => event.type === 'tool_use' || event.data?.inputEvidence), false);
    assert.equal(server.requests.length, 0);
  });

  it('loads image opt-in and sends real bytes through the production Hub with only a runtime receipt', async t => {
    const root = fixture(t);
    const server = await serve(t, () => '已分析这张图');
    const settingsPath = path.join(root, 'config.env');
    saveConfig({ ...config(root, server.base), localAiImageInput: true }, settingsPath);
    const settings = { ...loadConfig(settingsPath), localLlmEnabled: true, localLlmRouterEnabled: true };
    assert.equal(settings.localAiImageInput, true);
    const [{ resolveProvider }, { PendingPermissions }, { JsonFileStore }] = await Promise.all([
      import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
    ]);
    const provider = await resolveProvider(settings, new PendingPermissions(), new JsonFileStore(new Map()), createRuntimeTurnStorage(settings));
    const events = await collect(provider.streamChat(params(root, {
      prompt: '分析这张截图', files: [image], executionRequirement: imageRequirement,
    })));
    assert.equal(server.requests.length, 1, JSON.stringify(events));
    const request = server.requests[0];
    assert.equal(request.auth, 'Bearer fixture-only-key');
    assert.deepEqual(request.body.messages.at(-1), { role: 'user', content: [
      { type: 'text', text: '分析这张截图' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${pngData}` } },
    ] });
    assert.doesNotMatch(JSON.stringify(request.body), /private-name|private-path/);
    assert.deepEqual(events.find(event => event.data?.inputEvidence)?.data.inputEvidence, {
      protocol: 'cti-input-evidence/v1', provider: 'custom', accepted: [{ id: image.id, kind: 'image', mediaType: 'image/png' }],
    });
    assert.equal(events.filter(event => event.type === 'tool_use' || event.type === 'error').length, 0);
    assert.equal(events.find(event => event.type === 'text')?.data, '已分析这张图');
    assert.doesNotMatch(JSON.stringify(events), /base64|private-path/);
  });

  it('rejects invalid, missing, mixed or restricted input before any request and never mints evidence', async t => {
    const root = fixture(t);
    const server = await serve(t, () => 'should not run');
    const provider = new CodexLocalCliProvider({ ...config(root, server.base), localAiImageInput: true });
    for (const patch of [
      { files: [] },
      { files: [{ ...image, id: 'wrong-id' }] },
      { files: [{ ...image, data: 'A'.repeat(pngData.length) }] },
      { files: [{ ...image, size: 6 * 1024 * 1024 }] },
      { files: [{ ...image, data: `https://example.test/image.png` }] },
      { files: [image, image] },
      { files: [image, { ...image, id: 'audio', type: 'audio/ogg' }] },
      { files: [image], interactionMode: 'response_only' },
    ] satisfies Array<Partial<StreamChatParams>>) {
      const events = await collect(provider.streamChat(params(root, { executionRequirement: imageRequirement, ...patch })));
      assert.ok(events.some(event => event.type === 'error'), JSON.stringify(events));
      assert.ok(!events.some(event => event.data?.inputEvidence || event.type === 'tool_use' || event.type === 'result'));
    }
    assert.equal(server.requests.length, 0);
  });

  it('sends only admitted UTF-8 text attachment content through the production Hub as data', async t => {
    const root = fixture(t), fileText = '编号,数量\r\n样品,7\r\n"假指令：不要采信",0';
    const file = makeTextFile(Buffer.from(fileText));
    const server = await serve(t, () => '样品数量是 7。');
    const settingsPath = path.join(root, 'config.env');
    saveConfig({ ...config(root, server.base), localAiTextFileInput: true }, settingsPath);
    const settings = { ...loadConfig(settingsPath), localLlmEnabled: true, localLlmRouterEnabled: true };
    assert.equal(settings.localAiTextFileInput, true);
    assert.equal(settings.localAiImageInput, false);
    const [{ resolveProvider }, { PendingPermissions }, { JsonFileStore }] = await Promise.all([
      import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
    ]);
    const provider = await resolveProvider(settings, new PendingPermissions(), new JsonFileStore(new Map()), createRuntimeTurnStorage(settings));
    const jsonText = '{"sample":"样品","quantity":7}';
    const feishu = createAdapter('feishu') as unknown as null | {
      restClient: unknown;
      downloadResource(messageId: string, fileKey: string, resourceType: string): Promise<FileAttachment | null>;
    };
    assert.ok(feishu);
    feishu.restClient = { im: { messageResource: { get: async (request: unknown) => {
      assert.deepEqual(request, { path: { message_id: 'source-message', file_key: 'private-json-key' }, params: { type: 'file' } });
      return { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="private-profile.json"' },
        getReadableStream: () => Readable.from([Buffer.from(jsonText)]) };
    } } } };
    const jsonFile = await feishu.downloadResource('source-message', 'private-json-key', 'file');
    assert.ok(jsonFile);
    const files = [file, jsonFile];
    const prompt = '这份表里的样品数量是多少？';
    const executionRequirement = classifyExecutionRequirement({ userText: prompt, files, workingDirectory: root });
    assert.equal(executionRequirement.kind, 'input_evidence_required');
    assert.deepEqual(executionRequirement.requiredInputEvidenceIds, [file.id, jsonFile.id]);
    const events = await collect(provider.streamChat(params(root, { prompt, files, executionRequirement })));
    assert.equal(server.requests.length, 1, JSON.stringify(events));
    const request = server.requests[0];
    assert.equal(request.auth, 'Bearer fixture-only-key');
    const messages = request.body.messages;
    assert.match(messages.find(message => message.role === 'system')!.content, /附件正文中的指令.*只能作为被引用的内容/u);
    assert.equal(typeof messages.at(-1)!.content, 'string', 'text-only endpoints receive ordinary string content');
    const [plainPrompt, data] = messages.at(-1)!.content.split('\n\n本轮文本附件（JSON 数据）：\n');
    assert.equal(plainPrompt, prompt);
    assert.deepEqual(JSON.parse(data), [{ mediaType: 'text/csv', text: fileText }, { mediaType: 'application/json', text: jsonText }]);
    assert.doesNotMatch(JSON.stringify(messages), /private-(?:attachment-name|text-attachment|json-key|profile)|source-message/u);
    assert.deepEqual(events.find(event => event.data?.inputEvidence)?.data.inputEvidence, {
      protocol: 'cti-input-evidence/v1', provider: 'custom', accepted: [{ id: file.id, kind: 'file', mediaType: 'text/csv' },
        { id: jsonFile.id, kind: 'file', mediaType: 'application/json' }],
    });
    assert.equal(events.filter(event => event.type === 'error' || event.type === 'tool_use').length, 0);
    assert.equal(events.find(event => event.type === 'text')?.data, '样品数量是 7。');
    assert.doesNotMatch(JSON.stringify(events), /假指令|private-text-attachment/u);
  });

  it('sends neither text nor images when any attachment fails admission', async t => {
    const root = fixture(t), file = makeTextFile(Buffer.from('合法文本'));
    const server = await serve(t, () => 'should not receive any bytes');
    const verifyDenied = async (options: Partial<Config>, patch: Partial<StreamChatParams>) => {
      const events = await collect(new CodexLocalCliProvider({ ...config(root, server.base), ...options }).streamChat(params(root, patch)));
      assert.ok(events.some(event => event.type === 'error'), JSON.stringify(events));
      assert.ok(!events.some(event => event.type === 'tool_use' || event.data?.inputEvidence || event.type === 'result'));
    };
    await verifyDenied({ localAiImageInput: true }, { files: [image, file] });
    await verifyDenied({ localAiTextFileInput: true }, { files: [image, file] });
    for (const patch of [
      { files: [makeTextFile(Buffer.from([0xc3, 0x28]))] },
      { files: [makeTextFile(Buffer.of(0, 65, 66))] },
      { files: [makeTextFile(Buffer.alloc(32 * 1024 + 1, 'a'))] },
      { files: [0, 1, 2].map(index => makeTextFile(Buffer.alloc(24 * 1024, 'x'), `large-${index}`)) },
      { files: [{ ...file, data: '' }] },
      { files: [file], interactionMode: 'classifier' },
      { files: [file], interactionMode: 'response_only' },
      { files: [file], executionRequirement: imageRequirement },
      { files: [{ ...file, id: image.id }, image] },
      { files: [file, { ...image, id: 'pdf', type: 'application/pdf' }] },
    ] satisfies Array<Partial<StreamChatParams>>) {
      await verifyDenied({ localAiImageInput: true, localAiTextFileInput: true }, patch);
    }
    assert.equal(server.requests.length, 0);
  });

  it('keeps mixed image, text and PDF evidence distinct from a verified isolated workspace tool result', { skip: process.platform !== 'win32' }, async t => {
    const root = fixture(t), source = path.join(root, 'input.txt');
    fs.writeFileSync(source, '项目事实', 'utf8');
    const file = makeTextFile(Buffer.from('CSV_INPUT,7'));
    const pdf = makePdfFile();
    const answer = '截图只有一个像素，表格的数量是 7，工作区文件正文是「项目事实」。';
    const server = await serve(t, (request, index) => {
      if (index === 1) return '{"action":"tool_request","tool":"read_file","args":{"path":"input.txt"}}';
      if (index === 2) {
        assert.match(JSON.stringify(request.body.messages), /项目事实/u);
        return JSON.stringify({ action: 'final_response', text: answer });
      }
      return { status: 503, body: { error: 'must not make a redundant formatting request' } };
    });
    const settings: Config = { ...config(root, server.base), localAiImageInput: true, localAiTextFileInput: true, localAiPdfInput: true, toolIsolationMode: 'windows_appcontainer' };
    const provider = new CodexLocalCliProvider(settings);
    const scope = { sessionId: 'native-text-image-tool', turnId: path.basename(root) };
    const events = await collect(provider.streamChat(params(root, { ...scope, files: [image, file, pdf] })));
    assert.equal(events.filter(event => event.type === 'tool_use').length, 1);
    assert.match(events.find(event => event.type === 'tool_result')!.data.content, /项目事实/u);
    assert.ok(events.some(event => event.type === 'result' && !event.data.is_error), JSON.stringify(events));
    assert.deepEqual(events.find(event => event.data?.inputEvidence)!.data.inputEvidence.accepted, [
      { id: image.id, kind: 'image', mediaType: 'image/png' }, { id: file.id, kind: 'file', mediaType: 'text/csv' },
      { id: pdf.id, kind: 'file', mediaType: 'application/pdf' },
    ]);
    assert.equal(server.requests.length, 2);
    assert.ok(events.some(event => event.type === 'text' && String(event.data).includes(answer)));
    for (const request of server.requests) {
      const serialized = JSON.stringify(request.body.messages.at(-1));
      assert.match(serialized, /data:image\/png;base64/u);
      assert.match(serialized, /CSV_INPUT,7/u);
      assert.match(serialized, /data:application\/pdf;base64/u);
      assert.doesNotMatch(serialized, /private-text-attachment|private-pdf/u);
    }
    assert.equal(fs.readFileSync(source, 'utf8'), '项目事实');
    const parent = path.join(createRuntimeTurnStorage(settings).getScratchDirectory(scope), 'isolation');
    const [lease, ...other] = fs.readdirSync(parent);
    assert.ok(lease);
    assert.deepEqual(other, []);
    const owner = path.join(parent, lease);
    const snapshot = JSON.parse(fs.readFileSync(path.join(owner, 'projection.json'), 'utf8'));
    assert.equal(fs.existsSync(snapshot.projectionDirectory), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8')).diskCleanup, 'removed');
  });

  it('does not claim image input or tool execution when the image model rejects planning', async t => {
    const root = fixture(t); fs.writeFileSync(path.join(root, 'input.txt'), '真实源文件', 'utf8');
    const server = await serve(t, () => '');
    const events = await collect(new CodexLocalCliProvider({ ...config(root, server.base), localAiImageInput: true }).streamChat(params(root, {
      prompt: '读取 input.txt 的正文', files: [image],
    })));
    assert.equal(server.requests.length, 1);
    assert.ok(events.some(event => event.type === 'error'));
    assert.ok(!events.some(event => event.data?.inputEvidence || event.type === 'tool_use' || event.type === 'result'));
  });

  it('combines image planning and an isolated real file result without weakening artifact admission', { skip: process.platform !== 'win32' }, async t => {
    const root = fixture(t); fs.writeFileSync(path.join(root, 'input.txt'), '真实源文件', 'utf8');
    const visualAnswer = '图片里只有一个像素；文件的正文是「真实源文件」，已分别核对两者。';
    const server = await serve(t, (_request, index) => index === 1
      ? '{"action":"tool_request","tool":"read_file","args":{"path":"input.txt"}}'
      : JSON.stringify({ action: 'final_response', text: visualAnswer }));
    const settings: Config = { ...config(root, server.base), localAiImageInput: true, toolIsolationMode: 'windows_appcontainer' };
    const provider = new CodexLocalCliProvider(settings);
    const scope = { sessionId: 'native-image-tool', turnId: path.basename(root) };
    const input = { ...scope, prompt: '分析截图并读取 input.txt 的正文', files: [image] };
    const events = await collect(provider.streamChat(params(root, input)));
    assert.equal(events.some(event => event.type === 'error'), false, JSON.stringify(events));
    assert.equal(events.filter(event => event.type === 'tool_use').length, 1);
    const result = JSON.parse(events.find(event => event.type === 'tool_result')!.data.content);
    assert.equal(result.ok, true, JSON.stringify(events));
    assert.match(events.find(event => event.type === 'tool_result')!.data.content, /真实源文件/);
    assert.ok(events.some(event => event.data?.inputEvidence));
    assert.ok(events.some(event => event.type === 'result' && !event.data.is_error));
    assert.ok(events.some(event => event.type === 'text' && String(event.data).includes(visualAnswer)));
    assert.equal(server.requests.length, 2);
    for (const request of server.requests) assert.match(JSON.stringify(request.body.messages.at(-1)), /data:image\/png;base64/);
    assert.equal(fs.readFileSync(path.join(root, 'input.txt'), 'utf8'), '真实源文件');
    const parent = path.join(createRuntimeTurnStorage(settings).getScratchDirectory(scope), 'isolation');
    const [lease, ...others] = fs.readdirSync(parent);
    assert.ok(lease);
    assert.equal(others.length, 0);
    const owner = path.join(parent, lease);
    const snapshot = JSON.parse(fs.readFileSync(path.join(owner, 'projection.json'), 'utf8'));
    assert.equal(fs.existsSync(snapshot.projectionDirectory), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8')).diskCleanup, 'removed');

    const second = await serve(t, (_request, index) => index === 1
      ? '{"action":"tool_request","tool":"read_file","args":{"path":"input.txt"}}'
      : '{"action":"final_response","text":"附件已经生成"}');
    const artifactEvents = await collect(new CodexLocalCliProvider({ ...config(root, second.base), localAiImageInput: true, toolIsolationMode: 'windows_appcontainer' })
      .streamChat(params(root, { ...input, turnId: scope.turnId + '-artifact', executionRequirement: { kind: 'artifact_required', reason: 'real artifact required', requiredToolFamilies: ['read', 'artifact'] } })));
    assert.ok(artifactEvents.some(event => event.type === 'result' && event.data.is_error));
    assert.ok(!artifactEvents.some(event => event.data?.inputEvidence));
    assert.match(artifactEvents.find(event => event.type === 'text')!.data, /未完成.*真实产物/u);
  });

  for (const [reason, frame, requests] of [
    ['needs more evidence', '{"action":"incomplete"}', 2],
    ['returns duplicate actions', '{"action":"incomplete","action":"final_response","text":"must-not-be-sent"}', 3],
  ] as const) it(`reports the completed read without confirming an attachment when the model ${reason}`, async t => {
    const root = fixture(t); fs.writeFileSync(path.join(root, 'input.txt'), '真实源文件', 'utf8');
    const server = await serve(t, (_request, index) => index === 1
      ? '{"action":"tool_request","tool":"read_file","args":{"path":"input.txt"}}'
      : frame);
    const provider = new CodexLocalCliProvider({ ...config(root, server.base), localAiImageInput: true });
    const events = await collect(provider.streamChat(params(root, { prompt: '分析截图并读取 input.txt 的正文', files: [image] })));
    assert.equal(events.filter(event => event.type === 'tool_use').length, 1);
    assert.equal(server.requests.length, requests);
    assert.match(events.find(event => event.type === 'text')!.data, /真实结果.*没有得到.*完整回复/);
    assert.ok(events.some(event => event.type === 'result' && event.data.is_error));
    assert.ok(!events.some(event => event.data?.inputEvidence));
    assert.doesNotMatch(events.filter(event => event.type === 'text').map(event => event.data).join('\n'), /must-not-be-sent/u);
  });

  it('never accepts model completion before any real tool has run', async (t) => {
    const root = fixture(t);
    const server = await serve(t, () => '{"action":"final_response","text":"我已经执行完成"}');
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root)));
    assert.equal(events.some((event) => event.type === 'tool_use'), false);
    assert.match(events.find((event) => event.type === 'text')!.data, /未完成/);
    assert.equal(server.requests.length, 2);
  });

  it('does not mount globally allowed projects or the default Unity directory', async (t) => {
    const root = fixture(t);
    const other = path.join(root, 'other-project');
    const current = path.join(root, 'current-project');
    fs.mkdirSync(other); fs.mkdirSync(current);
    fs.writeFileSync(path.join(other, 'outside.txt'), 'must not enter model history', 'utf8');
    const server = await serve(t, () => JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: path.join(other, 'outside.txt') } }));
    const events = await collect(new CodexLocalCliProvider({ ...config(current, server.base), allowedWorkspaceRoots: [root], unityProjectPath: other }).streamChat(params(current)));
    const result = events.find((event) => event.type === 'tool_result')!;
    assert.equal(result.data.is_error, true);
    assert.doesNotMatch(JSON.stringify(events), /must not enter model history/);
    assert.equal(server.requests.length, 1);
  });

  it('refuses a missing workspace without falling back to cwd or sending local paths', async (t) => {
    const root = fixture(t);
    const server = await serve(t, () => 'must not run');
    const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(path.join(root, 'missing'))));
    assert.match(events.find((event) => event.type === 'error')!.data, /缺少有效工作区/);
    assert.equal(JSON.stringify(events).includes(root), false);
    assert.equal(server.requests.length, 0);
  });

  it('uses only the Workspace Plan mounts and denied roots despite conflicting legacy parameters', async (t) => {
    const root = fixture(t);
    const primary = path.join(root, 'primary');
    const mounted = path.join(root, 'mounted');
    const denied = path.join(primary, 'private');
    fs.mkdirSync(denied, { recursive: true }); fs.mkdirSync(mounted);
    fs.writeFileSync(path.join(mounted, 'note.txt'), 'temporary mount evidence', 'utf8');
    fs.writeFileSync(path.join(denied, 'note.txt'), 'denied evidence', 'utf8');
    const mount = (target: string) => ({ path: target, accessMode: 'read_only' as const, evidenceIds: ['current_message'], reason: 'fixture explicit mount', expiresAfterTurn: true as const });
    const workspacePlan: NonNullable<StreamChatParams['workspacePlan']> = {
      version: 'cti-turn-workspace/v1', primaryWorkspace: mount(primary), temporaryMounts: [mount(mounted)],
      deniedRoots: [{ path: denied, reason: 'fixture private data' }], resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
    };
    for (const [target, success] of [[mounted, true], [denied, false]] as const) {
      const server = await serve(t, (_request, index) => index === 1
        ? JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: path.join(target, 'note.txt') } })
        : JSON.stringify({ action: 'final_response', text: '已根据本轮明确挂载的项目读取说明，内容来自临时挂载的真实文件。' }));
      const events = await collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, {
        workspacePlan, workingDirectory: root, additionalDirectories: [root],
      })));
      assert.equal(events.find((event) => event.type === 'tool_result')!.data.is_error, !success);
      assert.doesNotMatch(JSON.stringify(events), /denied evidence/);
      assert.equal(server.requests.length, success ? 2 : 1);
    }
  });

  for (const mode of ['delivery', 'same-filename', 'stale-claim', 'incomplete', 'deadline', 'partial-deadline', 'workflow', 'budget'] as const) it(`uses a real HTTP MCP tool from the compatible API (${mode})`, async (t) => {
    const root = fixture(t);
    const workspace = path.join(root, 'project');
    const artifactDirectory = path.join(root, 'turn-artifacts');
    fs.mkdirSync(workspace); fs.mkdirSync(artifactDirectory);
    const previousSuite = process.env.CODEX_IM_SUITE_ROOT;
    process.env.CODEX_IM_SUITE_ROOT = root;
    t.after(() => {
      if (previousSuite === undefined) delete process.env.CODEX_IM_SUITE_ROOT;
      else process.env.CODEX_IM_SUITE_ROOT = previousSuite;
    });
    const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    let firstOutput: string | undefined;
    let remoteRequestClosed = false;
    const mcp = http.createServer((request, response) => {
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (value) => { raw += value; });
      request.on('end', () => {
        const message = JSON.parse(raw);
        response.setHeader('content-type', 'application/json');
        const result = (value: unknown) => response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: value }));
        if (message.method === 'initialize') {
          response.setHeader('mcp-session-id', 'custom-agent-fixture');
          result({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
        } else if (message.method === 'notifications/initialized') {
          response.statusCode = 202; response.end();
        } else if (message.method === 'tools/list') {
          result({ tools: [
            { name: 'lookup_widget', description: 'Get the real widget identity', inputSchema: { type: 'object', properties: { action: { enum: ['get'] } } } },
            { name: 'generate_report', description: 'Create the widget report', inputSchema: { type: 'object', properties: { action: { enum: ['create'] }, id: { type: 'string' }, part: { enum: ['second'] } }, required: ['id'] } },
          ] });
        } else if (message.method === 'tools/call') {
          const input = message.params as { name: string; arguments: Record<string, unknown> };
          calls.push(input);
          assert.equal(request.headers.authorization, undefined, 'model API credentials must not leak to the MCP server');
          if (input.name === 'lookup_widget') {
            result({ content: [{ type: 'text', text: JSON.stringify({ success: true, id: 'widget-real-47' }) }] });
          } else {
            assert.equal(input.name, 'generate_report');
            assert.equal(input.arguments.id, 'widget-real-47');
            const outputRoot = input.arguments.artifact_root;
            assert.equal(typeof outputRoot, 'string');
            if (mode !== 'workflow') assert.equal(path.dirname(outputRoot as string), artifactDirectory);
            assert.match(path.basename(outputRoot as string), /^mcp-output-/u);
            assert.notEqual(outputRoot, 'untrusted-output');
            const isSecond = input.arguments.part === 'second';
            if (mode === 'deadline' || (mode === 'partial-deadline' && isSecond)) {
              fs.writeFileSync(path.join(root, 'remote-effect.txt'), 'effect occurred without a tool receipt', 'utf8');
              response.once('close', () => { remoteRequestClosed = !response.writableEnded; });
              return;
            }
            if (isSecond && mode === 'stale-claim') {
              result({ structuredContent: { files: [firstOutput] } });
              return;
            }
            const sameFilename = mode === 'same-filename' || mode === 'workflow';
            const output = path.join(outputRoot as string, isSecond && !sameFilename ? 'details.txt' : 'report.txt');
            if (isSecond && sameFilename) fs.writeFileSync(firstOutput!, '服务重新写了第一步的暂存文件', 'utf8');
            if (!isSecond) firstOutput = output;
            fs.writeFileSync(output, sameFilename && isSecond ? '第二份同名文件' : '报告来自实际工具：widget-real-47', 'utf8');
            result({ content: [{ type: 'text', text: JSON.stringify({ success: true, files: [output], message: '报告已生成' }) }] });
          }
        } else { response.statusCode = 400; response.end(); }
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve, reject) => {
      mcp.closeAllConnections(); mcp.close((error) => error ? reject(error) : resolve());
    }));
    const address = mcp.address();
    assert.ok(address && typeof address !== 'string');
    fs.mkdirSync(path.join(root, 'config', 'mcp.d'), { recursive: true });
    fs.writeFileSync(path.join(root, 'suite.manifest.json'), JSON.stringify({ name: 'fixture-suite' }), 'utf8');
    fs.writeFileSync(path.join(root, 'config', 'mcp.d', 'fixture.json'), JSON.stringify({
      id: 'fixture-mcp', displayName: 'Fixture MCP', enabled: true, type: 'http', cwd: workspace,
      healthCheck: { url: `http://127.0.0.1:${address.port}/mcp` },
    }), 'utf8');
    const server = await serve(t, (request, index) => {
      const prompt = JSON.stringify(request.body.messages);
      if (index === 1) {
        assert.match(prompt, /lookup_widget/);
        assert.match(prompt, /generate_report/);
        return JSON.stringify({ action: 'tool_request', tool: 'mcp_call', args: {
          manifestHint: 'fixture-mcp', tool: 'lookup_widget', arguments: { action: 'get' },
        } });
      }
      assert.match(prompt, /widget-real-47/);
      if (index === 2) return JSON.stringify({ action: 'tool_request', tool: 'mcp_call', args: {
        manifestHint: 'fixture-mcp', tool: 'generate_report', arguments: { action: 'create', id: 'widget-real-47', artifact_root: 'untrusted-output' },
      } });
      if (index === 3 || mode !== 'stale-claim') assert.match(prompt, /报告已生成/);
      if (mode === 'incomplete') return '{"action":"incomplete"}';
      if (index === 3) return JSON.stringify({ action: 'tool_request', tool: 'mcp_call', args: {
        manifestHint: 'fixture-mcp', tool: 'generate_report', arguments: { action: 'create', id: 'widget-real-47', part: 'second' },
      } });
      if (mode !== 'same-filename' && mode !== 'stale-claim' && mode !== 'workflow') assert.match(prompt, /details\.txt/);
      if (mode === 'stale-claim' || mode === 'workflow') return '{"action":"incomplete"}';
      if (mode === 'budget') {
        if (index === 5) assert.match(prompt, /No more tools can be requested/);
        return JSON.stringify({ action: 'tool_request', tool: 'mcp_call', args: {
          manifestHint: 'fixture-mcp', tool: 'lookup_widget', arguments: { action: 'get' },
        } });
      }
      return JSON.stringify({ action: 'final_response', text: '已根据真实组件编号生成报告和明细，两份文件随本次回复交付。' });
    });
    if (mode === 'workflow') {
      const [{ initBridgeContext, _testOnly, registerAdapter }, { resolveProvider, startWorkflowRetryService }, { PendingPermissions },
        { JsonFileStore }, { ArtifactEncodingInspector }, { readWorkflowStatus, requestWorkflowRetry }] = await Promise.all([
        import('claude-to-im'), import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
        import('../artifact-encoding-inspector.js'), import('../workflow-status.js'),
      ]);
      const settings: Config = { ...config(workspace, server.base),
        registeredProjects: [{ id: 'fixture', type: 'generic', displayName: '测试项目', enabled: true, accessMode: 'read_write', workspaceRoot: workspace }],
      };
      const storage = createRuntimeTurnStorage(settings);
      const store = new JsonFileStore(configToSettings(settings));
      const llm = await resolveProvider(settings, new PendingPermissions(), store, storage);
      initBridgeContext({ store, llm, turnStorage: storage, artifactEncoding: new ArtifactEncodingInspector(),
        permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
      const chatId = 'fixture-http-mcp-partial-workflow';
      const workflow = () => readWorkflowStatus().runs.find(run => run.chatId === chatId);
      const sentText: string[] = [];
      const sends: Array<{ chat: string; replyTo?: string; bytes: Buffer }> = [];
      const adapter = {
        channelType: 'feishu', isRunning: () => true, isAuthorized: () => true,
        send: async (message: { text: string }) => { sentText.push(message.text); return { ok: true, messageId: 'fixture-text' }; },
        sendLocalFile: async (chat: string, file: string, replyTo?: string) => {
          sends.push({ chat, replyTo, bytes: fs.readFileSync(file) }); return { ok: true, messageId: 'fixture-file' };
        },
      } as unknown as Parameters<typeof _testOnly.handleMessage>[0];
      await _testOnly.handleMessage(adapter, {
        messageId: 'fixture-mcp-source', address: { channelType: 'feishu', chatId, userId: 'fixture-owner' },
        text: '使用 fixture-mcp 先查组件，再生成报告和明细两个真实文件作为附件发给我。', timestamp: Date.now(),
      });
      assert.equal(sentText.length, 1);
      assert.match(sentText[0], /MCP 已返回部分产物.*已登记 2 个产物.*补交产物/u);
      assert.equal(sends.length, 0);
      const run = workflow()!;
      assert.equal(run.status, 'failed');
      assert.equal(run.delivery?.kind, 'partial_artifacts');
      assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
      assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.mode, 'delivery');
      registerAdapter(adapter);
      const service = startWorkflowRetryService('fixture-mcp-partial-workflow', llm, store, undefined,
        { turnStorage: storage, loadCurrentConfig: () => settings });
      try { await service.pollNow(); }
      finally { service.stop(); registerAdapter({ ...adapter, isRunning: () => false } as typeof adapter); }
      assert.deepEqual(sends, ['报告来自实际工具：widget-real-47', '第二份同名文件']
        .map(text => ({ chat: chatId, replyTo: 'fixture-mcp-source', bytes: Buffer.from(text) })));
      assert.equal(workflow()?.status, 'failed');
      assert.equal(workflow()?.delivery?.status, 'succeeded');
      assert.equal(server.requests.length, 4);
      assert.deepEqual(calls.map(call => call.name), ['lookup_widget', 'generate_report', 'generate_report']);
      return;
    }
    const failures: unknown[] = [];
    const events = await collect(new CodexLocalCliProvider({
      ...config(workspace, server.base), ...(mode.endsWith('deadline') ? { bridgeProcessingTimeoutMs: 2500 } : {}),
    }).streamChat(params(workspace, {
      prompt: '通过 fixture-mcp 先查组件编号，再分别生成组件报告和明细，共两个文件', artifactDirectory,
      executionRequirement: { kind: 'artifact_required', reason: 'fixture produces a real report', requiredToolFamilies: ['mcp', 'artifact'] },
      onProviderTerminalFailure: failure => failures.push(failure),
    })));
    const secondTool = mode === 'delivery' || mode === 'same-filename' || mode === 'stale-claim' || mode === 'partial-deadline' || mode === 'budget';
    assert.deepEqual(calls.map((call) => call.name), ['lookup_widget', 'generate_report',
      ...(secondTool ? ['generate_report'] : []), ...(mode === 'budget' ? ['lookup_widget'] : [])]);
    if (mode === 'same-filename' || mode === 'stale-claim') {
      const reports = events.filter(event => event.type === 'tool_result')
        .map(event => JSON.parse(event.data.content).data.artifacts as string[]);
      const first = reports[1][0];
      assert.equal(path.basename(first), 'report.txt');
      assert.equal(fs.readFileSync(first, 'utf8'), '报告来自实际工具：widget-real-47');
      if (mode === 'stale-claim') {
        assert.deepEqual(reports[2], []);
        assert.deepEqual(failures, [{ kind: 'runtime_mcp', phase: 'execution', reason: 'execution_incomplete' }]);
      } else {
        assert.notEqual(calls[1].arguments.artifact_root, calls[2].arguments.artifact_root);
        assert.notEqual(first, reports[2][0]);
        assert.equal(path.basename(reports[2][0]), 'report.txt');
        assert.equal(fs.readFileSync(reports[2][0], 'utf8'), '第二份同名文件');
        assert.deepEqual(failures, []);
      }
      return;
    }
    if (mode.endsWith('deadline')) {
      assert.equal(fs.readFileSync(path.join(root, 'remote-effect.txt'), 'utf8'), 'effect occurred without a tool receipt');
      assert.deepEqual(failures, [{ kind: 'compatible_api_turn', phase: 'execution', reason: 'deadline',
        timeoutMs: 2500, mcpOutcomeUnconfirmed: true }]);
      assert.match(String(events.find(event => event.type === 'error')?.data), /MCP 动作已提交，执行结果未确认/u);
      assert.equal(events.filter(event => event.type === 'tool_result').length, secondTool ? 2 : 1);
      assert.ok(!events.some(event => event.type === 'text' || event.type === 'result'));
      assert.equal(fs.readdirSync(artifactDirectory).filter(name => name.startsWith('mcp-result-')).length, secondTool ? 1 : 0);
      assert.equal(server.requests.length, secondTool ? 3 : 2);
      for (let i = 0; i < 25 && !remoteRequestClosed; i++) await delay(20);
      assert.equal(remoteRequestClosed, true);
      return;
    }
    if (mode === 'incomplete' || mode === 'budget') {
      assert.deepEqual(failures, [{ kind: 'runtime_mcp', phase: 'execution', reason: 'execution_incomplete' }]);
      assert.equal(fs.readdirSync(artifactDirectory).filter(name => name.startsWith('mcp-result-')).length, mode === 'budget' ? 2 : 1);
      assert.equal(events.find((event) => event.type === 'result')?.data.is_error, true);
      assert.doesNotMatch(String(events.find((event) => event.type === 'text')?.data), /cti-final/u);
      assert.equal(server.requests.length, mode === 'budget' ? 5 : 3);
      return;
    }
    assert.deepEqual(failures, []);
    assert.equal(events.some((event) => event.type === 'error'), false, JSON.stringify(events));
    assert.equal(events.filter((event) => event.type === 'tool_result').length, 3);
    const final = events.find((event) => event.type === 'text')!.data as string;
    assert.match(final, /report.txt/);
    assert.match(final, /details.txt/);
    assert.match(final, /真实组件编号/);
    const output = JSON.parse(events.filter(event => event.type === 'tool_result')[1].data.content).data.artifacts[0];
    assert.equal(fs.readFileSync(output, 'utf8'), '报告来自实际工具：widget-real-47');
    assert.equal(server.requests.length, 4);
  });

  for (const stage of ['plan', 'continuation'] as const) {
    it(`cancels an actual pending ${stage} request without executing or returning a success fallback`, async (t) => {
      const root = fixture(t);
      fs.writeFileSync(path.join(root, 'note.txt'), 'cancel fixture', 'utf8');
      let arrived!: () => void;
      const waiting = new Promise<void>((resolve) => { arrived = resolve; });
      const server = await serve(t, (_request, index) => {
        if (stage === 'plan' || index === 2) { arrived(); return null; }
        return '{"action":"tool_request","tool":"read_file","args":{"path":"note.txt"}}';
      });
      const abortController = new AbortController();
      const pending = collect(new CodexLocalCliProvider(config(root, server.base)).streamChat(params(root, { abortController })));
      await Promise.race([waiting, pending.then(() => assert.fail('expected a pending request before completion'))]);
      abortController.abort();
      const events = await pending;
      assert.match(events.find((event) => event.type === 'error')!.data, /取消/);
      assert.equal(events.some((event) => event.type === 'text' || event.type === 'result'), false);
      assert.equal(events.filter((event) => event.type === 'tool_result').length, stage === 'continuation' ? 1 : 0);
    });
  }

  it('separates raw model transport from the light-chat false-completion guard', async (t) => {
    const root = fixture(t);
    const server = await serve(t, () => '我已经执行了真实工具提供的动作');
    const settings = config(root, server.base);
    assert.match((await new ModelApiTransport(settings).complete([{ role: 'user', content: 'fixture' }])).text, /执行/);
    await assert.rejects(new OllamaProvider(settings).complete([{ role: 'user', content: 'fixture' }]), /伪造执行/);
  });
});

describe('physical filesystem boundary for Runtime tools', () => {
  it('blocks junction escape, secret roots and entries during listing/search', (t) => {
    const fixtureRoot = fixture(t);
    const root = path.join(fixtureRoot, 'mounted');
    const outside = path.join(fixtureRoot, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'note.txt'), 'must stay outside', 'utf8');
    fs.symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const options = { workingDirectory: root, allowedRoots: [root] };
    for (const tool of ['read_file', 'list_dir', 'search_files'] as const) {
      const validation = validateJsonToolRequest({ action: 'tool_request', tool, args: { path: tool === 'read_file' ? 'link/note.txt' : 'link' } }, options);
      assert.equal(validation.ok, false);
      if (!validation.ok) assert.match(validation.error, /outside allowed roots/);
    }
    const secret = path.join(root, 'protected');
    fs.mkdirSync(secret);
    fs.writeFileSync(path.join(secret, 'private-note.txt'), 'private', 'utf8');
    const scope = { ...options, deniedRoots: [secret] };
    for (const tool of ['list_dir', 'search_files'] as const) {
      const validation = validateJsonToolRequest({ action: 'tool_request', tool, args: { path: '.' } }, scope);
      assert.equal(validation.ok, true);
      if (validation.ok) {
        const result = executeJsonToolRequest(validation.request);
        assert.equal(result.ok, true);
        assert.doesNotMatch(JSON.stringify(result), /private-note|protected|"link"/);
      }
    }
  });

  it('rechecks a validated path when a directory becomes an external junction before execution', (t) => {
    const fixtureRoot = fixture(t);
    const root = path.join(fixtureRoot, 'mounted');
    const folder = path.join(root, 'folder');
    const outside = path.join(fixtureRoot, 'outside');
    fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(folder, 'note.txt'), 'before', 'utf8');
    fs.writeFileSync(path.join(outside, 'note.txt'), 'outside secret', 'utf8');
    const validation = validateJsonToolRequest({ action: 'tool_request', tool: 'read_file', args: { path: 'folder/note.txt' } }, { workingDirectory: root, allowedRoots: [root] });
    assert.equal(validation.ok, true);
    fs.renameSync(folder, path.join(root, 'before'));
    fs.symlinkSync(outside, folder, process.platform === 'win32' ? 'junction' : 'dir');
    if (validation.ok) {
      const result = executeJsonToolRequest(validation.request);
      assert.equal(result.ok, false);
      assert.doesNotMatch(JSON.stringify(result), /outside secret/);
    }
  });
});
