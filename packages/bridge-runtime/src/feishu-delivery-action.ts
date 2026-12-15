import type { FeishuDeliveryAction, TurnDeliveryLifecycle } from 'claude-to-im/host';
import { hashWorkflowResult, openWorkflowDeliveryOutbox } from './workflow-delivery-outbox.js';
import { admitWorkflowRetry, workflowDeliveryExpectation } from './workflow-retry-admission.js';
import { readWorkflowStatus, requestWorkflowRetry, type WorkflowRun } from './workflow-status.js';

type Actor = Parameters<NonNullable<TurnDeliveryLifecycle['getFeishuDeliveryAction']>>[0];
type Outbox = ReturnType<typeof openWorkflowDeliveryOutbox>;
type Approval = { stamp: string; expires: number; revalidate(): boolean };
const approvals = new Map<string, Approval>();

/** Persisted retry metadata is never authority. A restart or older runtime discards this privilege. */
function stamp(run: WorkflowRun, outbox: Outbox) {
  const input = run.recovery?.input;
  const plan = outbox.plan;
  const summary = outbox.snapshot();
  if (!input || !input.userId || !input.messageId || !input.turnId || !input.workingDirectory
    || run.channelType !== 'feishu' || input.channelType !== run.channelType || input.chatId !== run.chatId
    || !run.delivery || !outbox.requiresPreparedPlan || outbox.hasUnconfirmedEffects || !plan
    || plan.replyToMessageId !== input.messageId || plan.feishuCardJson || plan.verifiedMediaAction
    || !plan.files.length && !plan.images.length || summary.sentParts >= summary.totalParts
    || run.delivery.resultHash !== summary.resultHash || run.delivery.attempts !== summary.attempts
    || run.delivery.status !== summary.status || run.delivery.kind !== summary.kind
    || run.delivery.sentParts !== summary.sentParts || run.delivery.totalParts !== summary.totalParts) return;
  return hashWorkflowResult(JSON.stringify([run.id, run.sessionId, run.chatId, input.userId, input.messageId, input.turnId,
    input.workingDirectory, summary, plan]));
}

function readBound(runId: string, actor: Actor) {
  const run = readWorkflowStatus().runs.find((item) => item.id === runId);
  const input = run?.recovery?.input;
  if (!run?.delivery || run.status !== 'failed' || !input || !admitWorkflowRetry(run).allowed
    || run.sessionId !== actor.sessionId || run.chatId !== actor.chatId || input.userId !== actor.userId
    || input.messageId !== actor.sourceMessageId || input.turnId !== actor.turnId) return;
  const outbox = openWorkflowDeliveryOutbox({ runId, sessionId: run.sessionId, channelType: 'feishu',
    chatId: actor.chatId, resultHash: run.delivery.resultHash, kind: run.delivery.kind,
    access: { allowedRoots: [] }, onState: () => { throw new Error('mobile_inspection_is_read_only'); } });
  const digest = stamp(run, outbox);
  const intent = workflowDeliveryExpectation(run);
  return digest && intent ? { digest, intent, updatedAt: run.updatedAt } : undefined;
}

export function createFeishuDeliveryAction(runId: string, actor: Actor): FeishuDeliveryAction | undefined {
  const expected = readBound(runId, actor);
  if (!expected) return;
  const needsConfirmation = expected.intent.deliveryStatus === 'unknown' || expected.intent.deliveryStatus === 'sending';
  let used = false;
  return {
    needsConfirmation,
    submit(confirmed, revalidate) {
      if (used || (needsConfirmation && !confirmed) || !revalidate()) return false;
      const current = readBound(runId, actor);
      if (!current || current.digest !== expected.digest || current.updatedAt !== expected.updatedAt) return false;
      used = true;
      const queued = requestWorkflowRetry(runId, 'feishu_card', expected.intent);
      if (queued?.status !== 'retry_pending' || queued.retry?.requestedBy !== 'feishu_card') return false;
      const now = Date.now();
      for (const [id, item] of approvals) if (item.expires <= now) approvals.delete(id);
      approvals.set(runId, { stamp: expected.digest, expires: now + 120_000, revalidate });
      return true;
    },
  };
}

/** Called on the actual reopened outbox, immediately before the existing delivery-only dispatcher. */
export function consumeFeishuDeliveryApproval(run: WorkflowRun, outbox: Outbox): void {
  if (run.retry?.requestedBy !== 'feishu_card') return;
  const item = approvals.get(run.id);
  approvals.delete(run.id);
  if (item && run.status === 'retrying' && run.retry.mode === 'delivery' && item.expires > Date.now()
    && stamp(run, outbox) === item.stamp && item.revalidate()) return;
  throw new Error('手机补交确认已失效或任务、角色、会话已变化，请在中控核对。');
}
