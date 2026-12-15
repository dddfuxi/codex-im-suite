import { projectTaskState, type WorkflowPanelRunContract as Run } from '@codex-im-suite/contracts/workflow';
import type { PanelState } from './main.js';
import { buildScheduledTaskStatus } from './scheduled-task-view-model.js';
import { taskLabels } from './workflow-control-view-model.js';

export function connectionStatus(services: PanelState['services']) {
  const service = services.find(s => s.id === 'bridge');
  const bridge = service?.status === 'ok' ? '在线' : !service || service.status === 'idle' ? '状态未知' : '离线';
  const ws = service?.connection;
  return { bridge, ws: bridge !== '在线' ? '未确认' : ws === 'connected' ? '已连接'
    : ws === 'disconnected' ? '已断开' : ws === 'connecting' ? '连接中' : '未确认' };
}

export function matchingSession(run: Run, sessions: PanelState['history']['sessions']) {
  if (!run.sessionId || !run.chatId || !run.channelType) return;
  const matches = sessions.filter(s => s.sessionId === run.sessionId && s.chatId === run.chatId && s.channelType === run.channelType);
  return matches.length === 1 ? matches[0] : undefined;
}

export function workbenchItems(runs: Run[], sessions: PanelState['history']['sessions'], tasks: PanelState['scheduledTasks']['items'], now = Date.now()) {
  // Unbound internal work and old diagnostic fixtures stay in the professional ledger.
  const items = runs.filter(r => r.channelType && r.sessionId && r.chatId).map(run => {
    const summary = projectTaskState(run);
    // Old terminal failures without an action remain searchable in Recent.
    const attention = summary.needsAttention && (!!summary.action || summary.state === 'waiting' ||
      summary.state === 'partial' || Date.parse(run.updatedAt) >= now - 86_400_000);
    const session = matchingSession(run, sessions);
    const type = session?.chatType.toLowerCase();
    const source = type && ['group','chat','topic_group'].includes(type) ? '群聊' :
      type && ['p2p','private','single'].includes(type) ? '私聊' : run.channelType === 'feishu' ? '飞书' : run.channelType || '本机';
    return { key: 'run:' + run.id, title: run.promptPreview?.trim() || '未命名任务', run, session,
      source, time: run.updatedAt, label: taskLabels[summary.state], kind: summary.state as string,
      active: summary.state === 'active' || summary.state === 'queued', attention, detail: summary.detail };
  });
  const scheduled = tasks.flatMap(({ task, state }) => {
    if (!state?.lastRunAt && !state?.runningRunId) return [];
    const active = !!state.runningRunId;
    const status = buildScheduledTaskStatus({ ...state, enabled: task.enabled, running: active });
    const attention = status.kind === 'attention';
    return [{ key: 'task:' + task.id, title: task.name, source: '计划', time: state.lastRunAt ?? task.updatedAt ?? '',
      run: undefined, session: undefined, label: status.label, active, attention, detail: state.lastError || '',
      kind: active ? 'active' : attention ? 'failed' : status.kind === 'normal' ? 'succeeded' : 'cancelled' }];
  });
  return [...items, ...scheduled].sort((a,b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0));
}

export type InboxItem = ReturnType<typeof workbenchItems>[number];
export function elapsed(run: Run, now: number) {
  const end = run.endedAt ? Date.parse(run.endedAt) : run.status === 'running' ? now : NaN;
  const delta = end - Date.parse(run.startedAt);
  if (!Number.isFinite(delta) || delta < 0) return '未知';
  if (delta < 1000) return delta + ' 毫秒';
  return delta < 60000 ? +(delta / 1000).toFixed(1) + ' 秒' : Math.floor(delta / 60000) + ' 分 ' + Math.floor(delta % 60000 / 1000) + ' 秒';
}
