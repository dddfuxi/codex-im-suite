export type ScheduledTaskStatusKind = 'normal' | 'attention' | 'disabled';

export type ScheduledTaskStatusInput = {
  enabled: boolean;
  running: boolean;
  lastRunStatus?: string;
  lastDeliveryStatus?: string;
};

export type ScheduledTaskCapabilityName = 'runNow' | 'cancelRun' | 'retryDelivery';

export type ScheduledTaskCapabilities = {
  list?: boolean;
  pause?: boolean;
  resume?: boolean;
  delete?: boolean;
  history?: boolean;
  runNow?: boolean;
  cancelRun?: boolean;
  retryDelivery?: boolean;
};

export type ScheduledTaskCounts = {
  total: number;
  enabled: number;
  paused: number;
  running: number;
  failed: number;
  quarantined: number;
};

export type ScheduledTaskPanelTask = {
  id: string;
  version: number;
  name: string;
  enabled: boolean;
  schedule: Record<string, unknown>;
  action: Record<string, unknown>;
  delivery?: { channelType?: string; mode?: string };
  updatedAt?: string;
};

export type ScheduledTaskPanelItem = {
  task: ScheduledTaskPanelTask;
  state: null | {
    version?: number;
    nextRunAt?: string;
    runningRunId?: string;
    lastRunAt?: string;
    lastRunStatus?: string;
    lastExecutionStatus?: string;
    lastDeliveryStatus?: string;
    lastError?: string;
  };
};

export type ScheduledTaskRun = {
  runId: string;
  scheduledFor: string;
  trigger: string;
  executionStatus: string;
  deliveryStatus: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  summary?: string;
};

export type ScheduledTaskPanelState = {
  available: boolean;
  error: string;
  status: {
    root?: string;
    capabilities?: ScheduledTaskCapabilities;
    counts?: ScheduledTaskCounts;
  };
  items: ScheduledTaskPanelItem[];
};

const unavailableCapabilityReasons: Record<ScheduledTaskCapabilityName, string> = {
  runNow: '当前计划任务 CLI 尚未连接运行中的 Bridge，暂不支持立即运行。',
  cancelRun: '当前计划任务 CLI 尚未连接运行中的 Bridge，暂不支持取消运行。',
  retryDelivery: '当前版本暂不支持仅重试投递。',
};

export function buildScheduledTaskStatus(input: ScheduledTaskStatusInput): { kind: ScheduledTaskStatusKind; label: string } {
  if (input.running) return { kind: 'normal', label: '运行中' };
  if (input.lastRunStatus === 'error') return { kind: 'attention', label: '失败' };
  if (input.lastDeliveryStatus === 'failed') return { kind: 'attention', label: '投递失败' };
  if (!input.enabled) return { kind: 'disabled', label: '已暂停' };
  if (input.lastRunStatus === 'cancelled') return { kind: 'disabled', label: '上次已取消' };
  if (input.lastRunStatus === 'skipped') return { kind: 'disabled', label: '上次已跳过' };
  if (input.lastRunStatus === 'ok') return { kind: 'normal', label: '正常' };
  return { kind: 'disabled', label: '等待首次运行' };
}

export function describeScheduledTaskSchedule(schedule: Record<string, unknown>): string {
  if (schedule.kind === 'cron') return `Cron ${String(schedule.expression ?? '')} · ${String(schedule.timezone ?? 'UTC')}`;
  if (schedule.kind === 'every') return `每 ${formatInterval(Number(schedule.everyMs ?? 0))}`;
  if (schedule.kind === 'at') return `单次 · ${formatDateTime(String(schedule.at ?? ''))} · ${String(schedule.timezone ?? 'UTC')}`;
  return '未知计划';
}

export function describeScheduledTaskAction(action: Record<string, unknown>): string {
  if (action.kind === 'check_in') return '互动打卡';
  if (action.kind === 'notify') return '固定通知';
  if (action.kind === 'agent_turn') return '动态 Agent 任务';
  if (action.kind === 'controlled_tool' && action.toolName === 'computer.inspect') return '电脑只读巡检 · 不调用模型';
  if (action.kind === 'controlled_tool') return `受控工具 · ${String(action.toolName ?? '未命名')}`;
  return '未知动作';
}

export function executionLabel(status?: string) {
  switch (status) {
    case 'ok': return '成功';
    case 'error': return '失败';
    case 'skipped': return '已跳过';
    case 'cancelled': return '已取消';
    case 'pending': return '等待执行';
    case 'running': return '运行中';
    default: return status ? '未知' : '尚无记录';
  }
}

export function nextRunLabel(item: ScheduledTaskPanelItem, now = Date.now()) {
  if (!item.task.enabled) return '已暂停';
  const time = item.state?.nextRunAt;
  if (time && Date.parse(time) <= now) return '待调度';
  return formatDateTime(time ?? '');
}

type Run = (command: string, payload?: Record<string, unknown>) => Promise<unknown>;
type Mutation = { command: string; payload: Record<string, unknown> };

// status and list are separate CLI reads. Derive the totals shown above the list from the same rows.
function withRows(status: ScheduledTaskPanelState['status'], items: ScheduledTaskPanelItem[]): ScheduledTaskPanelState {
  const enabled = items.filter(item => item.task.enabled).length;
  return { available: true, error: '', items, status: { ...status, counts: {
    total: items.length, enabled, paused: items.length - enabled,
    running: items.filter(item => item.state?.runningRunId).length,
    failed: items.filter(item => item.state?.lastRunStatus === 'error' || item.state?.lastDeliveryStatus === 'failed').length,
    quarantined: status.counts?.quarantined ?? 0,
  } } };
}

export function isOlderSchedule(previous: ScheduledTaskPanelState, next: ScheduledTaskPanelState) {
  const prior = new Map(previous.items.map(item => [item.task.id, item]));
  return next.items.some(({ task, state }) => {
    const old = prior.get(task.id);
    return old && (task.version < old.task.version || (task.version === old.task.version && task.enabled !== old.task.enabled)
      || (state?.version ?? 0) < (old.state?.version ?? 0));
  });
}

function applyToggle(previous: ScheduledTaskPanelState, action: Mutation, value: unknown) {
  const receipt = value as Partial<ScheduledTaskPanelTask> | null;
  const task = previous.items.find(item => item.task.id === action.payload.taskId)?.task;
  if (!task || task.version !== action.payload.expectedVersion || receipt?.id !== task.id
      || receipt.version !== task.version + 1 || !Number.isSafeInteger(receipt.version)
      || receipt.enabled !== (action.command === 'scheduledTasks.resume')) {
    throw new Error('未确认计划任务的新版本。');
  }
  const { enabled, version } = receipt;
  return withRows(previous.status, previous.items.map(item => item.task.id !== task.id ? item
    : { ...item, task: { ...item.task, enabled, version } }));
}

function describeConflict(action: Mutation, message: string, snapshot?: ScheduledTaskPanelState) {
  const reported = /版本冲突[：:]\s*期望\s*(\d+)[，,]\s*实际\s*(\d+)/u.exec(message);
  const task = snapshot?.items.find(item => item.task.id === action.payload.taskId)?.task;
  const expected = action.payload.expectedVersion;
  const actual = reported ? Number(reported[2]) : task?.version;
  const versions = [reported?.[1] ?? expected, actual];
  const details = versions.every(v => v != null) ? '（期望 ' + versions[0] + '，实际 ' + versions[1] + '）' : '';
  const prefix = '版本冲突' + details + '。';
  if (!snapshot || (task && actual !== undefined && task.version < actual)) {
    return { verified: false, notice: prefix + '状态未核实，请刷新后再操作。' };
  }
  const toggle = action.command === 'scheduledTasks.pause' || action.command === 'scheduledTasks.resume';
  const alreadySet = toggle && task && typeof expected === 'number' && task.version > expected
    && (!reported || Number(reported[1]) === expected) && task.enabled === (action.command === 'scheduledTasks.resume');
  const advice = alreadySet ? '计划当前' + (task.enabled ? '已启用' : '已暂停') + '，无需再次操作。' : '请核对当前状态。';
  return { verified: true, notice: prefix + '已刷新，' + advice };
}

/** One writer per page. A failed or ambiguous action is followed only by a read, never another mutation. */
export function createScheduleSync(run: Run, initial: ScheduledTaskPanelState, publish: (state: ScheduledTaskPanelState) => void) {
  let current = initial;
  let busy = false;
  const commit = (next: ScheduledTaskPanelState) => { current = next; publish(next); };
  return async (action?: Mutation) => {
    if (busy) return;
    busy = true;
    let notice = '';
    try {
      if (action) {
        try {
          const result = await run(action.command, action.payload);
          if (action.command === 'scheduledTasks.pause' || action.command === 'scheduledTasks.resume') {
            commit(applyToggle(current, action, result));
          }
        } catch (error) {
          notice = error instanceof Error ? error.message : '未能核对操作结果。';
        }
      }
      const [list, status] = await Promise.all([run('scheduledTasks.list'), run('scheduledTasks.status')]) as
        [{ items?: ScheduledTaskPanelItem[] }, ScheduledTaskPanelState['status']];
      const ids = new Set<string>();
      if (!Array.isArray(list?.items) || !status?.counts || !status.capabilities) throw new Error('计划任务快照不完整。');
      for (const item of list.items) {
        const task = item?.task;
        if (!task?.id || !Number.isSafeInteger(task.version) || task.version <= 0 || typeof task.enabled !== 'boolean'
            || !task.action || !task.schedule || ids.has(task.id)) throw new Error('计划任务记录无效或重复。');
        ids.add(task.id);
      }
      const next = withRows(status, list.items);
      if (isOlderSchedule(current, next)) throw new Error('读取到较旧的计划任务版本。');
      const conflict = action && notice.includes('版本冲突') ? describeConflict(action, notice, next) : undefined;
      if (conflict && !conflict.verified) return conflict;
      commit(next);
      return conflict ?? { verified: true, notice: notice ? notice + ' 已刷新列表，请核对当前状态。' : '' };
    } catch (error) {
      if (action && notice.includes('版本冲突')) return describeConflict(action, notice);
      const reason = error instanceof Error ? error.message : '未能读取计划任务。';
      return { verified: false, notice: notice + reason + ' 状态未核实，请刷新后再操作。' };
    } finally {
      busy = false;
    }
  };
}

export function getScheduledTaskCapability(
  capabilities: Partial<Record<ScheduledTaskCapabilityName, boolean>>,
  name: ScheduledTaskCapabilityName,
): { enabled: boolean; reason: string } {
  return capabilities[name] === true
    ? { enabled: true, reason: '' }
    : { enabled: false, reason: unavailableCapabilityReasons[name] };
}

export function getScheduledTaskRunControls(capabilities: ScheduledTaskCapabilities, item: ScheduledTaskPanelItem, busy: boolean) {
  const runNow = getScheduledTaskCapability(capabilities, 'runNow');
  const cancelRun = getScheduledTaskCapability(capabilities, 'cancelRun');
  const hasRunningInstance = Boolean(item.state?.runningRunId);
  const busyReason = busy ? '正在处理计划任务请求，请稍候。' : '';
  const runReason = runNow.reason || busyReason || (hasRunningInstance ? '当前任务已有运行中的实例。' : '')
    || (!item.task.enabled ? '请先恢复已暂停的任务。' : '')
    || (!Number.isSafeInteger(item.task.version) || item.task.version < 1 ? '任务版本无效，请刷新列表。' : '');
  const cancelReason = cancelRun.reason || busyReason || (!hasRunningInstance ? '当前任务没有运行中的实例。' : '');
  return {
    runNow: { enabled: runReason === '', reason: runReason },
    cancelRun: { enabled: cancelReason === '', reason: cancelReason },
  };
}

export function formatDateTime(value: string): string {
  if (!value) return '未安排';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date);
}

function formatInterval(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '未知间隔';
  if (milliseconds % 86_400_000 === 0) return `${milliseconds / 86_400_000} 天`;
  if (milliseconds % 3_600_000 === 0) return `${milliseconds / 3_600_000} 小时`;
  if (milliseconds % 60_000 === 0) return `${milliseconds / 60_000} 分钟`;
  return `${Math.round(milliseconds / 1000)} 秒`;
}
