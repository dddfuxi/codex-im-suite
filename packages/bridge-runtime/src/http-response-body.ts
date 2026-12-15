export const DEFAULT_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;

export class HttpResponseBodyError extends Error {
  constructor(readonly code: 'response_limit' | 'invalid_utf8') {
    super(`http_response_${code}`);
    this.name = 'HttpResponseBodyError';
  }
}

/** A failure at the body reader, distinct from UTF-8, limits and consumer errors. */
export class HttpResponseReadError extends Error {
  constructor() { super('http_response_read_failed'); this.name = 'HttpResponseReadError'; }
}

export function resolveHttpResponseBudget(requested?: number): number {
  return Number.isSafeInteger(requested) && requested! > 0 ? Math.min(requested!, MAX_HTTP_RESPONSE_BYTES) : DEFAULT_HTTP_RESPONSE_BYTES;
}

/** Shared byte/encoding boundary. Callers own HTTP status, JSON/SSE and domain errors. */
export async function consumeBoundedUtf8Response(
  response: Response,
  options: { maxBytes: number; signal?: AbortSignal },
  onText: (text: string) => void | false,
): Promise<number> {
  options.signal?.throwIfAborted();
  const limit = Number.isSafeInteger(options.maxBytes) && options.maxBytes >= 0
    ? Math.min(options.maxBytes, MAX_HTTP_RESPONSE_BYTES) : DEFAULT_HTTP_RESPONSE_BYTES;
  const declared = response.headers.get('content-length');
  if (declared && /^\d+$/u.test(declared) && Number(declared) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new HttpResponseBodyError('response_limit');
  }
  if (!response.body) return 0;
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let interrupt!: (error: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  void interrupted.catch(() => {});
  const abort = () => { interrupt(options.signal!.reason); void reader.cancel().catch(() => {}); };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const decode = (value?: Uint8Array, stream = false) => {
    try { return decoder.decode(value, { stream }); }
    catch { throw new HttpResponseBodyError('invalid_utf8'); }
  };
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read().catch(() => { throw new HttpResponseReadError(); }), interrupted]);
      options.signal?.throwIfAborted();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new HttpResponseBodyError('response_limit');
      if (onText(decode(chunk.value, true)) === false) {
        void reader.cancel().catch(() => {});
        return size;
      }
    }
    onText(decode());
    return size;
  } catch (error) {
    // Peer-controlled cancellation/EOF must never hold the caller open.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

export async function readBoundedUtf8Response(response: Response, options: { maxBytes: number; signal?: AbortSignal }): Promise<{ text: string; bytes: number }> {
  const parts: string[] = [];
  const bytes = await consumeBoundedUtf8Response(response, options, text => { parts.push(text); });
  return { text: parts.join(''), bytes };
}
