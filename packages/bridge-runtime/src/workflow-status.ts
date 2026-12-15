import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { StreamChatParams } from 'claude-to-im/host';

import type {
  DocumentGoalOutcome,
  WorkflowExecutionSummaryContract,
  WorkflowDeliveryStateContract,
  WorkflowPanelRunContract,
  WorkflowPanelStateContract,
  WorkflowRecoveryInputContract,
  WorkflowRecoveryStateContract,
  WorkflowRetryIntent,
  WorkflowRetryStateContract,
  WorkflowRuntimeEventContract,
  WorkflowStage,
  WorkflowTokenUsageContract,
} from '@codex-im-suite/contracts';

import { CTI_HOME } from './config.js';
import { admitWorkflowReplay, admitWorkflowRetry, hasWorkflowExecutionStarted, matchesQueuedWorkflowRetry, matchesWorkflowRetryIntent, workflowDeliveryExpectation } from './workflow-retry-admission.js';
import { diagnoseWorkflowFailures } from './workflow-failure-diagnostics.js';

export type WorkflowEvent = WorkflowRuntimeEventContract;
export type WorkflowExecutionSummary = WorkflowExecutionSummaryContract;
export type WorkflowTokenUsage = WorkflowTokenUsageContract;
export type WorkflowRun = WorkflowPanelRunContract;
export type WorkflowRecoveryInput = WorkflowRecoveryInputContract;
export type WorkflowRecoveryState = WorkflowRecoveryStateContract;
export type WorkflowRetryState = WorkflowRetryStateContract;
export type WorkflowStatusFile = WorkflowPanelStateContract;
export type { WorkflowStage } from '@codex-im-suite/contracts';

const MAX_RUNS = 80;
const MAX_EVENTS_PER_RUN = 80;
const DEFAULT_MAX_AUTO_ATTEMPTS = 1;
const MAX_RECOVERY_PROMPT_CHARS = 12_000;
const FILE_WRITE_RETRY_DELAYS_MS = [20, 50, 100, 200, 400];

function getStatusPathInternal(): string {
  const ctiHome = process.env.CTI_HOME?.trim() || CTI_HOME;
  return path.join(ctiHome, 'runtime', 'workflow-runs.json');
}

function nowIso(): string {
  return new Date().toISOString();
}

function preview(text: string, limit = 180): string {
  const normalized = (text || '').replace(/\s+/g, ' ').trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}...` : normalized;
}

function truncateRecoveryText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text.length > MAX_RECOVERY_PROMPT_CHARS
    ? `${text.slice(0, MAX_RECOVERY_PROMPT_CHARS - 3)}...`
    : text;
}

function getAutoRetryMaxAgeMs(): number {
  const fallback = 6 * 60 * 60 * 1000;
  return Math.max(1, Number.parseInt(process.env.CTI_WORKFLOW_AUTO_RETRY_MAX_AGE_MS || `${fallback}`, 10) || fallback);
}

function isAutoRetryStillFresh(run: WorkflowRun): boolean {
  const retry = run.retry;
  if (retry?.status !== 'auto_pending') return true;
  const requestedAt = retry.requestedAt || run.updatedAt || run.endedAt || run.startedAt;
  const requestedAtMs = Date.parse(requestedAt || '');
  if (!Number.isFinite(requestedAtMs) || requestedAtMs > Date.now() + 1_000) return false;
  return (Date.now() - requestedAtMs) <= getAutoRetryMaxAgeMs();
}

function makeRetryState(
  status: WorkflowRetryState['status'],
  attempts: number,
  maxAttempts: number,
  requestedBy?: WorkflowRetryState['requestedBy'],
  reason?: string,
): WorkflowRetryState {
  const timestamp = nowIso();
  return {
    status,
    attempts,
    maxAttempts,
    requestedBy,
    requestedAt: status === 'auto_pending' || status === 'manual_pending' ? timestamp : undefined,
    lastError: reason,
  };
}

function readStringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function readNumberField(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function readSourceList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources = value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item): item is 'local_api' | 'external_api' | 'official' => item === 'local_api' || item === 'external_api' || item === 'official');
  return sources.length > 0 ? Array.from(new Set(sources)) : undefined;
}

function readSelectedSource(value: unknown): 'local_api' | 'external_api' | 'official' | undefined {
  return value === 'local_api' || value === 'external_api' || value === 'official' ? value : undefined;
}

function readModelMode(value: unknown): WorkflowExecutionSummary['modelMode'] | undefined {
  return value === 'source_default' || value === 'explicit' ? value : undefined;
}

function readReasoningEffort(value: unknown): WorkflowExecutionSummary['requestedReasoningEffort'] | undefined {
  return value === 'minimal' || value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh'
    ? value
    : undefined;
}

function readExecutionOverrideReason(value: unknown): WorkflowExecutionSummary['executionOverrideReason'] | undefined {
  return value === 'restricted_interaction' ? value : undefined;
}

function readThreadMode(value: unknown): WorkflowExecutionSummary['threadMode'] | undefined {
  return value === 'fresh' || value === 'resumed' || value === 'fresh_profile_changed' || value === 'fresh_resume_failed'
    ? value
    : undefined;
}

function readParameterEvidence(value: unknown): WorkflowExecutionSummary['parameterEvidence'] | undefined {
  return value === 'sdk_thread_options' ? value : undefined;
}

function readEvidenceKind(value: unknown): WorkflowExecutionSummary['requiredEvidenceKind'] | undefined {
  return value === 'none' || value === 'input_evidence_required' || value === 'local_read_required' || value === 'tool_required' || value === 'artifact_required'
    ? value
    : undefined;
}

function readBooleanField(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => typeof item === 'string' ? item.trim() : '').filter(Boolean);
  return items.length > 0 ? Array.from(new Set(items)) : undefined;
}

function getFsErrorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code || '')
    : '';
}

function isRetryableWindowsFileLock(error: unknown): boolean {
  const code = getFsErrorCode(error);
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

function sleepSync(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

function retryLockedFileOperation<T>(operation: () => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt <= FILE_WRITE_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (!isRetryableWindowsFileLock(error) || attempt >= FILE_WRITE_RETRY_DELAYS_MS.length) {
        throw error;
      }
      lastError = error;
      sleepSync(FILE_WRITE_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

function normalizeExecutionSummary(data?: Record<string, unknown>): WorkflowExecutionSummary | undefined {
  if (!data) return undefined;
  const source = data.execution && typeof data.execution === 'object'
    ? data.execution as Record<string, unknown>
    : data;
  const execution: WorkflowExecutionSummary = {
    replaySafety: ['safe_no_tools', 'safe_read_only', 'unsafe_side_effects', 'unsafe_unknown'].includes(String(source.replaySafety))
      ? source.replaySafety as WorkflowExecutionSummary['replaySafety'] : undefined,
    retryDisposition: ['not_needed', 'retry_in_turn', 'artifact_recovery', 'manual_retry_required', 'exhausted', 'not_retryable'].includes(String(source.retryDisposition))
      ? source.retryDisposition as WorkflowExecutionSummary['retryDisposition'] : undefined,
    executorId: readStringField(source.executorId),
    executorName: readStringField(source.executorName),
    executorKind: readStringField(source.executorKind),
    provider: readStringField(source.provider),
    codexProfile: readStringField(source.codexProfile),
    modelSource: readStringField(source.modelSource),
    attemptedSources: readSourceList(source.attemptedSources),
    selectedSource: readSelectedSource(source.selectedSource),
    model: readStringField(source.model),
    requestedModel: readStringField(source.requestedModel),
    submittedModel: readStringField(source.submittedModel),
    modelMode: readModelMode(source.modelMode),
    requestedReasoningEffort: readReasoningEffort(source.requestedReasoningEffort),
    submittedReasoningEffort: readReasoningEffort(source.submittedReasoningEffort),
    executionOverrideReason: readExecutionOverrideReason(source.executionOverrideReason),
    threadMode: readThreadMode(source.threadMode),
    parameterEvidence: readParameterEvidence(source.parameterEvidence),
    baseUrl: readStringField(source.baseUrl),
    requiredEvidenceKind: readEvidenceKind(source.requiredEvidenceKind),
    evidenceSatisfied: readBooleanField(source.evidenceSatisfied),
    noEvidenceRetryAttempted: readBooleanField(source.noEvidenceRetryAttempted),
    requiredToolFamilies: readStringList(source.requiredToolFamilies),
    requiredInputEvidenceKinds: readStringList(source.requiredInputEvidenceKinds),
    requiredInputEvidenceIds: readStringList(source.requiredInputEvidenceIds),
    acceptedInputEvidenceKinds: readStringList(source.acceptedInputEvidenceKinds),
    acceptedInputEvidenceIds: readStringList(source.acceptedInputEvidenceIds),
    inputEvidenceProvider: readStringField(source.inputEvidenceProvider),
    toolUseCount: readNumberField(source.toolUseCount),
    toolResultCount: readNumberField(source.toolResultCount),
    successfulToolResultCount: readNumberField(source.successfulToolResultCount),
    failedToolResultCount: readNumberField(source.failedToolResultCount),
    failedToolErrors: readStringList(source.failedToolErrors),
    toolNames: readStringList(source.toolNames),
    evidenceProtocol: readStringField(source.evidenceProtocol),
    requestedTool: readStringField(source.requestedTool),
    executedTool: readStringField(source.executedTool),
    jsonToolRetryAttempted: readBooleanField(source.jsonToolRetryAttempted),
    jsonToolFallbackUsed: readBooleanField(source.jsonToolFallbackUsed),
    shellExitCode: readNumberField(source.shellExitCode),
    shellDurationMs: readNumberField(source.shellDurationMs),
    progressCardCreated: readBooleanField(source.progressCardCreated),
    progressCardFinalized: readBooleanField(source.progressCardFinalized),
    progressCardFallbackReason: readStringField(source.progressCardFallbackReason),
    promptProfile: readStringField(source.promptProfile),
  };
  const defined = Object.fromEntries(Object.entries(execution).filter(([, value]) => value !== undefined));
  return Object.keys(defined).length > 0 ? defined : undefined;
}

function normalizeTokenUsage(data?: Record<string, unknown>): WorkflowTokenUsage | undefined {
  if (!data) return undefined;
  const source = data.tokenUsage && typeof data.tokenUsage === 'object'
    ? data.tokenUsage as Record<string, unknown>
    : data.usage && typeof data.usage === 'object'
      ? data.usage as Record<string, unknown>
      : data;
  const inputTokens = readNumberField(source.input_tokens);
  const outputTokens = readNumberField(source.output_tokens);
  const cacheReadInputTokens = readNumberField(source.cache_read_input_tokens);
  const cacheCreationInputTokens = readNumberField(source.cache_creation_input_tokens);
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cacheReadInputTokens === undefined
    && cacheCreationInputTokens === undefined
  ) {
    return undefined;
  }
  const tokenUsage: WorkflowTokenUsage = {};
  if (inputTokens !== undefined) tokenUsage.input_tokens = inputTokens;
  if (outputTokens !== undefined) tokenUsage.output_tokens = outputTokens;
  if (cacheReadInputTokens !== undefined) tokenUsage.cache_read_input_tokens = cacheReadInputTokens;
  if (cacheCreationInputTokens !== undefined) tokenUsage.cache_creation_input_tokens = cacheCreationInputTokens;
  if (inputTokens !== undefined || outputTokens !== undefined) {
    tokenUsage.total_tokens = (inputTokens || 0) + (outputTokens || 0);
  }
  return tokenUsage;
}

function mergeWorkflowTelemetry(run: WorkflowRun, data?: Record<string, unknown>): WorkflowRun {
  const execution = normalizeExecutionSummary(data);
  const tokenUsage = normalizeTokenUsage(data);
  if (!execution && !tokenUsage) return run;
  return {
    ...run,
    ...(execution ? { execution: { ...(run.execution || {}), ...execution } } : {}),
    ...(tokenUsage ? { tokenUsage: { ...(run.tokenUsage || {}), ...tokenUsage } } : {}),
  };
}

export function getWorkflowStatusPath(): string {
  return getStatusPathInternal();
}

function validDeliverySummary(value: WorkflowDeliveryStateContract): boolean {
  return !!value && /^[a-f0-9]{64}$/u.test(value.resultHash) && Number.isSafeInteger(value.attempts)
    && (value.kind === undefined || value.kind === 'partial_artifacts')
    && value.attempts >= 0 && Number.isSafeInteger(value.sentParts) && value.sentParts >= 0
    && Number.isSafeInteger(value.totalParts) && value.totalParts >= value.sentParts
    && (value.status !== 'succeeded' || (value.totalParts > 0 && value.sentParts === value.totalParts))
    && ['pending', 'sending', 'succeeded', 'failed', 'unknown'].includes(value.status);
}

export function readWorkflowStatus(): WorkflowStatusFile {
  const statusPath = getStatusPathInternal();
  try {
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf-8')) as Partial<WorkflowStatusFile>;
    if (parsed.protocol !== 'workflow-runtime/v1' || !Array.isArray(parsed.runs)
      || parsed.runs.some((run) => !run || typeof run.id !== 'string' || !Array.isArray(run.events)
        || (run.delivery !== undefined && !validDeliverySummary(run.delivery)))) {
      throw new Error('invalid_workflow_state');
    }
    return {
      protocol: 'workflow-runtime/v1',
      updatedAt: parsed.updatedAt || nowIso(),
      runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    };
  } catch (error) {
    // Missing is empty; unreadable/corrupt is never a new writable empty ledger.
    if (getFsErrorCode(error) === 'ENOENT') return { protocol: 'workflow-runtime/v1', updatedAt: nowIso(), runs: [] };
    throw new Error('workflow_state_unreadable', { cause: error });
  }
}

function writeWorkflowStatus(next: WorkflowStatusFile): WorkflowStatusFile {
  const statusPath = getStatusPathInternal();
  fs.mkdirSync(path.dirname(statusPath), { recursive: true });
  const tmp = `${statusPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const serialized = JSON.stringify({ ...next, updatedAt: nowIso() }, null, 2);
  retryLockedFileOperation(() => fs.writeFileSync(tmp, serialized, 'utf-8'));
  try {
    retryLockedFileOperation(() => fs.renameSync(tmp, statusPath));
  } finally {
    try {
      retryLockedFileOperation(() => fs.unlinkSync(tmp));
    } catch {
      // ignore cleanup failure
    }
  }
  return next;
}

function event(runId: string, stage: WorkflowStage, type: string, message: string, data?: Record<string, unknown>): WorkflowEvent {
  return {
    id: crypto.randomUUID(),
    runId,
    stage,
    type,
    message,
    at: nowIso(),
    data,
  };
}

/** Cloud reads run before provider dispatch. Record the incomplete attempt without making a replayable turn. */
export function recordDocumentGoal(input: Parameters<NonNullable<import('claude-to-im/host').FeishuCloudDocumentHost['recordGoal']>>[0]): void {
  const ref = crypto.createHash('sha256').update(JSON.stringify([input.sessionId, input.chatId, input.messageId])).digest('hex');
  const current = readWorkflowStatus();
  const previous = current.runs.find(run => run.events.some(e => e.type === 'workflow.goal.document' && e.data?.ref === ref));
  const read = input.steps.filter(step => step.status === 'read').length;
  const data: DocumentGoalOutcome = {
    outcome: input.notice === 'not_applicable' ? 'inputs_reverified' : input.waiting ? 'waiting_authorization' : read ? 'partial' : 'blocked',
    read, total: input.steps.length, resumed: input.resumed, notice: input.notice,
    blockers: [...new Set(input.steps.flatMap(step => step.status === 'blocked' ? [step.reason] : []))],
  };
  const labels = { inputs_reverified: '授权后已重新核对输入，后续执行另记', waiting_authorization: '等待本人授权，可用 /authstatus 查询',
    partial: '部分完成，尚有资源不可读', blocked: '读取受阻' };
  const message = [labels[data.outcome], '已读 ' + data.read + '/' + data.total, ...data.blockers,
    data.notice === 'unconfirmed' ? '提示送达未确认' : data.notice === 'delivered' ? '已送达提示' : ''].filter(Boolean).join(' · ');
  if (previous) {
    appendWorkflowEvent(previous.id, previous.stage, 'workflow.goal.document', message, { ref, ...data });
    return;
  }
  if (data.outcome === 'inputs_reverified') return;
  const id = crypto.randomUUID(), at = new Date().toISOString();
  const run: WorkflowRun = {
    id, sessionId: input.sessionId, channelType: 'feishu', chatId: input.chatId,
    stage: 'failed', status: 'failed', promptPreview: '飞书云文档读取', error: message,
    startedAt: at, updatedAt: at, endedAt: at,
    recovery: { kind: 'not_recoverable', reason: 'authorization_only', markedAt: at },
    events: [event(id, 'failed', 'workflow.goal.document', message, { ref, ...data })],
  };
  writeWorkflowStatus({ ...current, updatedAt: at, runs: [...current.runs, run].slice(-MAX_RUNS) });
}

export function startWorkflowRun(data: {
  sessionId: string;
  prompt: string;
  channelType?: string;
  chatId?: string;
  cloudDelivery?: Pick<StreamChatParams, 'workingDirectory' | 'sourceUserId' | 'sourceMessageId' | 'turnId' | 'executionRequirement'>;
  adviceDelivery?: Pick<StreamChatParams, 'workingDirectory' | 'sourceUserId' | 'sourceMessageId' | 'turnId' | 'executionRequirement'>;
}): WorkflowRun {
  const timestamp = nowIso();
  const run: WorkflowRun = {
    id: crypto.randomUUID(),
    sessionId: data.sessionId,
    channelType: data.channelType,
    chatId: data.chatId,
    promptPreview: data.cloudDelivery ? '飞书云文档任务' : preview(data.prompt),
    stage: 'received',
    status: 'running',
    startedAt: timestamp,
    updatedAt: timestamp,
    events: [],
  };
  // Preserve only the binding required to deliver a prepared result. Cloud
  // evidence expires with the turn and must never become a replay capability.
  const delivery = data.cloudDelivery ?? data.adviceDelivery;
  if (delivery) {
    run.recovery = {
      kind: 'not_recoverable', markedAt: timestamp,
      reason: data.cloudDelivery ? '云文档需重新核验权限，请从原会话重新发起。' : '纯文字咨询不能作为工具任务重跑，请从原会话重新提问。',
      input: {
        prompt: '', inputComplete: false, workingDirectory: delivery.workingDirectory,
        channelType: data.channelType, chatId: data.chatId, userId: delivery.sourceUserId,
        messageId: delivery.sourceMessageId, turnId: delivery.turnId,
        executionRequirement: delivery.executionRequirement && {
          kind: delivery.executionRequirement.kind, reason: '仅用于补交时复验工作区', requiredToolFamilies: [],
        },
      },
    };
  }
  run.events.push(event(run.id, 'received', 'workflow.received', '请求进入 workflow'));
  const current = readWorkflowStatus();
  writeWorkflowStatus({
    protocol: 'workflow-runtime/v1',
    updatedAt: timestamp,
    runs: [...current.runs, run].slice(-MAX_RUNS),
  });
  return run;
}

/** Both outer observation and a standalone Hub use the same private-input boundary. */
export function startProviderWorkflowRun(params: StreamChatParams, binding?: { channelType: string; chatId: string }): WorkflowRun {
  const run = startWorkflowRun({
    sessionId: params.sessionId, channelType: binding?.channelType, chatId: binding?.chatId,
    prompt: params.cloudDocumentEvidence ? '' : params.prompt,
    cloudDelivery: params.cloudDocumentEvidence ? params : undefined,
    adviceDelivery: params.standaloneAdvice || params.groupTextOnly ? params : undefined,
  });
  if (!params.cloudDocumentEvidence && !params.standaloneAdvice && !params.groupTextOnly) {
    recordWorkflowRecoveryInfo(run.id, {
      prompt: params.prompt, turnId: params.turnId, executionRequirement: params.executionRequirement,
      workingDirectory: params.workingDirectory, model: params.model, systemPrompt: params.systemPrompt,
      permissionMode: params.permissionMode, channelType: binding?.channelType, chatId: binding?.chatId,
      userId: params.sourceUserId, userDisplayName: params.sourceUserDisplayName, messageId: params.sourceMessageId,
    });
  }
  return run;
}

export function recordWorkflowRecoveryInfo(
  runId: string,
  input: WorkflowRecoveryInput & { maxAutoAttempts?: number },
): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  const timestamp = nowIso();
  const run = {
    ...current.runs[index],
    channelType: input.channelType || current.runs[index].channelType,
    chatId: input.chatId || current.runs[index].chatId,
    updatedAt: timestamp,
    recovery: {
      kind: 'recoverable' as const,
      reason: '运行时已持久化最小重试输入',
      input: {
        prompt: truncateRecoveryText(input.prompt) || '',
        inputComplete: input.inputComplete !== false
          && input.prompt.length <= MAX_RECOVERY_PROMPT_CHARS
          && (input.systemPrompt?.length || 0) <= MAX_RECOVERY_PROMPT_CHARS,
        workingDirectory: input.workingDirectory,
        model: input.model,
        systemPrompt: truncateRecoveryText(input.systemPrompt),
        permissionMode: input.permissionMode,
        channelType: input.channelType || current.runs[index].channelType,
        chatId: input.chatId || current.runs[index].chatId,
        userId: input.userId,
        userDisplayName: input.userDisplayName,
        messageId: input.messageId,
        turnId: input.turnId,
        executionRequirement: input.executionRequirement,
      },
      markedAt: timestamp,
    },
    retry: {
      status: 'none' as const,
      attempts: current.runs[index].retry?.attempts || 0,
      maxAttempts: Math.max(0, input.maxAutoAttempts ?? current.runs[index].retry?.maxAttempts ?? DEFAULT_MAX_AUTO_ATTEMPTS),
    },
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function markInterruptedWorkflowRuns(runtimeRunId: string): WorkflowRun[] {
  const current = readWorkflowStatus();
  const timestamp = nowIso();
  let changed = false;
  const marked: WorkflowRun[] = [];
  const runs = current.runs.map((run) => {
    if (run.status !== 'running' && run.status !== 'retrying') return run;
    changed = true;
    const input = run.recovery?.input;
    const retryAttempts = run.retry?.attempts || 0;
    const maxAttempts = run.retry?.maxAttempts ?? DEFAULT_MAX_AUTO_ATTEMPTS;
    const partialDelivery = run.delivery?.kind === 'partial_artifacts';
    const executionStarted = hasWorkflowExecutionStarted(run);
    // A crash after dispatch leaves an observation gap even when the last
    // checkpoint was read-only. Never infer no effects from missing events.
    const replayableBeforeDispatch = !executionStarted && admitWorkflowReplay(run).allowed;
    const recoverable = replayableBeforeDispatch && retryAttempts < maxAttempts;
    const unconfirmedExecution = executionStarted && run.delivery === undefined;
    const execution = unconfirmedExecution && run.execution?.replaySafety !== 'unsafe_side_effects'
      ? { ...run.execution, replaySafety: 'unsafe_unknown' as const }
      : replayableBeforeDispatch
        ? { ...run.execution, replaySafety: 'safe_no_tools' as const }
        : run.execution;
    const next: WorkflowRun = {
      ...run,
      stage: 'failed',
      status: recoverable ? 'retry_pending' : 'failed',
      execution,
      error: partialDelivery && run.error ? run.error : recoverable
        ? 'bridge 重启时发现上一轮仍在处理中，已排队自动重试。'
        : 'bridge 重启中断了任务，未自动重放；请检查执行记录和恢复条件。',
      updatedAt: timestamp,
      endedAt: timestamp,
      recovery: {
        kind: recoverable ? 'recoverable' : 'not_recoverable',
        reason: recoverable ? '执行尚未开始，可用完整持久化输入重试' : '执行可能已发生或恢复输入不完整，禁止自动重放',
        input,
        runtimeRunId,
        markedAt: timestamp,
      },
      retry: partialDelivery || run.retry?.mode === 'delivery' || run.retry?.deliveryExpectation !== undefined
        ? {
            ...makeRetryState(run.delivery?.status === 'succeeded' ? 'succeeded' : 'unavailable', retryAttempts, maxAttempts,
              undefined, run.delivery?.status === 'succeeded' ? undefined : '投递中断，需刷新后显式重试'),
            mode: 'delivery',
            deliveryExpectation: run.retry?.deliveryExpectation,
          }
        : recoverable
        ? makeRetryState('auto_pending', retryAttempts, maxAttempts, 'auto', 'bridge 重启自动重试')
        : makeRetryState('unavailable', retryAttempts, maxAttempts, undefined,
            unconfirmedExecution ? '重启中断执行，结果待核对' : '不满足自动恢复条件'),
      events: [
        ...run.events,
        event(run.id, 'failed', recoverable ? 'workflow.interrupted.recoverable' : 'workflow.interrupted.not_recoverable', recoverable ? 'bridge 重启，自动重试已排队' : 'bridge 重启，但该 run 不可恢复', {
          runtimeRunId,
          retryable: recoverable,
          executionStarted,
        }),
      ].slice(-MAX_EVENTS_PER_RUN),
    };
    marked.push(next);
    return next;
  });
  if (changed) {
    writeWorkflowStatus({ ...current, runs });
  }
  return marked;
}

export function appendWorkflowEvent(
  runId: string,
  stage: WorkflowStage,
  type: string,
  message: string,
  data?: Record<string, unknown>,
): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  if (current.runs[index].status === 'cancelled') return current.runs[index];
  const nextEvent = event(runId, stage, type, message, data);
  const run = mergeWorkflowTelemetry({
    ...current.runs[index],
    stage,
    updatedAt: nowIso(),
    events: [...current.runs[index].events, nextEvent].slice(-MAX_EVENTS_PER_RUN),
  }, data);
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function setWorkflowExecutor(runId: string, executorId: string, reason: string): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  const run = {
    ...current.runs[index],
    executorId,
    stage: 'routed' as WorkflowStage,
    updatedAt: nowIso(),
    events: [
      ...current.runs[index].events,
      event(runId, 'routed', 'executor.selected', reason, { executorId }),
    ].slice(-MAX_EVENTS_PER_RUN),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function completeWorkflowRun(runId: string, message = 'workflow completed'): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  if (current.runs[index].status === 'cancelled') return current.runs[index];
  if (current.runs[index].delivery?.kind === 'partial_artifacts') throw new Error('workflow_partial_artifacts_do_not_complete_execution');
  if (current.runs[index].delivery && current.runs[index].delivery?.status !== 'succeeded') {
    throw new Error('workflow_delivery_not_confirmed');
  }
  const timestamp = nowIso();
  const run = {
    ...current.runs[index],
    stage: 'delivered' as WorkflowStage,
    status: 'succeeded' as const,
    updatedAt: timestamp,
    endedAt: timestamp,
    events: [...current.runs[index].events, event(runId, 'delivered', 'workflow.completed', message)].slice(MAX_EVENTS_PER_RUN * -1),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function cancelWorkflowRun(runId: string, message = 'workflow cancelled'): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  const existing = current.runs[index];
  if (existing.status === 'cancelled' || existing.status === 'succeeded' || existing.status === 'failed') return existing;
  const timestamp = nowIso();
  const run: WorkflowRun = {
    ...existing,
    status: 'cancelled',
    updatedAt: timestamp,
    endedAt: timestamp,
    retry: existing.retry ? { ...existing.retry, status: 'unavailable' } : undefined,
    events: [...existing.events, event(runId, existing.stage, 'workflow.cancelled', message)].slice(-MAX_EVENTS_PER_RUN),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function failWorkflowRun(runId: string, error: unknown): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  if (current.runs[index].status === 'cancelled') return current.runs[index];
  const timestamp = nowIso();
  const message = error instanceof Error ? error.message : String(error);
  const existingRetry = current.runs[index].retry;
  const execution = current.runs[index].execution;
  const diagnostics = diagnoseWorkflowFailures({ providerError: error, toolErrors: execution?.failedToolErrors });
  const run = {
    ...current.runs[index],
    stage: 'failed' as WorkflowStage,
    status: 'failed' as const,
    execution: {
      ...execution,
      failureDiagnostics: diagnostics.length ? diagnostics : undefined,
      replaySafety: execution?.replaySafety
        || (hasWorkflowExecutionStarted(current.runs[index]) ? 'unsafe_unknown' as const : 'safe_no_tools' as const),
    },
    error: message,
    updatedAt: timestamp,
    endedAt: timestamp,
    retry: existingRetry
      ? {
        ...existingRetry,
        status: existingRetry.status === 'retrying' ? 'failed' as const : existingRetry.status,
        lastAttemptAt: existingRetry.status === 'retrying' ? timestamp : existingRetry.lastAttemptAt,
        lastError: message,
      }
      : existingRetry,
    events: [...current.runs[index].events, event(runId, 'failed', 'workflow.failed', message)].slice(MAX_EVENTS_PER_RUN * -1),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function requestWorkflowRetry(runId: string, requestedBy: 'auto' | 'manual' | 'feishu_card' = 'manual', intent?: WorkflowRetryIntent): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  const existing = current.runs[index];
  if (requestedBy === 'feishu_card' && (!existing.delivery || !intent || intent.action === 'retry_execution')) return null;
  if (intent && !matchesWorkflowRetryIntent(existing, intent)) return null;
  if (existing.status !== 'failed') return existing;
  if (existing.delivery?.kind === 'partial_artifacts' && existing.delivery.status === 'succeeded') return existing;
  const input = existing.recovery?.input;
  const attempts = existing.retry?.attempts || 0;
  const maxAttempts = Math.max(0, existing.retry?.maxAttempts ?? DEFAULT_MAX_AUTO_ATTEMPTS);
  const timestamp = nowIso();
  const admission = admitWorkflowRetry(existing);
  const deliveryOnly = existing.delivery !== undefined;
  // Keep the no-reexecution barrier if the stored delivery result goes missing.
  if (!deliveryOnly && (existing.retry?.mode === 'delivery' || existing.retry?.deliveryExpectation !== undefined)) return existing;
  const retryable = (!!input?.prompt || deliveryOnly) && admission.allowed
    && (!deliveryOnly || requestedBy === 'manual' || requestedBy === 'feishu_card')
    && (requestedBy === 'manual' || requestedBy === 'feishu_card' || attempts < maxAttempts);
  const status: WorkflowRun['status'] = retryable ? 'retry_pending' : 'failed';
  const retryStatus: WorkflowRetryState['status'] = retryable
    ? requestedBy === 'auto' ? 'auto_pending' : 'manual_pending'
    : 'unavailable';
  const run: WorkflowRun = {
    ...existing,
    status,
    stage: retryable ? existing.stage : 'failed',
    updatedAt: timestamp,
    retry: {
      mode: deliveryOnly ? 'delivery' : 'execution',
      deliveryExpectation: deliveryOnly ? workflowDeliveryExpectation(existing) : undefined,
      status: retryStatus,
      attempts,
      maxAttempts: !deliveryOnly && requestedBy === 'manual' ? Math.max(maxAttempts, attempts + 1) : maxAttempts,
      requestedBy,
      requestedAt: timestamp,
      lastError: retryable ? existing.retry?.lastError : admission.allowed ? 'retry_budget_exhausted' : admission.reason,
    },
    events: [
      ...existing.events,
      event(runId, retryable ? existing.stage : 'failed', retryable ? 'workflow.retry.requested' : 'workflow.retry.unavailable', retryable ? '已请求 workflow 重试' : '缺少可重试输入，无法重试', {
        requestedBy,
      }),
    ].slice(-MAX_EVENTS_PER_RUN),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function claimNextWorkflowRetry(workerId: string): WorkflowRun | null {
  const current = readWorkflowStatus();
  let changed = false;
  current.runs = current.runs.map((run) => {
    if (run.status !== 'retry_pending') return run;
    const admission = admitWorkflowRetry(run);
    const budgetExhausted = !run.delivery && (run.retry?.attempts || 0) >= (run.retry?.maxAttempts ?? DEFAULT_MAX_AUTO_ATTEMPTS);
    const reason = !admission.allowed ? admission.reason
      : budgetExhausted ? 'retry_budget_exhausted'
        : !isAutoRetryStillFresh(run) ? 'retry_expired'
          : !['auto_pending', 'manual_pending'].includes(run.retry?.status || '')
            || !matchesQueuedWorkflowRetry(run)
            || (run.delivery && run.retry?.status !== 'manual_pending') ? 'invalid_retry_state' : '';
    if (!reason) return run;
    changed = true;
    const timestamp = nowIso();
    return {
      ...run, status: 'failed' as const, updatedAt: timestamp, endedAt: timestamp,
      retry: { ...(run.retry || makeRetryState('unavailable', 0, 0)), status: 'unavailable' as const, lastError: reason },
      events: [...run.events, event(run.id, 'failed', 'workflow.retry.unavailable', '重试准入失败，已从队列移除', { reason })].slice(-MAX_EVENTS_PER_RUN),
    };
  });
  const candidates = current.runs
    .map((run, index) => ({ run, index }))
    .filter(({ run }) =>
      run.status === 'retry_pending'
      && admitWorkflowRetry(run).allowed
      && (run.retry?.status === 'auto_pending' || run.retry?.status === 'manual_pending')
      && (!!run.recovery?.input?.prompt || !!run.delivery)
      && isAutoRetryStillFresh(run)
    )
    .sort((left, right) => {
      const leftManual = left.run.retry?.status === 'manual_pending' ? 1 : 0;
      const rightManual = right.run.retry?.status === 'manual_pending' ? 1 : 0;
      if (leftManual !== rightManual) return rightManual - leftManual;
      return Date.parse(left.run.retry?.requestedAt || left.run.updatedAt) - Date.parse(right.run.retry?.requestedAt || right.run.updatedAt);
    });
  const index = candidates[0]?.index ?? -1;
  if (index < 0) {
    if (changed) writeWorkflowStatus(current);
    return null;
  }
  const timestamp = nowIso();
  const existing = current.runs[index];
  const attempts = (existing.retry?.attempts || 0) + (existing.delivery ? 0 : 1);
  const run: WorkflowRun = {
    ...existing,
    status: 'retrying',
    execution: existing.delivery ? existing.execution : { ...existing.execution, replaySafety: 'unsafe_unknown' },
    updatedAt: timestamp,
    retry: {
      ...(existing.retry || makeRetryState('retrying', 0, DEFAULT_MAX_AUTO_ATTEMPTS)),
      status: 'retrying',
      attempts,
      claimedBy: workerId,
      claimedAt: timestamp,
      lastAttemptAt: timestamp,
    },
    events: [
      ...existing.events,
      event(existing.id, existing.stage, 'workflow.retry.claimed', 'workflow 重试已被运行时领取', { workerId, attempts }),
    ].slice(-MAX_EVENTS_PER_RUN),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

/** An execution retry writes only into a new attempt directory, never the old turn. */
export function bindWorkflowRetryArtifactTurn(runId: string, workerId: string, turnId: string): void {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex(run => run.id === runId);
  const existing = current.runs[index];
  const input = existing?.recovery?.input;
  if (!input || existing.status !== 'retrying' || existing.retry?.status !== 'retrying' || existing.retry.claimedBy !== workerId
    || existing.delivery || input.executionRequirement?.kind !== 'artifact_required' || input.turnId === turnId) {
    throw new Error('workflow_retry_artifact_turn_unavailable');
  }
  current.runs[index] = {
    ...existing, updatedAt: nowIso(), recovery: { ...existing.recovery!, input: { ...input, turnId } },
    events: [...existing.events, event(runId, existing.stage, 'workflow.retry.artifact_attempt', '后台执行使用独立产物回合', {
      previousTurnId: input.turnId, turnId,
    })].slice(-MAX_EVENTS_PER_RUN),
  };
  writeWorkflowStatus(current);
}

export function completeWorkflowRetry(runId: string, message = 'workflow retry completed'): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  if (current.runs[index].status === 'cancelled') return current.runs[index];
  if (current.runs[index].delivery && current.runs[index].delivery?.status !== 'succeeded') {
    throw new Error('workflow_delivery_not_confirmed');
  }
  const timestamp = nowIso();
  const existing = current.runs[index];
  const partialDelivery = existing.delivery?.kind === 'partial_artifacts';
  const run: WorkflowRun = {
    ...existing,
    status: partialDelivery ? 'failed' : 'succeeded',
    stage: partialDelivery ? 'failed' : 'delivered',
    updatedAt: timestamp,
    endedAt: timestamp,
    retry: existing.retry
      ? {
        ...existing.retry,
        mode: existing.delivery ? 'delivery' : existing.retry.mode,
        status: 'succeeded',
        lastAttemptAt: timestamp,
        lastError: undefined,
      }
      : existing.retry,
    events: [
      ...existing.events,
      partialDelivery
        ? event(runId, 'failed', 'workflow.partial_artifacts.delivered', '已补交产物，原任务仍未完成')
        : event(runId, 'delivered', 'workflow.retry.completed', message),
    ].slice(-MAX_EVENTS_PER_RUN),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

export function failWorkflowRetry(runId: string, error: unknown): WorkflowRun | null {
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) return null;
  if (current.runs[index].status === 'cancelled') return current.runs[index];
  const timestamp = nowIso();
  const message = error instanceof Error ? error.message : String(error);
  const existing = current.runs[index];
  const attempts = existing.retry?.attempts || 0;
  const maxAttempts = existing.retry?.maxAttempts ?? DEFAULT_MAX_AUTO_ATTEMPTS;
  const replay = admitWorkflowReplay(existing);
  const blocked = !existing.delivery && !replay.allowed;
  const exhausted = attempts >= maxAttempts;
  const terminal = !!existing.delivery || blocked || exhausted;
  const run: WorkflowRun = {
    ...existing,
    status: terminal ? 'failed' : 'retry_pending',
    stage: 'failed',
    error: existing.delivery?.kind === 'partial_artifacts' && existing.retry?.mode === 'delivery' ? existing.error : message,
    updatedAt: timestamp,
    endedAt: terminal ? timestamp : existing.endedAt,
    retry: {
      ...(existing.retry || makeRetryState('failed', attempts, maxAttempts)),
      status: existing.delivery ? 'failed' : blocked ? 'unavailable' : exhausted ? 'exhausted' : 'auto_pending',
      mode: existing.delivery ? 'delivery' : existing.retry?.mode,
      attempts,
      maxAttempts,
      requestedBy: terminal ? existing.retry?.requestedBy : 'auto',
      requestedAt: terminal ? existing.retry?.requestedAt : timestamp,
      lastAttemptAt: timestamp,
      lastError: message,
    },
    events: [
      ...existing.events,
      event(runId, 'failed', existing.delivery ? 'workflow.delivery.failed' : blocked ? 'workflow.retry.blocked'
        : exhausted ? 'workflow.retry.exhausted' : 'workflow.retry.failed', existing.delivery
        ? '结果已保存，投递未确认；仅允许手动重试投递'
        : blocked ? '当前任务无法安全重放；请检查执行记录、附件和恢复条件。'
          : exhausted ? 'workflow 重试次数已耗尽' : 'workflow 重试失败，等待下一次自动重试', {
        attempts,
        maxAttempts,
        ...(blocked ? { reason: replay.reason } : {}),
      }),
    ].slice(-MAX_EVENTS_PER_RUN),
  };
  const runs = [...current.runs];
  runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}

/** Persist the no-reexecution barrier before attempting any outbox or platform write. */
export function recordWorkflowDeliveryState(runId: string, delivery: WorkflowDeliveryStateContract): WorkflowRun | null {
  if (!validDeliverySummary(delivery)) {
    throw new Error('invalid_workflow_delivery_summary');
  }
  const current = readWorkflowStatus();
  const index = current.runs.findIndex((run) => run.id === runId);
  if (index < 0) throw new Error('workflow_delivery_run_missing');
  const existing = current.runs[index];
  if (existing.status === 'cancelled') throw new Error('workflow_delivery_run_cancelled');
  if (existing.delivery && (existing.delivery.resultHash !== delivery.resultHash || existing.delivery.kind !== delivery.kind)) throw new Error('workflow_delivery_result_conflict');
  const run: WorkflowRun = { ...existing, delivery, updatedAt: nowIso() };
  const runs = [...current.runs]; runs[index] = run;
  writeWorkflowStatus({ ...current, runs });
  return run;
}
