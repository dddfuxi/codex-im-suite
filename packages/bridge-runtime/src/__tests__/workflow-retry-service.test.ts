import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { BridgeStore, CodexSdkFailure, FeishuCloudDocumentHost, LLMProvider, StreamChatParams } from 'claude-to-im/host';
import type { Config } from '../config.js';
import { startWorkflowRetryService } from '../main.js';
import { claimNextWorkflowRetry, failWorkflowRun, markInterruptedWorkflowRuns, readWorkflowStatus, recordWorkflowRecoveryInfo, requestWorkflowRetry, startWorkflowRun } from '../workflow-status.js';
import { recordWorkflowDeliveryState, startProviderWorkflowRun } from '../workflow-status.js';
import { hashWorkflowResult, openWorkflowDeliveryOutbox } from '../workflow-delivery-outbox.js';
import { initBridgeContext, registerAdapter } from 'claude-to-im';
import type { BaseChannelAdapter, OutboundMessage } from 'claude-to-im/channel';
import { ArtifactEncodingInspector } from '../artifact-encoding-inspector.js';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { createWorkflowTurnDelivery } from '../workflow-turn-delivery.js';
import { CodexProvider } from '../codex-provider.js';
import { PendingPermissions } from '../permission-gateway.js';
import { sseEvent } from '../sse-utils.js';

let root = '';
const previousHome = process.env.CTI_HOME;
const services: Array<ReturnType<typeof startWorkflowRetryService>> = [];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-retry-service-'));
  process.env.CTI_HOME = path.join(root, 'home');
});
afterEach(() => {
  for (const service of services.splice(0)) service.stop();
  registerAdapter({ channelType: 'feishu', isRunning: () => false } as unknown as BaseChannelAdapter);
  if (previousHome === undefined) delete process.env.CTI_HOME; else process.env.CTI_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

function fixture(queueDefault = true) {
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  const config = {
    runtime: 'codex', enabledChannels: [], defaultWorkDir: workspace, defaultMode: 'code',
    registeredProjects: [{ id: 'project', displayName: 'Project', type: 'generic', workspaceRoot: workspace, enabled: true, accessMode: 'read_write' }],
  } as Config;
  const store = {
    getSession: () => ({ id: 'session', model: '', working_directory: workspace }),
    listChannelBindings: () => [{ channelType: 'feishu', chatId: 'chat', codepilotSessionId: 'session' }],
    addMessage: () => { throw new Error('cancelled turns must not publish history'); },
  } as unknown as BridgeStore;
  const run = startWorkflowRun({ sessionId: 'session', prompt: 'Read current project', channelType: 'feishu', chatId: 'chat' });
  recordWorkflowRecoveryInfo(run.id, { prompt: 'Read current project', workingDirectory: workspace, channelType: 'feishu', chatId: 'chat', maxAutoAttempts: 2,
    executionRequirement: { kind: 'local_read_required', reason: 'read', requiredToolFamilies: ['read'] } });
  if (queueDefault) {
    failWorkflowRun(run.id, 'not started');
    requestWorkflowRetry(run.id, 'manual');
  }
  const start = (provider: LLMProvider, cloudDocuments?: FeishuCloudDocumentHost, options: Parameters<typeof startWorkflowRetryService>[4] = {}) => {
    const service = startWorkflowRetryService('test-runtime', provider, store, cloudDocuments, { ...options, loadCurrentConfig: () => config });
    services.push(service);
    return service;
  };
  return { config, store, workspace, run, start };
}

for (const mode of ['confirmed', 'permission-changed', 'no-live-grant', 'project-revoked', 'unsafe-effect', 'file-changed'] as const) {
  test('mobile delivery never starts a provider and verifies the original submitter at dispatch: ' + mode, async () => {
    const f = fixture(false);
    const actor = { sessionId: 'session', userId: 'user', chatId: 'chat', sourceMessageId: 'source', turnId: 'turn' };
    const params: StreamChatParams = { sessionId: actor.sessionId, turnId: actor.turnId, sourceMessageId: actor.sourceMessageId,
      sourceChannelType: 'feishu', sourceUserId: actor.userId, sourceChatId: actor.chatId, prompt: 'show file', workingDirectory: f.workspace };
    const run = startProviderWorkflowRun(params, { channelType: 'feishu', chatId: 'chat' });
    assert.equal(requestWorkflowRetry(run.id, 'feishu_card', { action: 'retry_execution' }), null);
    const state = () => readWorkflowStatus().runs.find(item => item.id === run.id)!;
    const file = path.join(f.workspace, 'result.txt');
    fs.writeFileSync(file, 'safe');
    const lifecycle = createWorkflowTurnDelivery(run.id, params);
    const journal = lifecycle.begin('delivered already');
    const plan = { replyToMessageId: 'source', text: 'delivered already', files: [file], images: [], parseMode: 'plain' as const };
    await journal.prepare(plan);
    await journal.dispatch('text', async () => ({ ok: true, messageId: 'sent' }));
    if (mode === 'unsafe-effect') await assert.rejects(journal.guardEffect!('artifact:upload:0', async () => { throw new Error('unknown'); }));
    await journal.dispatch('file:0', async () => ({ ok: false }));
    assert.equal(lifecycle.getFeishuDeliveryAction!(actor), undefined);
    lifecycle.fail(new Error('attachment not acknowledged'));
    for (const field of Object.keys(actor)) assert.equal(lifecycle.getFeishuDeliveryAction!({ ...actor, [field]: 'other' }), undefined);
    const offer = lifecycle.getFeishuDeliveryAction!(actor);
    if (mode === 'unsafe-effect') {
      assert.equal(offer, undefined);
      return;
    }
    assert.ok(offer?.needsConfirmation);
    assert.equal(offer.submit(false, () => true), false);
    assert.equal(state().status, 'failed');
    let permit = true;
    if (mode === 'no-live-grant') {
      assert.equal(requestWorkflowRetry(run.id, 'feishu_card', { action: 'retry_delivery',
        resultHash: state().delivery!.resultHash, deliveryStatus: 'unknown' })?.status, 'retry_pending');
    } else {
      assert.equal(offer.submit(true, () => permit), true);
      assert.equal(offer.submit(true, () => permit), false);
    }
    if (mode === 'permission-changed') permit = false;
    if (mode === 'project-revoked') f.config.registeredProjects![0].enabled = false;
    if (mode === 'file-changed') fs.writeFileSync(file, 'not the original file');
    let providerCalls = 0; let repeats = 0; let files = 0;
    const service = f.start({ streamChat: () => { providerCalls++; throw new Error('must not execute'); } }, undefined, {
      deliver: async request => {
        assert.equal(request.address.userId, actor.userId);
        assert.equal(request.replyToMessageId, actor.sourceMessageId);
        const outbox = request.deliveryJournal!;
        await outbox.prepare(request.preparedDelivery!);
        await outbox.dispatch('text', async () => { repeats++; return { ok: true }; });
        return outbox.dispatch('file:0', async () => { files++; return { ok: true, messageId: 'file' }; });
      },
    });
    await service.pollNow();
    assert.equal(providerCalls, 0); assert.equal(repeats, 0);
    assert.equal(files, mode === 'confirmed' ? 1 : 0);
    assert.equal(state().status, mode === 'confirmed' ? 'succeeded' : 'failed');
    assert.equal(state().retry?.requestedBy, 'feishu_card');
  });
}

test('normal screenshot delivery requires the same-turn shell receipt and its original bytes', async () => {
  const f = fixture(false);
  const storage = new RuntimeTurnStorage({ artifactRoot: path.join(root, 'artifacts'), uploadRoot: path.join(root, 'uploads'), scratchRoot: path.join(root, 'scratch') });
  const scope = { sessionId: 'session', turnId: 'screenshot-turn' };
  const artifactDirectory = storage.getArtifactDirectory(scope);
  const slot = fs.mkdtempSync(path.join(artifactDirectory, 'sdk-capture-'));
  const image = path.join(slot, 'screenshot.png');
  fs.writeFileSync(image, 'original');
  const lifecycle = createWorkflowTurnDelivery(f.run.id, { ...scope, prompt: '截个图', artifactDirectory, workingDirectory: f.workspace }, storage);
  const journal = lifecycle.begin('截图结果');
  const plan = { text: '截图结果', parseMode: 'plain' as const, images: [image], files: [] };
  await assert.rejects(journal.prepare(plan), /workflow_delivery_state_invalid/u);
  const [receipt] = storage.registerToolResultArtifacts({ ...scope, toolUseId: 'capture-command', toolName: 'Bash', isError: false, content: { ok: true, images: [image] } });
  assert.equal(receipt.recoverableManagedOutput, true);
  fs.writeFileSync(image, 'replaced');
  await assert.rejects(journal.prepare(plan), /workflow_delivery_state_invalid/u);
  fs.writeFileSync(image, 'original');
  await journal.prepare(plan);
  await journal.dispatch('image:0', async () => ({ ok: true, messageId: 'image-ack' }));
  await journal.dispatch('text', async () => ({ ok: true, cardId: 'card-ack' }));
  lifecycle.complete();
  const finished = readWorkflowStatus().runs.find(run => run.id === f.run.id);
  assert.equal(finished?.delivery?.sentParts, 2);
  assert.equal(finished?.status, 'succeeded');
});

for (const mode of ['valid', 'unpaired', 'cleanup-unconfirmed', 'sdk-startup'] as const) test(`background execution retry checkpoints only trusted new-attempt outputs (${mode})`, async () => {
  const f = fixture(false);
  const storage = new RuntimeTurnStorage({ artifactRoot: path.join(root, 'artifacts'), uploadRoot: path.join(root, 'uploads'), scratchRoot: path.join(root, 'scratch') });
  const oldScope = { sessionId: 'session', turnId: 'old-turn' };
  const oldOutput = path.join(storage.getArtifactDirectory(oldScope), 'old.txt');
  fs.writeFileSync(oldOutput, 'previous attempt');
  const sourceFile = path.join(f.workspace, 'project.txt');
  fs.writeFileSync(sourceFile, 'original project');
  recordWorkflowRecoveryInfo(f.run.id, { prompt: 'generate an artifact', workingDirectory: f.workspace, channelType: 'feishu',
    chatId: 'chat', messageId: 'original-message', turnId: oldScope.turnId,
    executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['artifact'] } });
  failWorkflowRun(f.run.id, 'not started');
  assert.equal(requestWorkflowRetry(f.run.id)?.retry?.status, 'manual_pending');
  let executions = 0;
  let output = '';
  const provider: LLMProvider = { streamChat(params) {
    executions++;
    assert.match(params.turnId!, /^retry-/u);
    assert.notEqual(params.artifactDirectory, path.dirname(oldOutput));
    output = path.join(params.artifactDirectory!, 'current.txt');
    fs.writeFileSync(output, 'current, verified');
    return new ReadableStream({ start(controller) {
      if (mode !== 'unpaired') controller.enqueue(sseEvent('tool_use', { id: 'tool', name: 'Bash' }));
      controller.enqueue(sseEvent('tool_result', { tool_use_id: 'tool', content: { files: [output, oldOutput, sourceFile] }, is_error: false }));
      if (mode === 'cleanup-unconfirmed') params.onProviderTerminalFailure?.({ kind: 'runtime_isolation', phase: 'execution', reason: 'cleanup_unconfirmed' });
      else if (mode === 'sdk-startup') params.onProviderTerminalFailure?.({ kind: 'codex_sdk', reason: 'startup_failed' });
      else params.onProviderTerminalFailure?.({ kind: 'codex_sdk', reason: 'deadline', timeoutMs: 1000 });
      controller.enqueue(sseEvent('error', 'untrusted specific text'));
      controller.close();
    } });
  } };
  const service = f.start(provider, undefined, { turnStorage: storage });
  await service.pollNow();
  const saved = () => readWorkflowStatus().runs.find(row => row.id === f.run.id)!;
  assert.equal(executions, 1);
  assert.equal(saved().status, 'failed');
  assert.equal(saved().retry?.attempts, 1);
  assert.match(saved().error!, mode === 'cleanup-unconfirmed' ? /清理/u : mode === 'sdk-startup' ? /SDK 启动失败/u : /1 秒运行时限/u);
  assert.notEqual(saved().recovery?.input?.turnId, oldScope.turnId);
  assert.equal(saved().events.find(event => event.type === 'workflow.retry.artifact_attempt')?.data?.previousTurnId, oldScope.turnId);
  assert.equal(fs.readFileSync(oldOutput, 'utf8'), 'previous attempt');
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), 'original project');
  markInterruptedWorkflowRuns('restarted-runtime');
  assert.equal(requestWorkflowRetry(f.run.id, 'auto')?.retry?.status, 'unavailable');
  if (mode !== 'valid') {
    assert.equal(saved().delivery, undefined);
    assert.equal(requestWorkflowRetry(f.run.id, 'manual')?.retry?.status, 'unavailable');
    return;
  }
  assert.equal(saved().delivery?.kind, 'partial_artifacts');
  const notices: OutboundMessage[] = [];
  const sent: string[] = [];
  initBridgeContext({ store: { ...f.store, getSetting: () => null, insertAuditLog: () => {}, checkDedup: () => false, insertDedup: () => {} } as unknown as BridgeStore,
    llm: provider, permissions: { resolvePendingPermission: () => false }, lifecycle: {}, artifactEncoding: new ArtifactEncodingInspector() });
  registerAdapter({ channelType: 'feishu', isRunning: () => true,
    send: async (notice: OutboundMessage) => { notices.push(notice); return { ok: true, messageId: 'partial-notice' }; },
    sendLocalFile: async (_chat: string, file: string) => { sent.push(fs.readFileSync(file, 'utf8')); return { ok: true, messageId: 'partial-file' }; },
  } as unknown as BaseChannelAdapter);
  assert.equal(requestWorkflowRetry(f.run.id, 'manual')?.retry?.mode, 'delivery');
  await service.pollNow();
  assert.deepEqual(sent, ['current, verified']);
  assert.deepEqual(notices.map(notice => notice.replyToMessageId), ['original-message']);
  assert.equal(executions, 1);
  assert.equal(saved().status, 'failed');
  assert.equal(saved().delivery?.status, 'succeeded');
  assert.equal(saved().retry?.attempts, 1);
});

for (const scenario of ['valid', 'sdk-eof', 'sdk-mcp-image', 'sdk-mcp-file', 'isolation-unconfirmed', 'changed', 'rebound', 'tampered', 'cancelled', 'interrupted'] as const) test(`Provider failure only supplements admitted same-turn files (${scenario})`, async () => {
  const f = fixture(false);
  const scope = { sessionId: 'session', turnId: 'source-turn' };
  const storage = new RuntimeTurnStorage({ artifactRoot: path.join(root, 'artifacts'), uploadRoot: path.join(root, 'uploads'), scratchRoot: path.join(root, 'scratch') });
  const artifactDirectory = storage.getArtifactDirectory(scope);
  let currentFile = path.join(artifactDirectory, 'output.txt');
  let source: { toolUseId: string; toolName: string; content: unknown };
  let actualFailure: CodexSdkFailure | undefined;
  const executionRequirement = { kind: 'artifact_required' as const, reason: 'render previews', requiredToolFamilies: ['artifact'] };
  const expectedImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=', 'base64');
  const otherFile = path.join(f.workspace, 'existing.txt');
  fs.writeFileSync(otherFile, 'unrelated workspace source');
  const sdkMcp = scenario === 'sdk-mcp-image' || scenario === 'sdk-mcp-file';
  const expectedFile = Buffer.from('verified preview result', 'utf8');
  if (sdkMcp) {
    const sdk = new CodexProvider(new PendingPermissions(), { turnTimeoutMs: 150 });
    let runs = 0;
    (sdk as any).sdk = {};
    (sdk as any).codex = { startThread: () => ({ runStreamed: () => ({ events: {
      [Symbol.asyncIterator]() {
        runs++;
        const result = scenario === 'sdk-mcp-image'
          ? { content: [{ type: 'image', mimeType: 'image/png', data: expectedImage.toString('base64') }] }
          : { content: [{ type: 'text', text: 'saved' }], structured_content: { files: [currentFile, otherFile] } };
        if (scenario === 'sdk-mcp-file') fs.writeFileSync(currentFile, expectedFile);
        const queue = [
          { type: 'thread.started', thread_id: 'original-sdk-thread' },
          { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'preview-1', server: 'unitymcp', tool: 'manage_camera',
            status: 'completed', result } },
        ];
        return { next: () => queue.length ? Promise.resolve({ done: false, value: queue.shift() }) : new Promise(() => {}),
          return: async () => ({ done: true }) };
      },
    } }) }) };
    const keepAlive = setTimeout(() => {}, 500);
    const events: Array<{ type: string; data: string }> = [];
    try {
      for await (const chunk of sdk.streamChat({ ...scope, prompt: 'render previews', artifactDirectory, executionRequirement,
        onProviderTerminalFailure: failure => { if (failure.kind === 'codex_sdk') actualFailure = failure; } })) {
        events.push(...chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))));
      }
    } finally { clearTimeout(keepAlive); }
    assert.equal(runs, 1);
    assert.deepEqual(actualFailure, { kind: 'codex_sdk', reason: 'deadline', timeoutMs: 150 });
    assert.equal(events.some(event => event.type === 'result' || event.type === 'text'), false);
    const toolUse = JSON.parse(events.find(event => event.type === 'tool_use')!.data);
    const toolResult = JSON.parse(events.find(event => event.type === 'tool_result')!.data);
    assert.equal(toolUse.id, toolResult.tool_use_id); assert.equal(toolResult.is_error, false);
    const checkpoint = JSON.parse(toolResult.content);
    if (scenario === 'sdk-mcp-file') assert.deepEqual(checkpoint.files, [currentFile]);
    else currentFile = checkpoint.images[0];
    assert.deepEqual(fs.readFileSync(currentFile), scenario === 'sdk-mcp-image' ? expectedImage : expectedFile);
    source = { toolUseId: toolUse.id, toolName: toolUse.name, content: toolResult.content };
  } else {
    fs.writeFileSync(currentFile, 'verified preview result');
    source = { toolUseId: 'capture-1', toolName: 'capture', content: { files: [currentFile, otherFile] } };
  }
  const [currentArtifact, copied] = storage.registerToolResultArtifacts({ ...scope, ...source,
    workspacePlan: { version: 'cti-turn-workspace/v1', resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
      primaryWorkspace: { path: f.workspace, accessMode: 'read_write', reason: 'fixture', evidenceIds: [], expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [] },
    isError: false });
  assert.equal(currentArtifact.recoverableManagedOutput, true);
  assert.equal(copied?.recoverableManagedOutput, undefined);
  assert.throws(() => storage.resolveTimeoutArtifacts({ ...scope, turnId: 'other-turn' }, [currentArtifact.id]));
  const params: StreamChatParams = { ...scope, workingDirectory: f.workspace, prompt: 'render previews', sourceChannelType: 'feishu',
    sourceChatId: 'chat', sourceMessageId: 'original-message', executionRequirement: { ...executionRequirement, requiredToolFamilies: ['artifact'] },
    abortController: new AbortController() };
  recordWorkflowRecoveryInfo(f.run.id, { prompt: params.prompt, workingDirectory: f.workspace, turnId: scope.turnId, messageId: params.sourceMessageId,
    channelType: 'feishu', chatId: 'chat', executionRequirement: params.executionRequirement });
  const lifecycle = createWorkflowTurnDelivery(f.run.id, params, storage);
  if (scenario === 'isolation-unconfirmed') {
    assert.equal(await lifecycle.preparePartialArtifacts!({ kind: 'codex_sdk', reason: 'startup_failed' }, [currentArtifact.id]), 0);
    for (const reason of ['cleanup_unconfirmed', 'receipt_failed'] as const) {
      assert.equal(await lifecycle.preparePartialArtifacts!(
        { kind: 'runtime_isolation', phase: 'execution', reason }, [currentArtifact.id]), 0);
    }
    assert.equal(readWorkflowStatus().runs.find((item) => item.id === f.run.id)?.delivery, undefined);
    return;
  }
  const error = scenario === 'sdk-eof' ? 'Codex SDK 未收到回合完成事件。'
    : sdkMcp ? 'Codex turn exceeded the 1s safety limit.' : 'Codex turn exceeded the 300s safety limit.';
  assert.equal(await lifecycle.preparePartialArtifacts!(actualFailure ?? (scenario === 'sdk-eof'
    ? { kind: 'codex_sdk', reason: 'incomplete_stream' }
    : { kind: 'codex_sdk', reason: 'deadline', timeoutMs: 300_000 }), [currentArtifact.id]), 1);
  if (scenario === 'cancelled') params.abortController?.abort();
  lifecycle.fail(new Error(error));
  const saved = () => readWorkflowStatus().runs.find((item) => item.id === f.run.id)!;
  assert.equal(saved().delivery?.kind, 'partial_artifacts');
  assert.equal(saved().delivery?.sentParts, 0);
  if (scenario === 'cancelled') {
    assert.equal(saved().status, 'cancelled');
    assert.notEqual(requestWorkflowRetry(f.run.id, 'manual')?.retry?.status, 'manual_pending');
    return;
  }
  markInterruptedWorkflowRuns('fixture-restart');
  assert.equal(requestWorkflowRetry(f.run.id, 'auto')?.retry?.status, 'unavailable');
  assert.equal(requestWorkflowRetry(f.run.id, 'manual')?.retry?.mode, 'delivery');
  if (scenario === 'interrupted') {
    assert.equal(claimNextWorkflowRetry('old-worker')?.id, f.run.id);
    markInterruptedWorkflowRuns('replacement-runtime');
    assert.equal(saved().error, error);
    assert.equal(saved().status, 'failed');
    assert.equal(claimNextWorkflowRetry('new-worker'), null);
    assert.equal(requestWorkflowRetry(f.run.id, 'manual')?.retry?.status, 'manual_pending');
  }
  if (scenario === 'changed') fs.writeFileSync(currentFile, 'different preview bytes');
  if (scenario === 'rebound') f.store.listChannelBindings = () => [];
  if (scenario === 'tampered') {
    const outboxPath = path.join(process.env.CTI_HOME!, 'runtime', 'workflow-delivery', `${hashWorkflowResult(f.run.id)}.json`);
    const state = JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
    const replacement = 'substituted output';
    const binding = JSON.parse(state.result);
    binding.text = state.plan.text = 'substituted notice';
    binding.files[0].sha256 = state.parts['file:0'].sha256 = hashWorkflowResult(replacement);
    state.planHash = hashWorkflowResult(JSON.stringify(state.plan));
    state.result = JSON.stringify(binding);
    state.resultHash = hashWorkflowResult(state.result);
    fs.writeFileSync(currentFile, replacement);
    fs.writeFileSync(outboxPath, JSON.stringify(state));
  }

  let providerCalls = 0;
  const notices: OutboundMessage[] = []; const files: string[] = [];
  const inspector = new ArtifactEncodingInspector();
  const forbiddenProvider: LLMProvider = { streamChat() { providerCalls++; throw new Error('must not execute'); } };
  initBridgeContext({ store: { ...f.store, getSetting: () => null, insertAuditLog: () => {}, checkDedup: () => false, insertDedup: () => {} } as unknown as BridgeStore,
    llm: forbiddenProvider, permissions: { resolvePendingPermission: () => false }, lifecycle: {}, artifactEncoding: inspector });
  registerAdapter({ channelType: 'feishu', isRunning: () => true,
    send: async (message: OutboundMessage) => { notices.push(message); return { ok: true, messageId: 'partial-notice' }; },
    sendLocalFile: async (_chat: string, file: string) => {
      if (scenario === 'sdk-mcp-image') assert.deepEqual(fs.readFileSync(file), expectedImage);
      if (scenario === 'sdk-mcp-file') assert.deepEqual(fs.readFileSync(file), expectedFile);
      files.push(file); return { ok: true, messageId: 'partial-file' };
    },
  } as unknown as BaseChannelAdapter);
  await f.start(forbiddenProvider, undefined, { turnStorage: storage }).pollNow();
  assert.equal(providerCalls, 0);
  assert.equal(saved().status, 'failed');
  assert.equal(saved().error, error);
  if (scenario !== 'valid' && scenario !== 'sdk-eof' && !sdkMcp && scenario !== 'interrupted') {
    assert.equal(saved().delivery?.sentParts, 0);
    assert.deepEqual(notices, []); assert.deepEqual(files, []);
    assert.equal(saved().retry?.status, 'failed');
    return;
  }
  assert.deepEqual(files, [currentFile]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].replyToMessageId, 'original-message');
  assert.match(notices[0].text, /原任务.*仍未完成/u);
  assert.equal(saved().delivery?.status, 'succeeded');
  assert.equal(saved().retry?.status, 'succeeded');
  assert.equal(requestWorkflowRetry(f.run.id, 'manual')?.retry?.status, 'succeeded');
  assert.equal(claimNextWorkflowRetry('duplicate-click'), null);
});

for (const damaged of [false, true]) test(`production retry inspects only pending attachments and ${damaged ? 'rejects damaged bytes without original receipts' : 'completes valid remaining delivery'}`, async () => {
  const f = fixture(); let providerCalls = 0; const files: string[] = []; const notices: OutboundMessage[] = [];
  const done = path.join(f.workspace, 'sent.txt'); const pending = path.join(f.workspace, 'pending.txt');
  fs.writeFileSync(done, 'already sent'); fs.writeFileSync(pending, damaged ? Buffer.from([0xff, 0xfe, 0x80]) : 'valid UTF-8 bytes');
  const result = 'original final result'; const resultHash = hashWorkflowResult(result);
  recordWorkflowDeliveryState(f.run.id, { resultHash, status: 'pending', attempts: 0, sentParts: 0, totalParts: 0 });
  const open = () => openWorkflowDeliveryOutbox({ runId: f.run.id, sessionId: 'session', channelType: 'feishu', chatId: 'chat',
    result, resultHash, requiresPreparedPlan: true, access: { allowedRoots: [f.workspace] },
    onState: (summary) => recordWorkflowDeliveryState(f.run.id, summary) });
  const outbox = open(); await outbox.journal.prepare({ text: result, parseMode: 'plain', images: [], files: [done, pending] });
  await outbox.journal.dispatch('text', async () => ({ ok: true, messageId: 'original-text' }));
  await outbox.journal.dispatch('file:0', async () => ({ ok: true, messageId: 'original-file' })); fs.unlinkSync(done);
  failWorkflowRun(f.run.id, 'interrupted before last file'); requestWorkflowRetry(f.run.id, 'manual');
  const inspected: string[][] = []; const inspector = new ArtifactEncodingInspector();
  initBridgeContext({ store: { ...f.store, getSetting: () => null, insertAuditLog: () => {}, checkDedup: () => false, insertDedup: () => {} } as unknown as BridgeStore,
    llm: { streamChat() { throw new Error('must not execute'); } }, permissions: { resolvePendingPermission: () => false }, lifecycle: {},
    artifactEncoding: { inspectFiles(input) { inspected.push(input.files); return inspector.inspectFiles(input); } } });
  registerAdapter({ channelType: 'feishu', isRunning: () => true,
    send: async (message: OutboundMessage) => { notices.push(message); return { ok: true, messageId: 'diagnostic' }; },
    sendLocalFile: async (_chat: string, file: string) => { files.push(file); return { ok: true, messageId: 'last-file' }; },
  } as unknown as BaseChannelAdapter);
  const service = f.start({ streamChat() { providerCalls++; throw new Error('must not execute'); } });
  await service.pollNow();
  const current = readWorkflowStatus().runs.find((run) => run.id === f.run.id)!;
  assert.equal(providerCalls, 0); assert.deepEqual(inspected, [[pending]]);
  if (damaged) {
    assert.equal(current.status, 'failed'); assert.deepEqual(files, []); assert.equal(notices.length, 1);
    assert.match(notices[0].text, /文件编码检查失败，未发送/u);
    assert.equal(open().snapshot().sentParts, 2); assert.notEqual(open().snapshot().status, 'succeeded');
  } else {
    assert.equal(current.status, 'succeeded'); assert.deepEqual(files, [pending]); assert.deepEqual(notices, []);
    assert.equal(open().snapshot().sentParts, 3);
  }
});

test('delivery retry cannot promote an acknowledged failure notice over an unknown cloud operation', async () => {
  const f = fixture(); let providerCalls = 0; let sends = 0;
  const result = 'document result'; const resultHash = hashWorkflowResult(result);
  recordWorkflowDeliveryState(f.run.id, { resultHash, status: 'pending', attempts: 0, sentParts: 0, totalParts: 0 });
  const outbox = openWorkflowDeliveryOutbox({ runId: f.run.id, sessionId: 'session', channelType: 'feishu', chatId: 'chat',
    result, resultHash, requiresPreparedPlan: true, access: { allowedRoots: [f.workspace] },
    onState: (summary) => { recordWorkflowDeliveryState(f.run.id, summary); },
  });
  await assert.rejects(outbox.journal.guardEffect!('document:create', async () => { throw new Error('cloud response lost'); }), /cloud response lost/);
  await outbox.journal.prepare({ text: 'Cloud result unknown', parseMode: 'plain', images: [], files: [] });
  await outbox.journal.dispatch('text', async () => ({ ok: true, messageId: 'failure-notice' }));
  failWorkflowRun(f.run.id, 'cloud outcome unknown'); requestWorkflowRetry(f.run.id, 'manual');
  const service = f.start({ streamChat() { providerCalls++; throw new Error('must not execute'); } }, undefined, {
    deliver: async () => { sends++; return { ok: true }; },
  });
  await service.pollNow();
  const current = readWorkflowStatus().runs.find((run) => run.id === f.run.id)!;
  assert.equal(providerCalls, 0); assert.equal(sends, 0); assert.notEqual(current.status, 'succeeded');
  assert.match(current.error || '', /云操作结果仍未确认/);
});

test('production delivery retry completes a checkpointed document after a crash without model or cloud replay', async () => {
  const f = fixture(); let providerCalls = 0; let sends = 0;
  const result = '# model document body must never be sent'; const resultHash = hashWorkflowResult(result);
  recordWorkflowDeliveryState(f.run.id, { resultHash, status: 'pending', attempts: 0, sentParts: 0, totalParts: 0 });
  const outbox = openWorkflowDeliveryOutbox({ runId: f.run.id, sessionId: 'session', channelType: 'feishu', chatId: 'chat',
    result, resultHash, requiresPreparedPlan: true, access: { allowedRoots: [f.workspace] },
    onState: (summary) => { recordWorkflowDeliveryState(f.run.id, summary); },
  });
  await outbox.journal.prepareDocumentRecovery!({ text: result, parseMode: 'Markdown', files: [], images: [] });
  await outbox.journal.guardEffect!('document:create', async () => ({ title: '真实结果', url: 'https://example.feishu.cn/docx/created' }));
  failWorkflowRun(f.run.id, 'crash before final plan'); requestWorkflowRetry(f.run.id, 'manual');
  const service = f.start({ streamChat() { providerCalls++; throw new Error('must not execute'); } }, undefined, {
    deliver: async (input) => {
      sends++;
      assert.match(input.preparedDelivery!.text, /docx\/created/u);
      assert.doesNotMatch(input.preparedDelivery!.text, /model document body/u);
      await input.deliveryJournal!.prepare(input.preparedDelivery!);
      return input.deliveryJournal!.dispatch('text', async () => ({ ok: true, messageId: 'recovered-link' }));
    },
  });
  await service.pollNow();
  assert.equal(providerCalls, 0); assert.equal(sends, 1);
  assert.equal(readWorkflowStatus().runs.find((item) => item.id === f.run.id)!.status, 'succeeded');
});

test('a cloud task with no replay prompt retries only its prepared delivery under the original binding', async () => {
  const f = fixture(false);
  const params: StreamChatParams = {
    sessionId: 'session', workingDirectory: f.workspace, sourceMessageId: 'msg', sourceUserId: 'sender',
    prompt: 'private-request', systemPrompt: 'private-body', cloudDocumentEvidence: true, turnId: 'turn',
  };
  const run = startProviderWorkflowRun(params, { channelType: 'feishu', chatId: 'chat' });
  const lifecycle = createWorkflowTurnDelivery(run.id, params);
  const journal = lifecycle.begin('result');
  await journal.prepare({ text: 'frozen reply', replyToMessageId: 'msg', parseMode: 'plain', images: [], files: [] });
  await journal.dispatch('text', async () => ({ ok: false }));
  lifecycle.fail(new Error('interrupted'));
  assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
  assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.mode, 'delivery');
  let sends = 0;
  const service = f.start({ streamChat() { throw new Error('must not reexecute'); } }, undefined, {
    deliver: async input => {
      sends++;
      assert.equal(input.address.userId, 'sender');
      assert.equal(input.replyToMessageId, 'msg');
      assert.equal(input.preparedDelivery?.text, 'frozen reply');
      return input.deliveryJournal!.dispatch('text', async () => ({ ok: true, messageId: 'delivered' }));
    },
  });
  await service.pollNow();
  assert.equal(sends, 1);
  const saved = readWorkflowStatus().runs.find(item => item.id === run.id)!;
  assert.equal(saved.status, 'succeeded');
  assert.doesNotMatch(JSON.stringify(saved), /private-request|private-body/);
});

test('production retry service revalidates revoked projects before starting a provider', async () => {
  const input = fixture();
  input.config.registeredProjects![0].enabled = false;
  let calls = 0;
  const service = input.start({ streamChat() { calls++; throw new Error('must not start'); } });
  await service.pollNow();
  assert.equal(calls, 0);
  assert.equal(readWorkflowStatus().runs[0].status, 'retry_pending');
  assert.match(readWorkflowStatus().runs[0].error || '', /恢复工作区/u);
  assert.equal(readWorkflowStatus().runs[0].events.some((event) => event.type === 'workflow.retry.notice.failed'), true);
});

test('production retry service has one active attempt and stopping it aborts a stalled provider', async () => {
  const input = fixture();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let received: StreamChatParams | undefined;
  let calls = 0;
  let cancelled = false;
  const service = input.start({ streamChat(params) {
    calls++; received = params; started();
    return new ReadableStream({ cancel() { cancelled = true; } });
  } });
  const pending = service.pollNow();
  await ready;
  await service.pollNow();
  assert.equal(calls, 1);
  assert.equal(received?.workingDirectory, input.workspace);
  assert.equal(received?.workspacePlan?.primaryWorkspace.projectId, 'project');
  assert.equal(received?.executionRequirement?.kind, 'local_read_required');
  service.stop();
  await pending;
  assert.equal(received?.abortController?.signal.aborted, true);
  assert.equal(cancelled, true);
  // Shutdown cannot prove rollback: leave the claimed attempt for restart recovery.
  assert.equal(readWorkflowStatus().runs[0].status, 'retrying');
  assert.equal(markInterruptedWorkflowRuns('next-runtime')[0].status, 'failed');
  await service.pollNow();
  assert.equal(calls, 1);
});

test('stopping during cloud preparation suppresses all late provider and delivery work', async () => {
  const input = fixture();
  const current = readWorkflowStatus();
  current.runs[0].recovery!.input!.prompt = 'Summarize https://example.feishu.cn/docx/test';
  const file = path.join(process.env.CTI_HOME!, 'runtime', 'workflow-runs.json');
  fs.writeFileSync(file, JSON.stringify(current));
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const service = input.start({ streamChat() { calls++; throw new Error('must not run'); } }, {
    resolveFeishuCloudLinks: async () => { enter(); await waiting; return { status: 'no_links', linkCount: 0 }; },
  });
  const pending = service.pollNow();
  await entered;
  service.stop();
  await pending;
  assert.equal(calls, 0);
  assert.equal(readWorkflowStatus().runs[0].status, 'retrying');
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
});

test('failed claims release single-flight ownership so a repaired ledger can be consumed', async () => {
  const input = fixture();
  const file = path.join(process.env.CTI_HOME!, 'runtime', 'workflow-runs.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{broken');
  let calls = 0;
  const service = input.start({ streamChat() { calls++; return new ReadableStream({ start(controller) { controller.error(new Error('test failure')); } }); } });
  await service.pollNow();
  assert.equal(calls, 0);
  fs.writeFileSync(file, before);
  await service.pollNow();
  assert.equal(calls, 1);
  assert.equal(readWorkflowStatus().runs[0].status, 'failed');
});

test('persisted results retry delivery without rerunning a Provider, cloud preparation or history', async () => {
  const input = fixture(); let providerCalls = 0; let cloudCalls = 0; let historyWrites = 0; let sends = 0;
  input.store.addMessage = (() => { historyWrites++; }) as BridgeStore['addMessage'];
  const provider: LLMProvider = { streamChat() {
    providerCalls++;
    return new ReadableStream({ start(controller) {
      for (const event of [{ type: 'text', data: 'saved response' }, { type: 'result', data: {} }]) controller.enqueue(`data: ${JSON.stringify(event)}\n\n`);
      controller.close();
    } });
  } };
  const service = input.start(provider, { resolveFeishuCloudLinks: async () => { cloudCalls++; return { status: 'no_links', linkCount: 0 }; } }, {
    deliver: async (request) => {
      const plan = request.preparedDelivery || { text: request.text, parseMode: 'plain' as const, images: [], files: [] };
      await request.deliveryJournal!.prepare(plan);
      return request.deliveryJournal!.dispatch('text', async () => { sends++; return sends === 1 ? { ok: false, error: 'transport unknown' } : { ok: true, messageId: 'receipt' }; });
    },
  });
  await service.pollNow();
  const failed = readWorkflowStatus().runs[0];
  assert.equal(failed.status, 'failed'); assert.equal(failed.delivery?.status, 'unknown');
  assert.equal(providerCalls, 1); assert.equal(historyWrites, 2);
  const executionAttempts = failed.retry!.attempts;
  const preparedCloudCalls = cloudCalls;
  requestWorkflowRetry(input.run.id, 'auto'); await service.pollNow();
  assert.equal(sends, 1); assert.equal(providerCalls, 1);
  requestWorkflowRetry(input.run.id, 'manual'); await service.pollNow();
  const completed = readWorkflowStatus().runs[0];
  assert.equal(completed.status, 'succeeded'); assert.equal(completed.delivery?.status, 'succeeded');
  assert.equal(completed.delivery?.attempts, 2); assert.equal(completed.retry?.attempts, executionAttempts);
  assert.equal(providerCalls, 1); assert.equal(historyWrites, 2); assert.equal(cloudCalls, preparedCloudCalls);
});

test('history failure preserves a generated result and a damaged outbox never falls back to execution', async () => {
  const input = fixture(); let providerCalls = 0; let sends = 0;
  const service = input.start({ streamChat() {
    providerCalls++;
    return new ReadableStream({ start(controller) {
      controller.enqueue(`data: ${JSON.stringify({ type: 'text', data: 'saved before history' })}\n\n`);
      controller.enqueue(`data: ${JSON.stringify({ type: 'result', data: {} })}\n\n`); controller.close();
    } });
  } }, undefined, { deliver: async () => { sends++; return { ok: true }; } });
  await service.pollNow();
  assert.ok(readWorkflowStatus().runs[0].delivery);
  const directory = path.join(process.env.CTI_HOME!, 'runtime', 'workflow-delivery');
  const file = path.join(directory, fs.readdirSync(directory)[0]); fs.writeFileSync(file, '{broken');
  requestWorkflowRetry(input.run.id, 'manual'); await service.pollNow();
  assert.equal(providerCalls, 1); assert.equal(sends, 0);
  assert.equal(readWorkflowStatus().runs[0].status, 'failed');
});

test('stopping a stalled platform send releases the service and suppresses late delivery completion', async () => {
  const input = fixture(); let providerCalls = 0; let sends = 0;
  input.store.addMessage = (() => {}) as BridgeStore['addMessage'];
  let enter!: () => void; const entered = new Promise<void>((resolve) => { enter = resolve; });
  let release!: () => void; const waiting = new Promise<void>((resolve) => { release = resolve; });
  let lateFinished!: () => void; const late = new Promise<void>((resolve) => { lateFinished = resolve; });
  const service = input.start({ streamChat() {
    providerCalls++;
    return new ReadableStream({ start(controller) {
      controller.enqueue(`data: ${JSON.stringify({ type: 'text', data: 'saved' })}\n\n`);
      controller.enqueue(`data: ${JSON.stringify({ type: 'result', data: {} })}\n\n`); controller.close();
    } });
  } }, undefined, { deliver: async (request) => {
    await request.deliveryJournal!.prepare({ text: request.text, parseMode: 'plain', images: [], files: [] });
    const result = await request.deliveryJournal!.dispatch('text', async () => { sends++; enter(); await waiting; return { ok: true }; });
    lateFinished(); return result;
  } });
  const pending = service.pollNow(); await entered;
  service.stop(); await pending;
  assert.equal(readWorkflowStatus().runs[0].status, 'retrying');
  assert.equal(readWorkflowStatus().runs[0].delivery?.status, 'unknown');
  release(); await late;
  assert.equal(readWorkflowStatus().runs[0].status, 'retrying');
  assert.equal(readWorkflowStatus().runs[0].delivery?.status, 'succeeded');
  const recovered = markInterruptedWorkflowRuns('restart')[0];
  assert.equal(recovered.status, 'failed');
  assert.equal(providerCalls, 1); assert.equal(sends, 1);
});
