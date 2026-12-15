import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configToSettings } from '../config.js';
import type { StreamChatParams } from 'claude-to-im/host';
import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import type { Config } from '../config.js';
import { resolveCodexOssBaseUrl } from '../model-api-endpoints.js';
import { createRuntimeTurnStorage } from '../turn-storage.js';

test('OSS endpoint uses an API root and does not accept URL credentials or unbound query options', () => {
  assert.equal(resolveCodexOssBaseUrl('http://127.0.0.1:1234/'), 'http://127.0.0.1:1234/v1');
  assert.equal(resolveCodexOssBaseUrl('https://example.invalid/gateway/v1/'), 'https://example.invalid/gateway/v1');
  assert.equal(resolveCodexOssBaseUrl('https://example.invalid/gateway/v1/responses'), 'https://example.invalid/gateway/v1');
  for (const value of ['file:///private/file', 'http://user:secret@example.invalid', 'https://example.invalid/v1?secret=key', 'https://example.invalid/#']) {
    assert.throws(() => resolveCodexOssBaseUrl(value), error => error instanceof Error && !error.message.includes('secret'));
  }
});

function parseEvents(chunk: string): Array<{ type: string; data: string }> {
  return chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
}

// Real installed CLI is an opt-in fixture. It only talks to its temporary numeric-loopback service.
const executable = process.env.CTI_TEST_OSS_CODEX_EXE;
test('installed Codex OSS uses the configured loopback endpoint for Ollama and LM Studio and drives the native tool owner', {
  skip: process.platform !== 'win32' || !executable, timeout: 55_000,
}, async t => {
  assert.ok(process.env.CTI_TEST_ROOT && executable && path.isAbsolute(executable));
  assert.equal(path.basename(executable).toLowerCase(), 'codex.exe');
  assert.ok(fs.statSync(executable).isFile());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-installed-oss-'));
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  const callLog: Array<{ method?: string; url?: string; authorization?: string; model?: unknown }> = [];
  const model = 'cti-fixture:latest';
  const outputText = 'verified-loopback-oss';
  const allowedToolPlan = JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
    command: 'node -e "require(\'fs\').writeFileSync(\'proof.txt\',\'isolated bytes\')"', cwd: workspace, artifactPaths: ['proof.txt'],
  } });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8'); req.on('data', text => { raw += text; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url;
      callLog.push({ method: req.method, url, authorization: req.headers.authorization, model: body.model });
      const writeJson = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url === '/fixture/v1/models') return writeJson({ object: 'list', data: [{ id: model, object: 'model', created: 0, owned_by: 'fixture' }] });
      if (url === '/fixture/api/version') return writeJson({ version: '0.13.5' });
      if (url === '/fixture/api/tags') return writeJson({ models: [{ name: model, model, size: 1, digest: 'fixture', modified_at: '2026-11-19T00:00:00Z' }] });
      if (url !== '/fixture/v1/responses') return writeJson({ error: 'fixture route mismatch' }, 404);
      const promptBytes = JSON.stringify(body.input);
      const composing = promptBytes?.includes('Final answer composer');
      if (promptBytes?.includes('fixture-oss-supplement') && composing) return writeJson({ error: { message: 'fixture-private-upstream-info' } }, 400);
      const toolRequest = ['fixture-shell-output', 'fixture-oss-supplement'].some(marker => promptBytes?.includes(marker));
      const text = toolRequest && !composing ? allowedToolPlan : outputText;
      const item = { type: 'message', id: 'msg_cti', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
      const response = { id: 'resp_cti', object: 'response', status: 'completed', created_at: 0, model, output: [item], usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 } };
      if (body.stream !== true) return writeJson(response);
      const events = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const ambient = new Map(['PATH', 'CODEX_OSS_BASE_URL', 'CODEX_OSS_PORT', 'OPENAI_API_KEY'].map(k => [k, process.env[k]]));
  t.after(async () => {
    for (const [k, value] of ambient) { if (value === undefined) delete process.env[k]; else process.env[k] = value; }
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (path.dirname(path.resolve(root)) === path.resolve(os.tmpdir())) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  process.env.PATH = `${path.dirname(executable)}${path.delimiter}${ambient.get('PATH') || ''}`;
  process.env.CODEX_OSS_BASE_URL = `${baseUrl}/unselected/v1`;
  process.env.CODEX_OSS_PORT = '1';
  process.env.OPENAI_API_KEY = 'fixture-wrong-key';
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: workspace, allowedWorkspaceRoots: [workspace],
    localAiKind: 'ollama', localAiBaseUrl: `${baseUrl}/fixture`, localAiModel: model, codexModelSource: 'local_api',
    toolIsolationMode: 'windows_appcontainer', bridgeProcessingTimeoutMs: 8000 };
  const storage = createRuntimeTurnStorage(config);
  const scope = { sessionId: path.basename(root), turnId: 'fixture-tool' };
  const workspacePlan: NonNullable<StreamChatParams['workspacePlan']> = { version: 'cti-turn-workspace/v1', resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
    primaryWorkspace: { path: workspace, accessMode: 'read_write', evidenceIds: [], reason: 'fixture', expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [] };
  const planInput: StreamChatParams = { ...scope, workspacePlan, artifactDirectory: storage.getArtifactDirectory(scope), prompt: 'fixture-shell-output',
    executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['shell'] } };
  const toolEvents = [];
  for await (const chunk of new CodexLocalCliProvider(config).streamChat(planInput)) toolEvents.push(...parseEvents(chunk));
  assert.ok(!toolEvents.some(event => event.type === 'error'), JSON.stringify(toolEvents));
  const artifactResult = JSON.parse(JSON.parse(toolEvents.find(event => event.type === 'tool_result')!.data).content);
  assert.equal(artifactResult.data.isolation, 'windows_appcontainer');
  assert.equal(fs.readFileSync(artifactResult.data.artifacts[0], 'utf8'), 'isolated bytes');
  assert.equal(fs.existsSync(path.join(workspace, 'proof.txt')), false);
  assert.match(toolEvents.find(event => event.type === 'text')!.data, /verified-loopback-oss/u);
  assert.equal(callLog.filter(item => item.method === 'POST' && item.url === '/fixture/v1/responses').length, 2);
  const baseline = callLog.length;
  const lmEvents = [];
  for await (const chunk of new CodexLocalCliProvider({ ...config, localAiKind: 'lmstudio', localAiBaseUrl: `${baseUrl}/fixture/v1/responses` })
    .streamChat({ ...scope, turnId: 'fixture-text', prompt: 'Say the fixture marker.' })) lmEvents.push(...parseEvents(chunk));
  assert.ok(!lmEvents.some(event => event.type === 'error'), JSON.stringify(lmEvents));
  assert.ok(lmEvents.some(event => event.type === 'text' && event.data === outputText));
  assert.ok(callLog.slice(baseline).some(item => item.url === '/fixture/v1/responses' && item.model === model));
  assert.ok(callLog.every(item => item.url?.startsWith('/fixture/') && !item.authorization), JSON.stringify(callLog));
  const beforeRejectedKey = callLog.length;
  const refusedEvents = [];
  for await (const chunk of new CodexLocalCliProvider({ ...config, localAiApiKey: 'fixture-explicit-key' })
    .streamChat({ ...scope, turnId: 'fixture-rejected-key', prompt: 'Say the fixture marker.' })) refusedEvents.push(...parseEvents(chunk));
  assert.ok(refusedEvents.some(event => event.type === 'error' && /API Key/u.test(event.data)));
  assert.equal(callLog.length, beforeRejectedKey);
  assert.ok(refusedEvents.every(event => !event.data.includes('fixture-explicit-key')));

  const [{ initBridgeContext, _testOnly, registerAdapter }, { resolveProvider, startWorkflowRetryService }, { PendingPermissions }, { JsonFileStore },
    { ArtifactEncodingInspector }, { readWorkflowStatus, requestWorkflowRetry }] = await Promise.all([
    import('claude-to-im'), import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
    import('../artifact-encoding-inspector.js'), import('../workflow-status.js'),
  ]);
  const settings: Config = { ...config, codexRoutingMode: 'manual', localLlmRouterEnabled: true, localLlmRouterMode: 'hybrid',
    registeredProjects: [{ id: 'oss-fixture', type: 'generic', displayName: 'Fixture', enabled: true, accessMode: 'read_write', workspaceRoot: workspace }] };
  const store = new JsonFileStore(configToSettings(settings));
  const llm = await resolveProvider(settings, new PendingPermissions(), store, storage);
  initBridgeContext({ store, llm, turnStorage: storage, artifactEncoding: new ArtifactEncodingInspector(),
    permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
  const chatId = 'fixture-real-oss-supplement';
  const workflow = () => readWorkflowStatus().runs.find(run => run.chatId === chatId);
  const notices: string[] = [];
  const sent: Array<{ bytes: string; replyTo?: string }> = [];
  const adapter = { channelType: 'feishu', isRunning: () => true, isAuthorized: () => true,
    send: async (message: { text: string }) => { notices.push(message.text); return { ok: true, messageId: 'oss-notice' }; },
    sendLocalFile: async (_chatId: string, file: string, replyTo?: string) => {
      sent.push({ bytes: fs.readFileSync(file, 'utf8'), replyTo }); return { ok: true, messageId: 'oss-file' };
    },
  } as unknown as Parameters<typeof _testOnly.handleMessage>[0];
  const countResponses = () => callLog.filter(item => item.method === 'POST' && item.url === '/fixture/v1/responses').length;
  const beforeBridge = countResponses();
  await _testOnly.handleMessage(adapter, {
    messageId: 'oss-original', address: { channelType: 'feishu', chatId, userId: 'oss-owner' },
    text: '生成一个真实文本文件作为附件，并把文件发给我。内容为 fixture-oss-supplement。', timestamp: Date.now(),
  });
  assert.equal(countResponses() - beforeBridge, 2, JSON.stringify({ notices, error: workflow()?.error }));
  assert.equal(fs.existsSync(path.join(workspace, 'proof.txt')), false);
  assert.deepEqual(sent, []);
  assert.equal(notices.length, 1, JSON.stringify(notices));
  assert.match(notices[0], /Codex OSS 整理最终回复时子进程失败.*已登记 1 个产物.*补交产物/u);
  assert.doesNotMatch(notices[0], /fixture-private-upstream-info/u);
  const run = workflow()!;
  assert.equal(run.status, 'failed');
  assert.ok(run.execution?.failureDiagnostics?.some(item => item.code === 'provider.oss_terminal_must_not_restart' && item.autoRetry === false));
  assert.equal(run.delivery?.kind, 'partial_artifacts');
  assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
  assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.mode, 'delivery');
  registerAdapter(adapter);
  const service = startWorkflowRetryService('oss-fixture', llm, store, undefined, { turnStorage: storage, loadCurrentConfig: () => settings });
  try { await service.pollNow(); }
  finally { service.stop(); registerAdapter({ ...adapter, isRunning: () => false } as typeof adapter); }
  assert.equal(countResponses() - beforeBridge, 2);
  assert.deepEqual(sent, [{ bytes: 'isolated bytes', replyTo: 'oss-original' }]);
  assert.equal(workflow()?.status, 'failed');
  assert.equal(workflow()?.delivery?.status, 'succeeded');
});
