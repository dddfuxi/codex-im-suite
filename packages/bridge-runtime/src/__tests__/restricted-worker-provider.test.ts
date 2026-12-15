import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';
import { collectRestrictedProviderJson } from '../agent-workers/restricted-provider.js';
import { sseEvent } from '../sse-utils.js';

const input = { prompt: 'classify', systemPrompt: 'Return JSON only', responseSchema: {}, sessionId: 'worker-test', timeoutMs: 1000 };

test('worker uses the shared restricted host for fragmented JSON, usage and provider identity', async () => {
  let received: StreamChatParams | undefined;
  const wire = sseEvent('text', '{"answer":"中文"}') + sseEvent('result', JSON.stringify({
    model: 'fixture-model', selectedSource: 'custom', usage: { input_tokens: 3, output_tokens: 5 },
  }));
  const result = await collectRestrictedProviderJson({ streamChat(params) {
    received = params;
    return new ReadableStream({ start(controller) {
      for (const character of wire) controller.enqueue(character);
      controller.close();
    } });
  } }, input);
  assert.deepEqual(result, { text: '{"answer":"中文"}', model: 'fixture-model', modelSource: 'custom', inputTokens: 3, outputTokens: 5, totalTokens: 8 });
  assert.equal(received?.interactionMode, 'classifier');
  assert.equal(received?.forceFreshThread, true);
  assert.equal(received?.workingDirectory, undefined);
  assert.equal(received?.workspacePlan, undefined);
  assert.equal(received?.files, undefined);
});

test('worker rejects tool, permission, malformed and error-result events without leaking provider errors', async () => {
  for (const wire of [
    sseEvent('tool_use', { name: 'shell' }),
    sseEvent('tool_result', { name: 'read_file' }),
    sseEvent('permission_request', { id: 'permission' }),
    'data: {broken\n\n',
    sseEvent('text', '{}') + sseEvent('result', { is_error: true, error: 'private-provider-detail' }),
    sseEvent('text', '{}') + sseEvent('result', null),
    sseEvent('text', '{}') + sseEvent('result', {}) + sseEvent('text', 'late'),
    sseEvent('text', 'x'.repeat(1024 * 1024)),
  ]) {
    let cancelled = false;
    let received: StreamChatParams | undefined;
    const provider: LLMProvider = { streamChat(params) {
      received = params;
      return new ReadableStream({ start(controller) { controller.enqueue(wire); }, cancel() { cancelled = true; } });
    } };
    await assert.rejects(collectRestrictedProviderJson(provider, input), (error: unknown) => (
      error instanceof Error && !error.message.includes('private-provider-detail')
    ));
    assert.equal(cancelled, true);
    assert.equal(received?.abortController?.signal.aborted, true);
  }
});

test('worker pre-cancellation prevents dispatch', async () => {
  const parent = new AbortController(); parent.abort();
  let calls = 0;
  await assert.rejects(collectRestrictedProviderJson({ streamChat() { calls++; throw new Error('must not dispatch'); } }, {
    ...input, abortSignal: parent.signal,
  }), { code: 'cancelled' });
  assert.equal(calls, 0);
});

test('worker timeout and parent cancellation release uncooperative providers', { timeout: 2000 }, async () => {
  for (const cancelParent of [false, true]) {
    const parent = new AbortController();
    let received: StreamChatParams | undefined;
    let cancelled = false;
    const result = collectRestrictedProviderJson({ streamChat(params) {
      received = params;
      return new ReadableStream({ cancel() { cancelled = true; return new Promise<void>(() => {}); } });
    } }, { ...input, timeoutMs: 15, abortSignal: parent.signal });
    if (cancelParent) parent.abort();
    await assert.rejects(result, { code: cancelParent ? 'cancelled' : 'timeout' });
    assert.equal(received?.abortController?.signal.aborted, true);
    assert.equal(cancelled, true);
  }
});
