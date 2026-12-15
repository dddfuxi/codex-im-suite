import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';
import { collectRestrictedProviderText, RestrictedModelError } from '../restricted-model-host.js';
import { sseEvent } from '../sse-utils.js';

const input: StreamChatParams = { prompt: 'classify', sessionId: 'restricted-test', interactionMode: 'classifier' };

test('restricted collector reconstructs SSE split at every character boundary', async () => {
  const wire = sseEvent('text', '{"answer":"中文"}');
  const provider: LLMProvider = { streamChat: () => new ReadableStream({ start(controller) {
    for (const character of wire) controller.enqueue(character);
    controller.close();
  } }) };
  assert.equal(await collectRestrictedProviderText(provider, input, 1000), '{"answer":"中文"}');
});

test('restricted collector refuses executable inputs before dispatch', async () => {
  let calls = 0;
  const provider: LLMProvider = { streamChat: () => { calls++; throw new Error('must not dispatch'); } };
  for (const patch of [{ interactionMode: 'agent' as const }, { workingDirectory: process.cwd() }, { additionalDirectories: [process.cwd()] }]) {
    await assert.rejects(collectRestrictedProviderText(provider, { ...input, ...patch }, 100), { code: 'invalid_output' });
  }
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(collectRestrictedProviderText(provider, input, 100, aborted.signal), { code: 'cancelled' });
  assert.equal(calls, 0);
});

test('restricted collector rejects tool events and oversized output, cancelling the actual source', async () => {
  for (const wire of [sseEvent('tool_use', { name: 'shell' }), sseEvent('text', 'x'.repeat(1024 * 1024))]) {
    let cancelled = 0;
    let captured: StreamChatParams | undefined;
    const provider: LLMProvider = { streamChat: (params) => {
      captured = params;
      return new ReadableStream({
        start(controller) { controller.enqueue(wire); },
        cancel() { cancelled++; },
      });
    } };
    await assert.rejects(collectRestrictedProviderText(provider, input, 1000), (error: unknown) => error instanceof RestrictedModelError && error.code === 'invalid_output');
    assert.equal(cancelled, 1);
    assert.equal(captured?.abortController?.signal.aborted, true);
  }
});

test('provider-initiated abort settles even when the provider never closes its stream', { timeout: 2000 }, async () => {
  for (const synchronous of [true, false]) {
    let cancelled = 0;
    const provider: LLMProvider = { streamChat: (params) => {
      const abort = () => params.abortController!.abort(new Error('private provider details'));
      if (synchronous) abort(); else queueMicrotask(abort);
      return new ReadableStream({ cancel() { cancelled++; } });
    } };
    await assert.rejects(collectRestrictedProviderText(provider, input, 50), {
      code: 'cancelled', message: 'classifier aborted (cancelled)',
    });
    assert.equal(cancelled, 1);
  }
});

test('timeout and parent cancellation settle an uncooperative stream and cancel its source', { timeout: 2000 }, async () => {
  for (const cancelParent of [false, true]) {
    let cancelled = 0;
    let captured: StreamChatParams | undefined;
    const parent = new AbortController();
    const provider: LLMProvider = { streamChat: (params) => {
      captured = params;
      if (cancelParent) queueMicrotask(() => parent.abort());
      return new ReadableStream({ cancel() { cancelled++; } });
    } };
    await assert.rejects(collectRestrictedProviderText(provider, input, 20, parent.signal), {
      code: cancelParent ? 'cancelled' : 'timeout',
    });
    assert.equal(cancelled, 1);
    assert.equal(captured?.abortController?.signal.aborted, true);
  }
});
