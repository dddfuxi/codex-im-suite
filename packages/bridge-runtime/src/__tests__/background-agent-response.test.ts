import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';
import { BackgroundAgentResponseError, collectBackgroundAgentResponse } from '../background-agent-response.js';

const params: StreamChatParams = { sessionId: 'background', prompt: 'Read admitted files' };
const data = (type: string, value: unknown) => `data: ${JSON.stringify({ type, data: value })}\r\n\r\n`;
const providerFor = (chunks: string[]): LLMProvider => ({ streamChat: () => new ReadableStream({ start(controller) {
  for (const chunk of chunks) controller.enqueue(chunk);
  controller.close();
} }) });

test('background collector parses split SSE and permits real tool evidence without approving permissions', async () => {
  const wire = data('tool_use', { name: 'read_file' }) + data('tool_result', { success: true })
    + data('text', '中文结果') + data('result', JSON.stringify({ usage: { input_tokens: 1 } }));
  const chunks = Array.from(wire); // Every transport chunk is smaller than an event.
  assert.equal(await collectBackgroundAgentResponse(providerFor(chunks), params), '中文结果');
});

test('background collector rejects partial output, malformed events and error results', async () => {
  for (const wire of [
    data('text', 'partial'),
    data('text', 'partial') + data('error', 'secret local path'),
    data('text', 'partial') + data('result', '{"is_error":true,"message":"secret"}'),
    'data: {broken\n\n',
    data('text', 'partial') + data('result', null),
    data('result', {}) + data('text', 'late'),
  ]) {
    await assert.rejects(collectBackgroundAgentResponse(providerFor([wire]), params), (error: unknown) => (
      error instanceof BackgroundAgentResponseError && !error.message.includes('secret')
    ));
  }
});

test('interactive permission events abort the provider and cancel its reader', async () => {
  let signal: AbortSignal | undefined;
  let cancelled = false;
  const provider: LLMProvider = { streamChat(input) {
    signal = input.abortController?.signal;
    return new ReadableStream({ start(controller) { controller.enqueue(data('permission_request', { id: 'pending' })); }, cancel() { cancelled = true; } });
  } };
  await assert.rejects(collectBackgroundAgentResponse(provider, params), (error: unknown) => error instanceof BackgroundAgentResponseError && error.code === 'permission_required');
  assert.equal(signal?.aborted, true);
  assert.equal(cancelled, true);
});

test('pre-cancelled turns never start a provider', async () => {
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  await assert.rejects(collectBackgroundAgentResponse({ streamChat() { calls++; throw new Error('must not run'); } }, params, { signal: controller.signal }), /background_agent_cancelled/);
  assert.equal(calls, 0);
});

test('parent cancellation settles even when the provider ignores abort and reader cancellation never resolves', async () => {
  const controller = new AbortController();
  let received: StreamChatParams | undefined;
  const pending = collectBackgroundAgentResponse({ streamChat(input) {
    received = input;
    return new ReadableStream({ cancel() { return new Promise<void>(() => {}); } });
  } }, params, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /background_agent_cancelled/);
  assert.equal(received?.abortController?.signal.aborted, true);
  assert.equal(received?.forceFreshThread, true);
});

test('timeout settles a stalled background stream and clears its reader', async () => {
  let cancelled = false;
  await assert.rejects(collectBackgroundAgentResponse({ streamChat: () => new ReadableStream({ cancel() { cancelled = true; } }) }, params, { timeoutMs: 15 }), /background_agent_timeout/);
  assert.equal(cancelled, true);
});

test('provider-initiated synchronous cancellation cannot produce a late successful answer', async () => {
  await assert.rejects(collectBackgroundAgentResponse({ streamChat(input) {
    input.abortController?.abort();
    return providerFor([data('text', 'late') + data('result', {})]).streamChat(input);
  } }, params), /background_agent_cancelled/);
});

test('background turns preserve explicit bound and isolated session modes', async () => {
  for (const forceFreshThread of [undefined, false, true]) {
    let received: StreamChatParams | undefined;
    const provider: LLMProvider = { streamChat(input) {
      received = input;
      return providerFor([data('text', 'done') + data('result', {})]).streamChat(input);
    } };
    assert.equal(await collectBackgroundAgentResponse(provider, { ...params, forceFreshThread }), 'done');
    assert.equal(received?.forceFreshThread, forceFreshThread ?? true);
  }
});
