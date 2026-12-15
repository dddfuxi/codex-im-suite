import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';

export class RestrictedModelError extends Error {
  constructor(readonly code: 'timeout' | 'cancelled' | 'provider_error' | 'invalid_output') {
    super(code === 'timeout' || code === 'cancelled' ? `classifier aborted (${code})` : code);
    this.name = code === 'timeout' || code === 'cancelled' ? 'AbortError' : 'RestrictedModelError';
  }
}

/** One bounded, tool-free model invocation. Transport chunk boundaries are not event boundaries. */
export async function collectRestrictedProviderText(
  provider: LLMProvider,
  params: StreamChatParams,
  timeoutMs: number,
  signal?: AbortSignal,
  onUsage?: (usage: Record<string, unknown>) => void,
  onEvent?: (event: { type: string; data: unknown }) => void,
): Promise<string> {
  if ((params.interactionMode !== 'classifier' && params.interactionMode !== 'response_only')
    || params.workingDirectory || params.workspacePlan || params.additionalDirectories?.length || params.files?.length) {
    throw new RestrictedModelError('invalid_output');
  }
  const sources = [params.abortController?.signal, signal].filter((value): value is AbortSignal => Boolean(value));
  if (sources.some((value) => value.aborted)) throw new RestrictedModelError('cancelled');
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<string> | undefined;
  let cancelledReader = false;
  const cancelReader = () => {
    if (!reader || cancelledReader) return;
    cancelledReader = true;
    void reader.cancel().catch(() => {});
  };
  let rejectAbort: (error: Error) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  // Providers receive this controller and may abort it themselves, including
  // synchronously before a reader exists. Always settle the wait in that case.
  void aborted.catch(() => {});
  const onInternalAbort = () => {
    cancelReader();
    rejectAbort(controller.signal.reason instanceof RestrictedModelError
      ? controller.signal.reason : new RestrictedModelError('cancelled'));
  };
  controller.signal.addEventListener('abort', onInternalAbort, { once: true });
  const abort = (code: 'timeout' | 'cancelled') => {
    if (controller.signal.aborted) return;
    controller.abort(new RestrictedModelError(code));
  };
  const relay = () => abort('cancelled');
  for (const source of sources) source.addEventListener('abort', relay, { once: true });
  const timer = setTimeout(() => abort('timeout'), Math.max(1, Math.min(120000, timeoutMs)));
  let pending = '';
  let text = '';
  let bytes = 0;
  let finished = false;
  let hasResult = false;
  const consume = (line: string) => {
    if (!line.trim() || line.startsWith(':') || line.startsWith('event:')) return;
    if (!line.startsWith('data:')) throw new RestrictedModelError('invalid_output');
    let event: { type?: unknown; data?: unknown };
    try { event = JSON.parse(line.slice(5).trim()); }
    catch { throw new RestrictedModelError('invalid_output'); }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw new RestrictedModelError('invalid_output');
    if (['tool_use', 'tool_result', 'permission_request', 'permission'].includes(event.type)) {
      throw new RestrictedModelError('invalid_output');
    }
    if (event.type === 'error') throw new RestrictedModelError('provider_error');
    if (event.type === 'text') {
      if (hasResult || typeof event.data !== 'string') throw new RestrictedModelError('invalid_output');
      text += event.data;
    }
    if (event.type === 'result') {
      if (hasResult) throw new RestrictedModelError('invalid_output');
      let result: unknown = event.data;
      if (typeof result === 'string') {
        try { result = JSON.parse(result); } catch { throw new RestrictedModelError('invalid_output'); }
      }
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new RestrictedModelError('invalid_output');
      if ('is_error' in result && result.is_error === true) throw new RestrictedModelError('provider_error');
      hasResult = true;
      event.data = result;
      const usage = 'usage' in result ? result.usage : undefined;
      if (onUsage && usage && typeof usage === 'object' && !Array.isArray(usage)) onUsage(usage as Record<string, unknown>);
    }
    onEvent?.({ type: event.type, data: event.data });
  };
  try {
    reader = provider.streamChat({ ...params, forceFreshThread: true, abortController: controller }).getReader();
    if (controller.signal.aborted) {
      cancelReader();
      await aborted;
    }
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (controller.signal.aborted) await aborted;
      if (done) break;
      bytes += Buffer.byteLength(value, 'utf8');
      if (bytes > 1024 * 1024) throw new RestrictedModelError('invalid_output');
      pending += value;
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/u, '');
        pending = pending.slice(newline + 1);
        consume(line);
      }
    }
    if (pending.trim()) consume(pending);
    finished = true;
    return text.trim();
  } catch (error) {
    if (error instanceof RestrictedModelError) throw error;
    if (controller.signal.aborted) await aborted;
    throw new RestrictedModelError('provider_error');
  } finally {
    clearTimeout(timer);
    for (const source of sources) source.removeEventListener('abort', relay);
    cancelReader();
    // Also stop providers that do not implement ReadableStream.cancel.
    if (!finished && !controller.signal.aborted) controller.abort();
    controller.signal.removeEventListener('abort', onInternalAbort);
    try { reader?.releaseLock(); } catch { /* a misbehaving source may still own a pending read */ }
  }
}
