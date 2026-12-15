export type WorkflowStage =
  | 'received'
  | 'authorized'
  | 'contextualized'
  | 'routed'
  | 'executing'
  | 'finalizing'
  | 'delivered'
  | 'failed';

export type WorkflowRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'retry_pending' | 'retrying';
export type WorkflowCheckpointKind = 'input' | 'permission' | 'tool' | 'provider' | 'finalizer' | 'delivery' | 'retry';
export const WORKFLOW_PANEL_STATE_PROTOCOL = 'workflow-runtime/v1' as const;
export const WORKFLOW_CONTROL_PROTOCOL = 'cti-workflow-control/v2' as const;

export type WorkflowDeliveryRetryIntent = {
  action: 'retry_delivery' | 'deliver_partial';
  resultHash: string;
  deliveryStatus: WorkflowDeliveryStateContract['status'];
};

export type WorkflowRetryIntent = { action: 'retry_execution' } | WorkflowDeliveryRetryIntent;

export type WorkflowControlRequest = WorkflowRetryIntent & {
  protocol: typeof WORKFLOW_CONTROL_PROTOCOL;
  requestId: string;
  runId: string;
  requestedAt: string;
};

export interface WorkflowControlResponse {
  protocol: typeof WORKFLOW_CONTROL_PROTOCOL;
  requestId: string;
  ok: boolean;
  disposition: 'accepted' | 'rejected' | 'expired' | 'unavailable';
  detail: string;
  run?: WorkflowPanelRunContract | null;
}

export type WorkflowReplaySafety = 'safe_no_tools' | 'safe_read_only' | 'unsafe_side_effects' | 'unsafe_unknown';
export type WorkflowRetryDisposition = 'not_needed' | 'retry_in_turn' | 'artifact_recovery' | 'manual_retry_required' | 'exhausted' | 'not_retryable';
export type WorkflowFailureLedgerKind = 'workflow_failed' | 'retry_failed' | 'restart_interrupted';

/** Fixed Runtime error carried through the existing provider error event. */
export function readCodexTurnTimeoutSeconds(message: string): number | undefined {
  const match = /^(?:Error: )?Codex turn exceeded the ([1-9]\d{0,3})s safety limit\.$/iu.exec(message.trim());
  if (!match) return undefined;
  return Number(match[1]);
}

export interface WorkflowFailureDiagnosticContract {
  source: 'provider' | 'tool';
  category: 'empty' | 'authentication' | 'usage_limit' | 'provider_protocol' | 'invalid_request' | 'cancelled' | 'transient' | 'unknown' | 'dependency_unavailable' | 'runtime_incompatible' | 'runtime_unavailable';
  code: string;
  summary: string;
  autoRetry?: boolean;
}

export interface WorkflowFailureLedgerEntryContract {
  sequence: number;
  fingerprint: string;
  occurredAt: string;
  kind: WorkflowFailureLedgerKind;
  state: 'observed' | 'resolved';
  stage: WorkflowStage;
  workflowStatus: WorkflowRunStatus;
  failureCodes: string[];
  replaySafety?: WorkflowReplaySafety;
  retryDisposition?: WorkflowRetryDisposition;
  repairEvidenceRefs?: string[];
}

export interface WorkflowFailureLedgerContract {
  protocol: 'workflow-failure-ledger/v1';
  updatedAt: string;
  nextSequence: number;
  retainedFromSequence: number;
  entries: WorkflowFailureLedgerEntryContract[];
}

/** Redacted Host evidence carried in workflow.goal.document events. No model text or recovery input. */
export interface DocumentGoalOutcome {
  outcome: 'waiting_authorization' | 'partial' | 'blocked' | 'inputs_reverified';
  read: number;
  total: number;
  blockers: string[];
  notice: 'delivered' | 'unconfirmed' | 'not_applicable';
  resumed: boolean;
}

export interface WorkflowRuntimeEventContract {
  id: string;
  runId: string;
  stage: WorkflowStage;
  type: string;
  message: string;
  at: string;
  data?: Record<string, unknown>;
}

export interface WorkflowExecutionSummaryContract {
  replaySafety?: WorkflowReplaySafety;
  retryDisposition?: WorkflowRetryDisposition;
  verifiedOutputArtifactCount?: number;
  failureDiagnostics?: WorkflowFailureDiagnosticContract[];
  executorId?: string;
  executorName?: string;
  executorKind?: string;
  provider?: string;
  codexProfile?: string;
  modelSource?: string;
  attemptedSources?: string[];
  selectedSource?: 'local_api' | 'external_api' | 'official';
  model?: string;
  requestedModel?: string;
  submittedModel?: string;
  modelMode?: 'source_default' | 'explicit';
  requestedReasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  submittedReasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  executionOverrideReason?: 'restricted_interaction';
  threadMode?: 'fresh' | 'resumed' | 'fresh_profile_changed' | 'fresh_resume_failed';
  parameterEvidence?: 'sdk_thread_options';
  baseUrl?: string;
  requiredEvidenceKind?: 'none' | 'input_evidence_required' | 'local_read_required' | 'tool_required' | 'artifact_required';
  evidenceSatisfied?: boolean;
  noEvidenceRetryAttempted?: boolean;
  requiredToolFamilies?: string[];
  requiredInputEvidenceKinds?: string[];
  requiredInputEvidenceIds?: string[];
  acceptedInputEvidenceKinds?: string[];
  acceptedInputEvidenceIds?: string[];
  inputEvidenceProvider?: string;
  toolUseCount?: number;
  toolResultCount?: number;
  successfulToolResultCount?: number;
  failedToolResultCount?: number;
  failedToolErrors?: string[];
  toolNames?: string[];
  evidenceProtocol?: string;
  requestedTool?: string;
  executedTool?: string;
  jsonToolRetryAttempted?: boolean;
  jsonToolFallbackUsed?: boolean;
  shellExitCode?: number;
  shellDurationMs?: number;
  progressCardCreated?: boolean;
  progressCardFinalized?: boolean;
  progressCardFallbackReason?: string;
  promptProfile?: string;
}

export interface WorkflowTokenUsageContract {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  total_tokens?: number;
}

export interface WorkflowRecoveryInputContract {
  prompt: string;
  /** Runtime marks false when the persisted prompt or system prompt was truncated. */
  inputComplete?: boolean;
  turnId?: string;
  executionRequirement?: {
    kind: 'none' | 'input_evidence_required' | 'local_read_required' | 'tool_required' | 'artifact_required';
    reason: string;
    requiredToolFamilies: string[];
    requiredInputEvidenceKinds?: Array<'image' | 'file' | 'audio' | 'video'>;
    requiredInputEvidenceIds?: string[];
    strictToolEvidence?: boolean;
  };
  workingDirectory?: string;
  model?: string;
  systemPrompt?: string;
  permissionMode?: string;
  channelType?: string;
  chatId?: string;
  userId?: string;
  userDisplayName?: string;
  messageId?: string;
}

export interface WorkflowRecoveryStateContract {
  kind: 'recoverable' | 'not_recoverable';
  reason: string;
  input?: WorkflowRecoveryInputContract;
  runtimeRunId?: string;
  markedAt: string;
}

export interface WorkflowRetryStateContract {
  /** Runtime chooses and rechecks the mode using durable result state. */
  mode?: 'execution' | 'delivery';
  deliveryExpectation?: WorkflowDeliveryRetryIntent;
  status: 'none' | 'auto_pending' | 'manual_pending' | 'retrying' | 'succeeded' | 'failed' | 'exhausted' | 'unavailable';
  attempts: number;
  maxAttempts: number;
  /** A Feishu card delivery also requires a live daemon approval at dispatch. */
  requestedBy?: 'auto' | 'manual' | 'feishu_card';
  requestedAt?: string;
  claimedBy?: string;
  claimedAt?: string;
  lastAttemptAt?: string;
  lastError?: string;
}

export interface WorkflowDeliveryStateContract {
  status: 'pending' | 'sending' | 'succeeded' | 'failed' | 'unknown';
  kind?: 'partial_artifacts';
  resultHash: string;
  attempts: number;
  sentParts: number;
  totalParts: number;
}

export interface WorkflowPanelRunContract {
  id: string;
  sessionId: string;
  channelType?: string;
  chatId?: string;
  promptPreview: string;
  stage: WorkflowStage;
  status: WorkflowRunStatus;
  executorId?: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  error?: string;
  execution?: WorkflowExecutionSummaryContract;
  tokenUsage?: WorkflowTokenUsageContract;
  recovery?: WorkflowRecoveryStateContract;
  retry?: WorkflowRetryStateContract;
  /** Summary only; response bodies, paths and attachment bytes stay in Runtime storage. */
  delivery?: WorkflowDeliveryStateContract;
  events: WorkflowRuntimeEventContract[];
}

export interface WorkflowPanelStateContract {
  protocol: typeof WORKFLOW_PANEL_STATE_PROTOCOL;
  updatedAt: string;
  runs: WorkflowPanelRunContract[];
}

/** Read projection only. Runtime must authorize each command again at dispatch. */
export type TaskViewState = 'waiting' | 'partial' | 'blocked' | 'reverified' | 'active' | 'queued'
  | 'cancelled' | 'delivery_unknown' | 'delivery_failed' | 'failed' | 'succeeded' | 'unverified';
export interface TaskViewSummary {
  state: TaskViewState;
  needsAttention: boolean;
  detail: string;
  action?: 'cancel' | 'retry_execution' | 'retry_delivery' | 'deliver_partial';
}

export function projectTaskState(run: WorkflowPanelRunContract): TaskViewSummary {
  const result = (state: TaskViewState, needsAttention: boolean, detail = '', action?: TaskViewSummary['action']) =>
    ({ state, needsAttention, detail, action });
  if (run.status === 'cancelled') return result('cancelled', false);
  const goal = [...(run.events ?? [])].reverse().find(event => event.type === 'workflow.goal.document' && event.runId === run.id);
  if (goal) {
    switch (goal.data?.outcome) {
      case 'inputs_reverified': return result('reverified', false, goal.message);
      case 'waiting_authorization': return result('waiting', true, goal.message);
      case 'partial': return result('partial', true, goal.message);
      default: return result('blocked', true, goal.message);
    }
  }
  if (run.status === 'retry_pending' || run.status === 'retrying') return result('queued', false);
  if (run.status === 'running') return result('active', false, '', run.delivery ? undefined : 'cancel');
  const d = run.delivery;
  const problem = run.execution?.failureDiagnostics?.at(-1)?.summary || run.error || run.retry?.lastError || '';
  if (d && d.status !== 'succeeded') {
    const partial = d.kind === 'partial_artifacts';
    const unknown = d.status === 'unknown' || d.status === 'sending';
    const action = run.status !== 'failed' || (partial && d.totalParts < 2) ? undefined
      : partial ? 'deliver_partial' : 'retry_delivery';
    return result(unknown ? 'delivery_unknown' : 'delivery_failed', true, problem, action);
  }
  if (run.status === 'failed') {
    const safe = !d && run.recovery?.kind === 'recoverable' && run.recovery.input?.prompt &&
      run.recovery.input.inputComplete !== false && run.retry?.mode !== 'delivery' && !run.retry?.deliveryExpectation &&
      (run.retry?.status !== 'unavailable' || run.retry.lastError === 'retry_budget_exhausted') &&
      !['unsafe_unknown', 'unsafe_side_effects'].includes(run.execution?.replaySafety ?? '');
    return result('failed', true, problem, safe ? 'retry_execution' : undefined);
  }
  if (run.status !== 'succeeded' || run.execution?.evidenceSatisfied === false || d?.kind === 'partial_artifacts')
    return result('unverified', true, problem);
  return result('succeeded', false);
}

export function taskUsage(usage?: WorkflowTokenUsageContract) {
  const count = (n?: number) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  const input = count(usage?.input_tokens), output = count(usage?.output_tokens);
  return { input, output, read: count(usage?.cache_read_input_tokens), write: count(usage?.cache_creation_input_tokens),
    total: count(usage?.total_tokens) ?? (input !== undefined && output !== undefined ? count(input + output) : undefined) };
}

export interface WorkflowCheckpoint {
  id: string;
  kind: WorkflowCheckpointKind;
  stage: WorkflowStage;
  createdAt: string;
  summary: string;
  recoverable: boolean;
  payloadRef?: string;
}

export interface WorkflowTraceEvent {
  id: string;
  stage: WorkflowStage;
  type: string;
  createdAt: string;
  summary: string;
  nodeId?: string;
  checkpointId?: string;
}

export interface WorkflowRunContract {
  schema: 'codex-im-suite/workflow-run/v1';
  id: string;
  nodeId: string;
  status: WorkflowRunStatus;
  stage: WorkflowStage;
  sessionId?: string;
  chatId?: string;
  executorId?: string;
  createdAt: string;
  updatedAt: string;
  checkpoints: WorkflowCheckpoint[];
  events: WorkflowTraceEvent[];
}
