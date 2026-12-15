import { AsyncLocalStorage } from 'node:async_hooks';
import type { StreamChatParams } from 'claude-to-im/host';
import type { UsageStatus } from '@codex-im-suite/contracts';
import { createUsageMeter, type UsageMeter } from './usage-meter.js';

type TurnObservation = {
  meter: UsageMeter;
  turnId?: string;
  operation: string;
  retry: boolean;
  previous?: { provider: string; status: UsageStatus };
};

// Only the daemon's provider boundary enables recording. Diagnostics and
// standalone fixtures never implicitly open a real user's usage ledger.
const observation = new AsyncLocalStorage<TurnObservation>();
let runtimeMeter: UsageMeter | undefined;

export function observeModelTurn<T>(params: StreamChatParams, run: () => T, meter?: UsageMeter): T {
  try { meter ??= runtimeMeter ??= createUsageMeter(); }
  catch { return run(); }
  return observation.run({ meter, turnId: params.turnId, operation: params.interactionMode || 'agent',
    retry: params.noEvidenceRetryAttempted === true }, run);
}

export type FinishModelCall = (status: UsageStatus, usage?: unknown, reportedCostUsd?: number) => void;

/** Count actual inference calls, not outer Hub/Workflow wrappers or tool-only
 * replies. No prompt, endpoint, model reply or exception text is persisted. */
export function beginModelCall(provider: string, model?: string, operation?: string): FinishModelCall {
  const current = observation.getStore();
  if (!current) return () => {};
  const started = Date.now();
  const previous = current.previous;
  let recorded = false;
  return (status, raw, reportedCostUsd) => {
    if (recorded) return;
    recorded = true;
    current.previous = { provider, status };
    try {
      const usage = typeof raw === 'object' && raw ? raw as Record<string, unknown> : {};
      const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
      const details = (usage.input_tokens_details ?? usage.prompt_tokens_details) as Record<string, unknown> | undefined;
      const retry = previous && previous.status !== 'succeeded';
      current.meter.record({
        turnId: current.turnId, provider, model: model || 'unknown', status,
        operation: operation || current.operation, latencyMs: Math.max(0, Date.now() - started),
        routeDecision: retry ? previous.provider === provider ? 'retry' : 'escalate'
          : current.retry ? 'evidence_retry' : previous ? 'next_inference' : 'primary',
        fallbackReason: retry ? previous.status : current.retry ? 'no_execution_evidence' : null,
        inputTokens: number(usage.input_tokens ?? usage.prompt_tokens),
        outputTokens: number(usage.output_tokens ?? usage.completion_tokens),
        cacheReadInputTokens: number(usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? details?.cached_tokens),
        cacheCreationInputTokens: number(usage.cache_creation_input_tokens),
        reportedCostUsd: number(reportedCostUsd ?? usage.cost_usd),
      });
    } catch { /* Measurement failure cannot change execution or authorize replay. */ }
  };
}
