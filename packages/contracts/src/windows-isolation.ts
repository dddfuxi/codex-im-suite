/** Private trusted-owner transport; never a model-facing tool contract. */
export const WINDOWS_ISOLATION_PROTOCOL = 'cti-windows-isolation-host/v2' as const;
export const WINDOWS_ISOLATION_REQUEST_MAX_BYTES = 8 * 1024 * 1024;
export const WINDOWS_ISOLATION_TOOL_MAX_FILES = 16384;
export const WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES = 16384;
export const WINDOWS_ISOLATION_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
export const WINDOWS_ISOLATION_PROJECTION_MAX_BYTES = 8 * 1024 * 1024;
/** Protected in structured local tools and excluded before native workspace copying.
 * The native mirror is checked against this list by the projection regressions. */
export const WORKSPACE_PROTECTED_BASENAMES = Object.freeze([
  '.env', '.env.local', '.env.production', 'auth.json', 'config.env', 'credentials.json', 'mcp-credentials',
] as const);
export const WORKSPACE_WRITEBACK_RETENTION_PREFIX = '.cti-writeback-retained-' as const;
export function isWorkspaceProtectedBasename(name: string): boolean {
  const lower = name.toLowerCase();
  return (WORKSPACE_PROTECTED_BASENAMES as readonly string[]).includes(lower)
    || lower.startsWith(WORKSPACE_WRITEBACK_RETENTION_PREFIX);
}

interface IsolationHeader {
  protocol: typeof WINDOWS_ISOLATION_PROTOCOL;
  requestId: string;
}
export interface WindowsIsolationOpen extends IsolationHeader {
  type: 'open';
  leaseDirectory: string;
  maxActiveProcesses: number;
  maxCommittedBytes: number;
}
export interface WindowsIsolationRun extends IsolationHeader {
  type: 'run';
  executable: string;
  arguments: string[];
  workingDirectory: string;
  environment: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
}
export interface WindowsIsolationCancel extends IsolationHeader { type: 'cancel' }
export interface WindowsProjectionMount { sourceDirectory: string; readOnly: boolean }
export interface WindowsProjectionToolFile { sourcePath: string; relativePath: string; expectedSha256: string }
/** Directory entries are hashed separately; no placeholder files or implicit host lookup. */
export interface WindowsProjectionToolDirectory { sourcePath: string; relativePath: string; expectedEntriesSha256: string }
export interface WindowsProjectionLimits { maxEntries: number; maxBytes: number; maxFileBytes: number; maxDepth: number }
export interface WindowsIsolationProject extends IsolationHeader {
  type: 'project';
  mounts: WindowsProjectionMount[];
  deniedRoots: string[];
  toolFiles: WindowsProjectionToolFile[];
  toolDirectories: WindowsProjectionToolDirectory[];
  limits: WindowsProjectionLimits;
}
export interface WindowsProjectionMapping extends WindowsProjectionMount { projectionDirectory: string }
export interface WindowsProjectionFile {
  relativePath: string; bytes: number; sha256: string; sourceIdentity: string; projectionIdentity: string;
}
export interface WindowsProjectionSnapshot {
  projectionDirectory: string; mounts: WindowsProjectionMapping[]; directories: string[]; files: WindowsProjectionFile[]; totalBytes: number; sha256: string;
}
export interface WindowsIsolationProjected extends IsolationHeader { type: 'projected'; snapshot: WindowsProjectionSnapshot }
export interface WindowsIsolationReady extends IsolationHeader {
  type: 'ready';
  packageSid: string;
  projectionDirectory: string;
  maxActiveProcesses: number;
  maxCommittedBytes: number;
}
export interface WindowsIsolationResult {
  protocol: typeof WINDOWS_ISOLATION_PROTOCOL;
  type: 'result';
  requestId: string | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  failureCode: string | null;
  cleanupConfirmed: boolean;
  nativeErrorCode: number | null;
  profileCreated: boolean;
  profileDeleted: boolean;
}
export type WindowsIsolationHostMessage = WindowsIsolationReady | WindowsIsolationProjected | WindowsIsolationResult;

/** Stateful private owner protocol. Older owners intentionally reject v2 directory semantics. */
export const WINDOWS_ISOLATION_TURN_PROTOCOL = 'cti-windows-isolation-turn/v2' as const;
type TurnFrame<T> = T extends unknown ? Omit<T, 'protocol'> & { protocol: typeof WINDOWS_ISOLATION_TURN_PROTOCOL } : never;
export type WindowsIsolationTurnOpen = TurnFrame<WindowsIsolationOpen>;
export type WindowsIsolationTurnProject = TurnFrame<WindowsIsolationProject>;
export type WindowsIsolationTurnRun = TurnFrame<WindowsIsolationRun> & { sequence: number };
export type WindowsIsolationTurnClose = Omit<TurnFrame<WindowsIsolationCancel>, 'type'> & { type: 'close' | 'close_with_review' };
export interface WindowsIsolationTurnCommandResult {
  protocol: typeof WINDOWS_ISOLATION_TURN_PROTOCOL;
  type: 'command_result'; requestId: string; sequence: number;
  exitCode: number; stdout: string; stderr: string; cleanupConfirmed: true;
}
export interface WindowsIsolationTurnReviewed {
  protocol: typeof WINDOWS_ISOLATION_TURN_PROTOCOL;
  type: 'reviewed';
  requestId: string;
  reviewSha256: string;
}
export type WindowsIsolationTurnMessage = TurnFrame<WindowsIsolationHostMessage> | WindowsIsolationTurnCommandResult | WindowsIsolationTurnReviewed;
