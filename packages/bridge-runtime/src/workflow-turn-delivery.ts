import { describeProviderTerminalFailure, isProviderTerminalFailure, type StreamChatParams, type TurnDeliveryLifecycle } from 'claude-to-im/host';
import type { RuntimeTurnStorage } from './turn-storage.js';
import { resolveProviderWorkspace } from './provider-workspace.js';
import { isCodexScreenshotOutputPath } from './codex-screenshot-output.js';
import { createFeishuDeliveryAction } from './feishu-delivery-action.js';
import { bindPartialArtifactResult, hashWorkflowResult, openWorkflowDeliveryOutbox } from './workflow-delivery-outbox.js';
import { cancelWorkflowRun, completeWorkflowRun, failWorkflowRun, readWorkflowStatus, recordWorkflowDeliveryState } from './workflow-status.js';

/** This handle belongs to one Runtime-created run and the original admitted turn. */
export function createWorkflowTurnDelivery(runId: string, params: StreamChatParams, storage?: RuntimeTurnStorage,
  options: { retryClaimedBy?: string } = {}): TurnDeliveryLifecycle {
  let outbox: ReturnType<typeof openWorkflowDeliveryOutbox> | undefined;
  let settled = false;
  const current = () => {
    const run = readWorkflowStatus().runs.find((item) => item.id === runId);
    if (!run || run.sessionId !== params.sessionId) throw new Error('workflow_delivery_binding_invalid');
    return run;
  };
  const canPreparePartial = (run: ReturnType<typeof current>) => options.retryClaimedBy
    ? run.status === 'retrying' && run.retry?.status === 'retrying' && run.retry.claimedBy === options.retryClaimedBy
    : run.status === 'running';
  return {
    getFeishuDeliveryAction(actor) {
      if (!settled || !outbox || options.retryClaimedBy || params.abortController?.signal.aborted
        || params.sourceChannelType !== 'feishu' || actor.sessionId !== params.sessionId
        || actor.turnId !== params.turnId || actor.sourceMessageId !== params.sourceMessageId
        || actor.chatId !== params.sourceChatId || actor.userId !== params.sourceUserId) return;
      try { return createFeishuDeliveryAction(runId, { ...actor }); }
      catch { return; } // Never replace the original failure with a broken recovery affordance.
    },
    async preparePartialArtifacts(failure, ids) {
      const recoverableFailure = isProviderTerminalFailure(failure) && failure.kind !== 'runtime_tool_plan'
        && !(failure.kind === 'codex_sdk' && failure.reason === 'startup_failed')
        && !(failure.kind === 'runtime_isolation' && (failure.reason === 'cleanup_unconfirmed' || failure.reason === 'receipt_failed'))
        && (failure.kind === 'codex_sdk' || failure.phase !== 'answering');
      if (!storage || !ids.length || !recoverableFailure || params.executionRequirement?.kind !== 'artifact_required'
        || params.sourceChannelType !== 'feishu' || !params.sourceChatId || !params.sourceMessageId || !params.turnId
        || settled || outbox || params.abortController?.signal.aborted) return 0;
      const run = current();
      if (!canPreparePartial(run) || run.delivery || run.channelType !== params.sourceChannelType || run.chatId !== params.sourceChatId
        || run.recovery?.input?.messageId !== params.sourceMessageId || run.recovery?.input?.turnId !== params.turnId) return 0;
      const scope = { sessionId: params.sessionId, turnId: params.turnId };
      const originalArtifacts = storage.resolveTimeoutArtifacts(scope, ids);
      const reason = `${describeProviderTerminalFailure(failure)}，原任务仍未完成`;
      const text = `补交 ${originalArtifacts.length} 个已登记产物。${reason}；本次仅补交文件。`;
      const result = bindPartialArtifactResult({ text, replyToMessageId: params.sourceMessageId, files: originalArtifacts });
      const resultHash = hashWorkflowResult(result);
      recordWorkflowDeliveryState(runId, { kind: 'partial_artifacts', resultHash, status: 'pending', attempts: 0, sentParts: 0, totalParts: 0 });
      outbox = openWorkflowDeliveryOutbox({
        runId, sessionId: params.sessionId, channelType: run.channelType, chatId: run.chatId, result, resultHash,
        kind: 'partial_artifacts', requiresPreparedPlan: true, access: { allowedRoots: [] },
        managedAccess: { allowedRoots: [storage.getArtifactDirectory(scope)] }, signal: params.abortController?.signal,
        onState: (summary) => { if (current().status !== 'cancelled') recordWorkflowDeliveryState(runId, summary); },
      });
      await outbox.journal.prepare({ text, parseMode: 'plain', replyToMessageId: params.sourceMessageId,
        images: [], files: originalArtifacts.map((artifact) => artifact.filePath) });
      if (params.abortController?.signal.aborted || !canPreparePartial(current())) return 0;
      return originalArtifacts.length;
    },
    begin(result) {
      if (settled || outbox || params.abortController?.signal.aborted) throw new Error('workflow_delivery_not_active');
      const run = current();
      if (run.status === 'cancelled' || run.status === 'failed' || run.status === 'succeeded') throw new Error('workflow_delivery_not_active');
      if (!run.channelType || !run.chatId) throw new Error('workflow_delivery_target_missing');
      const resultHash = hashWorkflowResult(result);
      // The irreversible execution barrier precedes outbox creation and every external delivery effect.
      recordWorkflowDeliveryState(runId, { resultHash, status: 'pending', attempts: 0, sentParts: 0, totalParts: 0 });
      const workspace = resolveProviderWorkspace(params);
      outbox = openWorkflowDeliveryOutbox({
        runId, sessionId: params.sessionId, channelType: run.channelType, chatId: run.chatId, result, resultHash,
        requiresPreparedPlan: true,
        access: { allowedRoots: workspace.allowedRoots, deniedRoots: params.workspacePlan?.deniedRoots?.map((item) => item.path) },
        managedAccess: params.artifactDirectory ? { allowedRoots: [params.artifactDirectory] } : undefined,
        getExpectedManagedHash: (file) => {
          if (!params.artifactDirectory || !isCodexScreenshotOutputPath(params.artifactDirectory, file)) return undefined;
          if (!storage || !params.turnId) throw new Error('artifact_receipt_invalid');
          return storage.getToolResultArtifactHash({ sessionId: params.sessionId, turnId: params.turnId }, file, 'Bash');
        },
        signal: params.abortController?.signal,
        onState: (summary) => {
          // Retain real platform receipts after cancellation without reviving the cancelled workflow.
          if (current().status !== 'cancelled') recordWorkflowDeliveryState(runId, summary);
        },
      });
      outbox.beginAttempt();
      return outbox.journal;
    },
    complete() {
      if (settled) return;
      if (params.abortController?.signal.aborted || current().status === 'cancelled') {
        cancelWorkflowRun(runId, '用户取消本轮请求'); settled = true; return;
      }
      if (!outbox) throw new Error('workflow_delivery_receipt_missing');
      if (outbox.snapshot().kind === 'partial_artifacts') throw new Error('workflow_partial_artifacts_do_not_complete_execution');
      if (outbox.hasUnconfirmedEffects) throw new Error('workflow_delivery_effect_unconfirmed');
      if (outbox.snapshot().status !== 'succeeded') throw new Error('workflow_delivery_receipt_missing');
      completeWorkflowRun(runId); settled = true;
    },
    fail(error) {
      if (settled) return;
      if (params.abortController?.signal.aborted || current().status === 'cancelled') cancelWorkflowRun(runId, '用户取消本轮请求');
      else failWorkflowRun(runId, error);
      settled = true;
    },
    cancel() {
      if (settled) return;
      cancelWorkflowRun(runId, '用户取消本轮请求'); settled = true;
    },
  };
}
