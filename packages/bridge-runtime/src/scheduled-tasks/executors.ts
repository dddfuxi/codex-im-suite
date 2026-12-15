import { setTimeout as delay } from 'node:timers/promises';

import {
  classifyScheduledTaskError,
  isRetryableScheduledTaskError,
  type ScheduledTaskErrorKind,
} from './errors.js';
import { scheduledTaskCancelledResult, type ScheduledTaskExecutionResult } from './service.js';
import type {
  ScheduledTaskDeliveryPayload,
  ScheduledTaskRun,
  VersionedScheduledTask,
} from './types.js';

export type ScheduledActionResult =
  | {
      ok: true;
      deliveryPayload?: ScheduledTaskDeliveryPayload;
      summary?: string;
      /** Set by a trusted controlled tool for a successful check with no new alert. */
      suppressDelivery?: true;
      inspection?: ScheduledTaskRun['inspection'];
      sessionId?: string;
      provider?: string;
      model?: string;
    }
  | {
      ok: false;
      error: string;
      errorKind?: ScheduledTaskErrorKind;
      executionStarted?: boolean;
    };

export type ScheduledDeliveryResult =
  | { ok: true; messageId?: string; cardId?: string }
  | { ok: false; error: string; errorKind?: ScheduledTaskErrorKind };

export type ExecuteScheduledTaskRunOptions = {
  task: VersionedScheduledTask;
  run: ScheduledTaskRun;
  executeAction: () => Promise<ScheduledActionResult>;
  deliver: (payload: ScheduledTaskDeliveryPayload) => Promise<ScheduledDeliveryResult>;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
};

export type RetryScheduledTaskDeliveryOptions = {
  task: VersionedScheduledTask;
  run: ScheduledTaskRun;
  payload: ScheduledTaskDeliveryPayload;
  deliver: (payload: ScheduledTaskDeliveryPayload) => Promise<ScheduledDeliveryResult>;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
};

function retryDelay(task: VersionedScheduledTask, retryIndex: number): number {
  const delays = task.retryPolicy.backoffMs;
  if (delays.length === 0) return 0;
  return Math.max(0, Math.floor(delays[Math.min(retryIndex, delays.length - 1)] ?? 0));
}

function canRetry(
  task: VersionedScheduledTask,
  kind: ScheduledTaskErrorKind,
  retryIndex: number,
): boolean {
  return retryIndex < task.retryPolicy.maxAttempts
    && isRetryableScheduledTaskError(kind)
    && task.retryPolicy.retryOn.includes(kind as VersionedScheduledTask['retryPolicy']['retryOn'][number]);
}

function canReplayAction(
  task: VersionedScheduledTask,
  result: Extract<ScheduledActionResult, { ok: false }>,
): boolean {
  if (result.executionStarted !== true) return true;
  return task.action.kind === 'controlled_tool' && task.action.idempotent === true;
}

async function waitForRetry(
  ms: number,
  sleep?: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (!sleep) {
    try { await delay(ms, undefined, { signal }); }
    catch (error) { if (!signal?.aborted) throw error; }
    return !signal?.aborted;
  }
  if (!signal) {
    await sleep(ms);
    return true;
  }

  let onAbort: () => void = () => {};
  const cancelled = new Promise<void>((resolve) => { onAbort = resolve; });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([sleep(ms), cancelled]);
    return !signal.aborted;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function retryScheduledTaskDelivery(
  options: RetryScheduledTaskDeliveryOptions,
): Promise<ScheduledTaskExecutionResult> {
  let deliveryRetryIndex = 0;
  const cancelled = () => scheduledTaskCancelledResult({
    deliveryStatus: deliveryRetryIndex === 0 ? 'not_requested' : 'unknown',
    executionStarted: options.run.executionStarted ?? true,
  });
  while (true) {
    if (options.signal?.aborted) return cancelled();
    let delivered: ScheduledDeliveryResult;
    try {
      delivered = await options.deliver(options.payload);
    } catch (error) {
      if (options.signal?.aborted) return scheduledTaskCancelledResult({ deliveryStatus: 'unknown', executionStarted: true });
      throw error;
    }
    if (delivered.ok) {
      const result: ScheduledTaskExecutionResult = {
        executionStatus: 'ok',
        deliveryStatus: 'delivered',
        deliveryPayload: options.payload,
        summary: options.run.summary,
        inspection: options.run.inspection,
        sessionId: options.run.sessionId,
        provider: options.run.provider,
        model: options.run.model,
        messageId: delivered.messageId,
        cardId: delivered.cardId,
        executionStarted: options.run.executionStarted ?? true,
      };
      return options.signal?.aborted ? scheduledTaskCancelledResult(result) : result;
    }
    if (options.signal?.aborted) return scheduledTaskCancelledResult({ deliveryStatus: 'unknown', executionStarted: true });
    const errorKind = delivered.errorKind ?? classifyScheduledTaskError(delivered.error);
    if (!canRetry(options.task, errorKind, deliveryRetryIndex)) {
      return {
        executionStatus: 'ok',
        deliveryStatus: 'failed',
        deliveryPayload: options.payload,
        errorKind,
        error: delivered.error,
        summary: options.run.summary,
        inspection: options.run.inspection,
        sessionId: options.run.sessionId,
        provider: options.run.provider,
        model: options.run.model,
        executionStarted: options.run.executionStarted ?? true,
      };
    }
    const retryIn = retryDelay(options.task, deliveryRetryIndex);
    deliveryRetryIndex += 1;
    if (!await waitForRetry(retryIn, options.sleep, options.signal)) return cancelled();
  }
}

export async function executeScheduledTaskRun(
  options: ExecuteScheduledTaskRunOptions,
): Promise<ScheduledTaskExecutionResult> {
  let action: ScheduledActionResult;
  let actionRetryIndex = 0;
  let executionStarted = false;
  const cancelled = () => scheduledTaskCancelledResult({ executionStarted });
  while (true) {
    if (options.signal?.aborted) return cancelled();
    try {
      action = await options.executeAction();
    } catch (error) {
      if (options.signal?.aborted) return scheduledTaskCancelledResult({ executionStarted: true });
      throw error;
    }
    executionStarted ||= action.ok || action.executionStarted === true;
    if (options.signal?.aborted) return cancelled();
    if (action.ok) break;
    const errorKind = action.errorKind ?? classifyScheduledTaskError(action.error);
    if (!canReplayAction(options.task, action) || !canRetry(options.task, errorKind, actionRetryIndex)) {
      return {
        executionStatus: 'error',
        deliveryStatus: 'not_requested',
        errorKind,
        error: action.error,
        executionStarted: executionStarted || action.executionStarted,
      };
    }
    if (!await waitForRetry(retryDelay(options.task, actionRetryIndex), options.sleep, options.signal)) return cancelled();
    actionRetryIndex += 1;
  }

  if (options.task.delivery.mode === 'none'
      || (options.task.action.kind === 'controlled_tool' && action.suppressDelivery === true)) {
    return {
      executionStatus: 'ok',
      deliveryStatus: 'not_requested',
      deliveryPayload: action.deliveryPayload,
      inspection: action.inspection,
      summary: action.summary,
      sessionId: action.sessionId,
      provider: action.provider,
      model: action.model,
      executionStarted: true,
    };
  }

  const payload = action.deliveryPayload;
  if (!payload || (!payload.text?.trim() && !payload.files?.length && !payload.images?.length)) {
    return {
      executionStatus: 'ok',
      deliveryStatus: 'failed',
      errorKind: 'invalid_input',
      error: '计划任务执行成功，但没有生成可投递结果',
      summary: action.summary,
      sessionId: action.sessionId,
      provider: action.provider,
      model: action.model,
      executionStarted: true,
    };
  }

  return retryScheduledTaskDelivery({
    task: options.task,
    run: {
      ...options.run,
      inspection: action.inspection,
      summary: action.summary,
      sessionId: action.sessionId,
      provider: action.provider,
      model: action.model,
      executionStarted: true,
    },
    payload,
    deliver: options.deliver,
    sleep: options.sleep,
    signal: options.signal,
  });
}

export { classifyScheduledTaskError } from './errors.js';
