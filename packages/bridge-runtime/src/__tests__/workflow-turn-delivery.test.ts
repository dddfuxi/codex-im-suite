import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { BridgeStore, LLMProvider, StreamChatParams, TurnDeliveryLifecycle } from 'claude-to-im/host';
import { ObservedLLMProvider, HubLlmProvider } from '../main.js';
import { createWorkflowTurnDelivery } from '../workflow-turn-delivery.js';
import { hashWorkflowResult, openWorkflowDeliveryOutbox } from '../workflow-delivery-outbox.js';
import { readWorkflowStatus, requestWorkflowRetry, startWorkflowRun } from '../workflow-status.js';
import { sseEvent } from '../sse-utils.js';

let home = '';
const previous = process.env.CTI_HOME;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-turn-delivery-')); process.env.CTI_HOME = home; });
afterEach(() => {
  if (previous === undefined) delete process.env.CTI_HOME; else process.env.CTI_HOME = previous;
  fs.rmSync(home, { recursive: true, force: true });
});
const state = () => readWorkflowStatus().runs[0];
const plan = { text: '真实结果', parseMode: 'Markdown' as const, images: [], files: [] };
function fixture() {
  const run = startWorkflowRun({ sessionId: 'session', channelType: 'feishu', chatId: 'chat', prompt: 'hello' });
  const params: StreamChatParams = { prompt: 'hello', sessionId: 'session', workingDirectory: home, abortController: new AbortController() };
  return { run, params, lifecycle: createWorkflowTurnDelivery(run.id, params) };
}
function restore(runId: string, result: string, allowUnknown = false) {
  return openWorkflowDeliveryOutbox({ runId, sessionId: 'session', channelType: 'feishu', chatId: 'chat',
    resultHash: hashWorkflowResult(result), access: { allowedRoots: [home] }, allowUnknown, onState: () => {} });
}

test('normal execution cannot succeed until all durable delivery parts have platform receipts', async () => {
  const f = fixture(); const file = path.join(home, 'result.txt'); fs.writeFileSync(file, 'bytes');
  const journal = f.lifecycle.begin('raw generated text');
  assert.ok(state().delivery); assert.notEqual(state().status, 'succeeded');
  assert.throws(() => f.lifecycle.complete(), /receipt_missing/);
  await journal.prepare({ ...plan, files: [file] });
  await journal.dispatch('text', async () => ({ ok: true, messageId: 'card' }));
  assert.throws(() => f.lifecycle.complete(), /receipt_missing/);
  await journal.dispatch('file:0', async () => ({ ok: true, messageId: 'file' }));
  f.lifecycle.complete(); assert.equal(state().status, 'succeeded');
});

test('failed ordinary delivery admits only explicit delivery retry and preserves confirmed text', async () => {
  const f = fixture(); const file = path.join(home, 'result.txt'); fs.writeFileSync(file, 'bytes');
  const journal = f.lifecycle.begin('result'); await journal.prepare({ ...plan, files: [file] });
  await journal.dispatch('text', async () => ({ ok: true, messageId: 'card' }));
  await journal.dispatch('file:0', async () => ({ ok: false })); f.lifecycle.fail(new Error('send failed'));
  assert.equal(state().status, 'failed');
  assert.equal(requestWorkflowRetry(f.run.id, 'auto')?.retry?.status, 'unavailable');
  assert.equal(requestWorkflowRetry(f.run.id, 'manual')?.retry?.mode, 'delivery');
  const recovered = restore(f.run.id, 'result', true); let calls = 0;
  await recovered.journal.dispatch('text', async () => { throw new Error('confirmed card must not be resent'); });
  await recovered.journal.dispatch('file:0', async () => { calls++; return { ok: true }; });
  assert.equal(calls, 1); assert.equal(recovered.snapshot().status, 'succeeded');
});

test('a crash before final policy preparation keeps the no-execution-replay barrier', () => {
  const f = fixture(); f.lifecycle.begin('unsafe raw model output'); f.lifecycle.fail(new Error('history write failed'));
  const recovered = restore(f.run.id, 'unsafe raw model output');
  assert.equal(recovered.requiresPreparedPlan, true); assert.equal(recovered.plan, undefined);
  assert.equal(requestWorkflowRetry(f.run.id, 'manual')?.retry?.mode, 'delivery');
});

test('confirmed cloud results survive restart while unknown operations are never repeated', async () => {
  const f = fixture(); const journal = f.lifecycle.begin('document'); let creates = 0;
  const info = { documentId: 'doc', title: '结果', url: 'https://example.feishu.cn/docx/doc' };
  assert.deepEqual(await journal.guardEffect!('document:create', async () => { creates++; return info; }), info);
  const recovered = restore(f.run.id, 'document');
  assert.deepEqual(await recovered.journal.guardEffect!('document:create', async () => { creates++; throw new Error('must not create again'); }), info);
  assert.equal(creates, 1);
  await assert.rejects(recovered.journal.guardEffect!('document:guide', async () => { throw new Error('lost response'); }), /lost response/);
  const second = restore(f.run.id, 'document', true);
  await assert.rejects(second.journal.guardEffect!('document:guide', async () => { creates++; return null; }), /requires_reconciliation/);
  assert.equal(creates, 1);
});

test('a late successful platform receipt cannot revive a cancelled workflow', async () => {
  const f = fixture(); const journal = f.lifecycle.begin('result'); await journal.prepare(plan);
  let resolve!: (value: { ok: boolean; messageId: string }) => void;
  const pending = journal.dispatch('text', () => new Promise((done) => { resolve = done; }));
  await new Promise((done) => setImmediate(done));
  f.params.abortController!.abort(); f.lifecycle.cancel(); resolve({ ok: true, messageId: 'late-card' });
  await pending; f.lifecycle.complete();
  assert.equal(state().status, 'cancelled'); assert.equal(restore(f.run.id, 'result').snapshot().sentParts, 1);
});

test('confirmed failure notice cannot turn an unknown cloud side effect into workflow success', async () => {
  const f = fixture(); const journal = f.lifecycle.begin('document');
  await assert.rejects(journal.guardEffect!('document:create', async () => { throw new Error('lost response'); }), /lost response/);
  await journal.prepare(plan); await journal.dispatch('text', async () => ({ ok: true }));
  assert.throws(() => f.lifecycle.complete(), /effect_unconfirmed/);
  f.lifecycle.fail(new Error('cloud outcome unknown')); assert.equal(state().status, 'failed');
});

test('outer observation and the real Hub share one run without exposing lifecycle to the model provider', async () => {
  const base: LLMProvider = { streamChat(params) {
    assert.equal(params.onDeliveryLifecycle, undefined);
    return new ReadableStream({ start(controller) {
      controller.enqueue(sseEvent('text', 'result')); controller.close();
    } });
  } };
  const config = { runtime: 'codex' as const, enabledChannels: [], defaultWorkDir: home, defaultMode: 'code' as const,
    localLlmEnabled: true, localLlmRouterEnabled: true, localRouterMode: 'codex_only' as const };
  const store = { listChannelBindings: () => [{ codepilotSessionId: 'session', channelType: 'feishu', chatId: 'chat' }], getSetting: () => undefined } as unknown as BridgeStore;
  const hub = new HubLlmProvider(config, store, {} as never, {} as never, base, null, 'codex');
  const observed = new ObservedLLMProvider(config, store, hub, 'codex');
  let lifecycle: TurnDeliveryLifecycle | undefined;
  const reader = observed.streamChat({ prompt: 'hello', sessionId: 'session', workingDirectory: home,
    onDeliveryLifecycle: (value) => { lifecycle = value; },
  }).getReader();
  while (!(await reader.read()).done) { /* real wrapper stream */ }
  assert.equal(readWorkflowStatus().runs.length, 1); assert.notEqual(state().status, 'succeeded');
  const journal = lifecycle!.begin('result'); await journal.prepare(plan);
  await journal.dispatch('text', async () => ({ ok: true })); lifecycle!.complete(); assert.equal(state().status, 'succeeded');
});

for (const layer of ['outer', 'standalone-hub'] as const) test(`cloud evidence is transient across ${layer} observation`, async () => {
  let calls = 0;
  const base: LLMProvider = { streamChat(params) {
    calls++;
    assert.equal(params.systemPrompt, 'sensitive-source-body');
    assert.doesNotMatch(fs.readFileSync(path.join(home, 'runtime', 'workflow-runs.json'), 'utf8'), /sensitive-/);
    return new ReadableStream({ start(controller) {
      controller.enqueue(sseEvent('text', 'result')); controller.close();
    } });
  } };
  const config = { runtime: 'codex' as const, enabledChannels: [], defaultWorkDir: home, defaultMode: 'code' as const,
    localLlmEnabled: true, localLlmRouterEnabled: true, localRouterMode: 'hybrid' as const };
  const store = { listChannelBindings: () => [{ codepilotSessionId: 'session', channelType: 'feishu', chatId: 'chat' }], getSetting: () => undefined } as unknown as BridgeStore;
  const hub = new HubLlmProvider(config, store, {} as never, { canHandleMcpBridgeFastPathV2: () => false } as never, base, null, 'codex');
  const observer = layer === 'outer' ? new ObservedLLMProvider(config, store, hub, 'codex') : hub;
  let lifecycle: TurnDeliveryLifecycle | undefined;
  const reader = observer.streamChat({
    sessionId: 'session', turnId: 'turn', sourceMessageId: 'message', sourceChannelType: 'feishu', sourceChatId: 'chat',
    prompt: 'sensitive-request', priorityTurnContext: 'sensitive-priority', systemPrompt: 'sensitive-source-body',
    cloudDocumentEvidence: true, workingDirectory: home, sourceUserDisplayName: 'sensitive-name',
    onDeliveryLifecycle: value => { lifecycle = value; },
  }).getReader();
  while (!(await reader.read()).done) { /* exhaust both real provider wrappers */ }
  assert.equal(calls, 1);
  assert.equal(readWorkflowStatus().runs.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'runtime', 'workflow-runs.json'), 'utf8'), /sensitive-/);
  assert.equal(state().recovery?.kind, 'not_recoverable');
  assert.equal(state().recovery?.input?.prompt, '');
  assert.equal(state().recovery?.input?.turnId, 'turn');
  assert.equal(state().recovery?.input?.messageId, 'message');
  if (layer === 'outer') {
    lifecycle!.fail(new Error('interrupted before delivery'));
    assert.equal(requestWorkflowRetry(state().id, 'auto')?.retry?.status, 'unavailable');
    assert.equal(requestWorkflowRetry(state().id, 'manual')?.retry?.status, 'unavailable');
  }
});
