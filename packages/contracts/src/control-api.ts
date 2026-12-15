export type ControlApiRole = 'viewer' | 'operator' | 'owner';

/** Local WebView only. Account secrets, CLI paths and state roots never cross this boundary. */
export interface BotFleetItem {
  id: string;
  name: string;
  /** 'deepseek' is read-only compatibility for the 3.5 model-only binding. */
  harness: 'codex' | 'deepseek' | 'deepseek-harness' | 'minimax' | 'claude' | 'custom';
  pinned: boolean;
  running: boolean;
  connected: boolean;
  configured: boolean;
  detail: string;
  revision: string;
}
export interface BotFleetSnapshot {
  currentId: string;
  canManage: boolean;
  bots: BotFleetItem[];
}
export interface BotFleetCommands {
  'botFleet.list': Record<string, never>;
  'botFleet.create': { name: string; harness: Exclude<BotFleetItem['harness'], 'custom' | 'deepseek'> };
  'botFleet.edit': Pick<BotFleetItem, 'id' | 'revision' | 'name' | 'harness'>;
  'botFleet.configure': Pick<BotFleetItem, 'id' | 'revision'>;
  'botFleet.open': Pick<BotFleetItem, 'id'>;
}

/** Local only. Model authorization opens the native dialog; no credentials cross WebView. */
export interface ExecutorSettingsCommands {
  'executor.configureDshModel': Record<string, never>;
  'executor.setSessionDefault': { sessionId: string; executorId: string };
}

/** Only the local WebView may request a fixed document. Never include preview text in panel state. */
export type AgentHomeDocumentId = 'identity' | 'safety' | 'tools' | 'index' | 'guide';
export type AgentHomeHealth = 'utf8' | 'missing' | 'empty' | 'invalid_utf8' | 'nul' | 'replacement'
  | 'suspect' | 'too_large' | 'redirected' | 'unreadable' | 'unknown';
export type AgentHomeRequest = { id: AgentHomeDocumentId };
export interface AgentHomeCommands {
  'memory.previewAgentHome': AgentHomeRequest;
  'memory.openAgentHome': AgentHomeRequest;
}
export interface AgentHomePreview { id: AgentHomeDocumentId; text: string }
export interface AgentHomeEntry {
  id: AgentHomeDocumentId;
  name: string;
  path: string;
  exists: boolean;
  health: AgentHomeHealth;
}
export interface SelfMaintenanceLayoutSnapshot {
  dailyReflectionCount: number | null;
  workProfileCount: number | null;
  correctionDocumentCount: number | null;
  versionBackupCount: number | null;
  classifierCalls: number | null;
  classifierSkips: number | null;
  classifierApplied: number | null;
  classifierRejected: number | null;
  classifierErrors: number | null;
  averageDurationMs: number | null;
  lockConflicts: number | null;
  hashConflicts: number | null;
  trialRuleCount: number | null;
  confirmedRuleCount: number | null;
  regressedRuleCount: number | null;
  lastUpdatedAt: string | null;
  metricsUpdatedAt: string | null;
  statusPath: string;
}

export interface WebLiveSyncStatus {
  status: 'current' | 'outdated' | 'diverged' | 'missing' | 'error' | 'unavailable';
  lastSyncedAt: string;
  suiteCommit: string;
  liveCommit: string;
  summary: string;
  canSync: boolean;
  detail: string;
  legacyEntryPresent?: boolean;
  legacyEntryPath?: string;
  canOpenUpdateCenter?: boolean;
}

export const LOCAL_ISOLATION_CHECK_PROTOCOL = 'cti-local-isolation-check/v1' as const;
export interface LocalIsolationCheckResult {
  protocol: typeof LOCAL_ISOLATION_CHECK_PROTOCOL;
  status: 'passed' | 'unavailable' | 'failed' | 'cleanup_unconfirmed';
}

export const ISOLATED_MODEL_CHECK_PROTOCOL = 'cti-isolated-model-check/v1' as const;
export interface IsolatedModelCheckResult {
  protocol: typeof ISOLATED_MODEL_CHECK_PROTOCOL;
  status: 'passed' | 'not_configured' | 'request_failed' | 'plan_rejected' | 'isolation_unavailable'
    | 'isolation_failed' | 'cleanup_unconfirmed' | 'answer_failed' | 'answer_rejected';
}

export const WORKSPACE_REVIEW_PANEL_PROTOCOL = 'cti-workspace-review-panel/v1' as const;
export const WORKSPACE_CHANGE_SELECTION_LIMIT = 12;
export const WORKSPACE_REVIEW_CHANGE_LIMIT = 2048;

export function isWorkspaceChangeCommandScope(turnId: string, requestId: string): boolean {
  return /^[A-Za-z0-9._:-]{1,180}$/u.test(turnId) && /^[a-f0-9]{32}$/u.test(requestId);
}

/** Desktop can draft only these read-only follow-ups. The original chat authorizes them. */
export function formatWorkspaceChangeQueryCommand(
  action: 'status' | 'inspect', input: { turnId: string; requestId: string },
): string | null {
  return (action === 'status' || action === 'inspect') && isWorkspaceChangeCommandScope(input.turnId, input.requestId)
    ? `/changes ${action} ${input.turnId} ${input.requestId}` : null;
}

/** Owner command syntax only. Trusted Runtime still verifies the scope, selection and role. */
export function parseWorkspaceChangeDisplayIndices(value: string): number[] | null {
  if (value.length > WORKSPACE_CHANGE_SELECTION_LIMIT * 5 - 1) return null;
  const tokens = value.split(',');
  if (tokens.length > WORKSPACE_CHANGE_SELECTION_LIMIT || tokens.some(token => !/^[1-9][0-9]{0,3}$/u.test(token))) return null;
  const indices = tokens.map(Number);
  return indices.some(index => index > WORKSPACE_REVIEW_CHANGE_LIMIT) || new Set(indices).size !== indices.length ? null : indices;
}

export function formatWorkspaceChangePreviewCommand(input: {
  turnId: string;
  requestId: string;
  reviewSha256: string;
  projectId: string;
  displayIndices: readonly number[];
}): string | null {
  const { turnId, requestId, reviewSha256, projectId } = input;
  if (!isWorkspaceChangeCommandScope(turnId, requestId)
      || !/^[a-f0-9]{64}$/u.test(reviewSha256) || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(projectId)
      || input.displayIndices.length > WORKSPACE_CHANGE_SELECTION_LIMIT || [...input.displayIndices].some(index => !Number.isInteger(index))) return null;
  const indices = parseWorkspaceChangeDisplayIndices(input.displayIndices.join(','));
  return indices ? `/changes preview ${turnId} ${requestId} ${reviewSha256} ${projectId} ${indices.sort((a, b) => a - b).join(',')}` : null;
}

export interface WorkspaceReviewPanelRequest {
  sessionId: string;
  turnId: string;
  requestId: string | null;
  offset: number;
}

export interface WorkspaceReviewPanelChange {
  index: number;
  mountIndex: number;
  relativePath: string;
  before: 'file' | 'directory' | null;
  after: 'file' | 'directory' | null;
}

export interface WorkspaceReviewPanelPage {
  requestId: string;
  reviewSha256: string;
  offset: number;
  total: number;
  changes: WorkspaceReviewPanelChange[];
}

export interface WorkspaceReviewPanelResult {
  protocol: typeof WORKSPACE_REVIEW_PANEL_PROTOCOL;
  requestIds: string[];
  review: WorkspaceReviewPanelPage | null;
}

export const CONTROL_PANEL_STATE_SCHEMA = 'codex-im-suite/control-panel-state/v1' as const;
export const CONTROL_COMMAND_SCHEMA = 'codex-im-suite/control-command/v1' as const;
export const CONTROL_RESULT_SCHEMA = 'codex-im-suite/control-result/v1' as const;

export interface ControlCommandRequest<TPayload = unknown> {
  schema: typeof CONTROL_COMMAND_SCHEMA;
  id: string;
  type: 'command';
  command: string;
  payload: TPayload;
  nodeId?: string;
}

export type ControlCommandEnvelope<TPayload = unknown> = ControlCommandRequest<TPayload>;

export interface ControlCommandResult<TData = unknown> {
  schema: typeof CONTROL_RESULT_SCHEMA;
  id: string;
  type: 'result';
  ok: boolean;
  data?: TData;
  error?: string;
  nodeId?: string;
}

export interface RuntimeActionContract {
  id: string;
  label: string;
  enabled: boolean;
  reason?: string;
}

export type RuntimeCredentialStatusContract = { name: string } & (
  | { status: 'available'; source: 'bridge_config' | 'windows_user' | 'user_vault' }
  | { status: 'missing' | 'blocked'; source: null }
);

export interface RuntimeUnitContract<TStatus extends string = string> {
  unitId: string;
  id: string;
  displayName: string;
  kind: string;
  category: string;
  status: TStatus;
  detail: string;
  enabled: boolean;
  installState: string;
  source: string;
  cwd: string;
  version: string;
  description: string;
  canInstall: boolean;
  actions: RuntimeActionContract[];
  /** Only the local WebView receives service credential metadata. */
  credentialStatus?: RuntimeCredentialStatusContract[];
  credentialStatusError?: 'runtime_unavailable' | 'read_failed';
}

export interface ControlPanelSuiteContract {
  version: string;
  protocol: string;
  branch: string;
  commit: string;
  gitDirty: number;
  suiteRoot: string;
  skillDir: string;
}

/**
 * 面板各领域继续拥有自己的强类型视图；这里固定跨宿主的顶层 wire 形状，
 * 避免 React、HTTP 和 WebView2 分别复制一份 PanelState。
 */
export interface ControlPanelStateSections {
  services: unknown[];
  nodes: unknown;
  extensions: unknown;
  skillGovernance: unknown;
  promptSnapshots: unknown;
  scheduledTasks: unknown;
  mcp: unknown;
  release: unknown;
  liveSync: WebLiveSyncStatus;
  settings: unknown;
  history: unknown;
  workflow: unknown;
  projectRegistry: unknown;
  memory: unknown;
  memorySkillAssets: unknown;
  memoryReminders: unknown;
  executors: unknown;
  permissions: unknown;
  paths: unknown;
  activities: unknown[];
  diagnostics?: unknown;
}

export interface ControlPanelStateContract<
  TSections extends ControlPanelStateSections = ControlPanelStateSections,
> {
  schema: typeof CONTROL_PANEL_STATE_SCHEMA;
  generatedAt: string;
  suite: ControlPanelSuiteContract;
  services: TSections['services'];
  nodes: TSections['nodes'];
  extensions: TSections['extensions'];
  skillGovernance: TSections['skillGovernance'];
  promptSnapshots: TSections['promptSnapshots'];
  scheduledTasks: TSections['scheduledTasks'];
  mcp: TSections['mcp'];
  release: TSections['release'];
  liveSync: TSections['liveSync'];
  settings: TSections['settings'];
  history: TSections['history'];
  workflow: TSections['workflow'];
  projectRegistry: TSections['projectRegistry'];
  memory: TSections['memory'];
  memorySkillAssets: TSections['memorySkillAssets'];
  memoryReminders: TSections['memoryReminders'];
  executors: TSections['executors'];
  permissions: TSections['permissions'];
  paths: TSections['paths'];
  activities: TSections['activities'];
  diagnostics?: TSections['diagnostics'];
}

export interface ControlPlaneState<TNode = unknown> {
  schema: 'codex-im-suite/control-plane-state/v1';
  generatedAt: string;
  activeNodeId: string;
  nodes: TNode[];
}
