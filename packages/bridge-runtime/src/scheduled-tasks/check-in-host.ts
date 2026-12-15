import { createHash } from 'node:crypto';
import type { ScheduledTaskActionHost } from 'claude-to-im/host';
import type { ScheduledTaskStore } from './store.js';
import type { ScheduledTaskRun, VersionedScheduledTask } from './types.js';
import { createScheduledTaskCheckInStore } from './check-ins.js';

type CheckInTask = VersionedScheduledTask & { action: Extract<VersionedScheduledTask['action'], { kind: 'check_in' }> };

/** Only the existing v1 group format can be resumed. It never grants a tool or a workspace. */
export function isScheduledGroupCheckIn(task: VersionedScheduledTask | null): task is CheckInTask {
  if (!task || task.action?.kind !== 'check_in' || task.enabled !== true) return false;
  const { action, owner, delivery } = task;
  return owner?.channelType === 'feishu' && !!owner.userId?.trim()
    && delivery?.channelType === 'feishu' && delivery.chatType === 'group' && delivery.mode === 'result'
    && /^oc_[a-zA-Z0-9_-]+$/u.test(delivery.chatId) && !delivery.notifyTargets?.length
    && (action.audience === 'chat_members' || action.audience === 'owner')
    && typeof action.text === 'string' && !!action.text.trim() && action.text.length <= 2000
    && typeof action.buttonText === 'string' && !!action.buttonText.trim() && action.buttonText.length <= 20
    && Number.isSafeInteger(action.windowMs) && action.windowMs >= 60_000 && action.windowMs <= 7 * 86_400_000;
}

function checkInWindow(run: ScheduledTaskRun, task: CheckInTask) {
  const opens = Date.parse(run.startedAt || run.queuedAt);
  return { opens, closes: opens + task.action.windowMs };
}

export function scheduledCheckInCard(task: VersionedScheduledTask, run: ScheduledTaskRun, now = Date.now()) {
  if (!isScheduledGroupCheckIn(task) || run.taskId !== task.id || !run.runId || !run.slotKey || run.checkInVersion !== task.version) return;
  const { opens, closes } = checkInWindow(run, task);
  if (!(opens <= now && now < closes)) return;
  const runHash = createHash('sha256').update(run.runId).digest('hex');
  const zone = task.schedule.kind === 'every' ? 'UTC' : task.schedule.timezone;
  const until = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false }).format(closes);
  return JSON.stringify({
    schema: '2.0', config: { wide_screen_mode: true },
    header: { template: 'green', title: { tag: 'plain_text', content: task.name } },
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: task.action.text } },
      { tag: 'div', text: { tag: 'plain_text', content: `截止 ${until}（${zone}）· 每人每轮记一次` } },
      { tag: 'button', type: 'primary', text: { tag: 'plain_text', content: task.action.buttonText },
        behaviors: [{ type: 'callback', value: { callback_data: `scheduled-check-in:${task.id}:${task.version}:${runHash}` } }] },
    ] },
  });
}

export function createScheduledCheckInHost(root: string, store: ScheduledTaskStore, now = Date.now): NonNullable<ScheduledTaskActionHost['checkIn']> {
  const ledger = createScheduledTaskCheckInStore(root);
  return async (input) => {
    const denied = { status: 'denied' } as const;
    const validate = async () => {
      const task = await store.getTask(input.taskId);
      if (!isScheduledGroupCheckIn(task) || task.id !== input.taskId || task.version !== input.version
        || task.delivery.chatId !== input.chatId || !input.userId?.trim()
        || (task.action.audience === 'owner' && task.owner.userId !== input.userId) || !input.allowed()) return;
      const run = ledger.getDeliveredRun(task.id, input.runHash);
      if (!run || run.messageId !== input.messageId || run.checkInVersion !== task.version) return;
      const { opens, closes } = checkInWindow(run, task);
      if (!Number.isFinite(opens) || opens > now()) return;
      return { run, closes };
    };
    try {
      const before = await validate();
      if (!before) return denied;
      if (now() >= before.closes) return { status: 'expired' };
      if (!await input.verifyGroupMember()) return denied;
      // Recheck after the only network wait. Do not accept a newly paused or rebound task.
      const current = await validate();
      if (!current || current.run.slotKey !== before.run.slotKey || current.closes !== before.closes) return denied;
      const at = now();
      if (at >= current.closes) return { status: 'expired' };
      if (!input.allowed()) return denied;
      const { recorded, state } = ledger.recordCheckIn({ taskId: input.taskId, slotKey: current.run.slotKey,
        runId: current.run.runId, channelType: 'feishu', userId: input.userId, checkedInAt: new Date(at).toISOString() });
      return { status: recorded ? 'recorded' : 'duplicate', count: state.entries.length };
    } catch { return { status: 'unverified' }; }
  };
}
