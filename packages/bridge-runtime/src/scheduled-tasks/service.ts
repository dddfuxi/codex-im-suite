import crypto from 'node:crypto';

import { computeLatestScheduledAt, computeNextScheduledAt } from './schedule.js';
import type { ScheduledTaskStore } from './store.js';
import type {
  ScheduledTaskDeliveryStatus,
  ScheduledTaskExecutionStatus,
  ScheduledTaskRun,
  ScheduledTaskRunTrigger,
  ScheduledTaskState,
  VersionedScheduledTask,
  VersionedScheduledTaskState,
} from './types.js';
import { SCHEDULED_TASK_RUN_SCHEMA } from './types.js';

export type ScheduledTaskExecutionResult = {
  executionStatus: Exclude<ScheduledTaskExecutionStatus, 'pending' | 'running'>;
  deliveryStatus: ScheduledTaskDeliveryStatus;
  errorKind?: string;
  error?: string;
  summary?: string;
  inspection?: ScheduledTaskRun['inspection'];
  sessionId?: string;
  provider?: string;
  model?: string;
  messageId?: string;
  cardId?: string;
  deliveryPayload?: ScheduledTaskRun['deliveryPayload'];
  executionStarted?: boolean;
};

export type ScheduledTaskExecuteInput = {
  task: VersionedScheduledTask;
  run: ScheduledTaskRun;
  mode: 'full' | 'delivery_only';
  previousRun?: ScheduledTaskRun;
  signal?: AbortSignal;
  /** Enter the non-interruptible platform call, or return null if cancelled before dispatch. */
  beginDelivery?: () => (() => void) | null;
};

export type ScheduledTaskServiceOptions = {
  store: ScheduledTaskStore;
  now?: () => string;
  leaseMs?: number;
  execute: (input: ScheduledTaskExecuteInput) => Promise<ScheduledTaskExecutionResult>;
  onBackgroundError?: (error: unknown) => void;
};

export interface ScheduledTaskService {
  tick(): Promise<number>;
  recover(): Promise<number>;
  ensureTaskState(taskId: string): Promise<VersionedScheduledTaskState>;
  runNow(taskId: string, expectedVersion?: number): Promise<ScheduledTaskRun>;
  startManualRun(taskId: string, expectedVersion: number): Promise<{ runId: string }>;
  cancelRun(taskId: string, runId: string): Promise<boolean>;
  stopActiveRuns(reason: string): void;
}

type ActiveScheduledTaskRun = {
  runId: string;
  controller: AbortController;
  phase: 'admitting' | 'running' | 'delivering' | 'finishing';
};

function isVersionConflict(error: unknown): boolean {
  return error instanceof Error && /版本冲突/u.test(error.message);
}

export function scheduledTaskCancelledResult(input: Partial<ScheduledTaskExecutionResult> = {}): ScheduledTaskExecutionResult {
  return {
    deliveryStatus: 'not_requested',
    ...input,
    executionStatus: 'cancelled',
    errorKind: 'cancelled',
    error: '计划任务运行已取消',
  };
}

export function createScheduledSlotKey(taskId: string, scheduledFor: string): string {
  return crypto.createHash('sha256').update(`${taskId}\0${scheduledFor}`).digest('hex');
}

function isDue(nextRunAt: string | undefined, now: string): boolean {
  if (!nextRunAt) return false;
  const nextMs = new Date(nextRunAt).getTime();
  const nowMs = new Date(now).getTime();
  return Number.isFinite(nextMs) && Number.isFinite(nowMs) && nextMs <= nowMs;
}

function hasActiveLease(state: VersionedScheduledTaskState, now: string): boolean {
  if (!state.runningRunId || !state.runningLeaseUntil) return false;
  const leaseMs = new Date(state.runningLeaseUntil).getTime();
  const nowMs = new Date(now).getTime();
  return Number.isFinite(leaseMs) && Number.isFinite(nowMs) && leaseMs > nowMs;
}

function nextStateCounters(
  state: VersionedScheduledTaskState,
  status: ScheduledTaskExecutionResult['executionStatus'],
): Pick<ScheduledTaskState, 'consecutiveErrors' | 'consecutiveSkipped'> {
  if (status === 'ok') return { consecutiveErrors: 0, consecutiveSkipped: 0 };
  if (status === 'error') {
    return {
      consecutiveErrors: state.consecutiveErrors + 1,
      consecutiveSkipped: 0,
    };
  }
  if (status === 'skipped') {
    return {
      consecutiveErrors: state.consecutiveErrors,
      consecutiveSkipped: state.consecutiveSkipped + 1,
    };
  }
  return {
    consecutiveErrors: state.consecutiveErrors,
    consecutiveSkipped: state.consecutiveSkipped,
  };
}

function createRun(
  task: VersionedScheduledTask,
  scheduledFor: string,
  trigger: ScheduledTaskRunTrigger,
  slotIdentity: string,
  queuedAt: string,
): ScheduledTaskRun {
  const slotKey = createScheduledSlotKey(task.id, slotIdentity);
  const runId = trigger === 'manual'
    ? `${task.id}:manual:${queuedAt}:${crypto.randomUUID()}`
    : `${task.id}:${scheduledFor}:1`;
  return {
    schema: SCHEDULED_TASK_RUN_SCHEMA,
    taskId: task.id,
    runId,
    slotKey,
    ...(task.action.kind === 'check_in' ? { checkInVersion: task.version } : {}),
    scheduledFor,
    trigger,
    attempt: 1,
    queuedAt,
    executionStatus: 'pending',
    deliveryStatus: task.delivery.mode === 'none' ? 'not_requested' : 'pending',
  };
}

export function createScheduledTaskService(
  options: ScheduledTaskServiceOptions,
): ScheduledTaskService {
  const now = options.now ?? (() => new Date().toISOString());
  const leaseMs = Math.max(5_000, Math.floor(options.leaseMs ?? 10 * 60_000));
  let runningTick: Promise<number> | null = null;
  const activeRuns = new Map<string, ActiveScheduledTaskRun>();
  let stopped = false;

  const releaseRun = (taskId: string, active: ActiveScheduledTaskRun) => {
    if (activeRuns.get(taskId) === active) activeRuns.delete(taskId);
  };

  const ensureTaskState = async (taskId: string): Promise<VersionedScheduledTaskState> => {
    const existing = await options.store.getState(taskId);
    if (existing) return existing;
    const task = await options.store.getTask(taskId);
    if (!task) throw new Error(`计划任务不存在：${taskId}`);
    const initial: ScheduledTaskState = {
      taskId,
      nextRunAt: computeNextScheduledAt(task.schedule, task.createdAt),
      consecutiveErrors: 0,
      consecutiveSkipped: 0,
    };
    try {
      return await options.store.compareAndSetState(taskId, 0, initial);
    } catch (error) {
      if (!isVersionConflict(error)) throw error;
      const raced = await options.store.getState(taskId);
      if (!raced) throw error;
      return raced;
    }
  };

  const finalizeRun = async (
    task: VersionedScheduledTask,
    run: ScheduledTaskRun,
    result: ScheduledTaskExecutionResult,
    preserveNextRun: boolean,
  ): Promise<ScheduledTaskRun> => {
    const endedAt = now();
    const finalized: ScheduledTaskRun = {
      ...run,
      endedAt,
      executionStatus: result.executionStatus,
      deliveryStatus: result.deliveryStatus,
      errorKind: result.errorKind,
      error: result.error,
      summary: result.summary,
      inspection: result.inspection,
      sessionId: result.sessionId,
      provider: result.provider,
      model: result.model,
      messageId: result.messageId,
      cardId: result.cardId,
      deliveryPayload: result.deliveryPayload,
      executionStarted: result.executionStarted,
    };
    await options.store.appendRun(finalized);

    // A polling tick may have recorded an overlap while this run was ending.
    await projectFinishedRun(task, finalized, preserveNextRun);
    return finalized;
  };

  const projectFinishedRun = async (
    task: VersionedScheduledTask,
    run: ScheduledTaskRun,
    preserveNextRun: boolean,
  ): Promise<void> => {
    const endedAt = run.endedAt ?? now();
    while (true) {
      const state = await options.store.getState(task.id);
      if (!state || (state.runningRunId !== run.runId && state.queuedRunId !== run.runId)) return;
      if (run.executionStatus === 'pending' || run.executionStatus === 'running') return;
      const counters = nextStateCounters(state, run.executionStatus);
      try {
        await options.store.compareAndSetState(task.id, state.version, {
          ...state,
          ...counters,
          nextRunAt: preserveNextRun
            ? state.nextRunAt
            : computeNextScheduledAt(task.schedule, Date.parse(endedAt) > Date.parse(run.scheduledFor) ? endedAt : run.scheduledFor),
          queuedRunId: undefined,
          runningRunId: undefined,
          runningLeaseUntil: undefined,
          lastRunAt: endedAt,
          lastRunStatus: run.executionStatus,
          lastExecutionStatus: run.executionStatus,
          lastDeliveryStatus: run.deliveryStatus,
          inspection: preserveNextRun ? state.inspection : run.executionStatus === 'ok' && run.inspection
            ? { ...run.inspection, notified: run.deliveryStatus === 'delivered'
                ? [...run.inspection.notified, ...run.inspection.alert] : run.inspection.notified }
            : undefined,
          lastError: run.error,
        });
        return;
      } catch (error) {
        if (!isVersionConflict(error)) throw error;
      }
    }
  };

  const markRunning = async (
    task: VersionedScheduledTask,
    reserved: VersionedScheduledTaskState,
    run: ScheduledTaskRun,
  ): Promise<ScheduledTaskRun> => {
    const startedAt = now();
    await options.store.compareAndSetState(task.id, reserved.version, {
      ...reserved,
      queuedRunId: undefined,
      runningRunId: run.runId,
      runningLeaseUntil: new Date(new Date(startedAt).getTime() + leaseMs).toISOString(),
    });
    const runningRun: ScheduledTaskRun = {
      ...run,
      startedAt,
      executionStatus: 'running',
    };
    await options.store.appendRun(runningRun);
    return runningRun;
  };

  const executeActiveRun = async (
    task: VersionedScheduledTask,
    run: ScheduledTaskRun,
    active: ActiveScheduledTaskRun,
    mode: ScheduledTaskExecuteInput['mode'] = 'full',
  ): Promise<ScheduledTaskRun> => {
    const { signal } = active.controller;
    try {
      let result: ScheduledTaskExecutionResult;
      if (signal.aborted) {
        result = scheduledTaskCancelledResult({ executionStarted: mode === 'delivery_only' });
      } else {
        active.phase = 'running';
        try {
          result = await options.execute({
            task, run, mode, signal, previousRun: mode === 'delivery_only' ? run : undefined,
            beginDelivery: () => {
              if (signal.aborted || active.phase !== 'running') return null;
              active.phase = 'delivering';
              return () => { active.phase = 'running'; };
            },
          });
        } catch (error) {
          result = {
            executionStatus: 'error',
            deliveryStatus: 'unknown',
            errorKind: 'unknown',
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (signal.aborted && result.executionStatus !== 'cancelled') {
          result = scheduledTaskCancelledResult({
            deliveryStatus: result.deliveryStatus === 'delivered' || result.deliveryStatus === 'not_requested'
              ? result.deliveryStatus : 'unknown',
            messageId: result.messageId,
            cardId: result.cardId,
            executionStarted: result.executionStarted,
          });
        }
      }
      active.phase = 'finishing';
      return await finalizeRun(task, run, result, run.trigger === 'manual');
    } finally {
      releaseRun(task.id, active);
    }
  };

  const reserveRun = async (
    task: VersionedScheduledTask,
    state: VersionedScheduledTaskState,
    scheduledFor: string,
    trigger: ScheduledTaskRunTrigger,
  ): Promise<{ run: ScheduledTaskRun; active: ActiveScheduledTaskRun; reserved: VersionedScheduledTaskState } | null> => {
    if (stopped || activeRuns.has(task.id) || state.queuedRunId || state.runningRunId) return null;
    const queuedAt = now();
    const slotIdentity = trigger === 'manual'
      ? `manual:${queuedAt}:${crypto.randomUUID()}`
      : scheduledFor;
    const run = createRun(task, scheduledFor, trigger, slotIdentity, queuedAt);
    const active: ActiveScheduledTaskRun = { runId: run.runId, controller: new AbortController(), phase: 'admitting' };
    activeRuns.set(task.id, active);
    try {
      const reserved = await options.store.compareAndSetState(task.id, state.version, {
        ...state,
        queuedRunId: run.runId,
      });
      await options.store.appendRun(run);
      return { run, active, reserved };
    } catch (error) {
      releaseRun(task.id, active);
      if (isVersionConflict(error)) return null;
      throw error;
    }
  };

  const recordOverlap = async (
    task: VersionedScheduledTask,
    state: VersionedScheduledTaskState,
    scheduledFor: string,
  ): Promise<ScheduledTaskRun> => {
    const occurredAt = now();
    const run: ScheduledTaskRun = {
      ...createRun(task, scheduledFor, 'scheduled', scheduledFor, occurredAt),
      runId: `${task.id}:${scheduledFor}:overlap`,
      startedAt: occurredAt,
      endedAt: occurredAt,
      executionStatus: 'skipped',
      deliveryStatus: 'not_requested',
      errorKind: 'overlap_skipped',
      error: `前一运行 ${state.runningRunId} 仍在运行或持有有效租约`,
    };
    await options.store.appendRun(run);
    try {
      await options.store.compareAndSetState(task.id, state.version, {
        ...state,
        nextRunAt: computeNextScheduledAt(task.schedule, occurredAt),
        lastRunAt: occurredAt,
        lastRunStatus: 'skipped',
        lastExecutionStatus: 'skipped',
        lastDeliveryStatus: 'not_requested',
        consecutiveErrors: state.consecutiveErrors,
        consecutiveSkipped: state.consecutiveSkipped + 1,
        lastError: run.error,
      });
    } catch (error) {
      if (!isVersionConflict(error)) throw error;
    }
    return run;
  };

  const tickOnce = async (): Promise<number> => {
    await recover();
    const tickNow = now();
    let handled = 0;
    for (const task of await options.store.listTasks()) {
      if (stopped) break;
      if (!task.enabled) continue;
      const state = await ensureTaskState(task.id);
      if (!isDue(state.nextRunAt, tickNow)) continue;
      const active = activeRuns.get(task.id);
      if (stopped || active?.phase === 'admitting' || active?.phase === 'finishing') continue;
      const scheduledFor = computeLatestScheduledAt(task.schedule, state.nextRunAt!, tickNow) ?? state.nextRunAt!;
      if (hasActiveLease(state, tickNow) || (active && state.runningRunId === active.runId)) {
        await recordOverlap(task, state, scheduledFor);
        handled += 1;
        continue;
      }
      const skipped = Date.parse(tickNow) - Date.parse(scheduledFor) > task.misfirePolicy.maxLatenessMs
        || (task.misfirePolicy.mode === 'skip' && scheduledFor !== state.nextRunAt);
      const reservation = await reserveRun(task, state, scheduledFor, scheduledFor === state.nextRunAt ? 'scheduled' : 'catch_up');
      if (!reservation) continue;
      const { run, reserved, active: admitted } = reservation;
      try {
        if (skipped) {
          await finalizeRun(task, run, {
            executionStatus: 'skipped', deliveryStatus: 'not_requested',
            errorKind: 'misfire_skipped', error: '计划槽已过期或按策略跳过积压，不执行历史任务',
          }, false);
        } else {
          await executeActiveRun(task, await markRunning(task, reserved, run), admitted);
        }
        handled += 1;
      } finally {
        releaseRun(task.id, admitted);
      }
    }
    return handled;
  };

  const recoverExpiredRuns = async (): Promise<number> => {
    const recoveryNow = now();
    const recoveryNowMs = new Date(recoveryNow).getTime();
    let recovered = 0;
    for (const task of await options.store.listTasks()) {
      if (stopped) break;
      const state = await options.store.getState(task.id);
      if (stopped || !state || activeRuns.has(task.id)) continue;

      if (state.queuedRunId && !state.runningRunId) {
        await options.store.compareAndSetState(task.id, state.version, {
          ...state,
          queuedRunId: undefined,
        });
        recovered += 1;
        continue;
      }

      if (!state.runningRunId || !state.runningLeaseUntil) continue;
      const leaseMs = new Date(state.runningLeaseUntil).getTime();
      if (!Number.isFinite(leaseMs) || leaseMs > recoveryNowMs) continue;

      const previousRun = (await options.store.listRuns(task.id, 200))
        .find((run) => run.runId === state.runningRunId);
      if (stopped || activeRuns.has(task.id)) continue;
      if (
        previousRun
        && previousRun.executionStatus === 'ok'
        && previousRun.deliveryStatus === 'failed'
        && previousRun.deliveryPayload
        && recoveryNowMs - Date.parse(previousRun.scheduledFor) <= task.misfirePolicy.maxLatenessMs
      ) {
        const active: ActiveScheduledTaskRun = { runId: previousRun.runId, controller: new AbortController(), phase: 'admitting' };
        activeRuns.set(task.id, active);
        await executeActiveRun(task, previousRun, active, 'delivery_only');
        recovered += 1;
        continue;
      }

      if (previousRun?.endedAt && previousRun.executionStatus !== 'running' && previousRun.executionStatus !== 'pending'
        && !(previousRun.executionStatus === 'ok' && previousRun.deliveryStatus === 'failed')) {
        // The result was durable before the old process could clear the state lease.
        await projectFinishedRun(task, previousRun, previousRun.trigger === 'manual');
        recovered += 1;
        continue;
      }

      const scheduledFor = previousRun?.scheduledFor ?? state.nextRunAt ?? recoveryNow;
      const interruptedStatus = previousRun?.executionStatus === 'ok' ? 'ok' : 'error';
      const interrupted: ScheduledTaskRun = {
        ...(previousRun ?? createRun(task, scheduledFor, 'scheduled', scheduledFor, recoveryNow)),
        runId: state.runningRunId,
        startedAt: previousRun?.startedAt ?? recoveryNow,
        endedAt: recoveryNow,
        executionStatus: interruptedStatus,
        deliveryStatus: previousRun?.executionStatus === 'ok' ? 'not_requested' : 'unknown',
        errorKind: previousRun?.executionStatus === 'ok' ? 'misfire_delivery_skipped' : 'interrupted_by_restart',
        error: previousRun?.executionStatus === 'ok' ? '已执行结果超过投递有效期，不再补发' : '计划任务在 Bridge 重启前未留下终态结果',
        executionStarted: true,
      };
      await options.store.appendRun(interrupted);
      await projectFinishedRun(task, interrupted, interrupted.trigger === 'manual');
      recovered += 1;
    }
    return recovered;
  };

  let runningRecovery: Promise<number> | null = null;
  const recover = (): Promise<number> => {
    if (stopped) return Promise.resolve(0);
    if (!runningRecovery) runningRecovery = recoverExpiredRuns().finally(() => { runningRecovery = null; });
    return runningRecovery;
  };

  const prepareManualRun = async (taskId: string, expectedVersion?: number, requireEnabled = false) => {
    if (stopped) throw new Error('计划任务调度器正在停止');
    const task = await options.store.getTask(taskId);
    if (!task) throw new Error(`计划任务不存在：${taskId}`);
    if (expectedVersion !== undefined) {
      if (task.version !== expectedVersion) throw new Error('计划任务配置已变化，请刷新后再运行');
      if (requireEnabled && !task.enabled) throw new Error('计划任务已暂停，请恢复后再运行');
    }
    const state = await ensureTaskState(taskId);
    if (activeRuns.has(taskId) || state.runningRunId || state.queuedRunId) throw new Error('计划任务已有运行中的实例或在等待恢复');
    const reservation = await reserveRun(task, state, now(), 'manual');
    if (!reservation) throw new Error('计划任务运行准入冲突或调度器正在停止');
    const { run, reserved, active } = reservation;
    try {
      const runningRun = await markRunning(task, reserved, run);
      if (expectedVersion !== undefined) {
        const current = await options.store.getTask(taskId);
        if (current?.version !== expectedVersion || (requireEnabled && !current.enabled)) {
          await finalizeRun(task, runningRun, {
            executionStatus: 'skipped', deliveryStatus: 'not_requested',
            errorKind: 'task_changed', error: '计划任务配置已变化，请刷新后再运行', executionStarted: false,
          }, true);
          throw new Error('计划任务配置已变化，请刷新后再运行');
        }
      }
      if (stopped) {
        await finalizeRun(task, runningRun, scheduledTaskCancelledResult({ executionStarted: false }), true);
        throw new Error('计划任务调度器正在停止');
      }
      return { task, run: runningRun, active };
    } catch (error) {
      releaseRun(taskId, active);
      throw error;
    }
  };

  return {
    ensureTaskState,

    recover,

    async tick() {
      if (stopped) return 0;
      if (runningTick) return runningTick;
      runningTick = tickOnce().finally(() => {
        runningTick = null;
      });
      return runningTick;
    },

    async runNow(taskId, expectedVersion) {
      const { task, run, active } = await prepareManualRun(taskId, expectedVersion);
      return executeActiveRun(task, run, active);
    },

    async startManualRun(taskId, expectedVersion) {
      const { task, run, active } = await prepareManualRun(taskId, expectedVersion, true);
      void executeActiveRun(task, run, active).catch((error) => {
        if (options.onBackgroundError) options.onBackgroundError(error);
        else console.error('[scheduled-task] background run failed', error);
      });
      return { runId: run.runId };
    },

    async cancelRun(taskId, runId) {
      const active = activeRuns.get(taskId);
      if (stopped || !active || active.runId !== runId || active.phase !== 'running' || active.controller.signal.aborted) return false;
      const state = await options.store.getState(taskId);
      if (stopped || activeRuns.get(taskId) !== active || active.phase !== 'running' || active.controller.signal.aborted
        || state?.runningRunId !== runId || !state.runningLeaseUntil) return false;
      active.controller.abort('scheduled task cancelled');
      return true;
    },

    stopActiveRuns(reason) {
      stopped = true;
      for (const active of activeRuns.values()) active.controller.abort(reason);
    },
  };
}
