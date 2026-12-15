import { isProviderTerminalFailure, type LLMProvider, type ProviderTerminalFailure, type StreamChatParams } from 'claude-to-im/host';
import { sseEvent } from './sse-utils.js';
import { bindProviderReader, commitsFailoverCandidate, getProviderTerminalError, ownedProviderStream, parseBridgeSseEvents, providerAttempt } from './provider-stream-policy.js';

export type CodexModelSource = 'local_api' | 'external_api' | 'official';

function isCodexApiFailoverError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error || '')).toLowerCase();
  if (!message.trim()) return false;
  return [
    'usage limit',
    'rate limit',
    'quota',
    '429',
    '401 unauthorized',
    '403 forbidden',
    'refresh token',
    'authentication token',
    'api key',
    'method not allowed',
    'unexpected status 405',
    '/v1/responses',
    'invalid request parameter',
    'econnrefused',
    'connection refused',
    'could not connect',
    'econnreset',
    'enotfound',
    'etimedout',
    'timeout',
    'fetch failed',
    'socket hang up',
    'status 500',
    'status 502',
    'status 503',
    'status 504',
    '不能作为 codex agent',
    '不支持 codex agent',
    '尚未支持该 local-provider',
    'unsupported codex agent',
  ].some((needle) => message.includes(needle));
}

async function readProviderChunkWithDeadline(
  reader: ReadableStreamDefaultReader<string>,
  timeoutMs: number,
): Promise<{ done: boolean; value: string | undefined }> {
  if (timeoutMs <= 0) throw new Error('provider candidate timeout');
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`provider candidate timeout (${timeoutMs}ms)`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class CodexApiFailoverProvider implements LLMProvider {
  constructor(
    private readonly providers: Array<{ source: CodexModelSource; provider: LLMProvider }>,
    private readonly options: { candidateTimeoutMs?: number } = {},
  ) {}

  streamChat(params: Parameters<LLMProvider['streamChat']>[0]): ReturnType<LLMProvider['streamChat']> {
    return this.streamChatExcluding(params, new Set());
  }

  streamChatExcluding(
    params: Parameters<LLMProvider['streamChat']>[0],
    excludedSources: ReadonlySet<CodexModelSource>,
  ): ReturnType<LLMProvider['streamChat']> {
    const providers = this.providers.filter((candidate, index, all) => !excludedSources.has(candidate.source)
      && all.findIndex(item => item.source === candidate.source) === index).slice(0, 3);
    const turn = providerAttempt(params.abortController?.signal);
    const signal = turn.child.signal;
    const attemptTimeout = Math.max(250, Math.floor(this.options.candidateTimeoutMs ?? 2000));
    const run = async (controller: ReadableStreamDefaultController<string>) => {
      const attemptedSources: CodexModelSource[] = [];
      for (const [index, candidate] of providers.entries()) {
        signal.throwIfAborted();
        const attempt = providerAttempt(signal);
        const buffered: string[] = [];
        let bytes = 0;
        let committed = false;
        let active = true;
        let reported = false;
        let lease: ReturnType<typeof bindProviderReader> | undefined;
        let ended = false;
        const outcome: { failure?: ProviderTerminalFailure } = {};
        const report = () => {
          if (reported || signal.aborted || !outcome.failure) return;
          reported = true;
          params.onProviderTerminalFailure?.(outcome.failure);
        };
        const commit = () => {
          committed = true;
          report();
          for (const frame of buffered) controller.enqueue(frame);
          buffered.length = 0;
        };
        const reserveNext = (error: unknown) => {
          const next = providers[index + 1];
          if (!next || committed || signal.aborted || params.files?.length) return false;
          const failure = outcome.failure;
          const eligible = failure
            ? failure.kind === 'compatible_api' && failure.reason === 'connection' && failure.stage === 'request'
            : isCodexApiFailoverError(error);
          return eligible && params.reserveRecoveryRoute?.('model:' + next.source) !== false;
        };
        attemptedSources.push(candidate.source);
        const status = { provider: 'codex', modelSource: candidate.source, selectedSource: candidate.source, attemptedSources };
        controller.enqueue(sseEvent('status', status));
        try {
          const deadline = Date.now() + attemptTimeout;
          const reader = candidate.provider.streamChat({ ...params, abortController: attempt.child,
            onProviderTerminalFailure: failure => {
              if (active && !attempt.child.signal.aborted && isProviderTerminalFailure(failure)
                && (candidate.source === 'local_api') === (failure.kind !== 'codex_sdk')) {
                outcome.failure ??= { ...failure };
              }
            },
          }).getReader();
          lease = bindProviderReader(reader, attempt.child.signal);
          while (true) {
            const { done, value } = committed ? await reader.read() : await readProviderChunkWithDeadline(reader, deadline - Date.now());
            signal.throwIfAborted();
            if (done) {
              ended = true;
              commit();
              return;
            }
            if (value === undefined) continue;
            if (committed) {
              report();
              controller.enqueue(value);
              continue;
            }
            const events = parseBridgeSseEvents(value);
            // A tool and an error may share a chunk. Inspect the entire chunk before retrying.
            if (events.some(commitsFailoverCandidate)) {
              commit();
              controller.enqueue(value);
              continue;
            }
            bytes += Buffer.byteLength(value);
            if (buffered.length >= 64 || bytes > 65536) {
              committed = true;
              controller.enqueue(sseEvent('status', { replayBlocked: true }));
              controller.enqueue(sseEvent('error', '模型启动信息超过限制，已停止本轮，未重放。'));
              return;
            }
            const error = getProviderTerminalError(events);
            if (error && reserveNext(error)) break;
            buffered.push(value);
            if (error) {
              commit();
              return;
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          if (!reserveNext(error)) {
            report();
            throw error;
          }
        } finally {
          active = false;
          if (!ended) attempt.child.abort();
          attempt.release();
          const cleaned = await lease?.release();
          if (cleaned === false && !signal.aborted && !committed) {
            report();
            controller.enqueue(sseEvent('status', { replayBlocked: true, cleanupConfirmed: false }));
            controller.enqueue(sseEvent('error', '未确认上一来源已清理，已停止自动切换。'));
            return;
          }
        }
        signal.throwIfAborted();
        controller.enqueue(sseEvent('status', { ...status, failover: true, error: '当前来源不可用，尝试已配置的下一来源。' }));
      }
      throw new Error('没有可用的已配置模型来源。');
    };
    return ownedProviderStream(turn, async controller => {
      await run(controller);
      signal.throwIfAborted();
      controller.close();
    });
  }
}
