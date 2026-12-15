import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { describeProviderTerminalFailure, describeWorkspaceReviewAvailability, type RuntimeIsolationFailure, type RuntimeIsolationFailureDetail, type RuntimeMcpFailure, type StreamChatParams, type TurnStorageHost } from 'claude-to-im/host';
import { isDangerousInput, isPathWithinAllowedRoots, splitWorkspacePathList } from 'claude-to-im/policy';
import { resolveModelApiToolStepLimit } from '@codex-im-suite/contracts/model-api';

import { CTI_HOME, type Config } from './config.js';
import {
  assessExecutorInteraction,
  assessIgnisInteraction,
  assessMcpInteraction,
  canExecuteMutatingFastPath,
  getExecutorCommandRisk,
  type ExecutionRisk,
  inferIgnisFastIntent,
  inferMcpFastIntent,
  matchDirectMcpToolCall,
} from './fast-path-intent.js';
import type { PendingPermissions } from './permission-gateway.js';
import { LocalModelRequestError, OllamaProvider, type LocalModelMessage } from './local-llm-provider.js';
import { McpBridge, type McpManifestRecord } from './mcp-bridge.js';
import { resolveProviderWorkspace, resolveWorkspaceSandboxMode } from './provider-workspace.js';
import { runRuntimeShell, RuntimeProcessError } from './runtime-process.js';
import { makeRuntimeIsolationFailure, WindowsIsolationClientError } from './windows-isolation-client.js';
import { downloadIgnisAssets, resolveIgnisAssetReference, type IgnisDownloadedAssets } from './ignis-asset-download.js';
import { exportIsolatedAsset, IsolatedAssetExportError } from './isolated-asset-export.js';
import type {
  ConservativeRouteDecision,
  LocalRouteProtocolResult,
  LocalTaskKind,
} from './local-llm-router.js';
import { LOCAL_PROFILE_DECISION } from './local-llm-router.js';
import {
  appendLocalLlmRouteSummary,
  appendLocalLlmExecutionSummary,
  buildLocalProfileHitPatch,
  readLocalLlmStatus,
  type LocalLlmExecutionSummary,
  type LocalRouterMode,
} from './local-llm-status.js';
import { TurnToolExecutor, buildTurnToolAccess, readMcpReadinessFailure } from './turn-tool-executor.js';
import { buildVisibleToolOutcomeFallback, buildCtiFinalToolResponseEnvelope, collectJsonToolArtifacts, hasRequiredJsonToolArtifacts, type JsonToolRequest, type JsonToolResult } from './local-agent-tool-protocol.js';
import { parseStrictJsonRecord } from './strict-json-record.js';
import { sseEvent } from './sse-utils.js';
import { createRuntimeTurnStorage, RuntimeTurnStorage, stageProviderInputFiles } from './turn-storage.js';
import { createIsolatedLocalToolTurn, IsolatedToolRuntimeSnapshot, readIsolatedToolTerminalFailure, settleIsolatedToolFailure, type IsolatedLocalToolTurn } from './isolated-turn-tools.js';
import { MAX_SHELL_ARTIFACT_FILES } from './shell-artifact-checkpoint.js';
import { createToolTurnDeadline, createToolTurnDeadlineFailure, readToolTurnIsolationFailure, type ToolTurnDeadline } from './tool-turn-deadline.js';

type LocalExecutionAction = 'answer_only' | 'run_shell' | 'edit_file' | 'multi_step';
type LocalExecutionStepType = 'shell_command' | 'shell_artifact' | 'read_file' | 'write_file' | 'search_text';

interface LocalExecutionStepBase {
  type: LocalExecutionStepType;
  reason?: string;
  requiresPermission?: boolean;
}

type ShellCommandStep = LocalExecutionStepBase & { command: string } & (
  { type: 'shell_command' } | { type: 'shell_artifact'; artifactPaths: string[] }
);

function isShellStep(step: LocalExecutionStep): step is ShellCommandStep {
  return step.type === 'shell_command' || step.type === 'shell_artifact';
}

interface ReadFileStep extends LocalExecutionStepBase {
  type: 'read_file';
  path: string;
}

interface WriteFileStep extends LocalExecutionStepBase {
  type: 'write_file';
  path: string;
  content: string;
}

interface SearchTextStep extends LocalExecutionStepBase {
  type: 'search_text';
  path: string;
  pattern: string;
}

type LocalExecutionStep = ShellCommandStep | ReadFileStep | WriteFileStep | SearchTextStep;

interface LocalExecutionPlan {
  action: LocalExecutionAction;
  reason: string;
  taskKind: LocalTaskKind;
  steps: LocalExecutionStep[];
  safetyFlags: string[];
  finalReplyMode: string;
}

interface StepExecutionResult {
  step: LocalExecutionStep;
  success: boolean;
  output: string;
  isError?: boolean;
  isolationFailure?: RuntimeIsolationFailureDetail;
  artifacts?: ReturnType<typeof collectJsonToolArtifacts>;
}

interface LocalAgentHandleContext {
  mode: LocalRouterMode;
  conservative: ConservativeRouteDecision;
  route?: LocalRouteProtocolResult;
}

interface LocalAgentHandleResult {
  handled: boolean;
  fallbackToCodex?: boolean;
  fallbackReason?: string;
}

interface IgnisSessionState {
  sessionId?: string;
  turnId?: string;
  canvasId?: string;
  fileIds?: string[];
  updatedAt: string;
}

type IgnisSessionStore = Record<string, IgnisSessionState>;
type IgnisIntent = 'status' | 'skills' | 'result' | 'wait' | 'history' | 'resume' | 'generate';

interface IgnisAssetPipelineResult {
  ok: boolean;
  note: string;
  files: string[];
  artifactIds: string[];
}

const SHELL_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 4000;
const MAX_SEARCH_RESULTS = 40;
const IGNIS_SESSION_STATE_PATH = path.join(CTI_HOME, 'runtime', 'ignis-sessions.json');
const IGNIS_FILE_ID_PATTERN = /\b[A-Za-z0-9_-]{4,}\.(?:png|jpe?g|webp|gif|mp4|mov|glb|gltf|fbx|obj|zip|pdf|md|wav|mp3)\b/gi;
const IGNIS_GENERATION_WAIT_MS = Math.max(30_000, Number.parseInt(process.env.CTI_IGNIS_GENERATION_WAIT_MS || '300000', 10) || 300_000);
const IGNIS_REPLY_FILE_MAX_BYTES = Math.max(1, Number.parseInt(process.env.CTI_IGNIS_REPLY_FILE_MAX_BYTES || String(30 * 1024 * 1024), 10) || 30 * 1024 * 1024);

export function resolveIgnisArtifactDirectoryForTurn(
  params: Pick<StreamChatParams, 'sessionId' | 'turnId' | 'sourceMessageId' | 'artifactDirectory'>,
  turnStorage: Pick<TurnStorageHost, 'getArtifactDirectory'>,
): string {
  const turnId = params.turnId || params.sourceMessageId || crypto.randomUUID();
  const artifactDirectory = params.artifactDirectory?.trim()
    ? path.resolve(params.artifactDirectory)
    : path.resolve(turnStorage.getArtifactDirectory({ sessionId: params.sessionId, turnId }));
  return path.join(artifactDirectory, 'ignis');
}

export function registerProviderOutputArtifacts(
  turnStorage: Pick<TurnStorageHost, 'registerArtifacts'>,
  params: Pick<StreamChatParams, 'sessionId' | 'turnId' | 'sourceMessageId'>,
  filePaths: string[],
  toolName: string,
): string[] {
  if (!turnStorage.registerArtifacts || filePaths.length === 0) return [];
  const records = turnStorage.registerArtifacts({
    sessionId: params.sessionId,
    turnId: params.turnId || params.sourceMessageId || crypto.randomUUID(),
    files: uniq(filePaths).map((filePath) => ({ filePath })),
    source: { kind: 'provider_output', toolName },
  });
  return uniq(records.map((record) => record.id));
}

function truncateText(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function readIgnisSessionStore(): IgnisSessionStore {
  try {
    if (!fs.existsSync(IGNIS_SESSION_STATE_PATH)) return {};
    const raw = fs.readFileSync(IGNIS_SESSION_STATE_PATH, 'utf-8');
    return JSON.parse(raw) as IgnisSessionStore;
  } catch {
    return {};
  }
}

function writeIgnisSessionStore(store: IgnisSessionStore): void {
  fs.mkdirSync(path.dirname(IGNIS_SESSION_STATE_PATH), { recursive: true });
  const tmp = `${IGNIS_SESSION_STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
  fs.renameSync(tmp, IGNIS_SESSION_STATE_PATH);
}

function collectIgnisValues(value: unknown, keyName: string, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectIgnisValues(item, keyName, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (key === keyName && typeof nested === 'string' && nested.trim()) out.add(nested.trim());
    if (key === `${keyName}s` && Array.isArray(nested)) {
      for (const item of nested) {
        if (typeof item === 'string' && item.trim()) out.add(item.trim());
      }
    }
    collectIgnisValues(nested, keyName, out);
  }
}

function addIgnisStringArray(value: unknown, out: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) out.add(item.trim());
  }
}

function collectIgnisGeneratedFileIds(payload: unknown): string[] {
  const root = getIgnisDataObject(payload);
  const out = new Set<string>();
  const artifactSummary = root.artifact_summary;
  if (artifactSummary && typeof artifactSummary === 'object') {
    collectIgnisValues(artifactSummary, 'file_id', out);
  }
  const artifacts = root.artifacts;
  if (artifacts) collectIgnisValues(artifacts, 'file_id', out);

  const toolSummary = root.tool_summary;
  if (toolSummary && typeof toolSummary === 'object') {
    const calls = (toolSummary as Record<string, unknown>).calls;
    if (Array.isArray(calls)) {
      for (const call of calls) {
        if (!call || typeof call !== 'object') continue;
        addIgnisStringArray((call as Record<string, unknown>).output_file_ids, out);
      }
    }
  }

  const toolTrace = root.tool_trace;
  if (Array.isArray(toolTrace)) {
    for (const event of toolTrace) {
      if (!event || typeof event !== 'object') continue;
      if ((event as Record<string, unknown>).type !== 'agent_tool_result') continue;
      const eventPayload = (event as Record<string, unknown>).payload;
      if (!eventPayload || typeof eventPayload !== 'object') continue;
      const content = (eventPayload as Record<string, unknown>).content;
      if (typeof content !== 'string' || !content.trim()) continue;
      try {
        const parsedContent = JSON.parse(content) as unknown;
        collectIgnisValues(parsedContent, 'file_id', out);
      } catch {
        // Ignore non-JSON tool result content.
      }
    }
  }

  if (out.size > 0) return [...out];

  const fallback = new Set<string>();
  collectIgnisValues(root, 'file_id', fallback);
  const inputFileIds = new Set<string>();
  const input = root.input;
  if (input && typeof input === 'object') {
    addIgnisStringArray((input as Record<string, unknown>).file_ids, inputFileIds);
  }
  return [...fallback].filter((id) => !inputFileIds.has(id));
}

function parseIgnisToolPayload(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed) as unknown;
  if (Array.isArray(parsed) && parsed.length > 0) {
    const first = parsed[0];
    if (first && typeof first === 'object' && 'text' in first && typeof (first as { text?: unknown }).text === 'string') {
      return JSON.parse(String((first as { text: string }).text));
    }
  }
  return parsed;
}

function extractIgnisSummary(payload: unknown): { turnIds: string[]; sessionIds: string[]; canvasIds: string[]; fileIds: string[] } {
  const turnIds = new Set<string>();
  const sessionIds = new Set<string>();
  const canvasIds = new Set<string>();
  collectIgnisValues(payload, 'turn_id', turnIds);
  collectIgnisValues(payload, 'session_id', sessionIds);
  collectIgnisValues(payload, 'canvas_id', canvasIds);
  return {
    turnIds: [...turnIds],
    sessionIds: [...sessionIds],
    canvasIds: [...canvasIds],
    fileIds: collectIgnisGeneratedFileIds(payload),
  };
}

function uniq(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function extractIgnisFileIds(text: string): string[] {
  return uniq(Array.from(text.matchAll(IGNIS_FILE_ID_PATTERN)).map((match) => match[0]));
}

function isIgnisImageFileId(fileId: string): boolean {
  return /\.(?:png|jpe?g|webp|gif)$/i.test(fileId);
}

function isIgnisModelFileId(fileId: string): boolean {
  return /\.(?:glb|gltf|fbx|obj|usdz|zip)$/i.test(fileId);
}

function isIgnisReplayRequest(prompt: string): boolean {
  const text = prompt.trim();
  if (!text) return false;
  const mentionsIgnis = /\bignis\b/i.test(text);
  const asksReplay = /(再发|重发|补发|重新发|发我一下|发我一份|回传|给我看|下载链接|文件链接)/i.test(text);
  const referencesPrevious = /(上次|上一个|上一轮|上一版|刚才|之前|前面|上回|最近)/i.test(text);
  const mentionsGeneratedAsset = /(结果|文件|图片|图像|视频|模型|glb|gltf|fbx|素材|asset)/i.test(text);
  return asksReplay && (mentionsIgnis || referencesPrevious || mentionsGeneratedAsset);
}

function pickIgnisReplayFileIds(fileIds: string[], prompt: string): string[] {
  const ids = uniq(fileIds);
  if (ids.length === 0) return [];
  const modelIds = ids.filter(isIgnisModelFileId);
  const imageIds = ids.filter(isIgnisImageFileId);

  if (/(模型|3d|3d模型|glb|gltf|fbx|obj|usdz)/i.test(prompt) && modelIds.length > 0) {
    return modelIds.slice(-4);
  }
  if (/(贴图|纹理|材质|texture|png|jpg|jpeg|webp|gif)/i.test(prompt) && imageIds.length > 0) {
    return imageIds.slice(-8);
  }
  if (/(图片|图像|原画|概念图|截图)/i.test(prompt) && imageIds.length > 0) {
    return imageIds.slice(-4);
  }
  if (modelIds.length > 0) return modelIds.slice(-4);
  return ids.slice(-4);
}

function hasIgnisPriorAssetReference(prompt: string): boolean {
  return /(该|这张|这幅|这个|这个图|这张图|上图|上一张|上一版|上一轮|刚才|方才|前面|参考图|原图|草坛|花坛)/i.test(prompt);
}

function hasIgnisSessionReuseLanguage(prompt: string): boolean {
  return /(继续|延续|上一版|上一轮|改一下|保留|同风格|基于刚才|基于上图|再来|换成|调整|沿用)/i.test(prompt);
}

function pickIgnisReferenceFileIds(state: IgnisSessionState | undefined, prompt: string): string[] {
  const ids = uniq(state?.fileIds || []);
  if (ids.length === 0) return [];
  const imageIds = ids.filter(isIgnisImageFileId);
  if (imageIds.length > 0) return imageIds.slice(-1);
  if (/(模型|3d|3d model|glb|gltf|fbx|obj)/i.test(prompt)) {
    return ids.filter((id) => !/\.(?:glb|gltf|fbx|obj)$/i.test(id)).slice(-1);
  }
  return ids.slice(-1);
}

function extractIgnisTurnId(text: string): string | undefined {
  const match = text.match(/\bturn[_-]?id[:：]?\s*([A-Za-z0-9_-]{8,})\b/i) || text.match(/\bturn_[A-Za-z0-9_-]+\b/i);
  return match ? (match[1] || match[0]) : undefined;
}

function getIgnisDataObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {};
  const raw = payload as Record<string, unknown>;
  if (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) {
    return raw.data as Record<string, unknown>;
  }
  return raw;
}

function getIgnisStatus(payload: unknown): string {
  const data = getIgnisDataObject(payload);
  return typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
}

function isIgnisTerminalStatus(status: string): boolean {
  return /^(completed|failed|error|cancelled|canceled)$/i.test(status);
}

function parseIgnisHistoryLimit(prompt: string): number {
  const explicit = prompt.match(/(?:最近|近|latest|last|limit)\s*(\d{1,2})\s*(?:次|条|个|轮)?/i)
    || prompt.match(/(?:列出|整理|查看|检查).{0,8}(\d{1,2})\s*(?:次|条|个|轮)/i);
  const value = explicit ? Number.parseInt(explicit[1], 10) : Number.NaN;
  if (Number.isFinite(value) && value > 0) return Math.min(value, 20);
  if (/(最近几次|最近几轮|最近记录|最近列表|整理成列表|整理列表|列个列表)/i.test(prompt)) return 5;
  return 10;
}

function makeCtiFinalReply(text: string, assets: IgnisDownloadedAssets = { images: [], files: [], links: [], localFiles: [] }): string {
  const kind = assets.images.length > 0 && assets.files.length > 0
    ? 'mixed'
    : assets.images.length > 0
      ? 'image'
      : assets.files.length > 0
        ? 'file'
        : 'text';
  return [
    '```cti-final',
    JSON.stringify({
      kind,
      text,
      images: uniq(assets.images),
      files: uniq(assets.files),
      reply_mode: 'plain',
    }),
    '```',
  ].join('\n');
}

function firstNonEmptyLine(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || '';
}

function formatIgnisTimeLabel(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '未知时间';
  const normalized = value.trim().endsWith('Z') ? value.trim() : `${value.trim()}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value.trim();
  return date.toLocaleString('zh-CN', { hour12: false });
}

function shortenIgnisId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const trimmed = value.trim();
  return trimmed.length <= 16 ? trimmed : `${trimmed.slice(0, 8)}...${trimmed.slice(-6)}`;
}

function extractIgnisHistoryTurns(payload: unknown): Array<Record<string, unknown>> {
  const data = getIgnisDataObject(payload);
  const turns = data.turns;
  if (!Array.isArray(turns)) return [];
  return turns.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
}

function wantsIgnisAssetPipeline(prompt: string): boolean {
  return /(fbx|贴图|材质|纹理|textures?|拆分|拆成|导出|资产包|asset\s*pipeline|unity\s*包|unity包)/i.test(prompt)
    && /(模型|3d|glb|gltf|ignis|资源|asset)/i.test(prompt);
}

function wantsIgnisAssetZip(prompt: string): boolean {
  if (/(不打包|不用打包|不要打包|单独|分别|分开发)/i.test(prompt)) return false;
  return /(打包|压缩|zip|整包|包成|一个包|资产包)/i.test(prompt);
}

function isIgnisModelAsset(filePath: string): boolean {
  return /\.(glb|gltf)$/i.test(filePath);
}

function extractJsonObject(raw: string): string {
  const text = raw.trim();
  const start = text.indexOf('{');
  if (start === -1) throw new Error('执行计划缺少 JSON 对象');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  throw new Error('执行计划 JSON 不完整');
}

function toTaskKind(value: string | undefined, fallback: LocalTaskKind): LocalTaskKind {
  const valid: LocalTaskKind[] = ['chat', 'light_chat', 'explain', 'summarize', 'config_help', 'command_draft', 'script_draft', 'code_explain', 'tool_request', 'repo_query', 'unity_like', 'blender_like', 'doc_like'];
  return valid.includes(value as LocalTaskKind) ? (value as LocalTaskKind) : fallback;
}

function tryConvertRipgrepCommand(command: string): SearchTextStep | null {
  const normalized = command.trim();
  if (!/^(?:&\s*)?(?:rg|rg\.exe)\b/i.test(normalized)) return null;

  const quotedPattern = normalized.match(/"([^"]+)"/);
  if (!quotedPattern?.[1]?.trim()) return null;

  const afterPattern = normalized.slice((quotedPattern.index || 0) + quotedPattern[0].length).trim();
  const explicitPath = afterPattern
    .split(/\s+/)
    .map((item) => item.trim())
    .find((item) => item && !item.startsWith('-') && !/[|;&<>]/.test(item));

  return {
    type: 'search_text',
    path: explicitPath || '.',
    pattern: quotedPattern[1].trim(),
    reason: '将 rg 检索转换为内置 search_text，避免本机 rg.exe 被系统拒绝执行',
    requiresPermission: false,
  };
}

export class LocalAgentProvider {
  private readonly mcpBridge: McpBridge;
  private readonly toolExecutor: TurnToolExecutor;

  constructor(
    private readonly config: Config,
    private readonly pendingPerms: PendingPermissions,
    private readonly localProvider: OllamaProvider,
    private readonly turnStorage: TurnStorageHost = createRuntimeTurnStorage(config),
  ) {
    this.mcpBridge = new McpBridge(config);
    this.toolExecutor = new TurnToolExecutor(this.mcpBridge);
  }

  canHandleIgnisFastPath(params: StreamChatParams): boolean {
    const hasFiles = Boolean(params.files?.length);
    const assessment = assessIgnisInteraction(params.prompt, hasFiles);
    if (assessment.interactionIntent === 'explain') return false;
    return inferIgnisFastIntent(params.prompt, hasFiles, assessment) !== null;
  }

  async handleIgnisFastPath(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    mode: LocalRouterMode,
  ): Promise<LocalAgentHandleResult> {
    const hasFiles = Boolean(params.files?.length);
    const assessment = assessIgnisInteraction(params.prompt, hasFiles);
    const intent = inferIgnisFastIntent(params.prompt, hasFiles, assessment);
    if (!intent) {
      return { handled: false, fallbackToCodex: true, fallbackReason: 'Ignis fast-path preflight rejected' };
    }

    const manifest = this.mcpBridge.resolveManifestByHint('ignis');
    if (!manifest) {
      const text = '未找到 Ignis MCP manifest。请确认 config/mcp.d/ignis-mcp.json 已安装。';
      this.recordIgnisSummary(mode, false, text);
      this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(text), true);
      return { handled: true, fallbackToCodex: false, fallbackReason: 'Ignis MCP manifest missing' };
    }

    // Even status currently may start the service and invoke ignis_skills.
    // It therefore needs execution admission rather than a file-read grant.
    const admission = this.toolExecutor.admitMcp(manifest, { access: buildTurnToolAccess(params), signal: params.abortController?.signal }, true);
    if (admission) {
      const text = `未完成：Ignis 工作区准入失败（${admission}）。`;
      this.recordIgnisSummary(mode, false, text);
      this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(text), true);
      return { handled: true, fallbackToCodex: false, fallbackReason: text };
    }
    const health = await this.ensureIgnisMcpOnline(manifest, params.abortController?.signal);
    params.abortController?.signal.throwIfAborted();
    if (!health.ok) {
      const text = `Ignis MCP 不可用：${health.message}`;
      this.recordIgnisSummary(mode, false, text);
      this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(text), true);
      return { handled: true, fallbackToCodex: false, fallbackReason: health.message };
    }

    if (intent === 'status') {
      const reply = await this.buildIgnisStatusReply(manifest, health, params);
      this.recordIgnisSummary(mode, true, reply);
      this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(reply), false);
      return { handled: true };
    }

    if (intent === 'history' && !this.resolveIgnisHistorySessionId(params.sessionId)) {
      const reply = '还没有可用的 Ignis 最近记录。先提交过一次 Ignis 任务后，我才能按最近几次整理列表。';
      this.recordIgnisSummary(mode, true, reply);
      this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(reply), false);
      return { handled: true };
    }

    if (intent === 'result') {
      const replay = await this.tryReplayIgnisStoredResult(params);
      if (replay) {
        this.recordIgnisSummary(mode, true, replay.reply);
        this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(replay.reply, replay.assets), false);
        return { handled: true };
      }
      const replayState = this.resolveIgnisReplayState(params.sessionId);
      if (!extractIgnisTurnId(params.prompt) && !replayState?.turnId && !replayState?.sessionId) {
        const reply = '还没有可回传的 Ignis 结果。先提交过一次 Ignis 任务后，再发“重发上次结果”才有内容。';
        this.recordIgnisSummary(mode, true, reply);
        this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(reply), false);
        return { handled: true };
      }
    }

    try {
      const { toolName, args } = this.buildIgnisToolCall(params, intent);
      if (toolName === 'ignis_ask' && params.files?.length) {
        const attachments = (args.attachments as string[] | undefined) || [];
        attachments.push(...stageProviderInputFiles(this.turnStorage, {
          sessionId: params.sessionId,
          turnId: params.turnId || params.sourceMessageId || crypto.randomUUID(),
          files: params.files,
        }));
        args.attachments = attachments;
      }

      const result = await this.callIgnisTurnTool(manifest, toolName, args, params);
      if (!result.ok) throw new Error(result.error || result.content || `${toolName} failed`);
      const resultText = result.content;
      const parsed = parseIgnisToolPayload(resultText);
      this.updateIgnisSessionState(params.sessionId, parsed);
      let finalPayload = parsed;
      let timedOut = false;
      let waitMessage = '';
      if (toolName === 'ignis_ask') {
        const waitResult = await this.waitForIgnisCompletion(manifest, parsed, params);
        if (waitResult.payload) {
          finalPayload = waitResult.payload;
          this.updateIgnisSessionState(params.sessionId, finalPayload);
        }
        timedOut = waitResult.timedOut;
        waitMessage = waitResult.message || '';
      }
      const assets = await this.downloadIgnisAssets(extractIgnisSummary(finalPayload).fileIds, params);
      const pipeline = toolName === 'ignis_ask' && intent === 'generate' && !timedOut && wantsIgnisAssetPipeline(params.prompt)
        ? await this.runIgnisAssetPipeline(params, assets)
        : undefined;
      if (pipeline) {
        assets.files.push(...pipeline.files);
        assets.managedArtifactIds = pipeline.artifactIds;
      }
      params.abortController?.signal.throwIfAborted();
      try {
        const originals = registerProviderOutputArtifacts(
          this.turnStorage,
          params,
          uniq(assets.localFiles).filter((filePath) => fs.existsSync(filePath)),
          'ignis',
        );
        assets.managedArtifactIds = [...(assets.managedArtifactIds ?? []), ...originals];
      } catch (error) {
        console.warn('[local-agent-provider] Ignis artifact registration failed:', error instanceof Error ? error.message : error);
      }
      const replyBase = this.formatIgnisReply(toolName, finalPayload, resultText, { intent, timedOut, waitMessage, assets });
      const incomplete = pipeline?.ok === false;
      const reply = incomplete ? `${pipeline.note}\n\n${replyBase}` : pipeline?.note ? `${replyBase}\n\n${pipeline.note}` : replyBase;
      this.recordIgnisSummary(mode, !incomplete, reply);
      this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(reply, assets), incomplete);
      return { handled: true };
    } catch (error) {
      params.abortController?.signal.throwIfAborted();
      if (error instanceof RuntimeProcessError) throw error;
      const text = `Ignis 调用失败：${error instanceof Error ? error.message : String(error)}`;
      this.recordIgnisSummary(mode, false, text);
      this.emitTerminalResponse(controller, params.sessionId, makeCtiFinalReply(text), true);
      return { handled: true, fallbackToCodex: false, fallbackReason: text };
    }
  }

  private async ensureIgnisMcpOnline(manifest: McpManifestRecord, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
    let health = await this.mcpBridge.checkHealth(manifest, { signal });
    if (health.ok) return health;
    const start = await this.mcpBridge.startService(manifest, { signal });
    if (!start.ok) return { ok: false, message: start.message };
    const deadline = Date.now() + 20000;
    do {
      await delay(1000, undefined, { signal });
      health = await this.mcpBridge.checkHealth(manifest, { signal });
      if (health.ok) return health;
    } while (Date.now() < deadline);
    return health.ok ? health : { ok: false, message: health.message || start.message };
  }

  private async callIgnisTurnTool(manifest: McpManifestRecord, tool: string, args: Record<string, unknown>, params: StreamChatParams, timeoutMs?: number) {
    const result = await this.toolExecutor.execute({ action: 'tool_request', tool: 'mcp_call', args: {
      manifestHint: manifest.id, tool, arguments: args,
    } }, { access: buildTurnToolAccess(params), signal: params.abortController?.signal, timeoutMs });
    const data = result.data as { result?: unknown } | undefined;
    return { ok: result.ok, content: typeof data?.result === 'string' ? data.result : '', error: result.error };
  }

  private async buildIgnisStatusReply(manifest: McpManifestRecord, health: { ok: boolean; message: string }, params: StreamChatParams): Promise<string> {
    let tools: string[] = [];
    let cliOk = false;
    let cliError = '';
    try {
      tools = await this.toolExecutor.listMcpTools(manifest, { access: buildTurnToolAccess(params), signal: params.abortController?.signal });
      const result = await this.callIgnisTurnTool(manifest, 'ignis_skills', { limit: 1 }, params);
      if (!result.ok) throw new Error(result.error || 'Ignis status tool failed');
      cliOk = true;
    } catch (error) {
      params.abortController?.signal.throwIfAborted();
      cliError = error instanceof Error ? error.message : String(error);
    }

    const lines = [
      cliOk && health.ok ? 'Ignis 已安装并可用。' : 'Ignis 当前未完全可用。',
      `MCP: ${health.message}`,
      `工具: ${tools.length > 0 ? `${tools.length} 个` : '未获取到'}`,
      `CLI/config: ${cliOk ? '正常' : `异常：${truncateText(cliError, 180)}`}`,
    ];
    if (cliOk) {
      lines.push('生成任务请明确说“用 Ignis 生成/画/做图片、视频或模型”。');
    }
    return lines.join('\n');
  }

  private async waitForIgnisCompletion(
    manifest: McpManifestRecord,
    submittedPayload: unknown,
    params: StreamChatParams,
  ): Promise<{ payload?: unknown; timedOut: boolean; message?: string }> {
    const summary = extractIgnisSummary(submittedPayload);
    const turnId = summary.turnIds[0];
    if (!turnId) return { timedOut: false };
    const submitStatus = getIgnisStatus(submittedPayload);
    if (submitStatus && isIgnisTerminalStatus(submitStatus)) return { payload: submittedPayload, timedOut: false };
    try {
      const waitResult = await this.callIgnisTurnTool(manifest, 'ignis_wait', {
        turn_id: turnId,
        timeout_ms: IGNIS_GENERATION_WAIT_MS,
      }, params, IGNIS_GENERATION_WAIT_MS + 5000);
      if (!waitResult.ok) throw new Error(waitResult.error || waitResult.content || 'ignis_wait failed');
      return { payload: parseIgnisToolPayload(waitResult.content), timedOut: false };
    } catch (error) {
      params.abortController?.signal.throwIfAborted();
      return {
        timedOut: true,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async downloadIgnisAssets(fileIds: string[], params: StreamChatParams): Promise<IgnisDownloadedAssets> {
    return downloadIgnisAssets({ fileIds, assetDirectory: resolveIgnisArtifactDirectoryForTurn(params, this.turnStorage),
      deliveryLimit: IGNIS_REPLY_FILE_MAX_BYTES, signal: params.abortController?.signal });
  }

  private async runIgnisAssetPipeline(params: StreamChatParams, assets: IgnisDownloadedAssets): Promise<IgnisAssetPipelineResult> {
    const signal = params.abortController?.signal;
    signal?.throwIfAborted();
    const source = [...assets.localFiles].reverse().find(isIgnisModelAsset);
    const turnId = params.turnId || params.sourceMessageId;
    const incomplete = (note: string): IgnisAssetPipelineResult => ({ ok: false, note, files: [], artifactIds: [] });
    if (!source) return incomplete('未完成 FBX/贴图拆分：本轮没有可处理的 GLB/GLTF 文件。');
    if (!turnId || !(this.turnStorage instanceof RuntimeTurnStorage))
      return incomplete('未完成 FBX/贴图拆分：无法绑定本轮隔离产物。');
    try {
      const exported = await exportIsolatedAsset({ config: this.config, storage: this.turnStorage, sessionId: params.sessionId,
        turnId, source, packageZip: wantsIgnisAssetZip(params.prompt), signal });
      const files = exported.artifacts.filter(item => item.sizeBytes <= IGNIS_REPLY_FILE_MAX_BYTES).slice(0, 30).map(item => item.filePath);
      const retained = exported.artifacts.length - files.length;
      return { ok: true, files, artifactIds: exported.artifacts.map(item => item.id),
        note: `模型已在隔离环境拆分为 FBX 和 ${exported.textureCount} 张贴图。`
          + (retained ? `另有 ${retained} 件产物保留在本机产物库。` : '') };
    } catch (error) {
      signal?.throwIfAborted();
      const unavailable = error instanceof IsolatedAssetExportError && error.code === 'unavailable';
      return incomplete(unavailable
        ? '未完成 FBX/贴图拆分：未配置可用的隔离 Blender 导出器。Ignis 原始文件已保留。'
        : '未完成 FBX/贴图拆分：隔离导出未通过进程或产物校验。Ignis 原始文件已保留。');
    }
  }

  private buildIgnisToolCall(params: StreamChatParams, intent: IgnisIntent | null): { toolName: string; args: Record<string, unknown> } {
    const prompt = params.prompt.trim();
    const state = this.getIgnisSessionState(params.sessionId);
    const replayState = this.resolveIgnisReplayState(params.sessionId);
    const explicitTurnId = extractIgnisTurnId(prompt);
    const explicitFileIds = extractIgnisFileIds(prompt);

    if (intent === 'skills') {
      const query = prompt.match(/(?:query|关键词|搜索)[:：]\s*(.+)$/i)?.[1]?.trim();
      return { toolName: 'ignis_skills', args: query ? { query } : {} };
    }

    if (intent === 'wait') {
      const turnId = explicitTurnId || state?.turnId || replayState?.turnId;
      return {
        toolName: 'ignis_wait',
        args: turnId ? { turn_id: turnId } : { session_id: state?.sessionId || replayState?.sessionId },
      };
    }

    if (intent === 'result') {
      const turnId = explicitTurnId || state?.turnId || replayState?.turnId;
      return {
        toolName: 'ignis_result',
        args: turnId ? { turn_id: turnId } : { session_id: state?.sessionId || replayState?.sessionId },
      };
    }

    if (intent === 'history') {
      const historySessionId = this.resolveIgnisHistorySessionId(params.sessionId);
      return {
        toolName: 'ignis_history',
        args: historySessionId
          ? { session_id: historySessionId, limit: parseIgnisHistoryLimit(prompt) }
          : { limit: parseIgnisHistoryLimit(prompt) },
      };
    }

    if (intent === 'resume' && (explicitTurnId || state?.turnId || replayState?.turnId)) {
      return {
        toolName: 'ignis_resume',
        args: {
          turn_id: explicitTurnId || state?.turnId || replayState?.turnId,
          answers: [prompt],
          async: true,
        },
      };
    }

    const newSession = /(新主题|重新开|新开|另起|分支|new session|--new)/i.test(prompt);
    const hasCurrentAttachments = (params.files?.length || 0) > 0;
    const referencesPriorAsset = hasIgnisPriorAssetReference(prompt);
    const reusableSessionId = (!newSession
      && state?.sessionId
      && (hasIgnisSessionReuseLanguage(prompt) || (referencesPriorAsset && !hasCurrentAttachments)))
      ? state.sessionId
      : '';
    const shouldReuse = reusableSessionId.length > 0;
    const referenceFileIds = explicitFileIds.length > 0
      ? explicitFileIds
      : (!hasCurrentAttachments && referencesPriorAsset ? pickIgnisReferenceFileIds(state, prompt) : []);
    return {
      toolName: 'ignis_ask',
      args: {
        prompt,
        async: true,
        new_session: newSession || !state?.sessionId || !shouldReuse,
        ...(shouldReuse ? { session_id: reusableSessionId } : {}),
        ...(referenceFileIds.length > 0 ? { file_ids: referenceFileIds } : {}),
      },
    };
  }

  private getIgnisSessionState(sessionKey: string): IgnisSessionState | undefined {
    return readIgnisSessionStore()[sessionKey];
  }

  private resolveIgnisReplayState(sessionKey: string): IgnisSessionState | undefined {
    const store = readIgnisSessionStore();
    const current = store[sessionKey];
    if (current && ((current.fileIds?.length || 0) > 0 || current.turnId || current.sessionId)) {
      return current;
    }
    return Object.values(store)
      .filter((item) => item && ((item.fileIds?.length || 0) > 0 || item.turnId || item.sessionId))
      .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))[0];
  }

  private resolveIgnisHistorySessionId(sessionKey: string): string | undefined {
    const store = readIgnisSessionStore();
    const current = store[sessionKey];
    if (current?.sessionId) return current.sessionId;
    const fallback = Object.values(store)
      .filter((item) => item?.sessionId)
      .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))[0];
    return fallback?.sessionId;
  }

  private updateIgnisSessionState(sessionKey: string, payload: unknown): void {
    const summary = extractIgnisSummary(payload);
    if (summary.turnIds.length === 0 && summary.sessionIds.length === 0 && summary.canvasIds.length === 0 && summary.fileIds.length === 0) {
      return;
    }
    const store = readIgnisSessionStore();
    const previous = store[sessionKey] || { updatedAt: new Date().toISOString() };
    store[sessionKey] = {
      sessionId: summary.sessionIds[0] || previous.sessionId,
      turnId: summary.turnIds[0] || previous.turnId,
      canvasId: summary.canvasIds[0] || previous.canvasId,
      fileIds: uniq([...(previous.fileIds || []), ...summary.fileIds]).slice(-20),
      updatedAt: new Date().toISOString(),
    };
    writeIgnisSessionStore(store);
  }

  private async tryReplayIgnisStoredResult(
    params: StreamChatParams,
  ): Promise<{ reply: string; assets: IgnisDownloadedAssets } | null> {
    if (!isIgnisReplayRequest(params.prompt)) return null;
    const replayState = this.resolveIgnisReplayState(params.sessionId);
    if (!replayState?.fileIds?.length) return null;

    const selectedFileIds = pickIgnisReplayFileIds(replayState.fileIds, params.prompt);
    if (selectedFileIds.length === 0) return null;

    const assets = await this.downloadIgnisAssets(selectedFileIds, params);
    try {
      assets.managedArtifactIds = registerProviderOutputArtifacts(
        this.turnStorage,
        params,
        uniq(assets.localFiles).filter((filePath) => fs.existsSync(filePath)),
        'ignis',
      );
    } catch (error) {
      console.warn('[local-agent-provider] Ignis replay artifact registration failed:', error instanceof Error ? error.message : error);
    }
    const deliveredCount = assets.images.length + assets.files.length;
    const lines = ['Ignis 上次结果：'];
    if (deliveredCount > 0) {
      lines.push(`已准备附件: ${deliveredCount} 个`);
    }
    if (assets.links.length > 0) {
      lines.push('未附上的文件可通过以下链接获取：');
      lines.push(...uniq(assets.links).slice(0, 4));
    } else if (selectedFileIds.length > 0 && deliveredCount === 0) {
      const links = selectedFileIds.map(id => resolveIgnisAssetReference(id)?.url).filter((url): url is string => Boolean(url)).slice(0, 4);
      if (links.length) lines.push('生成文件链接：', ...links);
    }
    if (assets.managedArtifactIds?.length) {
      lines.push('受管产物 ID：');
      lines.push(...assets.managedArtifactIds.map((id) => `- ${id}`));
    }

    return { reply: lines.join('\n').trim(), assets };
  }

  private formatIgnisReply(
    toolName: string,
    payload: unknown,
    fallbackText: string,
    options: { intent?: IgnisIntent | null; timedOut?: boolean; waitMessage?: string; assets?: IgnisDownloadedAssets } = {},
  ): string {
    if (toolName === 'ignis_history' || options.intent === 'history') {
      const historyReply = this.formatIgnisHistoryReply(payload);
      if (historyReply) return historyReply;
    }
    const summary = extractIgnisSummary(payload);
    const status = getIgnisStatus(payload);
    const lines: string[] = [];
    const deliveredCount = (options.assets?.images.length || 0) + (options.assets?.files.length || 0);
    const label = options.timedOut
      ? 'Ignis 已提交，仍在生成中。'
      : toolName === 'ignis_ask' && status === 'completed'
        ? 'Ignis 云端生成已完成。'
        : toolName === 'ignis_ask'
          ? 'Ignis 任务已提交。'
          : toolName === 'ignis_wait'
            ? 'Ignis 等待完成。'
            : toolName === 'ignis_result' && (deliveredCount > 0 || summary.fileIds.length > 0)
              ? 'Ignis 上次结果：'
              : toolName === 'ignis_result'
                ? 'Ignis 结果如下。'
              : 'Ignis 调用完成。';
    lines.push(label);
    if (deliveredCount > 0) {
      lines.push(`已准备附件: ${deliveredCount} 个`);
    }
    if (options.assets?.links.length) {
      lines.push('未附上的文件可通过以下链接获取：');
      lines.push(...uniq(options.assets.links).slice(0, 4));
    } else if (summary.fileIds.length > 0 && deliveredCount === 0) {
      const links = summary.fileIds.map(id => resolveIgnisAssetReference(id)?.url).filter((url): url is string => Boolean(url)).slice(0, 4);
      if (links.length) lines.push('生成文件链接：', ...links);
    }
    if (options.assets?.managedArtifactIds?.length) {
      lines.push('受管产物 ID：');
      lines.push(...options.assets.managedArtifactIds.map((id) => `- ${id}`));
    }

    const readable = options.intent === 'result' && (deliveredCount > 0 || summary.fileIds.length > 0)
      ? ''
      : this.extractIgnisReadableText(payload);
    if (readable) lines.push('', truncateText(readable, 1200));
    if (options.timedOut) {
      lines.push('', '完成后可以发“查上一个 Ignis 结果”获取最新结果。');
      if (options.waitMessage) lines.push(`状态: ${truncateText(options.waitMessage, 200)}`);
    }
    if (lines.length === 1) {
      let fallbackReadable = '';
      try { fallbackReadable = this.extractIgnisReadableText(parseIgnisToolPayload(fallbackText)); } catch { /* ignore */ }
      lines.push(truncateText(fallbackReadable, 1600) || '调用完成。');
    }
    return lines.join('\n').trim();
  }

  private formatIgnisHistoryReply(payload: unknown): string {
    const data = getIgnisDataObject(payload);
    const turns = extractIgnisHistoryTurns(payload);
    if (turns.length === 0) {
      return '最近没有可整理的 Ignis 记录。';
    }

    const sessionId = typeof data.session_id === 'string' ? data.session_id.trim() : '';
    const total = typeof data.total === 'number' && Number.isFinite(data.total) ? data.total : turns.length;
    const lines = [`Ignis 最近记录（${turns.length}/${total}）`];
    if (sessionId) lines.push(`session: ${sessionId}`);

    turns.slice(0, 10).forEach((turn, index) => {
      const status = typeof turn.status === 'string' ? turn.status.trim() : 'unknown';
      const startedAt = formatIgnisTimeLabel(turn.started_at || turn.updated_at);
      const input = turn.input && typeof turn.input === 'object' ? turn.input as Record<string, unknown> : {};
      const message = typeof input.message === 'string' ? truncateText(input.message, 80) : '';
      const artifactSummary = turn.artifact_summary && typeof turn.artifact_summary === 'object'
        ? turn.artifact_summary as Record<string, unknown>
        : {};
      const artifactCount = typeof artifactSummary.count === 'number' ? artifactSummary.count : 0;
      const toolSummary = turn.tool_summary && typeof turn.tool_summary === 'object'
        ? turn.tool_summary as Record<string, unknown>
        : {};
      const toolNames = Array.isArray(toolSummary.names)
        ? (toolSummary.names as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
      const turnId = shortenIgnisId(turn.turn_id);

      lines.push(`${index + 1}. ${startedAt} | ${status}`);
      if (message) lines.push(`   输入: ${message}`);
      lines.push(`   文件: ${artifactCount} 个${toolNames.length > 0 ? ` | 工具: ${toolNames.join(', ')}` : ''}`);
      if (turnId) lines.push(`   turn_id: ${turnId}`);
    });

    return lines.join('\n');
  }

  private extractIgnisReadableText(payload: unknown): string {
    const data = getIgnisDataObject(payload);
    const candidates: string[] = [];
    const assistantMessage = data.assistant_message;
    if (assistantMessage && typeof assistantMessage === 'object') {
      const text = (assistantMessage as Record<string, unknown>).text;
      if (typeof text === 'string' && text.trim()) candidates.push(text.trim());
    }
    const error = data.error;
    if (typeof error === 'string' && error.trim()) candidates.push(error.trim());
    const status = getIgnisStatus(payload);
    if (status && status !== 'completed') candidates.push(`status: ${status}`);

    const visit = (value: unknown, keyHint = ''): void => {
      if (candidates.length >= 8) return;
      if (typeof value === 'string') {
        if (/^(text|content|answer|title|summary)$/i.test(keyHint) && value.trim()) {
          candidates.push(value.trim());
        }
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) visit(item, keyHint);
        return;
      }
      if (!value || typeof value !== 'object') return;
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        visit(nested, key);
      }
    };
    visit(data);
    return uniq(candidates)
      .filter((item) => !/^\s*\{[\s\S]*\}\s*$/.test(item))
      .filter((item) => !/^https?:\/\//i.test(item) && !/\b[A-Za-z0-9_-]{4,}\.(?:png|jpe?g|webp|gif|mp4|mov|glb|gltf|fbx|obj|zip|pdf|md|wav|mp3)\b/i.test(item))
      .slice(0, 3)
      .join('\n');
  }

  private recordIgnisSummary(mode: LocalRouterMode, success: boolean, text: string): void {
    const current = readLocalLlmStatus(this.config);
    appendLocalLlmRouteSummary(this.config, {
      timestamp: new Date().toISOString(),
      mode,
      taskKind: 'tool_request',
      decision: success ? LOCAL_PROFILE_DECISION : 'refuse_local',
      provider: success ? 'local' : 'refuse_local',
      reason: truncateText(text, 240),
      compressedPromptChars: 0,
      compressedHistoryChars: 0,
    }, {
      routeHits: current.routeHits + 1,
      ...buildLocalProfileHitPatch(current, mode === 'local_only' && success ? 1 : 0),
      localRefusals: current.localRefusals + (success ? 0 : 1),
    });
    appendLocalLlmExecutionSummary(this.config, {
      timestamp: new Date().toISOString(),
      action: 'answer_only',
      stepCount: 0,
      success,
      provider: 'local_executor',
      reason: 'ignis_mcp',
      summary: truncateText(text, 240),
    }, {
      executionCount: current.executionCount + 1,
      executionFailures: current.executionFailures + (success ? 0 : 1),
    });
  }

  canHandleMcpBridgeFastPath(params: StreamChatParams): boolean {
    return this.canHandleMcpBridgeFastPathV2(params);
  }

  async handleMcpBridgeFastPath(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    mode: LocalRouterMode,
  ): Promise<LocalAgentHandleResult> {
    return this.handleMcpBridgeFastPathV2(controller, params, mode);
  }

  canHandleFastPath(params: StreamChatParams, conservative: ConservativeRouteDecision): boolean {
    if (params.executionRequirement?.kind === 'artifact_required') return false;
    if (!conservative.useLocal) return false;
    const assessment = assessExecutorInteraction(params.prompt);
    if (assessment.interactionIntent === 'explain') return false;
    return this.buildFastPlan(params, conservative, assessment) !== null;
  }

  async handleFastPath(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    context: LocalAgentHandleContext,
  ): Promise<LocalAgentHandleResult> {
    if (params.executionRequirement?.kind === 'artifact_required') return { handled: false };
    const plan = this.buildFastPlan(params, context.conservative);
    if (!plan) return { handled: false };
    return this.executePlan(controller, params, context, plan);
  }

  async handleRoutedExecution(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    context: LocalAgentHandleContext,
    deadline?: ToolTurnDeadline,
  ): Promise<LocalAgentHandleResult> {
    const route = context.route;
    if (!route) return { handled: false };
    if (!this.shouldAttemptPlannedExecution(params, route)) return { handled: false };

    const fastPlan = params.executionRequirement?.kind === 'artifact_required' ? null : this.buildFastPlan(params, context.conservative);
    if (fastPlan) {
      return this.executePlan(controller, params, context, fastPlan);
    }

    const runtimeManifestSnapshot = this.config.toolIsolationMode === 'windows_appcontainer'
      ? new IsolatedToolRuntimeSnapshot(this.config.toolRuntimeManifestPath) : undefined;
    const planned = await this.planWithModel(params, route, runtimeManifestSnapshot).catch((error) => {
      if (params.abortController?.signal.aborted) throw new LocalModelRequestError('cancelled');
      return { error: error instanceof Error ? error.message : String(error) };
    });
    if ('error' in planned) {
      return {
        handled: false,
        fallbackToCodex: context.mode !== 'local_only',
        fallbackReason: `本地执行计划生成失败：${planned.error}`,
      };
    }
    return this.executePlan(controller, params, context, planned, runtimeManifestSnapshot, deadline);
  }

  /** Explicit local-only route. Once selected, a planner failure cannot switch sources. */
  async handleSelectedShellArtifactPlan(controller: ReadableStreamDefaultController<string>, params: StreamChatParams,
    conservative: ConservativeRouteDecision): Promise<LocalAgentHandleResult> {
    if (!this.allowsShellArtifacts(params)) return { handled: false };
    const deadline = createToolTurnDeadline(this.config.bridgeProcessingTimeoutMs, params.abortController?.signal);
    const route: LocalRouteProtocolResult = { decision: LOCAL_PROFILE_DECISION, taskKind: 'tool_request',
      reason: '本地隔离命令产物', canAnswerLocally: false, needsCodex: false, compressedPrompt: params.prompt,
      compressedHistory: '', suggestedReplyMode: 'concise', safetyFlags: [] };
    try {
      const executed = await this.handleRoutedExecution(controller, { ...params, abortController: deadline.controller },
        { mode: 'local_only', conservative, route }, deadline);
      if (executed.handled) return executed;
      const failure = { kind: 'runtime_tool_plan', phase: 'planning', reason: 'plan_rejected' } as const;
      params.onProviderTerminalFailure?.(failure);
      this.emitTerminalResponse(controller, params.sessionId, `未完成：${describeProviderTerminalFailure(failure)}。`, true);
    } catch (error) {
      if (params.abortController?.signal.aborted) throw new RuntimeProcessError('cancelled');
      const failure = readToolTurnIsolationFailure(error, deadline.expired, false)
        ?? (deadline.expired ? createToolTurnDeadlineFailure('compatible_api_turn', deadline) : undefined);
      if (!failure) throw error;
      params.onProviderTerminalFailure?.(failure);
      this.emitTerminalResponse(controller, params.sessionId, `未完成：${describeProviderTerminalFailure(failure)}。`, true);
    } finally { deadline.dispose(); }
    return { handled: true };
  }

  private shouldAttemptPlannedExecution(params: StreamChatParams, route: LocalRouteProtocolResult): boolean {
    const assessment = assessExecutorInteraction(params.prompt);
    if (assessment.interactionIntent === 'explain') return false;
    if (route.taskKind === 'command_draft') return false;
    if (assessment.executionRisk === 'mutating') return canExecuteMutatingFastPath(assessment);
    if (route.taskKind === 'repo_query' || route.taskKind === 'tool_request' || route.taskKind === 'script_draft') return true;
    return assessment.executionRisk === 'read_only' || canExecuteMutatingFastPath(assessment);
  }

  private allowsShellArtifacts(params: StreamChatParams): boolean {
    const requirement = params.executionRequirement;
    if (this.config.toolIsolationMode !== 'windows_appcontainer' || requirement?.kind !== 'artifact_required'
      || !params.workspacePlan || params.files?.length || resolveWorkspaceSandboxMode(params, 'workspace-write') === 'read-only') return false;
    const families = requirement.requiredToolFamilies.map(value => value.trim().toLowerCase());
    return families.includes('shell') && families.every(value => ['artifact', 'filesystem', 'shell', 'tool'].includes(value));
  }

  private buildFastPlan(
    params: StreamChatParams,
    conservative: ConservativeRouteDecision,
    assessment = assessExecutorInteraction(params.prompt),
  ): LocalExecutionPlan | null {
    const prompt = params.prompt.trim();
    if (!prompt) return null;
    if (!conservative.useLocal || assessment.interactionIntent === 'explain') return null;

    const allowMutating = canExecuteMutatingFastPath(assessment);

    if ((/\bgit pull\b/i.test(prompt) || /(帮我拉取一下git|帮我 pull|拉取一下 git)/i.test(prompt)) && allowMutating) {
      return {
        action: 'run_shell',
        reason: '执行 Git 拉取',
        taskKind: 'repo_query',
        finalReplyMode: 'concise',
        safetyFlags: ['repo_write'],
        steps: [{ type: 'shell_command', command: 'git pull', requiresPermission: true }],
      };
    }

    if (/\bgit status\b/i.test(prompt) || /(查看.*git.*状态|看一下.*git.*状态|看看.*git.*状态|帮我看看.*git.*状态)/i.test(prompt)) {
      return {
        action: 'run_shell',
        reason: '读取 Git 状态',
        taskKind: 'repo_query',
        finalReplyMode: 'concise',
        safetyFlags: ['read_only'],
        steps: [{ type: 'shell_command', command: 'git status -sb', requiresPermission: false }],
      };
    }

    if (/(git.*暂存区|暂存区.*(有啥|有什么|状态|内容)|staged|cached)/i.test(prompt)) {
      return {
        action: 'run_shell',
        reason: '读取 Git 暂存区',
        taskKind: 'repo_query',
        finalReplyMode: 'concise',
        safetyFlags: ['read_only'],
        steps: [
          { type: 'shell_command', command: 'git diff --cached --name-status', requiresPermission: false },
          { type: 'shell_command', command: 'git status --short', requiresPermission: false },
        ],
      };
    }

    if ((/\bgit fetch\b/i.test(prompt) || /(同步一下远端|fetch 一下)/i.test(prompt)) && allowMutating) {
      return {
        action: 'run_shell',
        reason: '执行 Git fetch',
        taskKind: 'repo_query',
        finalReplyMode: 'concise',
        safetyFlags: ['repo_sync'],
        steps: [{ type: 'shell_command', command: 'git fetch --all --prune', requiresPermission: true }],
      };
    }

    if (/\bgit branch\b/i.test(prompt) || /(当前分支|branch --show-current)/i.test(prompt)) {
      return {
        action: 'run_shell',
        reason: '查看当前 Git 分支',
        taskKind: 'repo_query',
        finalReplyMode: 'concise',
        safetyFlags: ['read_only'],
        steps: [{ type: 'shell_command', command: 'git branch --show-current', requiresPermission: false }],
      };
    }

    if (/\bgit log\b/i.test(prompt) || /(最近.*提交|最近几条提交)/i.test(prompt)) {
      return {
        action: 'run_shell',
        reason: '读取最近 Git 提交',
        taskKind: 'repo_query',
        finalReplyMode: 'concise',
        safetyFlags: ['read_only'],
        steps: [{ type: 'shell_command', command: 'git log --oneline -n 10', requiresPermission: false }],
      };
    }

    const readMatch = prompt.match(/(?:读取|查看|打开)文件[:：]?\s*(.+)$/i);
    if (readMatch?.[1]) {
      return {
        action: 'multi_step',
        reason: '读取文件内容',
        taskKind: 'tool_request',
        finalReplyMode: 'concise',
        safetyFlags: ['read_only'],
        steps: [{ type: 'read_file', path: readMatch[1].trim(), requiresPermission: false }],
      };
    }

    const searchMatch = prompt.match(/(?:搜索文本|查找字符串|搜索)[:：]?\s*(.+?)\s+(?:在|于)\s+(.+)$/i);
    if (searchMatch?.[1] && searchMatch?.[2]) {
      return {
        action: 'multi_step',
        reason: '搜索文本模式',
        taskKind: 'tool_request',
        finalReplyMode: 'concise',
        safetyFlags: ['read_only'],
        steps: [{ type: 'search_text', pattern: searchMatch[1].trim(), path: searchMatch[2].trim(), requiresPermission: false }],
      };
    }

    return null;
  }

  private async planWithModel(params: StreamChatParams, route: LocalRouteProtocolResult,
    runtimeManifestSnapshot?: IsolatedToolRuntimeSnapshot): Promise<LocalExecutionPlan> {
    params.abortController?.signal.throwIfAborted();
    const isolatedFileOnly = !!runtimeManifestSnapshot
      && (!params.workspacePlan || resolveWorkspaceSandboxMode(params, 'workspace-write') === 'read-only');
    const shellArtifacts = this.allowsShellArtifacts(params);
    const messages: LocalModelMessage[] = [
      {
        role: 'system',
        content: [
          '你是本地执行计划器。',
          runtimeManifestSnapshot?.describePlanningEnvironment(!isolatedFileOnly),
          runtimeManifestSnapshot && !isolatedFileOnly
            ? 'LocalAgent shell_command uses Windows PowerShell with the CTI: drive bound to this turn workspace copy. For external programs, wait for the child and verify its exit code and expected output before using the result.' : '',
          '只输出一个严格 JSON 对象，不要输出 Markdown，不要解释。',
          '允许的 action: answer_only | run_shell | edit_file | multi_step',
          isolatedFileOnly ? '允许的 step.type: read_file | search_text'
            : `允许的 step.type: shell_command | read_file | write_file | search_text${shellArtifacts ? ' | shell_artifact' : ''}`,
          '如果请求涉及 Unity、Blender、MCP、飞书文档、输入附件、跨群发送，必须让 steps 为空并 action=answer_only。',
          shellArtifacts
            ? `用 shell_artifact 生成需交付的文件，填写 command 和 artifactPaths（相对于本轮工作目录；整轮最多 ${MAX_SHELL_ARTIFACT_FILES} 个文件和 ${resolveModelApiToolStepLimit(this.config.localAiToolStepLimit)} 步）。每个声明文件必须在该步新建或改变，后续步骤可读取前一步结果。普通 shell_command 的退出码不能证明附件已生成。`
            : '如果请求涉及生成图片或附件，必须让 steps 为空并 action=answer_only。',
          '不要伪造任何执行结果；这里只生成计划。',
          '如果是 shell_command，只写可直接执行的命令本体，不要包代码块。',
          '读取文件必须优先用 read_file，搜索文本必须优先用 search_text；不要为了读取或搜索生成 rg、grep、findstr、Get-ChildItem、Select-String 这类 shell_command。',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          `当前请求:\n${route.compressedPrompt}`,
          route.compressedHistory ? `最近相关历史:\n${route.compressedHistory}` : '',
          `任务类型: ${route.taskKind}`,
          '输出 JSON 字段必须包含: action, reason, taskKind, steps, safetyFlags, finalReplyMode',
        ].filter(Boolean).join('\n\n'),
      },
    ];

    const response = await this.localProvider.complete(messages, {
      temperature: 0,
      maxTokens: shellArtifacts ? 2048 : 512,
      timeoutMs: Math.max(8000, this.config.localLlmRouterTimeoutMs || 30000),
      signal: params.abortController?.signal,
    });
    return this.parsePlan(response.text, route.taskKind, shellArtifacts);
  }

  private parsePlan(rawText: string, fallbackTaskKind: LocalTaskKind, strictArtifactPlan = false): LocalExecutionPlan {
    const parsed = (strictArtifactPlan ? parseStrictJsonRecord(Buffer.from(rawText, 'utf8'))
      : JSON.parse(extractJsonObject(rawText))) as Partial<LocalExecutionPlan>;
    if (strictArtifactPlan && (!Array.isArray(parsed.steps) || parsed.steps.length > resolveModelApiToolStepLimit(this.config.localAiToolStepLimit))) {
      throw new Error('隔离产物计划步骤无效');
    }
    const action = (parsed.action || 'answer_only') as LocalExecutionAction;
    if (!['answer_only', 'run_shell', 'edit_file', 'multi_step'].includes(action)) {
      throw new Error('执行计划 action 非法');
    }
    const steps = Array.isArray(parsed.steps) ? parsed.steps.map((step) => this.normalizeStep(step, strictArtifactPlan)) : [];
    const reason = truncateText(String(parsed.reason || '本地模型未提供原因'), 180);
    return {
      action,
      reason,
      taskKind: toTaskKind(typeof parsed.taskKind === 'string' ? parsed.taskKind : undefined, fallbackTaskKind),
      steps,
      safetyFlags: Array.isArray(parsed.safetyFlags) ? parsed.safetyFlags.map((item) => String(item)) : [],
      finalReplyMode: String(parsed.finalReplyMode || 'concise'),
    };
  }

  private normalizeStep(rawStep: unknown, strictArtifactPlan = false): LocalExecutionStep {
    if (!rawStep || typeof rawStep !== 'object') throw new Error('执行计划步骤非法');
    const step = rawStep as Record<string, unknown>;
    const type = String(step.type || '');
    switch (type) {
      case 'shell_artifact':
        if (typeof step.command !== 'string' || !step.command.trim() || !Array.isArray(step.artifactPaths)
          || !step.artifactPaths.length || step.artifactPaths.length > MAX_SHELL_ARTIFACT_FILES
          || !step.artifactPaths.every(file => typeof file === 'string' && file.trim() && file.length <= 4096)) {
          throw new Error('shell_artifact 需要命令和明确的输出文件');
        }
        return { type, command: step.command.trim(), artifactPaths: step.artifactPaths as string[],
          reason: typeof step.reason === 'string' ? step.reason : undefined, requiresPermission: true };
      case 'shell_command':
        if (typeof step.command !== 'string' || !step.command.trim()) throw new Error('shell_command 缺少 command');
        {
          const converted = tryConvertRipgrepCommand(step.command);
          if (converted) return converted;
        }
        return {
          type,
          command: step.command.trim(),
          reason: typeof step.reason === 'string' ? step.reason : undefined,
          requiresPermission: strictArtifactPlan || step.requiresPermission !== false,
        };
      case 'read_file':
        if (typeof step.path !== 'string' || !step.path.trim()) throw new Error('read_file 缺少 path');
        return {
          type,
          path: step.path.trim(),
          reason: typeof step.reason === 'string' ? step.reason : undefined,
          requiresPermission: false,
        };
      case 'write_file':
        if (typeof step.path !== 'string' || !step.path.trim()) throw new Error('write_file 缺少 path');
        return {
          type,
          path: step.path.trim(),
          content: String(step.content || ''),
          reason: typeof step.reason === 'string' ? step.reason : undefined,
          requiresPermission: true,
        };
      case 'search_text':
        if (typeof step.path !== 'string' || !step.path.trim()) throw new Error('search_text 缺少 path');
        if (typeof step.pattern !== 'string' || !step.pattern.trim()) throw new Error('search_text 缺少 pattern');
        return {
          type,
          path: step.path.trim(),
          pattern: step.pattern.trim(),
          reason: typeof step.reason === 'string' ? step.reason : undefined,
          requiresPermission: false,
        };
      default:
        throw new Error(`不支持的执行步骤: ${type}`);
    }
  }

  private async executePlan(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    context: LocalAgentHandleContext,
    plan: LocalExecutionPlan,
    runtimeManifestSnapshot?: IsolatedToolRuntimeSnapshot,
    deadline?: ToolTurnDeadline,
  ): Promise<LocalAgentHandleResult> {
    if (!this.isPlanAllowed(plan, params)) {
      return {
        handled: false,
        fallbackToCodex: context.mode !== 'local_only',
        fallbackReason: `本地执行计划不被允许：${plan.reason}`,
      };
    }

    if (deadline) deadline.phase = 'execution';
    const localTurn = createIsolatedLocalToolTurn(this.config, params, undefined, {
      shell: plan.steps.some(isShellStep), mcpManifestIds: [],
    }, { runtimeManifestSnapshot, requireDiskCleanup: !!deadline });
    if (localTurn) return this.executeIsolatedPlan(controller, params, context, plan, localTurn);

    const results: StepExecutionResult[] = [];
    const workingDirectory = this.resolveWorkingDirectory(params);
    controller.enqueue(sseEvent('status', {
      provider: 'local_executor',
      routeMode: context.mode,
      routeDecision: context.route?.decision || context.conservative.preferredDecision,
      routeReason: plan.reason,
      executionAction: plan.action,
      stepCount: plan.steps.length,
    }));

    try {
      for (const step of plan.steps) {
        if (params.abortController?.signal.aborted) throw new RuntimeProcessError('cancelled');
        const stepResult = await this.executeStep(controller, params, workingDirectory, step);
        if (params.abortController?.signal.aborted) throw new RuntimeProcessError('cancelled');
        results.push(stepResult);
        if (!stepResult.success) break;
      }
    } catch (error) {
      if (params.abortController?.signal.aborted || error instanceof RuntimeProcessError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      appendLocalLlmExecutionSummary(this.config, this.makeExecutionSummary(plan, false, reason), {
        executionFailures: this.readExecutionFailures() + 1,
        lastError: reason,
      });
      if (context.mode !== 'local_only') {
        return {
          handled: false,
          fallbackToCodex: true,
          fallbackReason: `本地执行失败：${reason}`,
        };
      }
      this.emitTerminalResponse(controller, params.sessionId, `本地执行失败：${reason}`, true);
      return { handled: true };
    }

    const failed = results.find((item) => !item.success);
    const finalText = this.buildFinalReply(plan, results, failed);
    appendLocalLlmExecutionSummary(this.config, this.makeExecutionSummary(plan, !failed, finalText), {
      executionCount: this.readExecutionCount() + 1,
      executionFailures: this.readExecutionFailures() + (failed ? 1 : 0),
      lastError: failed ? finalText : '',
    });
    this.appendRouteSummary(context, plan, failed ? finalText : '');
    this.emitTerminalResponse(controller, params.sessionId, finalText, !!failed);
    return { handled: true };
  }

  private async executeIsolatedPlan(
    controller: ReadableStreamDefaultController<string>, params: StreamChatParams,
    context: LocalAgentHandleContext, plan: LocalExecutionPlan, localTurn: IsolatedLocalToolTurn,
  ): Promise<LocalAgentHandleResult> {
    const results: StepExecutionResult[] = [];
    let files: string[] = [];
    type FailurePhase = 'execution' | 'artifacts' | 'cleanup';
    let phase: FailurePhase = 'execution';
    let failure: FailurePhase | undefined;
    let nativeFailure: RuntimeIsolationFailure | undefined;
    try {
      const access = buildTurnToolAccess(params);
      if (!params.workspacePlan || !access.workingDirectory) throw new Error('isolated_workspace_missing');
      controller.enqueue(sseEvent('status', { provider: 'local_executor', isolation: 'windows_appcontainer', stepCount: plan.steps.length }));
      for (const step of plan.steps) {
        params.abortController?.signal.throwIfAborted();
        const result = await this.executeStep(controller, params, access.workingDirectory, step, localTurn);
        results.push(result); if (!result.success) break;
      }
      const failed = results.find(result => !result.success);
      phase = 'artifacts';
      files = failed ? [] : await localTurn.collectWorkspaceFiles(plan.steps.filter((step): step is WriteFileStep => step.type === 'write_file').map(step => step.path), access);
    } catch {
      failure = phase;
    } finally {
      // Native execution records and profile cleanup are authoritative. Summary
      // telemetry below must not relabel a successfully cleaned execution.
      try { await localTurn.close(); } catch (error) {
        if (!(error instanceof WindowsIsolationClientError) || !error.cleanupConfirmed || error.code === 'cleanup_failed') {
          failure = 'cleanup';
        } else {
          failure ??= 'execution';
          if (failure === 'execution') nativeFailure = makeRuntimeIsolationFailure(error);
        }
      }
    }
    if (params.abortController?.signal.aborted) {
      if (failure === 'cleanup') throw new WindowsIsolationClientError('cleanup_failed', false);
      throw new RuntimeProcessError('cancelled');
    }
    const failed = results.find(result => !result.success);
    const artifacts = {
      images: [...new Set(results.flatMap(result => result.artifacts?.images ?? []))],
      files: [...new Set([...files, ...results.flatMap(result => result.artifacts?.files ?? [])])],
    };
    const settledDetail = failure ? undefined : failed
      ? failed.isolationFailure ?? (localTurn.hasAttemptedWorkspaceMutation() ? { reason: 'execution_incomplete' as const } : undefined)
      : !hasRequiredJsonToolArtifacts(params.executionRequirement?.kind, artifacts) ? { reason: 'artifact_missing' as const } : undefined;
    const settledFailure = settledDetail ? settleIsolatedToolFailure(localTurn, settledDetail) : undefined;
    if (failure) params.onProviderTerminalFailure?.(nativeFailure ?? { kind: 'runtime_isolation', phase: 'execution',
      reason: failure === 'cleanup' ? 'cleanup_unconfirmed' : failure === 'artifacts' ? 'artifact_collection_failed' : 'execution_failed' });
    else if (settledFailure) params.onProviderTerminalFailure?.(settledFailure);
    const executionOutcome = failure === 'cleanup'
      ? '未完成：隔离环境清理未确认，未写回真实项目，请勿自动重放。'
      : failure === 'artifacts'
        ? '未完成：隔离副本已执行，但产物收集失败；未发送附件，未写回真实项目，请勿自动重放。'
        : failure === 'execution'
          ? `未完成：${nativeFailure ? describeProviderTerminalFailure(nativeFailure) : '隔离副本中的执行未完成'}，未写回真实项目，请勿自动重放。`
          : settledFailure
            ? `未完成：${describeProviderTerminalFailure(settledFailure)}，未写回真实项目，请勿自动重放。`
            : this.buildFinalReply(plan, results, failed) + '\n仅在本轮隔离副本执行，未写回真实项目；写回需另行核对和批准。';
    const reviewNotice = failure === 'cleanup' ? '' : describeWorkspaceReviewAvailability(localTurn.readWorkspaceReview()?.total);
    const body = [executionOutcome, reviewNotice].filter(Boolean).join('\n');
    const isError = !!failure || !!failed || !!settledFailure;
    // These status summaries are observational, not the execution journal. A
    // telemetry failure cannot authorize replay or produce a second terminal.
    for (const record of [
      () => appendLocalLlmExecutionSummary(this.config, this.makeExecutionSummary(plan, !isError, body), {
        executionCount: this.readExecutionCount() + 1,
        executionFailures: this.readExecutionFailures() + (isError ? 1 : 0),
        lastError: isError ? body : '',
      }),
      () => this.appendRouteSummary(context, plan, isError ? body : ''),
    ]) {
      try { record(); } catch { console.warn('[local-agent] summary_write_failed'); }
    }
    controller.enqueue(sseEvent('status', { provider: 'local_executor', executionPhase: failure || (isError ? 'execution' : 'complete'), cleanupConfirmed: failure !== 'cleanup' }));
    this.emitTerminalResponse(controller, params.sessionId, isError ? body : buildCtiFinalToolResponseEnvelope(body, artifacts, 'markdown'), isError);
    return { handled: true };
  }

  private async executeIsolatedFileStep(
    controller: ReadableStreamDefaultController<string>, params: StreamChatParams,
    step: ReadFileStep | WriteFileStep | SearchTextStep, localTurn: IsolatedLocalToolTurn,
  ): Promise<StepExecutionResult> {
    const access = buildTurnToolAccess(params);
    const sourcePath = path.resolve(access.workingDirectory!, step.path);
    const name = step.type === 'write_file' ? 'Edit' : step.type === 'read_file' ? 'Read' : 'Search';
    const input = step.type === 'write_file' ? { files: [{ path: sourcePath, kind: 'write' }] } : { path: sourcePath };
    if (step.type === 'write_file') {
      if (!await this.requestPermission(controller, name, input, step.reason || '本地写入隔离副本', params.abortController?.signal)) return { step, success: false, output: '用户拒绝写入文件', isError: true };
    }
    const id = crypto.randomUUID();
    controller.enqueue(sseEvent('tool_use', { id, name, input }));
    const result = await localTurn.executeWorkspaceOperation(step, access);
    params.abortController?.signal.throwIfAborted();
    const output = result.ok ? String((result.data as { output: string }).output) : result.error || '隔离文件操作失败';
    controller.enqueue(sseEvent('tool_result', { tool_use_id: id, content: output, is_error: !result.ok }));
    return { step, success: result.ok, output, isError: !result.ok };
  }

  private isPlanAllowed(plan: LocalExecutionPlan, params: StreamChatParams): boolean {
    if (resolveWorkspaceSandboxMode(params, 'workspace-write') === 'read-only'
      && plan.steps.some((step) => isShellStep(step) || step.type === 'write_file')) return false;
    const declaredCount = plan.steps.reduce((count, step) => count + (step.type === 'shell_artifact' ? step.artifactPaths.length : 0), 0);
    if (declaredCount > MAX_SHELL_ARTIFACT_FILES || (declaredCount && !this.allowsShellArtifacts(params))) return false;
    if (plan.steps.length === 0 && (plan.action !== 'answer_only' || params.executionRequirement?.kind === 'artifact_required')) return false;
    if (plan.taskKind === 'unity_like' || plan.taskKind === 'blender_like' || plan.taskKind === 'doc_like') return false;
    const assessment = assessExecutorInteraction(params.prompt);
    const planRisk = this.getPlanExecutionRisk(plan);
    if (planRisk === 'mutating' && !canExecuteMutatingFastPath(assessment)) return false;
    if (assessment.interactionIntent === 'explain' && plan.steps.length > 0) return false;
    return plan.steps.every((step) => {
      if (isShellStep(step)) {
        return !isDangerousInput(step.command).dangerous;
      }
      return true;
    });
  }

  private getPlanExecutionRisk(plan: LocalExecutionPlan): ExecutionRisk {
    let risk: ExecutionRisk = 'none';
    for (const step of plan.steps) {
      if (step.type === 'write_file' || step.type === 'shell_artifact') return 'mutating';
      if (step.type === 'read_file' || step.type === 'search_text') {
        risk = 'read_only';
        continue;
      }
      if (step.type === 'shell_command') {
        const commandRisk = getExecutorCommandRisk(step.command);
        if (commandRisk === 'mutating') return 'mutating';
        if (commandRisk === 'read_only') risk = 'read_only';
      }
    }
    return risk;
  }

  private async executeStep(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    workingDirectory: string,
    step: LocalExecutionStep,
    localTurn?: IsolatedLocalToolTurn,
  ): Promise<StepExecutionResult> {
    switch (step.type) {
      case 'shell_command':
      case 'shell_artifact':
        return this.executeShellStep(controller, params, workingDirectory, step, localTurn);
      case 'read_file':
        return this.executeReadFileStep(controller, params, workingDirectory, step, localTurn);
      case 'write_file':
        return this.executeWriteFileStep(controller, params, workingDirectory, step, localTurn);
      case 'search_text':
        return this.executeSearchTextStep(controller, params, workingDirectory, step, localTurn);
      default:
        throw new Error(`未知步骤类型: ${(step as { type?: string }).type || 'unknown'}`);
    }
  }

  private async executeShellStep(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    workingDirectory: string,
    step: ShellCommandStep,
    localTurn?: IsolatedLocalToolTurn,
  ): Promise<StepExecutionResult> {
    const explicitArtifact = step.type === 'shell_artifact';
    if (explicitArtifact && !localTurn) throw new RuntimeProcessError('spawn_failed');
    if (step.requiresPermission) {
      const allowed = await this.requestPermission(controller, 'Bash', { command: step.command,
        ...(explicitArtifact ? { artifactPaths: step.artifactPaths } : {}) }, step.reason || '本地执行命令', params.abortController?.signal);
      if (!allowed) {
        return { step, success: false, output: '用户拒绝执行命令', isError: true };
      }
    }

    const toolId = crypto.randomUUID();
    controller.enqueue(sseEvent('tool_use', { id: toolId, name: explicitArtifact ? 'JsonTool:shell_artifact' : 'Bash', input: { command: step.command } }));
    if (this.config.toolIsolationMode === 'windows_appcontainer' && !localTurn) throw new RuntimeProcessError('spawn_failed');
    const access = { ...buildTurnToolAccess(params), workingDirectory };
    const result = localTurn ? await (explicitArtifact
      ? localTurn.executePowerShellArtifact(step.command, step.artifactPaths, access, SHELL_TIMEOUT_MS)
      : localTurn.executePowerShell(step.command, access, SHELL_TIMEOUT_MS)) : undefined;
    params.abortController?.signal.throwIfAborted();
    const data = result?.data as { exitCode?: number; stdout?: string; stderr?: string } | undefined;
    const output = result ? { exitCode: result.ok ? 0 : data?.exitCode || 1, output: truncateText([data?.stdout, data?.stderr, result.error].filter(Boolean).join('\n')) }
      : await this.runShell(step.command, workingDirectory, params.abortController?.signal);
    const artifacts = explicitArtifact && result?.ok ? collectJsonToolArtifacts(result) : undefined;
    controller.enqueue(sseEvent('tool_result', {
      tool_use_id: toolId,
      content: artifacts ? JSON.stringify({ tool: 'shell_artifact', ok: true,
        data: { artifacts: [...artifacts.images, ...artifacts.files] } }) : output.output || `Exit code: ${output.exitCode}`,
      is_error: output.exitCode !== 0,
    }));
    return {
      step,
      success: output.exitCode === 0,
      output: output.output || `Exit code: ${output.exitCode}`,
      isError: output.exitCode !== 0,
      isolationFailure: result && readIsolatedToolTerminalFailure(result),
      artifacts,
    };
  }

  private async executeReadFileStep(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    workingDirectory: string,
    step: ReadFileStep,
    localTurn?: IsolatedLocalToolTurn,
  ): Promise<StepExecutionResult> {
    if (localTurn) return this.executeIsolatedFileStep(controller, params, step, localTurn);
    if (this.config.toolIsolationMode === 'windows_appcontainer') throw new RuntimeProcessError('spawn_failed');
    const resolved = this.resolveAllowedPath(step.path, workingDirectory, params);
    const toolId = crypto.randomUUID();
    controller.enqueue(sseEvent('tool_use', { id: toolId, name: 'Read', input: { path: resolved } }));
    const content = truncateText(fs.readFileSync(resolved, 'utf-8'));
    controller.enqueue(sseEvent('tool_result', { tool_use_id: toolId, content, is_error: false }));
    return { step, success: true, output: content };
  }

  private async executeWriteFileStep(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    workingDirectory: string,
    step: WriteFileStep,
    localTurn?: IsolatedLocalToolTurn,
  ): Promise<StepExecutionResult> {
    if (localTurn) return this.executeIsolatedFileStep(controller, params, step, localTurn);
    if (this.config.toolIsolationMode === 'windows_appcontainer') throw new RuntimeProcessError('spawn_failed');
    const resolved = this.resolveAllowedPath(step.path, workingDirectory, params);
    const allowed = await this.requestPermission(controller, 'Edit', {
      files: [{ path: resolved, kind: 'write' }],
    }, step.reason || '本地写入文件', params.abortController?.signal);
    if (!allowed) {
      return { step, success: false, output: '用户拒绝写入文件', isError: true };
    }
    const toolId = crypto.randomUUID();
    controller.enqueue(sseEvent('tool_use', {
      id: toolId,
      name: 'Edit',
      input: { files: [{ path: resolved, kind: 'write' }] },
    }));
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, step.content, 'utf-8');
    const resultText = `write: ${resolved}`;
    controller.enqueue(sseEvent('tool_result', { tool_use_id: toolId, content: resultText, is_error: false }));
    return { step, success: true, output: resultText };
  }

  private async executeSearchTextStep(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    workingDirectory: string,
    step: SearchTextStep,
    localTurn?: IsolatedLocalToolTurn,
  ): Promise<StepExecutionResult> {
    if (localTurn) return this.executeIsolatedFileStep(controller, params, step, localTurn);
    if (this.config.toolIsolationMode === 'windows_appcontainer') throw new RuntimeProcessError('spawn_failed');
    const resolved = this.resolveAllowedPath(step.path, workingDirectory, params);
    const toolId = crypto.randomUUID();
    controller.enqueue(sseEvent('tool_use', {
      id: toolId,
      name: 'Search',
      input: { path: resolved, pattern: step.pattern },
    }));
    const matches = this.searchText(resolved, step.pattern);
    const output = matches.length > 0 ? matches.join('\n') : '未找到匹配';
    controller.enqueue(sseEvent('tool_result', { tool_use_id: toolId, content: output, is_error: false }));
    return { step, success: true, output };
  }

  private async requestPermission(
    controller: ReadableStreamDefaultController<string>,
    toolName: string,
    toolInput: Record<string, unknown>,
    reason: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) throw new RuntimeProcessError('cancelled');
    if (this.config.autoApprove) return true;
    const permissionRequestId = crypto.randomUUID();
    controller.enqueue(sseEvent('permission_request', {
      permissionRequestId,
      toolName,
      toolInput,
      suggestions: [reason],
    }));
    const waiting = this.pendingPerms.waitFor(permissionRequestId);
    const abort = () => this.pendingPerms.resolve(permissionRequestId, { behavior: 'deny', message: 'Turn cancelled' });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const resolution = await waiting;
      if (signal?.aborted) throw new RuntimeProcessError('cancelled');
      return resolution.behavior === 'allow';
    } finally { signal?.removeEventListener('abort', abort); }
  }

  private async runShell(command: string, workingDirectory: string, signal?: AbortSignal): Promise<{ exitCode: number; output: string }> {
    const result = await runRuntimeShell(command, { cwd: workingDirectory, timeoutMs: SHELL_TIMEOUT_MS, signal, powershell: true });
    return { exitCode: result.exitCode, output: truncateText([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n')) };
  }

  private resolveWorkingDirectory(params: StreamChatParams): string {
    const roots = this.getAllowedRoots(params);
    const providerWorkspace = resolveProviderWorkspace(params);
    const candidate = providerWorkspace.workingDirectory || this.config.defaultWorkDir || process.cwd();
    const resolved = path.resolve(candidate);
    if (!isPathWithinAllowedRoots(resolved, roots)) {
      throw new Error(`工作目录不在允许范围内：${resolved}`);
    }
    return resolved;
  }

  private resolveAllowedPath(rawPath: string, workingDirectory: string, params: StreamChatParams): string {
    const roots = this.getAllowedRoots(params);
    const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(workingDirectory, rawPath);
    const resolved = path.resolve(candidate);
    if (!isPathWithinAllowedRoots(resolved, roots)) {
      throw new Error(`路径不在允许范围内：${resolved}`);
    }
    return resolved;
  }

  private getAllowedRoots(params: StreamChatParams): string[] {
    const providerWorkspace = resolveProviderWorkspace(params);
    if (providerWorkspace.source === 'workspace_plan') {
      return providerWorkspace.allowedRoots;
    }
    const configured = this.config.allowedWorkspaceRoots || [];
    const extras = params.additionalDirectories || [];
    return [...new Set([
      ...configured,
      ...splitWorkspacePathList(configured.join(';')),
      ...extras,
      params.workingDirectory || '',
      this.config.defaultWorkDir || '',
    ].filter(Boolean).map((item) => path.resolve(item)))];
  }

  private searchText(resolvedPath: string, pattern: string): string[] {
    const stat = fs.statSync(resolvedPath);
    const regex = new RegExp(pattern, 'i');
    const results: string[] = [];
    const visitFile = (filePath: string) => {
      const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);
      lines.forEach((line, index) => {
        if (regex.test(line)) {
          results.push(`${filePath}:${index + 1}: ${truncateText(line, 200)}`);
        }
      });
    };

    if (stat.isDirectory()) {
      const queue = [resolvedPath];
      while (queue.length > 0 && results.length < MAX_SEARCH_RESULTS) {
        const dir = queue.shift()!;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const next = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            queue.push(next);
          } else if (entry.isFile()) {
            visitFile(next);
            if (results.length >= MAX_SEARCH_RESULTS) break;
          }
        }
      }
    } else {
      visitFile(resolvedPath);
    }
    return results.slice(0, MAX_SEARCH_RESULTS);
  }

  private buildFinalReply(plan: LocalExecutionPlan, results: StepExecutionResult[], failed?: StepExecutionResult): string {
    if (failed) {
      return `本地执行失败：${firstNonEmptyLine(failed.output) || plan.reason}`;
    }
    if (results.length === 0) {
      return plan.reason || '本地已处理。';
    }
    const summary = results.map((item) => firstNonEmptyLine(item.output)).filter(Boolean).join('\n');
    if (plan.action === 'run_shell') {
      return summary ? `本地执行完成：\n${summary}` : '本地执行完成。';
    }
    return summary || '本地处理完成。';
  }

  private emitTerminalResponse(
    controller: ReadableStreamDefaultController<string>,
    sessionId: string,
    text: string,
    isError: boolean,
  ): void {
    controller.enqueue(sseEvent('text', text));
    controller.enqueue(sseEvent('result', {
      subtype: isError ? 'error' : 'success',
      is_error: isError,
      session_id: sessionId,
      usage: {},
    }));
    controller.close();
  }

  private makeExecutionSummary(plan: LocalExecutionPlan, success: boolean, summaryText: string): LocalLlmExecutionSummary {
    return {
      timestamp: new Date().toISOString(),
      action: plan.action,
      stepCount: plan.steps.length,
      success,
      provider: 'local_executor',
      reason: plan.reason,
      summary: truncateText(summaryText, 240),
    };
  }

  private readExecutionCount(): number {
    return readLocalLlmStatus(this.config).executionCount || 0;
  }

  private readExecutionFailures(): number {
    return readLocalLlmStatus(this.config).executionFailures || 0;
  }

  private appendRouteSummary(context: LocalAgentHandleContext, plan: LocalExecutionPlan, fallbackReason: string): void {
    const current = readLocalLlmStatus(this.config);
    appendLocalLlmRouteSummary(this.config, {
      timestamp: new Date().toISOString(),
      mode: context.mode,
      taskKind: plan.taskKind,
      decision: context.route?.decision || context.conservative.preferredDecision,
      provider: 'local',
      reason: plan.reason,
      compressedPromptChars: context.route?.compressedPrompt.length || context.conservative.compressedPrompt.length,
      compressedHistoryChars: context.route?.compressedHistory.length || context.conservative.compressedHistory.length,
      fallbackReason: fallbackReason || undefined,
    }, {
      routeHits: current.routeHits + 1,
      ...buildLocalProfileHitPatch(current, context.mode === 'local_only' ? 1 : 0),
      lastError: fallbackReason ? fallbackReason : '',
    });
  }

  canHandleMcpBridgeFastPathV2(params: StreamChatParams): boolean {
    return inferMcpFastIntent(params.prompt) !== null;
  }

  async handleMcpBridgeFastPathV2(
    controller: ReadableStreamDefaultController<string>,
    params: StreamChatParams,
    mode: LocalRouterMode,
  ): Promise<LocalAgentHandleResult> {
    const assessment = assessMcpInteraction(params.prompt);
    const intent = inferMcpFastIntent(params.prompt, assessment);
    if (!intent) return { handled: false };

    const directCall = intent === 'tool_call' ? matchDirectMcpToolCall(params.prompt) : null;
    const manifest = intent === 'tool_call'
      ? directCall && this.mcpBridge.resolveManifestByHint(directCall.target)
      : this.mcpBridge.resolveManifestFromPrompt(params.prompt);
    if (!manifest && (intent === 'status' || intent === 'list_tools')) {
      const text = this.buildGenericMcpHelpReply();
      this.recordMcpBridgeSummary(mode, LOCAL_PROFILE_DECISION, 'tool_request', text, true);
      this.emitTerminalResponse(controller, params.sessionId, text, false);
      return { handled: true };
    }

    if (!manifest) {
      if (intent === 'tool_call') params.onProviderTerminalFailure?.({ kind: 'runtime_tool_plan', phase: 'planning', reason: 'plan_rejected' });
      const text = `请先明确目标 MCP。可用入口：${this.formatAvailableMcpNames()}。`;
      this.recordMcpBridgeSummary(mode, 'refuse_local', 'tool_request', text, false);
      this.emitTerminalResponse(controller, params.sessionId, text, true);
      return { handled: true, fallbackToCodex: false, fallbackReason: text };
    }

    const access = buildTurnToolAccess(params);
    const options = { access, signal: params.abortController?.signal };
    const admission = this.toolExecutor.admitMcp(manifest, options, intent === 'start' || intent === 'stop');
    if (admission) {
      const text = `未完成：MCP 工作区准入失败（${admission}）。`;
      this.recordMcpBridgeSummary(mode, 'refuse_local', 'tool_request', text, false);
      this.emitTerminalResponse(controller, params.sessionId, text, true);
      return { handled: true };
    }

    if (intent === 'start') {
      const start = await this.mcpBridge.startService(manifest, options);
      const health = start.ok ? await this.mcpBridge.checkHealth(manifest, options) : null;
      const text = start.ok
        ? `${manifest.displayName || manifest.id}：${start.message}\n${health!.message}`
        : `${manifest.displayName || manifest.id} 启动失败：${start.message}`;
      const ok = start.ok && health?.ok === true;
      this.recordMcpBridgeSummary(mode, ok ? LOCAL_PROFILE_DECISION : 'refuse_local', 'tool_request', text, ok);
      this.emitTerminalResponse(controller, params.sessionId, text, !ok);
      return { handled: true };
    }

    if (intent === 'stop') {
      const stop = await this.mcpBridge.stopService(manifest, options);
      const text = stop.ok
        ? `${manifest.displayName || manifest.id}：${stop.message}`
        : `${manifest.displayName || manifest.id} 停止失败：${stop.message}`;
      this.recordMcpBridgeSummary(mode, stop.ok ? LOCAL_PROFILE_DECISION : 'refuse_local', 'tool_request', text, stop.ok);
      this.emitTerminalResponse(controller, params.sessionId, text, !stop.ok);
      return { handled: true };
    }

    if (intent === 'list_tools') {
      const { value: tools } = await this.withMcpTurn(params, manifest, localTurn => this.toolExecutor.listMcpTools(manifest, { ...options, localTurn }));
      const text = tools.length > 0
        ? `${manifest.displayName || manifest.id} 可用工具：\n${tools.join('\n')}`
        : `${manifest.displayName || manifest.id} 没有返回工具列表。`;
      this.recordMcpBridgeSummary(mode, LOCAL_PROFILE_DECISION, 'tool_request', text, true);
      this.emitTerminalResponse(controller, params.sessionId, text, false);
      return { handled: true };
    }

    if (intent === 'tool_call') {
      let args: Record<string, unknown>;
      try {
        if (!directCall || Buffer.byteLength(directCall.rawArgs, 'utf8') > 48_000) throw new Error('invalid_direct_mcp_arguments');
        args = parseStrictJsonRecord(Buffer.from(directCall.rawArgs, 'utf8'));
      } catch {
        params.onProviderTerminalFailure?.({ kind: 'runtime_tool_plan', phase: 'planning', reason: 'plan_rejected' });
        const text = '未完成：MCP 工具参数必须是一个没有重复键的 JSON 对象。';
        this.recordMcpBridgeSummary(mode, 'refuse_local', 'tool_request', text, false);
        this.emitTerminalResponse(controller, params.sessionId, text, true);
        return { handled: true };
      }
      const request: JsonToolRequest = { action: 'tool_request', tool: 'mcp_call', args: {
        manifestHint: manifest.id, tool: directCall.toolName, arguments: args,
      } };
      const toolId = `local-mcp-${crypto.randomUUID()}`;
      let dispatched = false;
      let completed: { value: JsonToolResult; reviewNotice: string } | undefined;
      try {
        completed = await this.withMcpTurn(params, manifest, localTurn => this.toolExecutor.execute(request, {
          ...options, localTurn, artifactDirectory: params.artifactDirectory, requiredFamilies: params.executionRequirement?.requiredToolFamilies,
          onMcpDispatch: () => {
            dispatched = true;
            controller.enqueue(sseEvent('tool_use', { id: toolId, name: 'JsonTool:mcp_call', input: request.args }));
          },
        }));
      } catch (error) {
        if (options.signal?.aborted) throw new RuntimeProcessError('cancelled');
        // After dispatch a cleanup/ledger failure cannot authorize a second call.
        if (!dispatched) throw error;
      }
      if (options.signal?.aborted) throw new RuntimeProcessError('cancelled');
      const result = completed?.value;
      const artifacts = result ? collectJsonToolArtifacts(result) : { images: [], files: [] };
      const artifactEvidence = hasRequiredJsonToolArtifacts(params.executionRequirement?.kind, artifacts);
      const complete = result?.ok === true && artifactEvidence;
      const terminal: RuntimeMcpFailure | undefined = readMcpReadinessFailure(result) ?? (dispatched && !result?.ok
        ? { kind: 'runtime_mcp', phase: 'execution', reason: 'outcome_unconfirmed' }
        : result?.ok && !artifactEvidence ? { kind: 'runtime_mcp', phase: 'execution', reason: 'artifact_missing' } : undefined);
      if (terminal) params.onProviderTerminalFailure?.(terminal);
      if (dispatched && result) controller.enqueue(sseEvent('tool_result', { tool_use_id: toolId, content: JSON.stringify(result), is_error: !result.ok }));
      const outcome = terminal ? `未完成：${describeProviderTerminalFailure(terminal)}。`
        : result?.ok ? buildVisibleToolOutcomeFallback(params.prompt, [{ request, result }]) : `未完成：${result?.error || 'MCP 工具执行失败'}`;
      const text = buildCtiFinalToolResponseEnvelope(
        [outcome, completed?.reviewNotice].filter(Boolean).join('\n'),
        artifacts, 'markdown',
      );
      this.recordMcpBridgeSummary(mode, complete ? LOCAL_PROFILE_DECISION : 'refuse_local', 'tool_request', text, complete);
      this.emitTerminalResponse(controller, params.sessionId, text, !complete);
      return { handled: true };
    }

    const health = await this.mcpBridge.checkHealth(manifest, options);
    const text = `${manifest.displayName || manifest.id} 状态：${health.message}`;
    this.recordMcpBridgeSummary(mode, health.ok ? LOCAL_PROFILE_DECISION : 'refuse_local', 'tool_request', text, health.ok);
    this.emitTerminalResponse(controller, params.sessionId, text, !health.ok && mode === 'local_only');
    return { handled: true };
  }

  private async withMcpTurn<T>(params: StreamChatParams, manifest: McpManifestRecord, operation: (turn: IsolatedLocalToolTurn | undefined) => Promise<T>):
    Promise<{ value: T; reviewNotice: string }> {
    const turn = manifest.type === 'stdio' ? createIsolatedLocalToolTurn(this.config, params, this.mcpBridge, {
      shell: false, mcpManifestIds: [manifest.id],
    }) : undefined;
    try {
      const value = await operation(turn);
      await turn?.close();
      params.abortController?.signal.throwIfAborted();
      return { value, reviewNotice: describeWorkspaceReviewAvailability(turn?.readWorkspaceReview()?.total) };
    }
    finally { await turn?.close(); }
  }

  private buildGenericMcpHelpReply(): string {
    const examples = this.mcpBridge.listAvailableManifestNames().slice(0, 2);
    const statusExample = examples[0] || 'Blender MCP';
    const toolsExample = examples[1] || examples[0] || 'Unity MCP';
    return [
      `可用 MCP 入口：${this.formatAvailableMcpNames()}。`,
      `要查状态：说“检查一下 ${statusExample} 状态”。`,
      `要看工具：说“${toolsExample} 有哪些工具”。`,
      '要启动或停止：请明确目标 MCP，再说“启动一下”或“停止一下”。',
    ].join('\n');
  }

  private formatAvailableMcpNames(): string {
    const names = this.mcpBridge.listAvailableManifestNames();
    return names.length > 0 ? names.join('、') : '当前没有启用的 MCP manifest';
  }

  private recordMcpBridgeSummary(
    mode: LocalRouterMode,
    decision: typeof LOCAL_PROFILE_DECISION | 'refuse_local',
    taskKind: LocalTaskKind,
    text: string,
    success: boolean,
  ): void {
    try {
      this.persistMcpBridgeSummary(mode, decision, taskKind, text, success);
    } catch {
      // Optional status must not cause Hub fallback after a real MCP action.
      console.warn('[local-agent] mcp_route_summary_unavailable');
    }
  }

  private persistMcpBridgeSummary(
    mode: LocalRouterMode,
    decision: typeof LOCAL_PROFILE_DECISION | 'refuse_local',
    taskKind: LocalTaskKind,
    text: string,
    success: boolean,
  ): void {
    const current = readLocalLlmStatus(this.config);
    appendLocalLlmRouteSummary(this.config, {
      timestamp: new Date().toISOString(),
      mode,
      taskKind,
      decision,
      provider: decision === LOCAL_PROFILE_DECISION ? 'local' : 'refuse_local',
      reason: truncateText(text, 240),
      compressedPromptChars: 0,
      compressedHistoryChars: 0,
    }, {
      routeHits: current.routeHits + 1,
      ...buildLocalProfileHitPatch(current, mode === 'local_only' && success ? 1 : 0),
      localRefusals: current.localRefusals + (success ? 0 : 1),
    });
    appendLocalLlmExecutionSummary(this.config, {
      timestamp: new Date().toISOString(),
      action: 'answer_only',
      stepCount: 0,
      success,
      provider: 'local_executor',
      reason: 'mcp_bridge',
      summary: truncateText(text, 240),
    }, {
      executionCount: current.executionCount + 1,
      executionFailures: current.executionFailures + (success ? 0 : 1),
    });
  }
}
