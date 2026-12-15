import type { WorkflowDeliveryRetryIntent, WorkflowPanelRunContract, WorkflowRetryIntent } from '@codex-im-suite/contracts';

const BEFORE_EXECUTION = new Set(['received', 'authorized', 'contextualized', 'routed']);

export function hasWorkflowExecutionStarted(run: WorkflowPanelRunContract): boolean {
  return !BEFORE_EXECUTION.has(run.stage)
    || run.events.some((event) => event.stage === 'executing' || event.type === 'execution.tool.started');
}

/** Shared by request, restart recovery and claim; a panel-written queue is not authorization. */
export function admitWorkflowReplay(run: WorkflowPanelRunContract): { allowed: boolean; reason: string } {
  if (run.delivery !== undefined) return { allowed: false, reason: 'completed_result_requires_delivery' };
  if (run.retry?.mode === 'delivery' || run.retry?.deliveryExpectation !== undefined) {
    return { allowed: false, reason: 'missing_delivery_after_retry_request' };
  }
  const input = run.recovery?.input;
  // Old daemons persisted resolved document text. This legacy marker can
  // only refuse execution; an existing delivery follows its own receipt gate.
  if (input?.systemPrompt?.includes('Feishu cloud document evidence prompt (agent context, not a final reply):')) {
    return { allowed: false, reason: 'cloud_document_requires_reauthorization' };
  }
  if (!input?.prompt?.trim()) return { allowed: false, reason: 'missing_recovery_input' };
  if (run.status === 'succeeded' || run.status === 'cancelled') return { allowed: false, reason: 'terminal_run' };
  if (input.inputComplete === false || (input.inputComplete !== true
    && (input.prompt.length >= 12_000 || (input.systemPrompt?.length || 0) >= 12_000))) {
    return { allowed: false, reason: 'truncated_recovery_input' };
  }
  if (input.executionRequirement?.requiredInputEvidenceIds?.length
    || input.executionRequirement?.requiredInputEvidenceKinds?.length
    || input.executionRequirement?.kind === 'input_evidence_required') {
    return { allowed: false, reason: 'input_attachments_require_recovery' };
  }
  const safety = run.execution?.replaySafety;
  if (safety === 'unsafe_side_effects' || safety === 'unsafe_unknown') {
    return { allowed: false, reason: safety };
  }
  if (run.recovery?.kind === 'not_recoverable' && run.recovery.runtimeRunId) {
    const beforeDispatch = run.events.some((event) => event.type === 'workflow.interrupted.not_recoverable'
      && event.data?.runtimeRunId === run.recovery?.runtimeRunId && event.data?.executionStarted === false);
    // Older records did not persist whether the interruption was before dispatch.
    // A stale safe summary does not close the gap left by an interrupted run.
    if (!beforeDispatch) return { allowed: false, reason: 'interrupted_execution_unconfirmed' };
  }
  if (safety === 'safe_no_tools' || safety === 'safe_read_only' || !hasWorkflowExecutionStarted(run)) {
    return { allowed: true, reason: safety || 'execution_not_started' };
  }
  return { allowed: false, reason: 'missing_execution_evidence' };
}

export function workflowDeliveryExpectation(run: WorkflowPanelRunContract): WorkflowDeliveryRetryIntent | undefined {
  const delivery = run.delivery;
  return delivery && {
    action: delivery.kind === 'partial_artifacts' ? 'deliver_partial' : 'retry_delivery',
    resultHash: delivery.resultHash,
    deliveryStatus: delivery.status,
  };
}

export function matchesWorkflowRetryIntent(run: WorkflowPanelRunContract, intent: WorkflowRetryIntent): boolean {
  if (intent.action === 'retry_execution') return run.delivery === undefined;
  const expected = workflowDeliveryExpectation(run);
  return !!expected && expected.action === intent.action && expected.resultHash === intent.resultHash
    && expected.deliveryStatus === intent.deliveryStatus;
}

export function matchesQueuedWorkflowRetry(run: WorkflowPanelRunContract): boolean {
  if (!run.delivery) return run.retry?.requestedBy !== 'feishu_card'
    && run.retry?.mode !== 'delivery' && run.retry?.deliveryExpectation === undefined;
  const intent = run.retry?.deliveryExpectation;
  return run.retry?.mode === 'delivery' && (run.retry.requestedBy === 'manual' || run.retry.requestedBy === 'feishu_card')
    && !!intent && (intent.action === 'retry_delivery' || intent.action === 'deliver_partial')
    && matchesWorkflowRetryIntent(run, intent);
}

/** Delivery is a distinct recovery path; a stored result is never execution authorization. */
export function admitWorkflowRetry(run: WorkflowPanelRunContract): { allowed: boolean; reason: string } {
  if (run.delivery === undefined) return admitWorkflowReplay(run);
  if (run.status === 'cancelled' || run.status === 'succeeded') {
    return { allowed: false, reason: 'terminal_run' };
  }
  if (!/^[a-f0-9]{64}$/u.test(run.delivery.resultHash || '')) return { allowed: false, reason: 'invalid_delivery_result' };
  if (run.delivery.kind === 'partial_artifacts') {
    if (run.delivery.status === 'succeeded') return { allowed: false, reason: 'partial_delivery_already_confirmed' };
    if (run.delivery.totalParts < 2) return { allowed: false, reason: 'partial_delivery_plan_missing' };
  }
  return { allowed: true, reason: 'delivery_only' };
}
