import type { RuntimeIsolationFailure, RuntimeToolTurnDeadline } from 'claude-to-im/host';
import { makeRuntimeIsolationFailure, WindowsIsolationClientError } from './windows-isolation-client.js';

export interface ToolTurnDeadline {
  readonly controller: AbortController;
  readonly timeoutMs: number;
  readonly expired: boolean;
  phase: RuntimeToolTurnDeadline['phase'];
  mcpOutcomeUnconfirmed?: true;
  dispose(): void;
}

/** One budget and signal for planning, tool dispatch and cleanup. */
export function createToolTurnDeadline(configured: number | undefined, parent?: AbortSignal): ToolTurnDeadline {
  const timeoutMs = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? Math.min(1_800_000, Math.max(1, Math.floor(configured))) : 300_000;
  const controller = new AbortController();
  const cancel = () => controller.abort(parent?.reason);
  parent?.addEventListener('abort', cancel, { once: true });
  if (parent?.aborted) cancel();
  let expired = false;
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    expired = true;
    controller.abort();
  }, timeoutMs);
  return { controller, timeoutMs, phase: 'planning', get expired() { return expired; },
    dispose() { clearTimeout(timer); parent?.removeEventListener('abort', cancel); },
  };
}

export function createToolTurnDeadlineFailure(kind: RuntimeToolTurnDeadline['kind'], deadline: ToolTurnDeadline,
  workspaceReviewEntries?: number): RuntimeToolTurnDeadline {
  return { kind, reason: 'deadline', phase: deadline.phase, timeoutMs: deadline.timeoutMs,
    ...(deadline.phase === 'execution' && deadline.mcpOutcomeUnconfirmed ? { mcpOutcomeUnconfirmed: true } : {}),
    ...(workspaceReviewEntries ? { workspaceReviewEntries } : {}),
  };
}

/** An expected deadline-induced cancellation must have settled strict owner cleanup. */
export function readToolTurnIsolationFailure(error: unknown, deadlineExpired: boolean, cleanupFailed: boolean): RuntimeIsolationFailure | undefined {
  if (error instanceof WindowsIsolationClientError) {
    if (deadlineExpired && error.code === 'cancelled' && error.cleanupConfirmed) return undefined;
    return makeRuntimeIsolationFailure(error);
  }
  if (cleanupFailed) return { kind: 'runtime_isolation', phase: 'execution', reason: 'cleanup_unconfirmed' };
}
