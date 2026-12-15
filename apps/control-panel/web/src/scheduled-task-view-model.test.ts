import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildScheduledTaskStatus,
  createScheduleSync,
  describeScheduledTaskAction,
  describeScheduledTaskSchedule,
  executionLabel,
  getScheduledTaskCapability,
  getScheduledTaskRunControls,
  isOlderSchedule,
  nextRunLabel,
  type ScheduledTaskPanelItem,
  type ScheduledTaskPanelState,
} from './scheduled-task-view-model.js';

describe('scheduled task view model', () => {
  it('marks failed execution or delivery as attention', () => {
    assert.deepEqual(
      buildScheduledTaskStatus({ enabled: true, running: false, lastRunStatus: 'error' }),
      { kind: 'attention', label: '失败' },
    );
    assert.deepEqual(
      buildScheduledTaskStatus({ enabled: true, running: false, lastDeliveryStatus: 'failed' }),
      { kind: 'attention', label: '投递失败' },
    );
  });

  it('distinguishes running, paused, and healthy tasks', () => {
    assert.deepEqual(buildScheduledTaskStatus({ enabled: true, running: true }), { kind: 'normal', label: '运行中' });
    assert.deepEqual(buildScheduledTaskStatus({ enabled: false, running: false }), { kind: 'disabled', label: '已暂停' });
    assert.deepEqual(buildScheduledTaskStatus({ enabled: true, running: false, lastRunStatus: 'ok' }), { kind: 'normal', label: '正常' });
  });

  it('prioritizes the active instance above a previous error and displays cancellation after it ends', () => {
    assert.equal(buildScheduledTaskStatus({ enabled: false, running: true, lastRunStatus: 'error' }).label, '运行中');
    assert.equal(buildScheduledTaskStatus({ enabled: true, running: false, lastRunStatus: 'cancelled' }).label, '上次已取消');
  });

  it('formats schedule and action without leaking payload contents', () => {
    assert.equal(describeScheduledTaskSchedule({ kind: 'cron', expression: '30 10 * * 1-5', timezone: 'Asia/Shanghai' }), 'Cron 30 10 * * 1-5 · Asia/Shanghai');
    assert.equal(describeScheduledTaskAction({ kind: 'agent_turn' }), '动态 Agent 任务');
    assert.equal(describeScheduledTaskAction({ kind: 'controlled_tool', toolName: 'computer.inspect', input: { hidden: true } }), '电脑只读巡检 · 不调用模型');
    assert.equal(describeScheduledTaskAction({ kind: 'controlled_tool', toolName: 'shell.exec' }), '受控工具 · shell.exec');
  });

  it('disables capabilities that the active runtime does not expose', () => {
    assert.deepEqual(getScheduledTaskCapability({ runNow: false }, 'runNow'), {
      enabled: false,
      reason: '当前计划任务 CLI 尚未连接运行中的 Bridge，暂不支持立即运行。',
    });
    assert.deepEqual(getScheduledTaskCapability({ runNow: true }, 'runNow'), { enabled: true, reason: '' });
  });

  it('lets a paused task cancel its existing run but never starts another instance', () => {
    const item: ScheduledTaskPanelItem = {
      task: { id: 'task_001', version: 1, name: 'fixture', enabled: false, schedule: {}, action: {} },
      state: { runningRunId: 'task_001:2026-11-24T03:00:00.000Z:1' },
    };
    const live = { runNow: true, cancelRun: true };
    assert.deepEqual(getScheduledTaskRunControls(live, item, false), {
      runNow: { enabled: false, reason: '当前任务已有运行中的实例。' },
      cancelRun: { enabled: true, reason: '' },
    });
    assert.equal(getScheduledTaskRunControls(live, item, true).cancelRun.enabled, false);
    assert.equal(getScheduledTaskRunControls({ ...live, cancelRun: false }, item, false).cancelRun.enabled, false);
    const idle = { ...item, task: { ...item.task, enabled: true }, state: null };
    assert.equal(getScheduledTaskRunControls(live, idle, false).runNow.enabled, true);
    assert.equal(getScheduledTaskRunControls(live, idle, false).cancelRun.enabled, false);
    assert.equal(getScheduledTaskRunControls(live, { ...idle, task: { ...idle.task, version: 0 } }, false).runNow.enabled, false);
  });
});

describe('scheduled task scoped refresh', () => {
  const task = { id: 'task_001', name: 'fixture', enabled: false, version: 7, action: { kind: 'check_in' }, schedule: {} };
  const status = { capabilities: { pause: true, resume: true }, counts: { enabled: 0, paused: 1, total: 1, running: 0, quarantined: 0, failed: 1 } };
  const state = { version: 21, lastRunStatus: 'skipped', nextRunAt: '2025-01-01T00:00:00Z' };
  const initial = { available: true, error: '', status, items: [{ task, state }] };
  const action = { command: 'scheduledTasks.resume', payload: { taskId: task.id, expectedVersion: 7 } };
  const resumed = { ...task, enabled: true, version: 8 };

  it('shows the acknowledged version immediately, ignores a second click and blocks older list and run snapshots', async () => {
    const calls: string[] = [];
    const published: ScheduledTaskPanelState[] = [];
    let release!: (result: unknown) => void;
    const list = new Promise<unknown>(resolve => { release = resolve; });
    const sync = createScheduleSync(async command => {
      calls.push(command);
      if (command === action.command) return resumed;
      return command === 'scheduledTasks.list' ? list : status;
    }, initial, snapshot => published.push(snapshot));
    const updating = sync(action);
    await sync(action);
    assert.equal(published[0].items[0].task.version, 8);
    assert.equal(published[0].status.counts?.enabled, 1);
    assert.equal(published[0].status.counts?.paused, 0);
    release(initial);
    assert.equal((await updating)?.verified, false);
    assert.equal(published.length, 1);
    assert.equal(isOlderSchedule(published[0], initial), true);
    assert.equal(isOlderSchedule(published[0], { ...initial, items: [{ task: resumed, state: { version: 20 } }] }), true);
    assert.deepEqual(calls, [action.command, 'scheduledTasks.list', 'scheduledTasks.status']);
  });

  it('reads after conflict without replaying and sends the new version on the next explicit click', async () => {
    const versions: unknown[] = [];
    let current = initial.items[0].task;
    const sync = createScheduleSync(async (command, payload) => {
      if (command === 'scheduledTasks.list') return { items: [{ task: current, state }] };
      if (command === 'scheduledTasks.status') return status;
      versions.push(payload?.expectedVersion);
      if (versions.length === 1) {
        current = resumed;
        throw new Error('计划任务 CLI 退出码 1：计划任务版本冲突：期望 7，实际 8');
      }
      return current = { ...task, version: 9 };
    }, initial, snapshot => { current = snapshot.items[0].task as typeof task; });
    const result = await sync(action);
    assert.equal(result?.verified, true);
    assert.equal(result!.notice, '版本冲突（期望 7，实际 8）。已刷新，计划当前已启用，无需再次操作。');
    assert.deepEqual(versions, [7]);
    await sync({ command: 'scheduledTasks.pause', payload: { taskId: current.id, expectedVersion: current.version } });
    assert.deepEqual(versions, [7, 8]);
    assert.equal(current.version, 9);
  });

  it('confirms an already paused task from its refreshed version even without CLI version details', async () => {
    const sync = createScheduleSync(async command => {
      if (command === 'scheduledTasks.list') return { items: [{ task: { ...task, version: 10 }, state }] };
      if (command === 'scheduledTasks.status') return status;
      throw new Error('计划任务版本冲突');
    }, { ...initial, items: [{ task: resumed, state }] }, () => {});
    const result = await sync({ command: 'scheduledTasks.pause', payload: { taskId: task.id, expectedVersion: 8 } });
    assert.equal(result?.notice, '版本冲突（期望 8，实际 10）。已刷新，计划当前已暂停，无需再次操作。');
  });

  it('requires review if a refreshed task differs, disappears or does not prove the requested action', async () => {
    for (const [request, rows] of [
      [action, [{ task: { ...task, version: 8 }, state }]],
      [action, [{ task: { ...resumed, id: 'another' }, state }]],
      [action, []],
      [{ ...action, command: 'scheduledTasks.runNow' }, [{ task: resumed, state }]],
    ] as const) {
      const sync = createScheduleSync(async command => {
        if (command === 'scheduledTasks.list') return { items: rows };
        if (command === 'scheduledTasks.status') return status;
        throw new Error('计划任务 CLI 退出码 1：计划任务版本冲突：期望 7，实际 8');
      }, initial, () => {});
      const result = await sync(request);
      assert.equal(result?.notice, '版本冲突（期望 7，实际 8）。已刷新，请核对当前状态。');
    }
  });

  it('preserves conflict versions, hides CLI errors and keeps edits locked on stale or failed reads', async () => {
    for (const readFails of [true, false]) {
      const sync = createScheduleSync(async command => {
        if (command === 'scheduledTasks.status') return status;
        if (command === 'scheduledTasks.list') {
          if (readFails) throw new Error('计划任务 CLI 退出码 1');
          return { items: [{ task: resumed, state }] };
        }
        throw new Error('计划任务 CLI 退出码 1：计划任务版本冲突：期望 7，实际 9');
      }, initial, () => assert.fail('must not publish the unverified snapshot'));
      const result = await sync(action);
      assert.equal(result?.verified, false);
      assert.equal(result?.notice, '版本冲突（期望 7，实际 9）。状态未核实，请刷新后再操作。');
    }
  });

  it('discards mismatched receipts and rejects ambiguous duplicate rows', async () => {
    const sync = createScheduleSync(async command => command === action.command ? { ...resumed, id: 'wrong_task' }
      : command === 'scheduledTasks.list' ? { items: [...initial.items, { task: resumed, state }] } : status,
    initial, () => assert.fail('must not publish an ambiguous task'));
    const result = await sync(action);
    assert.equal(result?.verified, false);
    assert.match(result!.notice, /未确认.*重复/u);
  });

  it('does not present an overdue slot as future or a skipped check-in as an execution failure', () => {
    assert.equal(nextRunLabel({ task, state }), '已暂停');
    assert.equal(nextRunLabel({ task: resumed, state }, Date.parse('2026-01-01T00:00:00Z')), '待调度');
    assert.equal(executionLabel(state.lastRunStatus), '已跳过');
    assert.equal(executionLabel('error'), '失败');
    assert.equal(describeScheduledTaskAction(task.action), '互动打卡');
    assert.equal(buildScheduledTaskStatus({ ...state, enabled: true, running: false }).label, '上次已跳过');
  });
});
