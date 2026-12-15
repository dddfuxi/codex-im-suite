import type { ScheduledTaskActionHost } from 'claude-to-im/host';
import type { VersionedScheduledTask, ScheduledTaskState, ScheduledTaskRun } from '../scheduled-tasks/types.js';
import type { PanelContext, PanelPage } from './types.js';

const list = { label: '计划任务', command: 'tasks' };
const changed = (): PanelPage => ({ title: '需要刷新计划', text: '权限、计划版本或运行状态已变化，未执行本次操作。', actions: [list] });
const name = (v: string) => /(?:[a-z]:[\\/]|https?:|token|secret|密码|密钥|sk-)/iu.test(v) ? '计划（名称已隐藏）'
  : v.replace(/[\p{C}]/gu, ' ').slice(0, 60);
const when = (v?: string) => v && Number.isFinite(Date.parse(v)) ? new Date(v).toLocaleString('zh-CN', { hour12: false }) : '暂无';
const names = new Map(Object.entries({ pending: '等待', running: '运行中', ok: '成功', error: '失败', skipped: '跳过',
  cancelled: '取消', not_requested: '无需投递', delivered: '已投递', failed: '失败', unknown: '未知' }));
const status = (e?: string, d?: string) => '执行：' + (names.get(e || '') ?? '暂无') + ' · 投递：' + (names.get(d || '') ?? '暂无');
const validId = (v: string) => /^[a-z0-9][a-z0-9_-]{0,127}$/iu.test(v);
const operations = { pause: '暂停', resume: '恢复', runNow: '立即运行', cancelRun: '取消本次运行' };

export async function tasksPage(ctx: PanelContext, command: string, host?: ScheduledTaskActionHost): Promise<PanelPage> {
  if (!host) return { title: '计划服务未加载', text: '请在本机中控查看 Bridge 与计划服务状态。' };
  const actor = { channelType: 'feishu', role: 'owner' as const, userId: ctx.request.actor.userId, messageId: ctx.request.actor.messageId };
  const [, op, taskId, extra] = command.split(' ');
  if (!op || op === 'page') {
    const page = Number(taskId || 1);
    const result = await host.list({ actor });
    if (!result.ok || !Number.isSafeInteger(page) || page < 1 || extra) return changed();
    const all = (result.tasks as VersionedScheduledTask[]).filter(t => validId(t.id));
    const items = all.slice((page - 1) * 6, page * 6);
    const actions = items.map(t => ({ label: (t.enabled ? '启用 · ' : '暂停 · ') + name(t.name).slice(0, 18), command: 'tasks show ' + t.id }));
    if (page > 1) actions.push({ label: '上一页', command: 'tasks page ' + (page - 1) });
    if (page * 6 < all.length) actions.push({ label: '下一页', command: 'tasks page ' + (page + 1) });
    return { title: '计划任务 · ' + all.length, text: items.length ? '选择计划查看时间、执行和投递记录。' : '本页没有可管理的计划。', actions };
  }
  if (!taskId || !validId(taskId) || extra) return changed();
  const input = { actor, taskId };
  async function read() {
    const data = await host!.get(input);
    const task = data.task as VersionedScheduledTask;
    const state = data.state as ScheduledTaskState | undefined;
    if (!data.ok || task?.id !== taskId || !Number.isSafeInteger(task.version) || (state && state.taskId !== taskId)) return;
    return { task, state, run: state?.runningRunId || state?.queuedRunId };
  }
  const result = await read();
  if (!result) return changed();
  const { task, state, run } = result;
  const detail = { label: '刷新详情', command: 'tasks show ' + taskId };
  const target = task.delivery.mode === 'none' ? '静默，不发消息' : task.delivery.chatId === ctx.request.actor.chatId && task.delivery.channelType === 'feishu'
    ? '投递到当前私聊' : '可能向原' + (task.delivery.chatType === 'group' ? '群聊' : '会话') + '发送消息（尾号 ' + task.delivery.chatId.slice(-6) + '）';
  const summary = name(task.name) + ' · ' + (task.enabled ? '已启用' : '已暂停') + '\n' + target;
  if (op === 'show') {
    const actions = [{ label: task.enabled ? '暂停' : '恢复', command: 'tasks ' + (task.enabled ? 'pause ' : 'resume ') + taskId },
      ...(run || task.enabled ? [{ label: run ? '取消本次运行' : '立即运行', command: 'tasks ' + (run ? 'cancelRun ' : 'runNow ') + taskId }] : []),
      { label: '最近记录', command: 'tasks history ' + taskId }, detail, list];
    return { title: '计划详情', text: summary + '\n当前：' + (run ? '执行或排队中' : '空闲') +
      '\n下次：' + (task.enabled ? when(state?.nextRunAt) : '已暂停') + '\n上次：' + when(state?.lastRunAt) +
      '\n' + status(state?.lastExecutionStatus, state?.lastDeliveryStatus), actions };
  }
  if (op === 'history') {
    const res = await host.history({ ...input, limit: 6 });
    const lines = (res.runs as ScheduledTaskRun[]).filter(r => r.taskId === taskId).slice(0, 6)
      .map(r => when(r.scheduledFor) + '\n' + status(r.executionStatus, r.deliveryStatus));
    return { title: '最近运行 · ' + name(task.name), text: res.ok ? lines.join('\n') || '暂无记录。' : '无法读取记录。', actions: [detail, list] };
  }
  if (!Object.hasOwn(operations, op) || (op === 'pause' && !task.enabled) || (op === 'resume' && task.enabled)
    || (op === 'cancelRun' && !run) || (op === 'runNow' && (!task.enabled || run))) return changed();
  const action = op as keyof typeof operations;
  const before = JSON.stringify(result);
  return { title: '确认' + operations[action], text: summary + (action === 'pause' ? '\n暂停后不会取消正在执行的任务。' : ''),
    confirmLabel: operations[action], async commit(live) {
      if (JSON.stringify(await read()) !== before || !live.valid()) return changed();
      const req = { ...input, expectedVersion: task.version };
      const response = action === 'cancelRun' ? await host.cancelRun({ ...req, runId: run! }) : await host[action](req);
      const unknown = { title: '结果未核实', text: '请刷新计划核对状态，未自动重试。', actions: [detail] };
      if (!response.ok || response.taskId !== taskId) return unknown;
      if (action === 'runNow' || action === 'cancelRun') return { title: '请求已受理',
        text: operations[action] + '请求已受理。最终执行和投递结果请查看最近记录。', actions: [detail] };
      const after = await read();
      if (!after || after.task.version !== task.version + 1 || after.task.enabled !== (action === 'resume')) return unknown;
      return { title: '计划已' + operations[action], text: name(task.name) +
        (after.task.enabled ? '\n下次：' + when(after.state?.nextRunAt) : '\n后续调度已暂停。'), actions: [detail, list] };
    } };
}
