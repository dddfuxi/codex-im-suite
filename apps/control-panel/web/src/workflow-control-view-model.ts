import { confirmAction } from './panel-feedback.js';
import { projectTaskState, type WorkflowPanelRunContract, type WorkflowRetryIntent } from '@codex-im-suite/contracts/workflow';

export const taskLabels = {
  waiting: '等待授权', partial: '部分完成', blocked: '读取受阻', reverified: '已复核输入',
  active: '进行中', queued: '正在恢复', cancelled: '已取消', delivery_unknown: '送达待确认',
  delivery_failed: '待补交', failed: '执行失败', succeeded: '已完成', unverified: '结果待核对',
};

export function retryConfirmation(run: WorkflowPanelRunContract) {
  if (!run.delivery) return '重新执行这项任务？将重新调用执行器，可能产生新的用量。';
  return ['unknown', 'sending'].includes(run.delivery.status)
    ? '上次发送结果未知，补交可能重复发送未确认的内容。确认只补交、不重新执行？' : '';
}

export async function retryFromPanel(run: WorkflowPanelRunContract, send: (command: string, payload: Record<string, unknown>) => Promise<unknown>) {
  if (!canRetryWorkflow(run)) throw new Error('任务状态已改变，请刷新后重试。');
  const prompt = retryConfirmation(run);
  if (prompt && !await confirmAction(prompt)) return;
  return { submitted: send('workflow.retryRun', workflowRetryPayload(run)) };
}

/** A timeline match is useful for display but cannot establish the original chat. */
export function canDraftWorkspaceHandoff(
  conversation: { hasLocalBinding: boolean; chatType: string; channelType: string; chatId: string; sessionId: string },
  run: Pick<WorkflowPanelRunContract, 'chatId' | 'channelType' | 'sessionId' | 'recovery'>,
): boolean {
  const feishu = (channel?: string) => ['feishu', 'lark'].includes(channel?.trim().toLowerCase() ?? '');
  const input = run.recovery?.input;
  return conversation.hasLocalBinding && ['p2p', 'private', 'single'].includes(conversation.chatType.trim().toLowerCase())
    && feishu(conversation.channelType) && feishu(run.channelType)
    && !!conversation.sessionId && conversation.sessionId === run.sessionId
    && !!conversation.chatId && conversation.chatId === run.chatId
    && (!input?.channelType || feishu(input.channelType))
    && (!input?.chatId || input.chatId === conversation.chatId);
}

export function canRetryWorkflow(run: WorkflowPanelRunContract): boolean {
  const action = projectTaskState(run).action;
  return !!action && action !== 'cancel';
}

function isExecutionReplayUnavailable(run: WorkflowPanelRunContract): boolean {
  return !run.delivery && ((run.retry?.status === 'unavailable' && run.retry.lastError !== 'retry_budget_exhausted')
    || run.retry?.mode === 'delivery' || !!run.retry?.deliveryExpectation
    || run.execution?.replaySafety === 'unsafe_unknown' || run.execution?.replaySafety === 'unsafe_side_effects');
}

export function workflowStatusLabel(run: WorkflowPanelRunContract): string {
  const task = projectTaskState(run);
  if (['reverified', 'partial', 'waiting', 'blocked', 'cancelled'].includes(task.state)) return taskLabels[task.state];
  if (run.retry?.status === 'auto_pending') return '自动重试排队';
  if (run.retry?.status === 'manual_pending') return '手动重试排队';
  if (run.retry?.status === 'retrying') return '重试中';
  if (run.status === 'failed' && isExecutionReplayUnavailable(run)) return '不可重跑';
  if (run.retry?.status === 'exhausted' || run.retry?.lastError === 'retry_budget_exhausted') return '重试耗尽';
  if (run.status === 'failed' && canRetryWorkflow(run)) return run.delivery ? '可补投递' : '可重试';
  if (run.recovery?.kind === 'not_recoverable') return '不可恢复';
  if (run.status === 'failed') return '失败';
  return taskLabels[projectTaskState(run).state];
}

export function workflowRetryPayload(run: WorkflowPanelRunContract): { id: string } & WorkflowRetryIntent {
  const delivery = run.delivery;
  return !delivery ? { id: run.id, action: 'retry_execution' } : {
    id: run.id,
    action: delivery.kind === 'partial_artifacts' ? 'deliver_partial' : 'retry_delivery',
    resultHash: delivery.resultHash,
    deliveryStatus: delivery.status,
  };
}

export function workflowRetryLabel(run: WorkflowPanelRunContract): string {
  if (run.delivery?.kind === 'partial_artifacts') {
    if (run.delivery.status === 'succeeded') return '产物已补交';
    if (run.status === 'retry_pending') return '补交已排队';
    if (run.status === 'retrying') return '正在补交';
    return '补交产物';
  }
  return run.delivery ? '重试投递' : '重试执行';
}

export function workflowDeliverySummary(run: WorkflowPanelRunContract): string {
  if (!run.delivery) return '';
  const delivery = run.delivery;
  if (delivery.kind === 'partial_artifacts') {
    if (delivery.status === 'succeeded') return '已补交产物，原任务仍未完成。';
    if (run.status === 'retry_pending') return '补交已排队，只发送已登记产物，原任务不会重跑。';
    if (run.status === 'retrying') return '正在补交已登记产物，原任务仍未完成。';
    if (delivery.totalParts < 2) return '产物未能登记为可补交，原任务不会重跑。';
    if (delivery.status === 'unknown' || delivery.status === 'sending') return '部分发送结果未知，补交可能重复发送未确认的项目；原任务不会重跑。';
    return `可补交 ${delivery.totalParts - 1} 个产物；原任务不会重跑。`;
  }
  if (delivery.status === 'succeeded') return `投递：${delivery.sentParts}/${delivery.totalParts} 项已确认。`;
  return `投递：${delivery.sentParts}/${delivery.totalParts} 项已确认，尝试 ${delivery.attempts} 次。`
    + (delivery.status === 'unknown' || delivery.status === 'sending'
      ? '上次发送结果未知，重试可能重复发送未确认部分；不会重新执行 Agent。'
      : '重试只补投递，不会重新执行 Agent。');
}

export function canCancelActiveReply(run: WorkflowPanelRunContract): boolean {
  return projectTaskState(run).action === 'cancel';
}

export function cancelActiveReplyTitle(run: WorkflowPanelRunContract): string {
  if (run.status === 'cancelled') return '该回复已终止。';
  if (run.status === 'succeeded' || run.status === 'failed') return '该回复已完成，无法终止。';
  if (run.status === 'retry_pending' || run.status === 'retrying') return '该状态不是当前聊天的活动回复，不能从这里终止。';
  return '只终止这个回复，不会停止 Bridge 或影响其他会话。';
}
