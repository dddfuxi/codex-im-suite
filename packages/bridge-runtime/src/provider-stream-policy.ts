/** One frame per provider chunk (sseEvent), with optional batched frames.
 * An unreadable frame cannot establish that dispatch is safe to repeat. */
interface ParsedBridgeSseEvent {
  type: string;
  data: unknown;
}

export function tryParseJson<T>(value: string): T | null {
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export function parseBridgeSseEvents(chunk: string): ParsedBridgeSseEvent[] {
  const events: ParsedBridgeSseEvent[] = [];
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) continue;
    const payloadText = line.slice(5).trim();
    const payload = tryParseJson<{ type?: unknown; data?: unknown }>(payloadText);
    if (!line.startsWith('data:') || !payload || typeof payload.type !== 'string') {
      events.push({ type: 'invalid_frame', data: null });
      continue;
    }
    let data: unknown = payload.data;
    if (typeof data === 'string') {
      const trimmed = data.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        data = tryParseJson(trimmed) ?? data;
      }
    }
    events.push({ type: payload.type, data });
  }
  return events;
}

export function getProviderTerminalError(events: readonly ParsedBridgeSseEvent[]): string | null {
  for (const event of events) {
    if (event.type === 'invalid_frame') return '执行器返回了无法识别的事件，未确认本轮结果。';
    if (event.type === 'error') {
      if (typeof event.data === 'string' && event.data.trim()) return event.data.trim();
      const code = (event.data as { code?: unknown } | null)?.code;
      if (code === 'timeout' || code === 'aborted' || code === 'partial_result' || code === 'remote_error') {
        return '外部执行器未正常完成：' + code;
      }
      return '执行器返回错误事件';
    }
    if (event.type === 'result' && event.data && typeof event.data === 'object') {
      const data = event.data as { is_error?: unknown; error?: unknown; message?: unknown };
      if (data.is_error === true) {
        if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
        if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
        return 'Codex 返回错误结果';
      }
    }
  }
  return null;
}

export function commitsFailoverCandidate(event: ParsedBridgeSseEvent): boolean {
  if (event.type === 'error') return false;
  if (event.type !== 'status') return true;
  if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return true;
  const status = event.data as Record<string, unknown>;
  return status.toolExecutionStarted === true || status.replayBlocked === true || status.cleanupConfirmed === false;
}

/** A reader cancellation belongs to this attempt only, never to its caller or next source. */
export function providerAttempt(parent?: AbortSignal) {
  const child = new AbortController();
  const relay = () => child.abort(parent?.reason);
  if (parent?.aborted) relay();
  else parent?.addEventListener('abort', relay, { once: true });
  return {
    child,
    release: () => parent?.removeEventListener('abort', relay),
  };
}

/** Join the active provider's cleanup even when the outer stream has already closed. */
export function ownedProviderStream(
  turn: ReturnType<typeof providerAttempt>,
  run: (controller: ReadableStreamDefaultController<string>) => Promise<void>,
) {
  let finished: Promise<void>;
  return new ReadableStream<string>({
    start(controller) {
      finished = run(controller).catch(error => controller.error(error)).finally(turn.release);
    },
    cancel(reason) { turn.child.abort(reason); return finished; },
  });
}

export function bindProviderReader(reader: ReadableStreamDefaultReader<string>, signal?: AbortSignal) {
  // A second reader.cancel() can resolve while the original native cleanup
  // is still running. All exits must join the very first cancellation.
  let stopping: Promise<boolean> | undefined;
  const stop = () => stopping ??= reader.cancel(signal?.reason).then(() => true, () => false);
  const relay = () => { void stop(); };
  if (signal?.aborted) relay();
  else signal?.addEventListener('abort', relay, { once: true });
  return {
    stop,
    async release() {
      signal?.removeEventListener('abort', relay);
      try { return stopping ? await stopping : true; }
      finally { reader.releaseLock(); }
    },
  };
}
