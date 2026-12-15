/**
 * Conversation Engine — processes inbound IM messages through Claude.
 *
 * Takes a ChannelBinding + inbound message, calls the LLM provider,
 * consumes the SSE stream server-side, saves messages to DB,
 * and returns the response text for delivery.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  parseProjectRegistryDocument,
  type RegisteredProject,
  type TurnArtifactRecord,
} from '@codex-im-suite/contracts';
import type { ChannelBinding, RunSummary } from './types.js';
import { parseProviderInputEvidenceReceipt, PDF_MEDIA_TYPE, type InputEvidenceKind } from './input-evidence.js';
import { describeProviderTerminalFailure, isProviderTerminalFailure, type ProviderTerminalFailure } from './host.js';
import type {
  FileAttachment,
  SSEEvent,
  TokenUsage,
  MessageContentBlock,
  RetrievedMemoryContext,
  RetrievedFeishuHistoryContext,
  MemoryQueryPlan,
  BridgeStore,
  PromptSnapshotRecord,
  AgentHomePromptReadInput,
  TurnStorageHost,
} from './host.js';
import { getBridgeContext } from './context.js';
import crypto from 'crypto';
import { splitWorkspacePathList } from './security/validators.js';
import {
  buildExecutionRequirementPrompt,
  buildNoEvidenceRetryPrompt,
  buildNoExecutionEvidenceText,
  classifyExecutionRequirement,
  isDevelopmentRequest,
  ToolEvidenceLedger,
  hasDeferredBridgeExecutionAction,
  isExecutionEvidenceSatisfied,
  isUnsupportedPermissionClaim,
  mayReplanWithoutEvidence,
  requiresSuccessfulToolEvidence,
  shouldReplaceWithNoExecutionEvidenceText,
  type ExecutionRequirement,
} from './execution-requirement.js';
import { getAgentPolicyPromptLines, projectBotBehavior, renderBotBehavior } from './agent-architecture.js';
import { standaloneAdviceReply } from './application/standalone-advice.js';
import { ownerAccessBlocker } from './application/owner-development.js';
import { createBridgeMemoryArtifactStore } from './memory-artifact-store.js';
import { composePromptSections, type ComposedBridgePrompt, type PromptSection } from './prompt-composer.js';
import { createPromptSnapshot } from './prompt-snapshot.js';
import {
  extractFeishuCliUserAuthorizationChallenge,
  type FeishuCliUserAuthorizationChallenge,
} from './feishu-cli-user-auth.js';
import {
  formatTurnWorkspacePlanPrompt,
  resolveTurnWorkspacePlan,
  type TurnWorkspacePlan,
} from './workspace-plan.js';

export interface PermissionRequestInfo {
  permissionRequestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  suggestions?: unknown[];
}

/**
 * Callback invoked immediately when a permission_request SSE event arrives.
 * This breaks the deadlock: the stream blocks until the permission is resolved,
 * so we must forward the request to the IM *during* stream consumption,
 * not after it returns.
 */
export type OnPermissionRequest = (perm: PermissionRequestInfo) => Promise<void>;

/**
 * Callback invoked on each `text` SSE event with the full accumulated text so far.
 * Must return synchronously — the bridge-manager handles throttling and fire-and-forget.
 */
export type OnPartialText = (fullText: string) => void;

/**
 * Callback invoked when tool_use or tool_result SSE events arrive.
 * Used by bridge-manager to forward tool progress to adapters for real-time display.
 */
export type OnToolEvent = (
  toolId: string,
  toolName: string,
  status: 'running' | 'complete' | 'error',
  toolInput?: unknown,
) => void;

export interface ConversationResult {
  responseText: string;
  tokenUsage: TokenUsage | null;
  runSummary: RunSummary;
  hasError: boolean;
  errorMessage: string;
  providerTerminalFailure?: ProviderTerminalFailure;
  /** Opaque IDs from the Runtime artifact registrar, never parsed from the assistant. */
  recoverableArtifactIds?: string[];
  /** Permission request events that were forwarded during streaming */
  permissionRequests: PermissionRequestInfo[];
  /** SDK session ID captured from status/result events, for session resume */
  sdkSessionId: string | null;
  /** Whether the next turn should start a fresh SDK thread while keeping local history. */
  shouldRefreshSession: boolean;
  executionEvidence: {
    toolUseCount: number;
    toolResultCount: number;
    successfulToolResultCount: number;
    failedToolResultCount: number;
    failedToolErrors?: string[];
    toolNames: string[];
    successfulToolNames?: string[];
    replayBlocked?: boolean;
    permissionRequestCount: number;
    requiredEvidenceKind?: ExecutionRequirement['kind'];
    evidenceSatisfied?: boolean;
    noEvidenceRetryAttempted?: boolean;
    requiredToolFamilies?: string[];
    requiredInputEvidenceKinds?: InputEvidenceKind[];
    requiredInputEvidenceIds?: string[];
    acceptedInputEvidenceKinds?: InputEvidenceKind[];
    acceptedInputEvidenceIds?: string[];
    inputEvidenceProvider?: string;
    feishuCliUserAuthorizationChallenges?: FeishuCliUserAuthorizationChallenge[];
  };
}

interface InternalConversationResult extends ConversationResult {
  assistantStorageContent?: string;
  assistantStorageTokenUsage?: TokenUsage | null;
}

export interface ConversationProcessOptions {
  ownerProject?: import('./host.js').OwnerProjectRequest;
  cloudDocumentEvidence?: true;
  onDeliveryLifecycle?: import('./host.js').StreamChatParams['onDeliveryLifecycle'];
  /** Runs before assistant history persistence; the host can establish its no-replay barrier. */
  onExecutionResult?: (result: ConversationResult) => void | Promise<void>;
  storedUserText?: string;
  historyLimit?: number;
  memoryMode?: 'auto' | 'off' | 'recall' | 'augment';
  assistantDisplayName?: string;
  extraSystemPrompt?: string;
  /** Runtime 生成的独立策略 section；不得拼进 Agent Home 或记忆正文。 */
  additionalPromptSections?: PromptSection[];
  /** Adapter 产生的本轮关联证据，不能依赖 system prompt 的保留长度。 */
  priorityTurnContext?: string;
  memoryPlan?: MemoryQueryPlan;
  /** 只让主模型整理 bridge 已裁决的结果，禁止再次调用工具或写外部状态。 */
  responseOnly?: boolean;
  /** A current group/member ceiling requires a fresh, non-executable, text-only reply. */
  groupTextOnly?: boolean;
  /** Only the group-authorized cloud reader's result, never the general channel prompt. */
  groupDocumentEvidence?: string;
  standaloneAdvice?: boolean;
  memoryIntentHandled?: boolean;
  memoryUserId?: string;
  memoryUserDisplayName?: string;
  sourceMessageId?: string;
  /** Assigned once by BridgeManager so storage, provider and cancellation share an identity. */
  turnId?: string;
  sourceChannelType?: string;
  sourceChatId?: string;
  sourceThreadId?: string;
  messageKind?: string;
  hasPreResolvedEvidence?: boolean;
}

function isPathWithinRoot(filePath: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function defaultCtiHome(): string {
  return process.env.CTI_HOME || path.join(os.homedir(), '.claude-to-im');
}

function resolveUploadCacheRoot(): string {
  let configured = process.env.CTI_UPLOAD_CACHE_DIR?.trim() || '';
  if (!configured) {
    try {
      configured = getBridgeContext().store.getSetting('bridge_upload_cache_dir')?.trim() || '';
    } catch {
      configured = '';
    }
  }
  return path.resolve(configured || path.join(defaultCtiHome(), 'runtime', 'uploads'));
}

/**
 * Memory-backed attachments are already durable. Reusing their original path
 * prevents sticker media from being copied into the active workspace cache.
 * Other transient IM attachments are staged under CTI_HOME/runtime/uploads
 * (or CTI_UPLOAD_CACHE_DIR), not under the task working directory, so Unity
 * or repo roots do not become long-lived attachment/cache buckets.
 */
interface AttachmentPersistenceScope {
  sessionId: string;
  turnId: string;
  workingDirectory: string;
}

function safeStorageSegment(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u.test(trimmed)) return trimmed;
  const readable = trimmed.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || fallback;
  return `${readable}-${crypto.createHash('sha256').update(trimmed || fallback).digest('hex').slice(0, 12)}`;
}

function persistFileAttachmentsForHistory(files: FileAttachment[], scope: AttachmentPersistenceScope): Array<{
  id: string;
  name: string;
  type: string;
  size: number;
  filePath: string;
}> {
  const host = getBridgeContext().turnStorage;
  if (host) {
    return host.stageInputFiles({
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      files,
    });
  }

  // 兼容尚未接入 TurnStorageHost 的旧宿主；正式 runtime 统一使用上方 Host。
  const memoryRoot = createBridgeMemoryArtifactStore().root;
  const uploadRoot = resolveUploadCacheRoot();
  const uploadDir = path.join(
    uploadRoot,
    safeStorageSegment(scope.sessionId, 'session'),
    safeStorageSegment(scope.turnId, 'turn'),
  );
  return files.map((file) => {
    const existingPath = file.filePath?.trim() || '';
    if (existingPath && fs.existsSync(existingPath) && isPathWithinRoot(existingPath, memoryRoot)) {
      return { id: file.id, name: file.name, type: file.type, size: file.size, filePath: existingPath };
    }
    if (existingPath && fs.existsSync(existingPath) && isPathWithinRoot(existingPath, uploadDir)) {
      return { id: file.id, name: file.name, type: file.type, size: file.size, filePath: existingPath };
    }

    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    const safeName = path.basename(file.name).replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(uploadDir, `${Date.now()}-${safeName}`);
    const buffer = file.data
      ? Buffer.from(file.data, 'base64')
      : existingPath && fs.existsSync(existingPath)
        ? fs.readFileSync(existingPath)
        : Buffer.alloc(0);
    fs.writeFileSync(filePath, buffer);
    return { id: file.id, name: file.name, type: file.type, size: buffer.length, filePath };
  });
}

function emptyExecutionEvidence(requirement?: ExecutionRequirement, noEvidenceRetryAttempted = false): ConversationResult['executionEvidence'] {
  return {
    toolUseCount: 0,
    toolResultCount: 0,
    successfulToolResultCount: 0,
    failedToolResultCount: 0,
    failedToolErrors: [],
    toolNames: [],
    permissionRequestCount: 0,
    acceptedInputEvidenceKinds: [],
    acceptedInputEvidenceIds: [],
    feishuCliUserAuthorizationChallenges: [],
    ...(requirement ? {
      requiredEvidenceKind: requirement.kind,
      evidenceSatisfied: requirement.kind === 'none',
      noEvidenceRetryAttempted,
      requiredToolFamilies: requirement.requiredToolFamilies,
      requiredInputEvidenceKinds: requirement.requiredInputEvidenceKinds,
      requiredInputEvidenceIds: requirement.requiredInputEvidenceIds,
    } : {}),
  };
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeTokenUsage(value: unknown): RunSummary['tokenUsage'] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const source = value as Record<string, unknown>;
  const input = readOptionalNumber(source.input_tokens);
  const output = readOptionalNumber(source.output_tokens);
  const cacheRead = readOptionalNumber(source.cache_read_input_tokens);
  const cacheCreation = readOptionalNumber(source.cache_creation_input_tokens);
  const total = readOptionalNumber(source.total_tokens)
    ?? (input !== undefined && output !== undefined ? readOptionalNumber(input + output) : undefined);
  const usage: NonNullable<RunSummary['tokenUsage']> = {};
  if (input !== undefined) usage.input_tokens = input;
  if (output !== undefined) usage.output_tokens = output;
  if (cacheRead !== undefined) usage.cache_read_input_tokens = cacheRead;
  if (cacheCreation !== undefined) usage.cache_creation_input_tokens = cacheCreation;
  if (total !== undefined) usage.total_tokens = total;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function mergeRunSummary(target: RunSummary, data: unknown): RunSummary {
  if (!data || typeof data !== 'object') return target;
  const source = data as Record<string, unknown>;
  const tokenUsage = normalizeTokenUsage(source.usage ?? source.tokenUsage);
  return {
    ...target,
    ...(readOptionalString(source.executorId) ? { executorId: readOptionalString(source.executorId) } : {}),
    ...(readOptionalString(source.executorName) ? { executorName: readOptionalString(source.executorName) } : {}),
    ...(readOptionalString(source.executorKind) ? { executorKind: readOptionalString(source.executorKind) } : {}),
    ...(readOptionalString(source.provider) ? { provider: readOptionalString(source.provider) } : {}),
    ...(readOptionalString(source.modelSource) ? { modelSource: readOptionalString(source.modelSource) } : {}),
    ...(readOptionalString(source.selectedSource) ? { selectedSource: readOptionalString(source.selectedSource) } : {}),
    ...(readOptionalString(source.model) ? { model: readOptionalString(source.model) } : {}),
    ...(readOptionalString(source.codexProfile) ? { codexProfile: readOptionalString(source.codexProfile) } : {}),
    ...(readOptionalString(source.baseUrl) ? { baseUrl: readOptionalString(source.baseUrl) } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
  };
}

const MUTATING_COMMAND_RE = /\b(git\s+(pull|rebase|merge|checkout|switch|reset|clean|stash(?:\s+(?:pop|apply))?)|npm\s+(install|update|uninstall)|pnpm\s+(install|update|add|remove)|yarn\s+(install|add|remove)|mkdir|rmdir|rm|mv|cp|touch|del|copy|move-item|remove-item|copy-item|new-item|set-content|add-content)\b/i;
const DEFAULT_HISTORY_LIMIT = Math.max(4, Number.parseInt(process.env.CTI_CONTEXT_HISTORY_LIMIT || '8', 10) || 8);
const DEFAULT_HISTORY_MAX_CHARS = Math.max(800, Number.parseInt(process.env.CTI_CONTEXT_HISTORY_MAX_CHARS || '1800', 10) || 1800);
const DEFAULT_HISTORY_MESSAGE_MAX_CHARS = Math.max(80, Number.parseInt(process.env.CTI_CONTEXT_HISTORY_MESSAGE_MAX_CHARS || '220', 10) || 220);
const DEFAULT_MEMORY_PROMPT_MAX_CHARS = Math.max(160, Number.parseInt(process.env.CTI_MEMORY_PROMPT_MAX_CHARS || '600', 10) || 600);
const MAX_STORED_TOOL_RESULT_CHARS = Math.max(160, Number.parseInt(process.env.CTI_STORED_TOOL_RESULT_CHARS || '320', 10) || 320);
const MAX_STORED_TEXT_CHARS = Math.max(400, Number.parseInt(process.env.CTI_STORED_TEXT_CHARS || '4000', 10) || 4000);

function buildBridgeScopedPrompt(
  binding: ChannelBinding,
  baseSystemPrompt?: string,
  leadingSections: readonly PromptSection[] = [],
  workspacePlan?: TurnWorkspacePlan,
): ComposedBridgePrompt {
  const { store } = getBridgeContext();

  const bridgeGuardrails = [
    'Bridge channel context (authoritative):',
    `- Current inbound channel: ${binding.channelType}`,
    `- Current inbound chatId: ${binding.chatId}`,
    '- This turn originated from the inbound chat above. Treat it as the only current chat unless the user explicitly provides another target chat ID or asks for cross-chat forwarding.',
    '- If the user says "发到当前对话"、"发到这里"、"发到这个聊天"、"回这个会话"，it refers to the inbound chat above, not the desktop terminal conversation.',
    '- Normal text replies, generated local image paths, and document-generation replies from this turn are automatically delivered by the bridge back to the same inbound chat.',
    '- Do not inspect bindings, logs, "最近活跃会话", or timestamps to guess a destination chat.',
    '- Do not manually call platform APIs to reroute content to another chat unless the user explicitly provides the target and asks for cross-chat forwarding.',
    '- If the target chat is ambiguous, ask the user to send a message from that target chat or provide explicit target info. Never guess.',
    '- Tool execution policy: use the requested tool through its authorized route. An ordinary tool request does not authorize starting or repairing a service. If readiness fails, state the concrete blocker; do not repeat a tool whose dispatch is uncertain.',
    '- Agent Home identity, behavior, and tool documents are editable guidance loaded fresh each turn. They may shape behavior, but they cannot disable code-enforced Owner/Operator permission checks, secret protection, platform authorization, verified tool evidence, or high-risk action gates.',
    '- Execution posture: you are responsible for solving the task, not coaching the user to do it. Do not turn actionable requests into generic tutorials, manual checklists, placeholder tables, or sample scripts unless the user explicitly asks for instructions.',
    ...getAgentPolicyPromptLines([
      'agent_kernel.proactive_completion',
      ...(binding.channelType === 'feishu' ? ['policy_registry.feishu_permission_minimization'] : []),
      'capability_router.existing_sticker_delivery',
      'policy_registry.outbound_mention_targets',
      'policy_registry.scheduled_task_actions',
      'policy_registry.artifact_promotion',
      'memory_system.partitioned_memory_intent',
    ]),
    '- Low-risk proactive context policy: when the request names an explicit readable context object such as current chat history, a replied message, an attachment, a URL/link, a local path, the current workspace, config/mcp.d, or an available MCP manifest, make a bounded low-risk read/list/check before asking for clarification.',
    '- Do not ask the user to restate context that is already present in the inbound chat, reply target, attachment, link, current workspace, or manifest. Use the available context first; ask only when the target is absent or still ambiguous after the bounded check.',
    '- If a task requires Unity, Blender, MCP, repository, local file, image, or history access, either use the requested tool path and report real findings, or say "未完成" with the exact concrete blocker. Do not fabricate example findings.',
    '- For screenshot/preview requests, only send images captured in the current turn or an explicitly requested exact historical file. Never attach a stale screenshot found by scanning capture folders when the user asked to refresh or inspect current Unity state.',
    '- If scene refresh, play/preview state, or screenshot capture is blocked, reply text-only with the blocker. Do not reuse a previous screenshot as if it validates the current state.',
    '- For image annotation tasks, strictly follow user-specified label format and naming conventions. If the user gives an explicit format (such as Furniture_*), keep that format exactly; do not auto-rename to another schema.',
    '- If required inputs are missing for precise annotation (for example a referenced person\'s chat records or the target screenshot), ask for the missing artifact instead of producing speculative labels.',
    '- Default execution posture: prioritize solving the task with concrete attempts. Do not retreat to generic refusal when a safe, bounded troubleshooting step can be executed immediately.',
    '- Direct-message action protocol: when a Feishu user explicitly asks you to privately/directly message an explicit person, the current sender (我/发起人/发送者), or a specific chat/session/group id, do not use Bash, PowerShell, temporary scripts, hand-written platform API calls, or ordinary text to fake the send. Instead output one fenced ```cti-direct-message JSON block with target or targetId, optional targetType ("user" or "chat"), and text. The bridge will resolve the target from Feishu context. Cross-chat/session-id sends are owner-only and the bridge will ask the owner to confirm the resolved name and id before sending.',
    '- If a Feishu user only asks whether you can private-message them, answer that bridge-managed private delivery is supported when there is a clear target and message content; ask for the missing content instead of saying the current configuration is unsupported.',
    '- Do not claim a private/direct/cross-chat message has been sent unless you used the cti-direct-message action protocol and the bridge reports success. If the target is not explicit or may match multiple people, ask for a direct @ mention, exact display name, exact chat name, or platform id.',
    '- Bridge restart action protocol: only when the current user explicitly asks to restart the live Bridge, output one fenced ```cti-bridge-control JSON block with exactly {"action":"restart_live"}. Do not run shell commands or invent other control actions. The bridge enforces Owner permission and schedules the fixed restart after the current reply is delivered.',
    '- Do not claim that the live Bridge was restarted or scheduled unless you used cti-bridge-control and the bridge reports success.',
  ].join('\n');

  return composePromptSections([
    ...leadingSections,
    ...(workspacePlan ? [{
      id: 'workspace.plan',
      kind: 'execution' as const,
      source: 'workspace.resolver',
      priority: 15,
      content: formatTurnWorkspacePlanPrompt(workspacePlan),
    }] : []),
    { id: 'session.base', kind: 'base', source: 'session.system_prompt', priority: 40, content: baseSystemPrompt || '' },
    { id: 'bridge.policy', kind: 'policy', source: 'agent-architecture', priority: 50, content: bridgeGuardrails },
    { id: 'reply.style', kind: 'style', source: 'bridge.reply_style', priority: 60, content: buildReplyPresentationPrompt(getReplyStyleHintFromStore(), binding.channelType) },
  ]);
}

function buildBridgeScopedSystemPrompt(
  binding: ChannelBinding,
  baseSystemPrompt?: string,
  extraSystemPrompt?: string,
  workspacePlan?: TurnWorkspacePlan,
): string {
  return buildBridgeScopedPrompt(binding, baseSystemPrompt, extraSystemPrompt?.trim() ? [{
    id: 'channel.extra',
    kind: 'identity',
    source: 'channel.extra_system_prompt',
    priority: 10,
    content: extraSystemPrompt,
  }] : [], workspacePlan).text;
}

async function loadAgentHomePromptSections(input: AgentHomePromptReadInput): Promise<Array<PromptSection & { selectedForQuery?: true }>> {
  const host = getBridgeContext().agentHome;
  if (!host) return [];
  try {
    const sections = await host.readPromptSections(input);
    return (sections || []).flatMap((section) => {
      const content = typeof section.content === 'string' ? section.content.trim() : '';
      if (!content || !['identity', 'policy', 'skills', 'memory'].includes(section.kind)) return [];
      return [{
        id: section.id,
        kind: section.kind,
        source: section.source,
        priority: section.priority,
        selectedForQuery: section.selectedForQuery,
        content,
        injected: true,
      }];
    });
  } catch (error) {
    console.warn('[conversation-engine] Agent Home prompt read failed:', error instanceof Error ? error.message : error);
    return [];
  }
}

function isWorkspaceWriteTurn(text: string): boolean {
  return MUTATING_COMMAND_RE.test(text)
    || /(?:修改|编辑|写入|删除|移动|重命名|创建|生成|修复|更新|替换|保存|导出|发布|安装|重建)/u.test(text);
}

function resolveConversationWorkspacePlan(input: {
  text: string;
  workingDirectory?: string;
  requiresWrite?: boolean;
  writablePrimaryProjectId?: string;
}): TurnWorkspacePlan {
  const { store } = getBridgeContext();
  const memoryRoot = store.getSetting('bridge_memory_repo_dir');
  const uploadRoot = store.getSetting('bridge_upload_cache_dir');
  const deniedRoots = [
    ...(memoryRoot ? [{ path: memoryRoot, reason: 'memory repository' }] : []),
    ...(uploadRoot ? [{ path: uploadRoot, reason: 'upload cache' }] : []),
    { path: defaultCtiHome(), reason: 'bridge runtime data' },
    ...splitWorkspacePathList(store.getSetting('bridge_project_denied_roots'))
      .map((deniedPath) => ({ path: deniedPath, reason: 'configured denied project root' })),
  ];
  let registeredProjects: RegisteredProject[] | undefined;
  const registryJson = store.getSetting('bridge_project_registry_json');
  if (registryJson) {
    try {
      registeredProjects = parseProjectRegistryDocument(JSON.parse(registryJson), {
        deniedRoots: deniedRoots.map((item) => item.path),
      });
    } catch (error) {
      throw new Error(`invalid_project_registry_setting: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return resolveTurnWorkspacePlan({
    prompt: input.text,
    currentWorkingDirectory: input.workingDirectory,
    defaultWorkingDirectory: store.getSetting('bridge_default_work_dir') || input.workingDirectory,
    registeredRoots: splitWorkspacePathList(store.getSetting('bridge_allowed_workspace_roots')),
    registeredProjects,
    writablePrimaryProjectId: input.writablePrimaryProjectId,
    deniedRoots,
    requiresWrite: input.requiresWrite ?? isWorkspaceWriteTurn(input.text),
  });
}

function recordPromptSnapshotSafely(
  store: Pick<BridgeStore, 'recordPromptSnapshot'>,
  snapshot: PromptSnapshotRecord,
): void {
  try {
    store.recordPromptSnapshot?.(snapshot);
  } catch (error) {
    console.warn('[conversation-engine] Prompt snapshot write failed:', error instanceof Error ? error.message : error);
  }
}

function registerToolResultArtifactsSafely(input: Parameters<NonNullable<TurnStorageHost['registerToolResultArtifacts']>>[0]) {
  try {
    return getBridgeContext().turnStorage?.registerToolResultArtifacts?.(input) ?? [];
  } catch (error) {
    // 产物登记属于旁路审计；失败不能篡改真实工具结果或伪造 artifactId。
    console.warn('[conversation-engine] Tool result artifact registration failed:', error instanceof Error ? error.message : error);
    return [];
  }
}

function attachManagedArtifactsToToolResult(content: unknown, artifacts: TurnArtifactRecord[]): string {
  const managedArtifacts = artifacts.map((artifact) => ({
    artifactId: artifact.id,
    fileName: artifact.fileName,
    relativePath: artifact.relativePath,
    sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256,
  }));
  let parsed: unknown = content;
  if (typeof content === 'string') {
    try { parsed = JSON.parse(content) as unknown; } catch { /* 保留非 JSON 工具正文 */ }
  }
  let payload: Record<string, unknown>;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const original = { ...(parsed as Record<string, unknown>) };
    delete original.managedArtifacts;
    payload = { managedArtifacts, ...original };
  } else {
    payload = { managedArtifacts, result: parsed };
  }
  return JSON.stringify(payload, null, 2);
}

function getReplyStyleHintFromStore(): string {
  const { store } = getBridgeContext();
  return (
    store.getSetting('bridge_reply_style_hint')
    || store.getSetting('reply_style_hint')
    || process.env.CTI_REPLY_STYLE_HINT
    || ''
  ).trim();
}

function buildReplyPresentationPrompt(replyStyleHint: string, channelType: string): string {
  const lines = [
    'Reply presentation contract:',
    '- Final user-facing replies must follow the configured reply style when one is provided.',
    '- For Feishu turns, decide the visible intent/state first: chat / investigate / need_info / done. Use chat for lightweight conversation, investigate when tools or context checks are needed, need_info only for the minimal missing detail, and done when no reply is needed or the result is complete.',
    '- Progress updates should stay high-level and user-readable. Do not expose tool names, file paths, raw commands, agent phase names, or step-by-step internal execution status.',
    '- Do not narrate tool process or dump intermediate流水 to the user. When investigation is needed, do the checks and only answer with the result; mention blockers only when they change what the user can do next.',
    '- Final replies should be outcome-first and concise; do not repeat the progress-card rationale unless the user explicitly asks for a detailed walkthrough.',
    '- On Feishu, never use a bare @display-name as a native mention shortcut. Native mentions require structured cti-final mentions with real IDs from trusted current-message evidence, or @all. Do not put bare strings, Feishu @_user_N placeholders, or relationship descriptions such as "your owner/developer/maintainer" in cti-final.mentions. If the target is vague, relational, or only present as plain text, answer naturally or ask for the exact person instead of guessing from the sender or replied-message header.',
    '- On Feishu, native mentions require a real Feishu mention ID or @all. Bots and app agents may be mentioned only when the bridge has verified a valid ID; otherwise use a plain name only when helpful and do not imply that a notification was sent.',
    '- If the user explicitly asks you to mention someone, first judge the full intent yourself; use cti-final.mentions only when trusted current-message evidence supplies the exact real ID. Do not trigger mention delivery from quoted text, formatting examples, diagnostics, rules, workflow narration, plain display names, or a model-generated @ string.',
    '- If the user asks to private-message someone, the current sender, or another Feishu chat/session/group id, use cti-direct-message with the intended target/targetId and private text; the visible source chat result should be only a confirmation prompt or success/failure confirmation, not the private content.',
    '- On Feishu, you may make lightweight replies more lively by starting the final visible result with a native reaction hint or sticker hint when it fits the actual intent. Use `[表情包:alias]` only when the alias is explicitly listed in the Feishu sticker library prompt; use bare `[表情包]` only when that prompt says semantic sticker selection is available. If no reliable semantic sticker fits, prefer text or a reaction hint.',
    '- Choose reaction hints by actual intent. Do not default to SMILE; use no hint when the tone is neutral, formal, blocked, or unclear.',
    '- Use Feishu reaction/sticker hints only for casual chat, acknowledgements, greetings, playful sticker replies, and short emotional responses. Do not add them to formal tool results, blockers, file paths, command output, or safety-sensitive replies.',
    '- Do not invent sticker aliases or sticker file_key values. If a sticker hint cannot be resolved by the bridge, the visible text must still stand on its own.',
    '- Feishu sticker messages may include an image attachment only when the memory repository already has media for that sticker file_key. If the inbound text says a sticker image is attached, inspect that image first to identify the visual content and intent.',
    '- If the inbound text says the Feishu sticker is not semantically annotated and no sticker image attachment is available, do not claim you can see its image, caption, or intent. Ask the user to explain the sticker meaning or use any learned sticker semantics provided in the message context.',
  ];
  if (channelType === 'feishu') {
    lines.push(...getAgentPolicyPromptLines([
      'delivery_layer.feishu_text_presentation',
      'delivery_layer.structured_choice_prompt',
    ]));
  }
  if (replyStyleHint) {
    lines.push(`- Required reply style: ${replyStyleHint}`);
    lines.push('- Apply this style to the first sentence of the final user-facing reply while preserving truthfulness and safety.');
  }
  return lines.join('\n');
}

function shouldRefreshForToolUse(toolName: string, toolInput: unknown): boolean {
  const normalizedName = toolName.trim().toLowerCase();
  if (!normalizedName) return false;
  if (normalizedName === 'edit' || normalizedName === 'write' || normalizedName === 'multiedit') {
    return true;
  }
  if (normalizedName === 'bash' || normalizedName === 'shell' || normalizedName === 'shell_command' || normalizedName === 'powershell') {
    const command = typeof toolInput === 'object' && toolInput !== null && 'command' in toolInput
      ? String((toolInput as { command?: unknown }).command ?? '')
      : '';
    return MUTATING_COMMAND_RE.test(command);
  }
  return false;
}

function shouldRefreshForToolResult(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  return /(^|\n)(add|update|delete|rename|move):\s/i.test(content) || /file changes applied/i.test(content);
}

function normalizeStoredText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 3)}...` : normalized;
}

function parseSettingInt(raw: string | null, fallback: number, min: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, parsed);
}

function normalizePromptText(text: string): string {
  return text
    .replace(/<!--files:[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncatePromptText(text: string, maxChars: number): string {
  const normalized = normalizePromptText(text);
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function compactHistoryEntryForPrompt(
  role: 'user' | 'assistant',
  content: string,
  messageMaxChars: number,
): { role: 'user' | 'assistant'; content: string } | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    try {
      const blocks = JSON.parse(trimmed) as Array<Record<string, unknown>>;
      const parts: string[] = [];
      for (const block of blocks) {
        if (block?.type === 'text') {
          const text = truncatePromptText(String(block.text || ''), Math.min(messageMaxChars, 220));
          if (text) parts.push(text);
          continue;
        }
        if (block?.type === 'tool_use') {
          const name = String(block.name || '');
          const input = block.input as { command?: unknown; files?: Array<{ path?: string; kind?: string }> } | undefined;
          if (name === 'Bash' && typeof input?.command === 'string') {
            parts.push(`Cmd: ${truncatePromptText(input.command, 120)}`);
          } else if (name === 'Edit' && Array.isArray(input?.files)) {
            const files = input.files.slice(0, 6).map((file) => `${file.kind}:${file.path}`).join(', ');
            if (files) parts.push(`Edit: ${truncatePromptText(files, 120)}`);
          } else if (name) {
            parts.push(`Tool: ${truncatePromptText(name, 60)}`);
          }
          continue;
        }
        if (block?.type === 'tool_result') {
          const resultText = truncatePromptText(String(block.content || ''), 120);
          if (resultText) parts.push(`Result: ${resultText}`);
        }
      }
      const combined = truncatePromptText(parts.join(' | '), messageMaxChars);
      if (!combined) return null;
      return { role, content: combined };
    } catch {
      // Fall through to plain-text compacting.
    }
  }

  const plain = truncatePromptText(content, messageMaxChars);
  if (!plain) return null;
  return { role, content: plain };
}

function compactConversationHistory(
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  totalMaxChars: number,
  messageMaxChars: number,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  if (history.length === 0) return [];
  const reversed = [...history].reverse();
  const selected: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  let usedChars = 0;

  for (const item of reversed) {
    const compacted = compactHistoryEntryForPrompt(item.role, item.content, messageMaxChars);
    if (!compacted) continue;
    const additional = compacted.content.length;
    if (selected.length > 0 && usedChars + additional > totalMaxChars) {
      break;
    }
    selected.push(compacted);
    usedChars += additional;
  }

  return selected.reverse();
}

function compactBlockForStorage(block: MessageContentBlock): MessageContentBlock {
  switch (block.type) {
    case 'text':
      return {
        ...block,
        text: normalizeStoredText(block.text, MAX_STORED_TEXT_CHARS),
      };
    case 'tool_use': {
      if (block.name === 'Bash') {
        const input = block.input as { command?: unknown } | undefined;
        const command = typeof input?.command === 'string'
          ? normalizeStoredText(input.command, 200)
          : undefined;
        return {
          ...block,
          input: command ? { command } : block.input,
        };
      }
      if (block.name === 'Edit') {
        const input = block.input as { files?: Array<{ path?: string; kind?: string }> } | undefined;
        if (Array.isArray(input?.files)) {
          return {
            ...block,
            input: {
              files: input.files.slice(0, 8).map((file) => ({
                path: file.path,
                kind: file.kind,
              })),
            },
          };
        }
      }
      return block;
    }
    case 'tool_result':
      return {
        ...block,
        content: normalizeStoredText(block.content, MAX_STORED_TOOL_RESULT_CHARS),
      };
    default:
      return block;
  }
}

function buildRetrievedMemoryPrompt(
  memory: RetrievedMemoryContext | null,
  feishuHistory: RetrievedFeishuHistoryContext | null,
  maxChars: number,
): string {
  const sections: string[] = [];
  if (memory && memory.hits.length > 0) {
    sections.push(memory.summary);
  }
  if (feishuHistory && feishuHistory.items.length > 0) {
    sections.push([
      'Relevant Feishu history snippets:',
      feishuHistory.summary,
    ].join('\n'));
  }
  if (sections.length === 0) return '';
  const text = [
    'Retrieved memory context:',
    sections.join('\n\n'),
    'Use these snippets only when relevant. They are selected memory, not the full transcript. If they conflict with the current user request, prefer the current request.',
  ].join('\n\n');
  return truncatePromptText(text, maxChars);
}

function shouldRetrieveMemoryForTurn(
  mode: ConversationProcessOptions['memoryMode'],
  executionRequirement: ExecutionRequirement,
  memoryPlan?: MemoryQueryPlan,
): boolean {
  if (mode === 'off') return false;
  if (mode === 'recall') return true;
  if (memoryPlan?.intent === 'explicit_recall') return true;
  if (mode === 'augment') return true;
  return executionRequirement.kind !== 'none';
}

/**
 * Process an inbound message: send to Claude, consume the response stream,
 * save to DB, and return the result.
 */
export async function processMessage(
  binding: ChannelBinding,
  text: string,
  onPermissionRequest?: OnPermissionRequest,
  abortSignal?: AbortSignal,
  files?: FileAttachment[],
  onPartialText?: OnPartialText,
  onProgressText?: OnPartialText,
  onToolEvent?: OnToolEvent,
  options?: ConversationProcessOptions,
): Promise<ConversationResult> {
  const { store, llm } = getBridgeContext();
  const sessionId = binding.codepilotSessionId;

  // Acquire session lock
  const lockId = crypto.randomBytes(8).toString('hex');
  const lockAcquired = store.acquireSessionLock(sessionId, lockId, `bridge-${binding.channelType}`, 600);
  if (!lockAcquired) {
    return {
      responseText: '',
      tokenUsage: null,
      runSummary: {},
      hasError: true,
      errorMessage: 'Session is busy processing another request',
      permissionRequests: [],
      sdkSessionId: null,
      shouldRefreshSession: false,
      executionEvidence: emptyExecutionEvidence(),
    };
  }

  store.setSessionRuntimeStatus(sessionId, 'running');

  // Lock renewal interval
  const renewalInterval = setInterval(() => {
    try { store.renewSessionLock(sessionId, lockId, 600); } catch { /* best effort */ }
  }, 60_000);

  try {
    // Resolve session early — needed for workingDirectory and provider resolution
    const session = store.getSession(sessionId);
    const turnId = options?.turnId?.trim() || options?.sourceMessageId?.trim() || crypto.randomUUID();
    const turnStorage = getBridgeContext().turnStorage;
    const artifactDirectory = turnStorage?.getArtifactDirectory({ sessionId, turnId });
    const scratchDirectory = turnStorage?.getScratchDirectory({ sessionId, turnId });

    // Save user message — persist file attachments to disk using the same
    // <!--files:JSON--> format as the desktop chat route, so the UI can render them.
    const storedUserText = options?.storedUserText || text;
    let savedContent = storedUserText;
    let providerFiles = files;
    if (files && files.length > 0) {
      const workDir = binding.workingDirectory || session?.working_directory || '';
      try {
        const fileMeta = persistFileAttachmentsForHistory(files, { sessionId, turnId, workingDirectory: workDir });
        providerFiles = files.map((file, index) => ({
          ...file,
          size: fileMeta[index]?.size ?? file.size,
          filePath: fileMeta[index]?.filePath || file.filePath,
        }));
        savedContent = `<!--files:${JSON.stringify(fileMeta)}-->${storedUserText}`;
      } catch (err) {
        console.warn('[conversation-engine] Failed to persist file attachments:', err instanceof Error ? err.message : err);
        savedContent = `[${files.length} image(s) attached] ${storedUserText}`;
      }
    }
    store.addMessage(sessionId, 'user', savedContent);

    // Resolve provider
    let resolvedProvider: import('./host.js').BridgeApiProvider | undefined;
    const providerId = session?.provider_id || '';
    if (providerId && providerId !== 'env') {
      resolvedProvider = store.getProvider(providerId);
    }
    if (!resolvedProvider) {
      const defaultId = store.getDefaultProviderId();
      if (defaultId) resolvedProvider = store.getProvider(defaultId);
    }

    // Effective model
    const effectiveModel = binding.model || session?.model || store.getSetting('default_model') || undefined;

    // Permission mode from binding mode
    let permissionMode: string;
    switch (binding.mode) {
      case 'plan': permissionMode = 'plan'; break;
      case 'ask': permissionMode = 'default'; break;
      default: permissionMode = 'acceptEdits'; break;
    }

    // Load conversation history for context
    const groupTextOnly = options?.groupTextOnly === true;
    const historyLimit = groupTextOnly ? 0 : typeof options?.historyLimit === 'number'
      ? Math.max(0, Math.floor(options.historyLimit))
      : DEFAULT_HISTORY_LIMIT;
    const recentMsgs = historyLimit > 0
      ? store.getMessages(sessionId, { limit: historyLimit }).messages
      : [];
    const historyMsgs = recentMsgs.slice(0, -1).map(m => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));
    const historyTotalMaxChars = parseSettingInt(
      store.getSetting('bridge_context_history_max_chars'),
      DEFAULT_HISTORY_MAX_CHARS,
      1200,
    );
    const historyMessageMaxChars = parseSettingInt(
      store.getSetting('bridge_context_history_message_max_chars'),
      DEFAULT_HISTORY_MESSAGE_MAX_CHARS,
      120,
    );
    const compactHistory = compactConversationHistory(
      historyMsgs,
      historyTotalMaxChars,
      historyMessageMaxChars,
    );
    let executionRequirement = classifyExecutionRequirement({
      userText: options?.storedUserText || text,
      workingDirectory: binding.workingDirectory || session?.working_directory || undefined,
      files: providerFiles,
      memoryPlan: options?.memoryPlan,
      memoryIntentHandled: options?.memoryIntentHandled,
      messageKind: options?.messageKind,
      hasPreResolvedEvidence: options?.hasPreResolvedEvidence,
    });
    const standaloneAdvice = !groupTextOnly && options?.standaloneAdvice === true && options.responseOnly === true
      && executionRequirement.kind === 'none' && !providerFiles?.length && !options.cloudDocumentEvidence;
    const textOnly = standaloneAdvice || groupTextOnly;
    // Only the native request may affect mounts; retrieved history and injected evidence never grant access.
    const workspaceText = options?.storedUserText || text;
    const ownerProject = options?.ownerProject;
    const ownerAccess = ownerProject && !textOnly && !options?.responseOnly && !options?.cloudDocumentEvidence
      && ownerProject.bindingId === binding.id && ownerProject.sessionId === sessionId
      && ownerProject.actor.chatId === binding.chatId && ownerProject.actor.userId === options.memoryUserId
      && ownerProject.actor.messageId === options.sourceMessageId && binding.channelType === 'feishu' && binding.chatType === 'p2p'
      ? getBridgeContext().ownerDevelopment?.inspect(ownerProject) : undefined;
    const ownerDevelopment = !!ownerAccess && isDevelopmentRequest(workspaceText, executionRequirement.kind);
    if (ownerDevelopment && (executionRequirement.kind === 'none' || executionRequirement.kind === 'local_read_required')) {
      executionRequirement = { kind: 'tool_required', reason: 'current project development requires execution evidence',
        requiredToolFamilies: [], strictToolEvidence: true };
    }
    const notifyBlocked = async (reason: string): Promise<ConversationResult> => {
      const responseText = '未完成：' + reason;
      const result: ConversationResult = { responseText, tokenUsage: null, runSummary: {}, hasError: false,
        errorMessage: '', permissionRequests: [], sdkSessionId: null, shouldRefreshSession: false,
        executionEvidence: { ...emptyExecutionEvidence(executionRequirement), evidenceSatisfied: false } };
      await options?.onExecutionResult?.(result);
      store.addMessage(sessionId, 'assistant', responseText);
      return result;
    };
    if (ownerDevelopment && ownerAccess && ownerAccess.status !== 'writable') return notifyBlocked(ownerAccessBlocker(ownerAccess));
    const workspacePlan = resolveConversationWorkspacePlan({
      text: workspaceText,
      workingDirectory: binding.workingDirectory || session?.working_directory || undefined,
      requiresWrite: binding.mode !== 'plan' && !textOnly && !options?.responseOnly && !ownerProject && isWorkspaceWriteTurn(workspaceText),
      writablePrimaryProjectId: binding.mode === 'code' && ownerAccess?.status === 'writable' && ownerDevelopment
        ? ownerAccess.projectId : undefined,
    });
    if (ownerDevelopment && ownerAccess && workspacePlan.primaryWorkspace.accessMode !== 'read_write') {
      return notifyBlocked(ownerAccessBlocker(ownerAccess));
    }
    const agentHomeSections = await loadAgentHomePromptSections({
      query: groupTextOnly ? undefined : workspaceText,
      sessionId,
      channelType: binding.channelType,
      chatId: binding.chatId,
      userId: options?.memoryUserId,
      workingDirectory: groupTextOnly ? undefined : workspacePlan.primaryWorkspace.path,
    });
    const botBehavior = projectBotBehavior(agentHomeSections, options?.assistantDisplayName, textOnly || options?.responseOnly);
    const shouldRetrieveMemory = !groupTextOnly && shouldRetrieveMemoryForTurn(
      options?.memoryMode || 'auto',
      executionRequirement,
      options?.memoryPlan,
    );
    const retrievedMemory = shouldRetrieveMemory
      ? store.retrieveRelevantMemory({
        sessionId,
        channelType: binding.channelType,
        chatId: binding.chatId,
        userId: options?.memoryUserId,
        userDisplayName: options?.memoryUserDisplayName,
        workingDirectory: workspacePlan.primaryWorkspace.path,
        query: text,
        recentHistoryLimit: historyLimit,
      })
      : null;
    const retrievedFeishuHistory = shouldRetrieveMemory && binding.channelType === 'feishu' && store.retrieveRelevantFeishuHistory
      ? store.retrieveRelevantFeishuHistory({
        chatId: binding.chatId,
        query: text,
        limit: options?.memoryMode === 'recall' ? 4 : 2,
      })
      : null;
    const memoryPromptMaxChars = parseSettingInt(
      store.getSetting('bridge_memory_prompt_max_chars'),
      DEFAULT_MEMORY_PROMPT_MAX_CHARS,
      240,
    );
    const memoryPrompt = buildRetrievedMemoryPrompt(retrievedMemory, retrievedFeishuHistory, memoryPromptMaxChars);
    const executionRequirementPrompt = buildExecutionRequirementPrompt(executionRequirement);
    const additionalDirectories = workspacePlan.temporaryMounts.map((item) => item.path);

    const abortController = new AbortController();
    if (abortSignal) {
      if (abortSignal.aborted) {
        abortController.abort();
      } else {
        abortSignal.addEventListener('abort', () => abortController.abort(), { once: true });
      }
    }

    const recoveryRoutes = new Set<string>();
    const reserveRecoveryRoute = (route: string) => {
      if (abortController.signal.aborted || !route || recoveryRoutes.size >= 2 || recoveryRoutes.has(route)) return false;
      recoveryRoutes.add(route);
      return true;
    };
    const runAttempt = async (attempt: 'initial' | 'no_evidence_retry'): Promise<InternalConversationResult> => {
      if (ownerDevelopment && ownerProject && ownerAccess?.status === 'writable') {
        const current = getBridgeContext().ownerDevelopment?.inspect(ownerProject);
        if (current?.status !== 'writable' || current.fingerprint !== ownerAccess.fingerprint) {
          const responseText = '未完成：' + ownerAccessBlocker({ status: 'changed' });
          return { responseText, assistantStorageContent: responseText, tokenUsage: null, runSummary: {},
            hasError: false, errorMessage: '', permissionRequests: [], sdkSessionId: null, shouldRefreshSession: false,
            executionEvidence: { ...emptyExecutionEvidence(executionRequirement), evidenceSatisfied: false } };
        }
      }
      const retryPrompt = attempt === 'no_evidence_retry' ? buildNoEvidenceRetryPrompt(executionRequirement) : '';
      // Never reuse the ordinary channel/session prompt in a group without tools.
      // It may describe a workspace even when the provider has no actual mounts.
      const composedPrompt = groupTextOnly ? composePromptSections([
        { id: 'bridge.group-text', kind: 'policy', source: 'agent-architecture', priority: 5,
          content: getAgentPolicyPromptLines(['capability_router.group_text_only']).join('\n') },
        { id: 'group.behavior', kind: 'identity', source: 'agent-home', priority: 10,
          content: renderBotBehavior({ botBehavior }, '', true) },
        { id: 'group.document', kind: 'memory', source: 'channel.cloud_document', priority: 20,
          content: options?.cloudDocumentEvidence ? options.groupDocumentEvidence || '' : '' },
      ]) : standaloneAdvice ? composePromptSections([
        { id: 'channel.extra', kind: 'identity', source: 'channel.extra_system_prompt', priority: 10, content: options?.extraSystemPrompt || '' },
        ...agentHomeSections.filter(section => section.kind === 'identity' || section.kind === 'policy'),
        { id: 'session.base', kind: 'base', source: 'session.system_prompt', priority: 40, content: session?.system_prompt || '' },
        { id: 'bridge.advice', kind: 'policy', source: 'agent-architecture', priority: 50,
          content: getAgentPolicyPromptLines(['capability_router.standalone_advice']).join('\n') },
      ]) : buildBridgeScopedPrompt(binding, session?.system_prompt || undefined, [
        { id: 'channel.extra', kind: 'identity', source: 'channel.extra_system_prompt', priority: 10, content: options?.extraSystemPrompt || '' },
        ...agentHomeSections,
        ...(options?.additionalPromptSections || []),
        { id: 'memory.evidence', kind: 'memory', source: 'memory.retrieval', priority: 20, content: memoryPrompt },
        { id: 'execution.requirement', kind: 'execution', source: 'capability_router', priority: 30, content: executionRequirementPrompt },
        { id: 'execution.retry', kind: 'execution', source: 'capability_router.retry', priority: 31, content: retryPrompt },
      ], workspacePlan);
      const snapshotSections = options?.priorityTurnContext?.trim()
        ? [...composedPrompt.sections, {
          id: 'priority.context',
          kind: 'priority_context' as const,
          source: 'adapter.priority_turn_context',
          priority: 5,
          content: options.priorityTurnContext,
          injected: true,
        }]
        : composedPrompt.sections;
      if (!options?.cloudDocumentEvidence) recordPromptSnapshotSafely(store, createPromptSnapshot({
        sessionId,
        sections: snapshotSections,
        maxSectionChars: parseSettingInt(store.getSetting('bridge_prompt_snapshot_section_max_chars'), 8_000, 256),
        maxSnapshotChars: parseSettingInt(store.getSetting('bridge_prompt_snapshot_max_chars'), 40_000, 1_000),
      }));
    const providerOutcome: { failure?: ProviderTerminalFailure } = {};
    const stream = llm.streamChat({
      prompt: text,
      sessionId,
      sdkSessionId: !textOnly && attempt === 'initial' ? binding.sdkSessionId || undefined : undefined,
      forceFreshThread: textOnly || attempt !== 'initial' || !binding.sdkSessionId,
      standaloneAdvice: standaloneAdvice || undefined,
      groupTextOnly: options?.groupTextOnly || undefined,
      interactionMode: textOnly || options?.responseOnly ? 'response_only' : 'agent',
      model: effectiveModel,
      systemPrompt: composedPrompt.text,
      botBehavior,
      cloudDocumentEvidence: options?.cloudDocumentEvidence,
      priorityTurnContext: standaloneAdvice ? undefined : options?.priorityTurnContext,
      selectedWorkProfile: !textOnly && !options?.responseOnly && !options?.cloudDocumentEvidence
        && binding.channelType === 'feishu' && binding.chatType === 'p2p'
        ? agentHomeSections.find(section => section.id === 'agent-home.work-profile'
          && section.kind === 'memory' && section.selectedForQuery && section.content.length <= 700)?.content
        : undefined,
      workingDirectory: groupTextOnly ? undefined : workspacePlan.primaryWorkspace.path,
      additionalDirectories: textOnly ? [] : additionalDirectories,
      workspacePlan: textOnly ? undefined : workspacePlan,
      abortController,
      permissionMode: textOnly ? 'plan' : permissionMode,
      provider: resolvedProvider,
      conversationHistory: standaloneAdvice ? [] : compactHistory,
      files: providerFiles,
      turnId,
      artifactDirectory: textOnly ? undefined : artifactDirectory,
      scratchDirectory: textOnly ? undefined : scratchDirectory,
      sourceUserId: options?.memoryUserId,
      sourceUserDisplayName: options?.memoryUserDisplayName,
      sourceMessageId: options?.sourceMessageId,
      sourceChannelType: options?.sourceChannelType,
      sourceChatId: options?.sourceChatId,
      sourceThreadId: options?.sourceThreadId,
      replyPresentation: {
        replyStyleHint: getReplyStyleHintFromStore(),
      },
      executionRequirement,
      noEvidenceRetryAttempted: attempt === 'no_evidence_retry',
      reserveRecoveryRoute,
      onRuntimeStatusChange: (status: string) => {
        try { store.setSessionRuntimeStatus(sessionId, status); } catch { /* best effort */ }
      },
      onDeliveryLifecycle: options?.onDeliveryLifecycle,
      onProviderTerminalFailure: (failure) => {
        if (isProviderTerminalFailure(failure)) providerOutcome.failure = { ...failure };
      },
    });

    // Consume the stream server-side (replicate collectStreamResponse pattern).
    // Permission requests are forwarded immediately via the callback during streaming
    // because the stream blocks until permission is resolved — we can't wait until after.
      const attemptResult = await consumeStream(
        stream,
        sessionId,
        turnId,
        textOnly ? undefined : onPermissionRequest,
        textOnly || (attempt === 'initial' && requiresSuccessfulToolEvidence(executionRequirement)) ? undefined : onPartialText,
        textOnly ? undefined : onProgressText,
        onToolEvent,
        executionRequirement,
        attempt === 'no_evidence_retry',
        workspacePlan,
        textOnly,
      );
      const failure = providerOutcome.failure;
      if (failure && !abortController.signal.aborted && (attemptResult.hasError || failure.kind !== 'compatible_api')) {
        attemptResult.providerTerminalFailure = failure;
        if (failure.kind !== 'compatible_api') {
          // Progress text is not a final answer and must not become history for the next turn.
          const diagnosis = describeProviderTerminalFailure(failure);
          attemptResult.hasError = true;
          if (failure.kind === 'codex_sdk') {
            attemptResult.executionEvidence.replayBlocked = true;
            if (failure.reason === 'startup_failed') {
              // Startup cannot certify an artifact. A concurrent stream must not supply
              // either a recoverable output or an untrusted process error for this turn.
              attemptResult.recoverableArtifactIds = [];
              attemptResult.executionEvidence.evidenceSatisfied = false;
              attemptResult.errorMessage = diagnosis;
            }
          }
          attemptResult.errorMessage ||= diagnosis;
          attemptResult.responseText = '';
          attemptResult.assistantStorageContent = `未完成：${diagnosis}。`;
        }
      }
      return attemptResult;
    };

    let result = await runAttempt('initial');
    if (textOnly && !result.providerTerminalFailure && !abortController.signal.aborted) {
      const evidence = result.executionEvidence;
      const safe = !result.hasError && !evidence.toolUseCount && !evidence.toolResultCount && !evidence.permissionRequestCount
        ? standaloneAdviceReply(result.responseText) : null;
      const reply = safe || (options?.groupTextOnly
        ? '未完成：群聊权限仅允许文字回答，未接受工具或操作请求。'
        : '未完成：未获得可安全展示的纯文字回答。');
      result.responseText = reply;
      result.assistantStorageContent = reply;
      if (!safe) {
        result.hasError = true;
        result.errorMessage ||= reply;
        result.executionEvidence.evidenceSatisfied = false;
      }
    }
    const carriesPdf = providerFiles?.some((file) => file.type.trim().toLowerCase() === PDF_MEDIA_TYPE);
    const isTerminalProviderError = (candidate: ConversationResult) =>
      candidate.hasError && (carriesPdf || candidate.providerTerminalFailure);
    if (
      !result.hasError && !result.providerTerminalFailure && !options?.responseOnly && !textOnly
      && mayReplanWithoutEvidence(result.executionEvidence)
      && ((requiresSuccessfulToolEvidence(executionRequirement)
        && !isExecutionEvidenceSatisfied(executionRequirement, result.executionEvidence))
        || (executionRequirement.kind === 'tool_required' && isUnsupportedPermissionClaim(result.responseText)))
      && !hasDeferredBridgeExecutionAction(result.responseText)
      && !abortController.signal.aborted
      && reserveRecoveryRoute('fresh_evidence_plan')
    ) {
      result = await runAttempt('no_evidence_retry');
    }

    if (
      !isTerminalProviderError(result) && !result.hasError && !abortController.signal.aborted
      && shouldReplaceWithNoExecutionEvidenceText(
        executionRequirement,
        result.executionEvidence,
        result.responseText,
      )
    ) {
      const blockedText = !result.executionEvidence.toolUseCount && !result.executionEvidence.toolResultCount
        && isUnsupportedPermissionClaim(result.responseText)
        ? ownerDevelopment
          ? '未完成：当前项目已登记读写，本轮已按可写项目派发，但没有收到工具执行或拒绝写入的回执。无法确认是权限问题，无需重复申请项目权限。'
          : '未完成：没有收到工具返回的权限错误，暂时无法确认是权限问题。请先核对本次任务可用的工具和工作区。'
        : buildNoExecutionEvidenceText(executionRequirement, result.executionEvidence);
      result = {
        ...result,
        responseText: blockedText,
        hasError: false,
        errorMessage: '',
        assistantStorageContent: blockedText,
        assistantStorageTokenUsage: result.tokenUsage,
        executionEvidence: {
          ...result.executionEvidence,
          evidenceSatisfied: false,
          noEvidenceRetryAttempted: result.executionEvidence.noEvidenceRetryAttempted,
        },
      };
    }

    if (ownerDevelopment && !result.hasError && !result.providerTerminalFailure && !abortController.signal.aborted
      && result.executionEvidence.failedToolResultCount && !result.executionEvidence.evidenceSatisfied
      && result.executionEvidence.failedToolErrors?.some(error => /(?:EACCES|EPERM|Permission denied|access denied|read-only file system|拒绝访问|权限不足)/iu.test(error))
      && !result.responseText.includes('/access')) {
      const next = '发送 /access 核对当前项目；跨项目编辑请先发送“切换工作区”，拉取代码请发送 /pull 确认本次操作。';
      const responseText = [result.responseText.trim() || '未完成：工具返回访问受限。', next].join('\n\n');
      result = { ...result, responseText, assistantStorageContent: responseText };
    }
    if (!result.hasError && !result.responseText.trim()) {
      const blockedText = '未完成：模型没有返回可展示结果。';
      result = {
        ...result,
        responseText: blockedText,
        hasError: true,
        errorMessage: '模型没有返回可展示结果。',
        assistantStorageContent: blockedText,
        assistantStorageTokenUsage: result.tokenUsage,
        executionEvidence: {
          ...result.executionEvidence,
          evidenceSatisfied: false,
        },
      };
    }

    await options?.onExecutionResult?.(result);
    if (result.assistantStorageContent) {
      store.addMessage(sessionId, 'assistant', result.assistantStorageContent, result.assistantStorageTokenUsage ? JSON.stringify(result.assistantStorageTokenUsage) : null);
    }

    return result;
  } finally {
    clearInterval(renewalInterval);
    store.releaseSessionLock(sessionId, lockId);
    store.setSessionRuntimeStatus(sessionId, 'idle');
  }
}

export const _testOnly = {
  consumeStream,
  buildBridgeScopedSystemPrompt,
  buildBridgeScopedPrompt,
  resolveConversationWorkspacePlan,
  recordPromptSnapshotSafely,
  registerToolResultArtifactsSafely,
  attachManagedArtifactsToToolResult,
  persistFileAttachmentsForHistory,
  loadAgentHomePromptSections,
};

/**
 * Consume an SSE stream and extract response data.
 * Mirrors the collectStreamResponse() logic from chat/route.ts.
 */
async function consumeStream(
  stream: ReadableStream<string>,
  sessionId: string,
  turnId: string,
  onPermissionRequest?: OnPermissionRequest,
  onPartialText?: OnPartialText,
  onProgressText?: OnPartialText,
  onToolEvent?: OnToolEvent,
  executionRequirement?: ExecutionRequirement,
  noEvidenceRetryAttempted = false,
  workspacePlan?: TurnWorkspacePlan,
  standaloneAdvice = false,
): Promise<InternalConversationResult> {
  const { store } = getBridgeContext();
  const reader = stream.getReader();
  const contentBlocks: MessageContentBlock[] = [];
  let currentText = '';
  /** Monotonically accumulated text for streaming preview — never resets on tool_use. */
  let previewText = '';
  let provisionalPreview = '';
  let tokenUsage: TokenUsage | null = null;
  let runSummary: RunSummary = {};
  let hasError = false;
  const recoverableArtifactIds = new Set<string>();
  let errorMessage = '';
  const permissionRequests: PermissionRequestInfo[] = [];
  let capturedSdkSessionId: string | null = null;
  let shouldRefreshSession = false;
  const executionEvidence = emptyExecutionEvidence(executionRequirement, noEvidenceRetryAttempted);
  const seenToolNames = new Set<string>();
  const tools = new ToolEvidenceLedger();
  let assistantStorageContent = '';
  let assistantStorageTokenUsage: TokenUsage | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const lines = value.split('\n');
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;

        let event: SSEEvent;
        try {
          event = JSON.parse(line.slice(6));
        } catch {
          continue;
        }

        switch (event.type) {
          case 'preview_delta':
            if (onPartialText && event.data) {
              // This data never enters the response, history, or action parsing.
              provisionalPreview += event.data.slice(0, Math.max(0, 8192 - provisionalPreview.length));
              try { onPartialText(previewText + provisionalPreview); } catch { /* non-critical */ }
            }
            break;

          case 'text':
            provisionalPreview = '';
            currentText += event.data;
            if (onPartialText) {
              previewText += event.data;
              try { onPartialText(previewText); } catch { /* non-critical */ }
            }
            break;

          case 'progress':
            if (onProgressText && event.data) {
              previewText += event.data;
              try { onProgressText(previewText); } catch { /* non-critical */ }
            }
            break;

          case 'tool_use': {
            executionEvidence.replayBlocked = true;
            if (currentText.trim()) {
              contentBlocks.push({ type: 'text', text: currentText });
              currentText = '';
            }
            try {
              const toolData = JSON.parse(event.data);
              executionEvidence.toolUseCount += 1;
              if (!tools.observe(toolData.id, toolData.name, toolData.input)) break;
              contentBlocks.push({
                type: 'tool_use',
                id: toolData.id,
                name: toolData.name,
                input: toolData.input,
              });
              const toolName = String(toolData.name || '').trim();
              if (toolName && !seenToolNames.has(toolName)) {
                seenToolNames.add(toolName);
                executionEvidence.toolNames.push(toolName);
              }
              if (shouldRefreshForToolUse(String(toolData.name || ''), toolData.input)) {
                shouldRefreshSession = true;
              }
              if (onToolEvent) {
                try { onToolEvent(toolData.id, toolData.name, 'running', toolData.input); } catch { /* non-critical */ }
              }
            } catch { /* skip */ }
            break;
          }

          case 'tool_result': {
            executionEvidence.replayBlocked = true;
            try {
              const resultData = JSON.parse(event.data);
              const settled = tools.settle(resultData.tool_use_id, resultData.content, resultData.is_error);
              if (!settled) break;
              const { use: matchingToolUse, quality: resultQuality, evidenceName } = settled;
              const managedArtifacts = matchingToolUse && resultQuality.ok ? registerToolResultArtifactsSafely({
                sessionId,
                turnId,
                toolUseId: String(resultData.tool_use_id || ''),
                toolName: matchingToolUse.name,
                workspacePlan,
                content: resultData.content,
                isError: false,
              }) : [];
              const storedToolResultContent = managedArtifacts.length > 0
                ? attachManagedArtifactsToToolResult(resultData.content, managedArtifacts)
                : typeof resultData.content === 'string' ? resultData.content : JSON.stringify(resultData.content ?? null);
              if (matchingToolUse && resultQuality.ok) {
                for (const artifact of managedArtifacts) {
                  if (artifact.recoverableManagedOutput && recoverableArtifactIds.size <= 12) recoverableArtifactIds.add(artifact.id);
                }
              }
              if (matchingToolUse) {
                const challenge = extractFeishuCliUserAuthorizationChallenge({
                  toolUseId: String(resultData.tool_use_id || ''),
                  toolName: matchingToolUse.name,
                  toolInput: matchingToolUse.input,
                  toolResultContent: resultData.content,
                  toolResultIsError: !resultQuality.ok,
                });
                if (
                  challenge
                  && !(executionEvidence.feishuCliUserAuthorizationChallenges || [])
                    .some((item) => item.toolUseId === challenge.toolUseId)
                ) {
                  executionEvidence.feishuCliUserAuthorizationChallenges = [
                    ...(executionEvidence.feishuCliUserAuthorizationChallenges || []),
                    challenge,
                  ];
                }
              }
              const newBlock = {
                type: 'tool_result' as const,
                tool_use_id: resultData.tool_use_id,
                content: storedToolResultContent,
                is_error: !resultQuality.ok,
              };
              contentBlocks.push(newBlock);
              executionEvidence.toolResultCount += 1;
              if (!resultQuality.ok) {
                executionEvidence.failedToolResultCount += 1;
                const errorSummary = resultQuality.errorSummary;
                if (errorSummary && !(executionEvidence.failedToolErrors || []).includes(errorSummary)) {
                  executionEvidence.failedToolErrors = [
                    ...(executionEvidence.failedToolErrors || []),
                    errorSummary,
                  ].slice(0, 3);
                }
              } else {
                executionEvidence.successfulToolResultCount += 1;
                const names = executionEvidence.successfulToolNames ??= [];
                if (evidenceName && !names.includes(evidenceName)) names.push(evidenceName);
              }
              if (shouldRefreshForToolResult(resultData.content)) {
                shouldRefreshSession = true;
              }
              if (onToolEvent) {
                try {
                  onToolEvent(
                    resultData.tool_use_id,
                    '', // name not available in tool_result, adapter tracks by id
                    resultQuality.ok ? 'complete' : 'error',
                  );
                } catch { /* non-critical */ }
              }
            } catch { /* skip */ }
            break;
          }

          case 'permission_request': {
            executionEvidence.replayBlocked = true;
            try {
              const permData = JSON.parse(event.data);
              const perm: PermissionRequestInfo = {
                permissionRequestId: permData.permissionRequestId,
                toolName: permData.toolName,
                toolInput: permData.toolInput,
                suggestions: permData.suggestions,
              };
              permissionRequests.push(perm);
              executionEvidence.permissionRequestCount += 1;
              // Forward immediately — the stream blocks until the permission is
              // resolved, so we must send the IM prompt *now*, not after the stream ends.
              if (onPermissionRequest) {
                onPermissionRequest(perm).catch((err) => {
                  console.error('[conversation-engine] Failed to forward permission request:', err);
                });
              }
            } catch { /* skip */ }
            break;
          }

          case 'status': {
            try {
              const statusData = JSON.parse(event.data);
              // Status can only *veto* replay. It can never grant execution or success.
              if (statusData.toolExecutionStarted === true || statusData.replayBlocked === true
                || statusData.cleanupConfirmed === false) executionEvidence.replayBlocked = true;
              runSummary = mergeRunSummary(runSummary, statusData);
              const inputEvidenceReceipt = parseProviderInputEvidenceReceipt(statusData.inputEvidence);
              if (inputEvidenceReceipt) {
                executionEvidence.inputEvidenceProvider = inputEvidenceReceipt.provider;
                executionEvidence.acceptedInputEvidenceIds = Array.from(new Set([
                  ...(executionEvidence.acceptedInputEvidenceIds || []),
                  ...inputEvidenceReceipt.accepted.map((item) => item.id),
                ]));
                executionEvidence.acceptedInputEvidenceKinds = Array.from(new Set([
                  ...(executionEvidence.acceptedInputEvidenceKinds || []),
                  ...inputEvidenceReceipt.accepted.map((item) => item.kind),
                ]));
              }
              if (!standaloneAdvice && statusData.session_id) {
                capturedSdkSessionId = statusData.session_id;
                store.updateSdkSessionId(sessionId, statusData.session_id);
              }
              if (!standaloneAdvice && statusData.model) {
                store.updateSessionModel(sessionId, statusData.model);
              }
            } catch { /* skip */ }
            break;
          }

          case 'task_update': {
            try {
              const taskData = JSON.parse(event.data);
              if (!standaloneAdvice && taskData.session_id && taskData.todos) {
                store.syncSdkTasks(taskData.session_id, taskData.todos);
              }
            } catch { /* skip */ }
            break;
          }

          case 'error':
            hasError = true;
            errorMessage = event.data || 'Unknown error';
            break;

          case 'result': {
            try {
              const resultData = JSON.parse(event.data);
              if (resultData.usage) tokenUsage = resultData.usage;
              runSummary = mergeRunSummary(runSummary, resultData);
              if (resultData.is_error) hasError = true;
              if (!standaloneAdvice && resultData.session_id) {
                capturedSdkSessionId = resultData.session_id;
                store.updateSdkSessionId(sessionId, resultData.session_id);
              }
            } catch { /* skip */ }
            break;
          }

          // tool_output, tool_timeout, mode_changed, done — ignored for bridge
        }
      }
    }

    // Flush remaining text
    if (currentText.trim()) {
      contentBlocks.push({ type: 'text', text: currentText });
    }

    // Save assistant message
    if (contentBlocks.length > 0) {
      const hasToolBlocks = contentBlocks.some(
        (b) => b.type === 'tool_use' || b.type === 'tool_result'
      );
      const storedBlocks = hasToolBlocks ? contentBlocks.map(compactBlockForStorage) : contentBlocks;
      const content = hasToolBlocks
        ? JSON.stringify(storedBlocks)
        : storedBlocks
            .filter((b): b is Extract<MessageContentBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n\n')
            .trim();

      if (content) {
        assistantStorageContent = content;
        assistantStorageTokenUsage = tokenUsage;
      }
    }

    // Extract text-only response for IM delivery
    const responseText = contentBlocks
      .filter((b): b is Extract<MessageContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();

    executionEvidence.evidenceSatisfied = executionRequirement
      ? isExecutionEvidenceSatisfied(executionRequirement, executionEvidence)
      : true;

    return {
      responseText,
      tokenUsage,
      runSummary: {
        ...runSummary,
        ...(tokenUsage ? { tokenUsage: normalizeTokenUsage(tokenUsage) } : {}),
      },
      hasError,
      errorMessage,
      recoverableArtifactIds: [...recoverableArtifactIds],
      permissionRequests,
      sdkSessionId: capturedSdkSessionId,
      shouldRefreshSession,
      executionEvidence,
      assistantStorageContent,
      assistantStorageTokenUsage,
    };
  } catch (e) {
    // Best-effort save on stream error
    if (currentText.trim()) {
      contentBlocks.push({ type: 'text', text: currentText });
    }
    if (contentBlocks.length > 0) {
      const hasToolBlocks = contentBlocks.some(
        (b) => b.type === 'tool_use' || b.type === 'tool_result'
      );
      const storedBlocks = hasToolBlocks ? contentBlocks.map(compactBlockForStorage) : contentBlocks;
      const content = hasToolBlocks
        ? JSON.stringify(storedBlocks)
        : storedBlocks
            .filter((b): b is Extract<MessageContentBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n\n')
            .trim();
      if (content) {
        assistantStorageContent = content;
        assistantStorageTokenUsage = tokenUsage;
      }
    }

    const isAbort = e instanceof DOMException && e.name === 'AbortError'
      || e instanceof Error && e.name === 'AbortError';

    executionEvidence.evidenceSatisfied = executionRequirement
      ? isExecutionEvidenceSatisfied(executionRequirement, executionEvidence)
      : true;

    return {
      responseText: '',
      tokenUsage,
      runSummary: {
        ...runSummary,
        ...(tokenUsage ? { tokenUsage: normalizeTokenUsage(tokenUsage) } : {}),
      },
      hasError: true,
      errorMessage: isAbort ? 'Task stopped by user' : (e instanceof Error ? e.message : 'Stream consumption error'),
      recoverableArtifactIds: [...recoverableArtifactIds],
      permissionRequests,
      sdkSessionId: capturedSdkSessionId,
      shouldRefreshSession,
      executionEvidence,
      assistantStorageContent,
      assistantStorageTokenUsage,
    };
  }
}
