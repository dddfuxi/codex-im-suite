import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';

export class BackgroundAgentResponseError extends Error {
  constructor(readonly code: 'cancelled' | 'timeout' | 'permission_required' | 'provider_error' | 'invalid_output') {
    super(`background_agent_${code}`);
    this.name = code === 'cancelled' || code === 'timeout' ? 'AbortError' : 'BackgroundAgentResponseError';
  }
}

/** Stop waiting even when a read-only preflight Host does not implement cancellation. */
export async function waitForBackgroundOperation<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new BackgroundAgentResponseError('cancelled');
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  void aborted.catch(() => {});
  const abort = () => rejectAbort(new BackgroundAgentResponseError('cancelled'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    const value = await Promise.race([operation(), aborted]);
    if (signal.aborted) throw new BackgroundAgentResponseError('cancelled');
    return value;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** Background turns may execute admitted tools, but cannot grant new interactive permissions. */
export async function collectBackgroundAgentResponse(
  provider: LLMProvider,
  params: StreamChatParams,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onToolEvent?: (type: 'tool_use' | 'tool_result', data: unknown) => void;
  } = {},
): Promise<string> {
  const sources = [params.abortController?.signal, options.signal].filter((item): item is AbortSignal => Boolean(item));
  if (sources.some((item) => item.aborted)) throw new BackgroundAgentResponseError('cancelled');
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<string> | undefined;
  let readerCancelled = false;
  const cancelReader = () => {
    if (!reader || readerCancelled) return;
    readerCancelled = true;
    void reader.cancel().catch(() => {});
  };
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  void aborted.catch(() => {});
  const onAbort = () => {
    cancelReader();
    rejectAbort(controller.signal.reason instanceof BackgroundAgentResponseError
      ? controller.signal.reason : new BackgroundAgentResponseError('cancelled'));
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });
  const relay = () => controller.abort(new BackgroundAgentResponseError('cancelled'));
  for (const source of sources) source.addEventListener('abort', relay, { once: true });
  const requestedTimeout = options.timeoutMs ?? 10 * 60_000;
  const timeoutMs = Number.isFinite(requestedTimeout) ? Math.max(1, Math.min(10 * 60_000, requestedTimeout)) : 10 * 60_000;
  const timer = setTimeout(() => controller.abort(new BackgroundAgentResponseError('timeout')), timeoutMs);
  let pending = '';
  let text = '';
  let bytes = 0;
  let hasResult = false;
  let finished = false;
  const consume = (line: string) => {
    if (!line.startsWith('data:')) return;
    const value = line.slice(5).trim();
    if (!value || value === '[DONE]') return;
    let event: { type?: unknown; data?: unknown };
    try { event = JSON.parse(value); }
    catch { throw new BackgroundAgentResponseError('invalid_output'); }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw new BackgroundAgentResponseError('invalid_output');
    if (event.type === 'permission_request' || event.type === 'permission') throw new BackgroundAgentResponseError('permission_required');
    if (event.type === 'error') throw new BackgroundAgentResponseError('provider_error');
    if ((event.type === 'tool_use' || event.type === 'tool_result') && !hasResult && !controller.signal.aborted) {
      options.onToolEvent?.(event.type, event.data);
    }
    if (event.type === 'text') {
      if (hasResult || typeof event.data !== 'string') throw new BackgroundAgentResponseError('invalid_output');
      text += event.data;
    }
    if (event.type === 'result') {
      let result = event.data;
      if (typeof result === 'string') {
        try { result = JSON.parse(result); }
        catch { throw new BackgroundAgentResponseError('invalid_output'); }
      }
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new BackgroundAgentResponseError('invalid_output');
      if ('is_error' in result && result.is_error === true) throw new BackgroundAgentResponseError('provider_error');
      hasResult = true;
    }
  };
  try {
    reader = provider.streamChat({ ...params, forceFreshThread: params.forceFreshThread ?? true, abortController: controller }).getReader();
    if (controller.signal.aborted) { cancelReader(); await aborted; }
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (controller.signal.aborted) await aborted;
      if (done) break;
      bytes += Buffer.byteLength(value, 'utf8');
      if (bytes > 4 * 1024 * 1024) throw new BackgroundAgentResponseError('invalid_output');
      pending += value;
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/u, '');
        pending = pending.slice(newline + 1);
        consume(line);
      }
    }
    if (pending.trim()) consume(pending);
    if (!hasResult || !text.trim()) throw new BackgroundAgentResponseError('invalid_output');
    finished = true;
    return text.trim();
  } catch (error) {
    if (controller.signal.aborted) await aborted;
    throw error instanceof BackgroundAgentResponseError ? error : new BackgroundAgentResponseError('provider_error');
  } finally {
    clearTimeout(timer);
    for (const source of sources) source.removeEventListener('abort', relay);
    cancelReader();
    if (!finished && !controller.signal.aborted) controller.abort();
    controller.signal.removeEventListener('abort', onAbort);
    try { reader?.releaseLock(); } catch { /* A provider may still own its pending read. */ }
  }
}
