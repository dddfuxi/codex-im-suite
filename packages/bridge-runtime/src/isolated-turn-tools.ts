import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeIsolationFailure, RuntimeIsolationFailureDetail, StreamChatParams } from 'claude-to-im/host';
import type { Config } from './config.js';
import { createRuntimeTurnStorage, type RuntimeTurnStorage } from './turn-storage.js';
import { resolveWindowsIsolationHost } from './windows-isolation-recovery.js';
import { assertUnredirectedPath, IsolationLeaseError } from './artifacts/isolation-lease.js';
import { withWindowsIsolationTurn, type WindowsIsolationTurn } from './windows-isolation-turn.js';
import { WindowsIsolationClientError } from './windows-isolation-client.js';
import { executeJsonToolRequestAsync, injectMcpArtifactRoot, MAX_ISOLATED_EDIT_BYTES, stripMcpArtifactRoot, validateJsonToolRequest, type JsonToolRequest, type JsonToolResult, type JsonToolValidationOptions } from './local-agent-tool-protocol.js';
import { getWorkspacePathError } from './workspace-path-access.js';
import { maskSecrets } from './logger.js';
import { WINDOWS_ISOLATION_TOOL_MAX_FILES, WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES } from '@codex-im-suite/contracts/windows-isolation';
import type { ToolRuntimeManifest } from '@codex-im-suite/contracts/tool-runtimes';
import { loadToolRuntimeManifest, prepareToolRuntimes, selectToolRuntimeManifest } from './isolated-tool-runtimes.js';
import { prepareMcpIsolationBundle, mcpIsolationFingerprint, type McpIsolationDefinition, type PreparedMcpIsolationBundle } from './mcp-isolation-bundle.js';
import { exchangeIsolatedMcp } from './isolated-mcp-exchange.js';
import type { McpBridge } from './mcp-bridge.js';
import { resolveProviderWorkspace } from './provider-workspace.js';
import { checkpointShellArtifacts } from './shell-artifact-checkpoint.js';
import { ISOLATED_NODE_PATH_FLAGS } from './windows-isolation-projection.js';

const POWERSHELL_POLICY_MARKER = 'cti_powershell_language_policy_restricted';
const POWERSHELL_READY_MARKER = 'cti_powershell_language_policy_ready';
const POWERSHELL_POLICY_EXIT = 78;
const POWERSHELL_MODE_CHECK = "$ProgressPreference='SilentlyContinue';"
  + "if($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage')";

function isolatedPowerShellArguments(command: string): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
}

// This evidence is attached to the dispatcher's in-process result identity.
// Serialized tool events, tools' returned data and model-supplied text cannot mint it.
const isolatedToolFailures = new WeakMap<JsonToolResult, RuntimeIsolationFailureDetail>();

function terminalToolFailure(result: Omit<JsonToolResult, 'ok' | 'replayBlocked'>, detail: RuntimeIsolationFailureDetail): JsonToolResult {
  const failed: JsonToolResult = { ...result, ok: false, replayBlocked: true };
  isolatedToolFailures.set(failed, detail);
  return failed;
}

export function readIsolatedToolTerminalFailure(result: JsonToolResult): RuntimeIsolationFailureDetail | undefined {
  const failure = isolatedToolFailures.get(result);
  return failure && { ...failure };
}

export type IsolatedWorkspaceOperation =
  | { type: 'read_file'; path: string }
  | { type: 'write_file'; path: string; content: string }
  | { type: 'search_text'; path: string; pattern: string };

export interface IsolatedLocalToolTurn {
  describePlanningEnvironment(): string;
  execute(request: JsonToolRequest, access: JsonToolValidationOptions): Promise<JsonToolResult>;
  executePowerShell(command: string, access: JsonToolValidationOptions, timeoutMs: number): Promise<JsonToolResult>;
  executePowerShellArtifact(command: string, artifactPaths: readonly string[], access: JsonToolValidationOptions, timeoutMs: number): Promise<JsonToolResult>;
  executeWorkspaceOperation(operation: IsolatedWorkspaceOperation, access: JsonToolValidationOptions): Promise<JsonToolResult>;
  collectWorkspaceFiles(paths: readonly string[], access: JsonToolValidationOptions): Promise<string[]>;
  hasOnlyReadOnlyWorkspaceMounts(): boolean;
  exchangeMcp(definition: McpIsolationDefinition | undefined, method: 'tools/list' | 'tools/call', params: Record<string, unknown>, access: JsonToolValidationOptions, timeoutMs?: number, signal?: AbortSignal, onDispatch?: () => void): Promise<unknown>;
  collectMcpArtifacts(): Promise<string[]>;
  close(): Promise<void>;
  hasAttemptedWorkspaceMutation(): boolean;
  readWorkspaceReview(): { total: number } | null;
}

export function settleIsolatedToolFailure(turn: IsolatedLocalToolTurn, detail: RuntimeIsolationFailureDetail): RuntimeIsolationFailure {
  const total = turn.readWorkspaceReview()?.total;
  const bound = { kind: 'runtime_isolation' as const, phase: 'execution' as const, ...(total ? { workspaceReviewEntries: total } : {}) };
  return detail.reason === 'command_nonzero' ? { ...bound, reason: detail.reason, exitCode: detail.exitCode }
    : { ...bound, reason: detail.reason };
}

/** Immutable capability ceiling installed by the trusted dispatch entry. */
export interface IsolatedTurnToolScope {
  shell: boolean;
  editFile?: boolean;
  mcpManifestIds: readonly string[];
}

export class IsolatedMcpDependencyError extends Error {
  constructor() { super('MCP 隔离依赖不可用或超出预算，本轮未执行该服务。'); }
}

function isUnavailableMcpDependency(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error instanceof IsolationLeaseError
    || ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))
    || /^(?:(?:mcp|dependency)_bundle_(?:root_invalid|protected_or_redirected|path_invalid|file_invalid|limit|entry_missing|argument_missing)|tool_runtime_(?:budget_exceeded|entry_or_path_missing)|isolated_mcp_tool_runtime_unknown)$/u.test(error.message);
}

export function hasOnlyReadOnlyWorkspaceMounts(plan: StreamChatParams['workspacePlan']): boolean {
  return !!plan && plan.primaryWorkspace.accessMode === 'read_only' && plan.temporaryMounts.every(mount => mount.accessMode === 'read_only');
}

/** Describe the actual local executor to every planner that can dispatch it. */
const ISOLATED_LOCAL_TOOL_PROMPT = [
  'Local file and shell tools use one isolated workspace copy. Structured paths map to that copy.',
  'Use relative paths inside shell commands; embedded original absolute paths are not rewritten.',
  'The trusted tool scope determines which executables are projected; file-only turns use the base Node runtime. Changes to the original project require separate workspace review and authorized writeback.',
  'Additional Git, Python or executable runtimes are available only through a trusted Runtime manifest and the turn tool scope. Never assume host-installed tools or packages are accessible.',
  'Configured stdio MCP with a declared isolation dependency closure shares this workspace copy; undeclared stdio execution is refused. HTTP MCP uses a separately authorized remote boundary and does not share this copy.',
  'In a read-only turn, only exact tools declared for read-only isolated stdio execution may run, and they cannot deliver artifacts.',
].join(' ');

/** One trusted configuration read per round, independent of when an owner can be created. */
export class IsolatedToolRuntimeSnapshot {
  private manifest?: ToolRuntimeManifest | null;

  constructor(private readonly filePath?: string) {}

  read(): ToolRuntimeManifest {
    if (this.manifest === undefined) {
      try { this.manifest = loadToolRuntimeManifest(this.filePath); }
      catch { this.manifest = null; }
    }
    if (!this.manifest) throw new Error('tool_runtime_manifest_unavailable_or_invalid');
    return this.manifest;
  }

  describePlanningEnvironment(shellAllowed: boolean): string {
    if (!shellAllowed) return ISOLATED_LOCAL_TOOL_PROMPT;
    let manifest: ToolRuntimeManifest;
    try { manifest = this.read(); }
    catch {
      return ISOLATED_LOCAL_TOOL_PROMPT + ' The trusted tool-runtime configuration is invalid or unavailable; isolated tool preparation will fail closed.';
    }
    if (manifest.runtimes.length === 0) {
      return ISOLATED_LOCAL_TOOL_PROMPT + ' No optional shell runtimes are declared for this turn.';
    }
    const declared = manifest.runtimes.map(runtime => {
      const command = runtime.entryPoint.split('/').at(-1) || '';
      return /^[a-z0-9_.+-]{1,64}\.(?:exe|cmd|bat)$/iu.test(command) ? `${runtime.id} (${command})` : runtime.id;
    });
    return ISOLATED_LOCAL_TOOL_PROMPT
      + ` Declared optional shell runtimes (subject to dependency and quota checks before use): ${declared.join(', ')}.`;
  }
}

/** Lazy per-turn owner; no shared mutable session or global project mount. */
export class RuntimeIsolatedToolTurn implements IsolatedLocalToolTurn {
  private opening?: Promise<WindowsIsolationTurn>;
  private owner?: Promise<void>;
  private finish?: () => void;
  private closing?: Promise<void>;
  private sealed = false;
  private closeConfirmed = false;
  private busy = false;
  private bundles = new Map<string, PreparedMcpIsolationBundle>();
  private unavailableMcpIds = new Set<string>();
  private mcpArtifactDirectory?: string;
  private readonly controller = new AbortController();
  private readonly releaseParentSignal: () => void;
  private readonly scope: { sessionId: string; turnId: string };
  private readonly allowShell: boolean;
  private readonly allowEditFile: boolean;
  private isolationRequestId?: string;
  private workspaceReviewRequested = false;
  private workspaceMutationAttempted = false;
  private readonly allowedMcpIds?: ReadonlySet<string>;
  private readonly runtimeManifestSnapshot: IsolatedToolRuntimeSnapshot;

  constructor(private readonly input: {
    params: StreamChatParams; storage: RuntimeTurnStorage; hostDll: string; dotnetExecutable: string;
    toolRuntimeManifestPath?: string;
    runtimeManifestSnapshot?: IsolatedToolRuntimeSnapshot;
    requireDiskCleanup?: boolean;
    loadMcpDefinitions?: () => McpIsolationDefinition[];
    toolScope?: IsolatedTurnToolScope;
  }) {
    const parentSignal = input.params.abortController?.signal;
    const relay = () => this.controller.abort(parentSignal?.reason);
    if (parentSignal?.aborted) relay(); else parentSignal?.addEventListener('abort', relay, { once: true });
    this.releaseParentSignal = () => parentSignal?.removeEventListener('abort', relay);
    this.input = { ...input, params: { ...input.params, abortController: this.controller } };
    this.scope = { sessionId: input.params.sessionId, turnId: input.params.turnId || crypto.randomUUID() };
    this.allowShell = input.toolScope?.shell ?? true;
    this.allowEditFile = input.toolScope?.editFile === true;
    this.allowedMcpIds = input.toolScope && new Set(input.toolScope.mcpManifestIds);
    this.runtimeManifestSnapshot = input.runtimeManifestSnapshot ?? new IsolatedToolRuntimeSnapshot(input.toolRuntimeManifestPath);
  }

  private open(): Promise<WindowsIsolationTurn> {
    if (this.sealed) throw new Error('isolated_turn_closed');
    if (this.opening) return this.opening;
    this.opening = this.openPrepared();
    return this.opening;
  }

  describePlanningEnvironment(): string {
    return this.runtimeManifestSnapshot.describePlanningEnvironment(this.allowShell);
  }

  private async openPrepared(): Promise<WindowsIsolationTurn> {
    this.controller.signal.throwIfAborted();
    const manifest = this.runtimeManifestSnapshot.read(), deadline = Date.now() + manifest.preparationTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; this.controller.abort(new Error('isolated_preparation_timeout')); }, manifest.preparationTimeoutMs);
    try { return await this.openWithTools(manifest, deadline); }
    catch (error) {
      if (!timedOut) throw error;
      await this.owner?.catch(() => {});
      throw new WindowsIsolationClientError('preparation_timeout', error instanceof WindowsIsolationClientError ? error.cleanupConfirmed : !this.owner);
    } finally { clearTimeout(timer); }
  }

  private async openWithTools(manifest: ToolRuntimeManifest, deadline: number): Promise<WindowsIsolationTurn> {
    const { params, storage, hostDll, dotnetExecutable } = this.input;
    params.abortController?.signal.throwIfAborted();
    if (!params.workspacePlan || !this.scope.sessionId) throw new Error('isolated_turn_scope_missing');
    const definitions = this.allowedMcpIds?.size === 0 ? [] :
      (this.input.loadMcpDefinitions?.() || []).filter(definition => !this.allowedMcpIds || this.allowedMcpIds.has(definition.id));
    const signal = params.abortController?.signal;
    const seen = new Set<string>();
    for (const { id } of definitions) {
      if (seen.has(id.toLowerCase())) throw new Error('mcp_isolation_duplicate_id');
      seen.add(id.toLowerCase());
    }
    const tool = (sourcePath: string, relativePath: string) => {
      const bytes = fs.readFileSync(sourcePath);
      return { sourcePath, relativePath, expectedSha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    };
    type BaseTool = ReturnType<typeof tool>;
    const systemTools = new Map<string, BaseTool>();
    const systemFiles = (needsCmd: boolean, needsPowerShell: boolean) => {
      const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
      const get = (source: string) => {
        let file = systemTools.get(source);
        if (!file) {
          assertUnredirectedPath(source);
          file = tool(source, path.basename(source));
          systemTools.set(source, file);
        }
        return file;
      };
      return [...(needsCmd ? [get(path.join(system, 'cmd.exe'))] : []),
        ...(needsPowerShell ? ['powershell.exe', 'powershell.exe.config'].map(name => get(path.join(system, 'WindowsPowerShell', 'v1.0', name))) : [])];
    };
    const node = tool(process.execPath, 'node.exe');
    let needsCmd = this.allowShell, needsPowerShell = this.allowShell;
    let baseTools = [node, ...systemFiles(needsCmd, needsPowerShell)];
    const baseline = selectToolRuntimeManifest(manifest, this.allowShell, []);
    const prepared = await prepareToolRuntimes(baseline, signal);
    const runtimeIds = new Set(baseline.runtimes.map(item => item.id));
    const withinBudget = (base: readonly BaseTool[], files: number, dirs: number, bytes: number) =>
      base.length + files <= WINDOWS_ISOLATION_TOOL_MAX_FILES && dirs <= WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES
      && bytes + base.reduce((sum, file) => sum + file.size, 0) <= manifest.maxToolBytes;
    if (!withinBudget(baseTools, prepared.toolFiles.length, prepared.toolDirectories.length, prepared.totalBytes)) throw new Error('tool_runtime_budget_exceeded');
    let worker: BaseTool | undefined;
    for (const definition of definitions) {
      signal?.throwIfAborted();
      let bundle: PreparedMcpIsolationBundle, extra: ToolRuntimeManifest, runtimes: typeof prepared;
      try {
        const selected = selectToolRuntimeManifest(manifest, false, [definition.spec.toolRuntimeIds]);
        bundle = await prepareMcpIsolationBundle(definition, signal);
        extra = { ...selected, runtimes: selected.runtimes.filter(item => !runtimeIds.has(item.id)) };
        runtimes = await prepareToolRuntimes(extra, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (!isUnavailableMcpDependency(error)) throw error;
        this.unavailableMcpIds.add(definition.id);
        continue;
      }
      worker ??= tool(fileURLToPath(new URL(fileURLToPath(import.meta.url).endsWith('.ts')
        ? '../dist/isolated-mcp-worker.cjs' : './isolated-mcp-worker.cjs', import.meta.url)), 'isolated-mcp-worker.cjs');
      const candidateCmd = needsCmd || definition.spec.toolRuntimeIds === undefined;
      const candidatePowerShell = needsPowerShell || candidateCmd || definition.spec.runtime === 'powershell';
      const candidateBase = [node, ...systemFiles(candidateCmd, candidatePowerShell), worker];
      const totalBytes = prepared.totalBytes + bundle.totalBytes + runtimes.totalBytes;
      if (!withinBudget(candidateBase, prepared.toolFiles.length + bundle.toolFiles.length + runtimes.toolFiles.length,
        prepared.toolDirectories.length + bundle.toolDirectories.length + runtimes.toolDirectories.length, totalBytes)) {
        this.unavailableMcpIds.add(definition.id);
        continue;
      }
      for (const item of extra.runtimes) runtimeIds.add(item.id);
      prepared.toolFiles.push(...runtimes.toolFiles, ...bundle.toolFiles);
      prepared.toolDirectories.push(...runtimes.toolDirectories, ...bundle.toolDirectories);
      prepared.runtimes.push(...runtimes.runtimes);
      prepared.totalBytes = totalBytes;
      needsCmd = candidateCmd; needsPowerShell = candidatePowerShell; baseTools = candidateBase;
      this.bundles.set(bundle.id, bundle);
    }
    signal?.throwIfAborted();
    if (this.sealed) throw new Error('isolated_turn_closed');
    // All authoritative roots come from the plan. Artifact output is collected
    // afterwards; the real artifact directory is never mounted into the child.
    const lease = storage.createWindowsIsolationLease({ ...this.scope, workspacePlan: params.workspacePlan });
    this.isolationRequestId = lease.requestId;
    let resolve!: (turn: WindowsIsolationTurn) => void, reject!: (error: unknown) => void;
    const ready = new Promise<WindowsIsolationTurn>((yes, no) => { resolve = yes; reject = no; });
    const toolFiles = [...baseTools.map(({ size: _size, ...file }) => file), ...prepared.toolFiles];
    const toolBytes = prepared.totalBytes + baseTools.reduce((sum, file) => sum + file.size, 0);
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('isolated_preparation_timeout');
    const finished = new Promise<void>(done => { this.finish = done; });
    this.owner = withWindowsIsolationTurn({ lease, hostDll, dotnetExecutable, signal: params.abortController?.signal, maxOutputBytes: 16 * 1024 ** 2,
      requireDiskCleanup: this.input.requireDiskCleanup,
      preparationTimeoutMs: Math.max(1, deadline - Date.now()),
      projection: { toolFiles, runtimes: prepared.runtimes,
        toolDirectories: prepared.toolDirectories, executableRelativePath: 'node.exe', arguments: [],
        limits: { maxEntries: 100000, maxBytes: manifest.workspaceMaxBytes + toolBytes, maxFileBytes: 128 * 1024 ** 2, maxDepth: 64 } },
      operation: async turn => { resolve(turn); await finished; },
    });
    // Observe early/late failure immediately, including abort during model time.
    void this.owner.catch(error => { this.sealed = true; reject(error); });
    return ready;
  }

  hasOnlyReadOnlyWorkspaceMounts(): boolean {
    return hasOnlyReadOnlyWorkspaceMounts(this.input.params.workspacePlan);
  }

  async exchangeMcp(definition: McpIsolationDefinition | undefined, method: 'tools/list' | 'tools/call', params: Record<string, unknown>, access: JsonToolValidationOptions, timeoutMs = 30000, signal?: AbortSignal, onDispatch?: () => void): Promise<unknown> {
    if (!definition) throw new Error('mcp_isolation_dependency_declaration_required');
    if (this.allowedMcpIds && !this.allowedMcpIds.has(definition.id)) throw new Error('isolated_mcp_outside_tool_scope');
    if (this.busy || this.sealed) throw new Error('isolated_turn_not_active');
    signal?.throwIfAborted();
    const readOnlyCall = method === 'tools/call' && !!access.readOnly;
    if (readOnlyCall && (!this.hasOnlyReadOnlyWorkspaceMounts() || typeof params.name !== 'string'
      || !definition.spec.readOnlyTools?.includes(params.name))) throw new Error('mcp_isolation_read_only');
    const abort = () => this.controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    this.busy = true; this.mcpArtifactDirectory = undefined;
    try {
      const turn = await this.open(), bundle = this.bundles.get(definition.id), snapshot = turn.snapshot;
      if (this.unavailableMcpIds.has(definition.id)) throw new IsolatedMcpDependencyError();
      if (!bundle || bundle.fingerprint !== mcpIsolationFingerprint(definition)) throw new Error('mcp_isolation_definition_changed');
      const cwd = this.workspacePath(definition.cwd, access, false, snapshot);
      const mount = snapshot.mounts.filter(item => cwd === item.projectionDirectory || cwd.startsWith(item.projectionDirectory + path.sep))
        .sort((left, right) => right.projectionDirectory.length - left.projectionDirectory.length)[0];
      // The native projection binds mount zero to the plan's primary workspace.
      if (definition.spec.cwdMode === 'turn_primary'
        && (mount !== snapshot.mounts[0] || cwd !== mount?.projectionDirectory)) throw new Error('isolated_mcp_primary_workspace_required');
      if (!mount || method === 'tools/call' && (readOnlyCall ? snapshot.mounts.some(item => !item.readOnly)
        : mount.readOnly || snapshot.mounts.some(item => item.readOnly))) throw new Error('mcp_isolation_read_only');
      const bin = path.join(snapshot.projectionDirectory, 'bin'), root = path.join(bin, bundle.namespace);
      // Windows PowerShell's .NET Framework File APIs can reject long absolute
      // projection paths even when PowerShell's filesystem provider accepts them.
      // Apply the native path form only to trusted mapped paths, never literals.
      const argumentPath = (value: string) => bundle.spec.runtime === 'powershell' ? path.toNamespacedPath(value) : value;
      const args = (bundle.spec.arguments || []).map(arg => typeof arg === 'string' ? arg : 'bundlePath' in arg
        ? argumentPath(path.join(root, arg.bundlePath)) : argumentPath(this.workspacePath(arg.workspacePath, { ...access, workingDirectory: definition.cwd }, true, snapshot)));
      const entry = path.join(root, bundle.spec.entryPoint);
      let executableRelativePath: string, arguments_: string[];
      if (bundle.spec.runtime === 'node') {
        executableRelativePath = 'node.exe'; arguments_ = [...ISOLATED_NODE_PATH_FLAGS, entry, ...args];
      } else if (bundle.spec.runtime === 'powershell') {
        executableRelativePath = 'powershell.exe';
        const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
        const command = "$OutputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=$OutputEncoding;[Console]::OutputEncoding=$OutputEncoding;$ErrorActionPreference='Stop';"
          + `New-PSDrive -Name CTI -PSProvider FileSystem -Root ${quote(cwd)} | Out-Null;Set-Location -LiteralPath 'CTI:\\';& ${quote(entry)} ${args.map(quote).join(' ')}`;
        arguments_ = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
      } else { executableRelativePath = bundle.namespace + '/' + bundle.spec.entryPoint; arguments_ = args; }
      let request = params;
      if (readOnlyCall) {
        request = { ...params, arguments: stripMcpArtifactRoot(params.arguments as Record<string, unknown> || {}) };
      } else if (method === 'tools/call') {
        const directory = path.join(snapshot.projectionDirectory, 'home', `mcp-artifacts-${crypto.randomUUID()}`);
        assertUnredirectedPath(path.dirname(directory)); fs.mkdirSync(directory);
        this.mcpArtifactDirectory = directory;
        request = { ...params, arguments: injectMcpArtifactRoot(params.arguments as Record<string, unknown> || {}, argumentPath(directory)) };
      }
      if (snapshot.mounts.some(item => !item.readOnly)) this.requestWorkspaceReview(turn);
      return await exchangeIsolatedMcp(turn, { executableRelativePath, arguments: arguments_, environment: definition.environment,
        workingMount: snapshot.mounts.indexOf(mount), workingRelativeDirectory: path.relative(mount.projectionDirectory, cwd) || undefined,
        method, params: request, timeoutMs }, onDispatch);
    } finally { signal?.removeEventListener('abort', abort); this.busy = false; }
  }

  async collectMcpArtifacts(): Promise<string[]> {
    const directory = this.mcpArtifactDirectory; this.mcpArtifactDirectory = undefined;
    if (!directory) return [];
    if (this.busy || this.sealed) throw new Error('isolated_turn_not_active');
    this.busy = true;
    try {
      const queue = [directory], files: string[] = []; let visited = 0, bytes = 0;
      while (queue.length) {
        this.input.params.abortController?.signal.throwIfAborted();
        const next = queue.shift()!; assertUnredirectedPath(next);
        if (++visited > 10000) throw new Error('isolated_mcp_artifact_limit');
        const stat = await fs.promises.lstat(next);
        if (stat.isSymbolicLink()) throw new Error('isolated_mcp_artifact_invalid');
        if (stat.isDirectory()) { for (const name of await fs.promises.readdir(next)) queue.push(path.join(next, name)); continue; }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 ** 2 || files.length >= 256 || bytes + stat.size > 512 * 1024 ** 2) throw new Error('isolated_mcp_artifact_limit');
        bytes += stat.size; files.push(next);
      }
      return this.input.storage.registerArtifacts({ ...this.scope, files: files.map(filePath => ({ filePath })), source: { kind: 'tool_result', toolName: 'isolated_mcp' } }).map(record => record.filePath);
    } finally { this.busy = false; }
  }

  async execute(request: JsonToolRequest, access: JsonToolValidationOptions): Promise<JsonToolResult> {
    return this.executeRequest(request, access, 'cmd');
  }

  executePowerShell(command: string, access: JsonToolValidationOptions, timeoutMs: number): Promise<JsonToolResult> {
    return this.executeRequest({ action: 'tool_request', tool: 'shell', args: { command, cwd: access.workingDirectory, timeoutMs } }, access, 'powershell');
  }

  async executePowerShellArtifact(command: string, artifactPaths: readonly string[], access: JsonToolValidationOptions, timeoutMs: number): Promise<JsonToolResult> {
    const validated = validateJsonToolRequest({ action: 'tool_request', tool: 'shell_artifact', args: {
      command, cwd: access.workingDirectory, timeoutMs, artifactPaths,
    } }, { ...access, resolveExistingInProjection: true });
    if (!validated.ok) return { tool: 'shell_artifact', ok: false, error: '隔离 Shell 产物声明未通过验证。' };
    return this.executeRequest(validated.request, access, 'powershell');
  }

  private async executeRequest(request: JsonToolRequest, access: JsonToolValidationOptions, shell: 'cmd' | 'powershell'): Promise<JsonToolResult> {
    if (!this.allowShell && (request.tool === 'shell' || request.tool === 'shell_artifact')) {
      return { tool: request.tool, ok: false, error: 'isolated_shell_outside_tool_scope' };
    }
    if (request.tool === 'edit_file' && (!this.allowEditFile || access.readOnly)) {
      return { tool: request.tool, ok: false, error: 'isolated_edit_outside_tool_scope' };
    }
    if (this.busy || this.sealed) throw new Error('isolated_turn_not_active');
    this.busy = true;
    try {
      const turn = await this.open();
      const snapshot = turn.snapshot;
      const roots = snapshot.mounts.map(mount => mount.projectionDirectory);
      const mapped = (value: string, allowMissing = false): string => {
        const original = path.resolve(value);
        const candidates = snapshot.mounts.filter(mount => {
          const relative = path.relative(mount.sourceDirectory, original);
          return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        }).sort((a, b) => b.sourceDirectory.length - a.sourceDirectory.length);
        const mount = candidates[0];
        if (!mount) throw new Error('isolated_path_outside_turn');
        const target = path.join(mount.projectionDirectory, path.relative(mount.sourceDirectory, original));
        if (getWorkspacePathError(target, { allowedRoots: roots }, allowMissing)) throw new Error('isolated_path_unavailable');
        return target;
      };
      const args = { ...request.args };
      if (request.tool === 'edit_file') return this.editFile(turn, request, access);
      if (request.tool === 'shell' || request.tool === 'shell_artifact') {
        const cwd = mapped(String(args.cwd || access.workingDirectory));
        const mountIndex = snapshot.mounts.findIndex(mount => cwd === mount.projectionDirectory || cwd.startsWith(mount.projectionDirectory + path.sep));
        if (access.readOnly || mountIndex < 0 || snapshot.mounts[mountIndex].readOnly) return { tool: request.tool, ok: false, error: 'isolated_turn_read_only' };
        assertUnredirectedPath(cwd);
        if (!fs.lstatSync(cwd).isDirectory()) throw new Error('isolated_shell_cwd_invalid');
        const signal = this.input.params.abortController?.signal;
        const verify = request.tool === 'shell_artifact'
          ? await checkpointShellArtifacts((args.artifactPaths as string[]).map(value => mapped(value, true)), {
            allowedRoots: snapshot.mounts.filter(mount => !mount.readOnly).map(mount => mount.projectionDirectory),
          }, signal)
          : undefined;
        const started = Date.now();
        const timeoutMs = Number(args.timeoutMs || 30000);
        const workingRelativeDirectory = path.relative(snapshot.mounts[mountIndex].projectionDirectory, cwd) || undefined;
        if (shell === 'powershell') {
          // Probe in the same isolation boundary, with no model-supplied code.
          // Restricted language may reject the UTF-8 setup itself.
          const probe = await turn.run({ executableRelativePath: 'powershell.exe', workingMount: mountIndex, workingRelativeDirectory,
            arguments: isolatedPowerShellArguments(`${POWERSHELL_MODE_CHECK}{'${POWERSHELL_POLICY_MARKER}';exit ${POWERSHELL_POLICY_EXIT}};'${POWERSHELL_READY_MARKER}'`),
            timeoutMs: Math.min(5000, timeoutMs) });
          signal?.throwIfAborted();
          if (probe.exitCode === POWERSHELL_POLICY_EXIT && probe.stdout.trim() === POWERSHELL_POLICY_MARKER && !probe.stderr.trim()) {
            return terminalToolFailure({ tool: request.tool, error: 'Windows 安全策略限制了隔离 PowerShell，本次命令未执行。' },
              { reason: 'powershell_restricted' });
          }
          if (probe.exitCode !== 0 || probe.stdout.trim() !== POWERSHELL_READY_MARKER || probe.stderr.trim()) {
            return terminalToolFailure({ tool: request.tool, error: '隔离 PowerShell 预检失败，本次命令未执行。' },
              { reason: 'powershell_preflight_failed' });
          }
        }
        const remainingMs = timeoutMs - (Date.now() - started);
        if (remainingMs < 1) return terminalToolFailure({ tool: request.tool, error: '隔离 Shell 启动超时，本次命令未执行。' },
          { reason: 'shell_startup_timeout' });
        this.requestWorkspaceReview(turn, true);
        const prefix = `${POWERSHELL_MODE_CHECK}{exit ${POWERSHELL_POLICY_EXIT}};`
          + "$OutputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=$OutputEncoding;[Console]::OutputEncoding=$OutputEncoding;$ErrorActionPreference='Stop';";
        const powerShell = `${prefix}try { New-PSDrive -Name CTI -PSProvider FileSystem -Root '${cwd.replaceAll("'", "''")}' | Out-Null;Set-Location -LiteralPath 'CTI:\\';$global:LASTEXITCODE=0;& { ${String(args.command)} };if($LASTEXITCODE -ne 0){exit $LASTEXITCODE} } catch { [Console]::Error.WriteLine($_.Exception.Message);exit 1 }`;
        const output = await turn.run({ executableRelativePath: shell === 'cmd' ? 'cmd.exe' : 'powershell.exe', arguments: shell === 'cmd'
          ? ['/d', '/s', '/c', String(args.command)]
          : isolatedPowerShellArguments(powerShell),
          workingMount: mountIndex, workingRelativeDirectory, timeoutMs: remainingMs });
        const data = { command: args.command, cwd: args.cwd, exitCode: output.exitCode,
          stdout: maskSecrets(output.stdout), stderr: maskSecrets(output.stderr), durationMs: Date.now() - started,
          isolation: 'windows_appcontainer', projectionSha256: snapshot.sha256 };
        if (output.exitCode !== 0) return terminalToolFailure({ tool: request.tool, data, error: `shell command exited with code ${output.exitCode}` },
          { reason: 'command_nonzero', exitCode: output.exitCode });
        if (!verify) return { tool: request.tool, ok: true, data };
        try {
          const files = await verify();
          signal?.throwIfAborted();
          const records = this.input.storage.registerArtifacts({ ...this.scope, files,
            source: { kind: 'tool_result', toolName: request.tool } });
          const artifacts = records.map(record => record.filePath);
          return { tool: request.tool, ok: true, data: { ...data, artifactPaths: artifacts, artifacts, displayName: args.displayName } };
        } catch {
          signal?.throwIfAborted();
          return terminalToolFailure({ tool: request.tool, data,
            error: 'shell_artifact did not create or update every declared output with admissible bytes' }, { reason: 'artifact_missing' });
        }
      }
      if (!['list_dir', 'read_file', 'search_files'].includes(request.tool)) throw new Error('isolated_tool_unsupported');
      args.path = mapped(String(args.path));
      const projectedAccess = { ...access, workingDirectory: snapshot.mounts[0].projectionDirectory, allowedRoots: roots, deniedRoots: [], resolveExistingInProjection: false };
      const validated = validateJsonToolRequest({ ...request, args }, projectedAccess);
      if (!validated.ok) return { tool: request.tool, ok: false, error: validated.error };
      const result = await executeJsonToolRequestAsync(validated.request, projectedAccess, this.input.params.abortController?.signal);
      // Return stable source coordinates for the model's next structured call;
      // do not rewrite file content or expose private scratch coordinates.
      const sourcePath = (value: string) => {
        const mount = snapshot.mounts.find(item => value === item.projectionDirectory || value.startsWith(item.projectionDirectory + path.sep));
        return mount ? path.join(mount.sourceDirectory, path.relative(mount.projectionDirectory, value)) : value;
      };
      if (result.data && typeof result.data === 'object') {
        const data = { ...result.data } as Record<string, unknown>;
        if (typeof data.path === 'string') data.path = sourcePath(data.path);
        if (Array.isArray(data.results)) data.results = data.results.map(item => item && typeof item === 'object'
          && typeof item.path === 'string' ? { ...item, path: sourcePath(item.path) } : item);
        return { ...result, data };
      }
      return result;
    } catch (error) {
      if (error instanceof WindowsIsolationClientError || this.input.params.abortController?.signal.aborted) throw error;
      return { tool: request.tool, ok: false, error: 'isolated_turn_tool_failed' };
    } finally { this.busy = false; }
  }

  private editFile(turn: WindowsIsolationTurn, request: JsonToolRequest, access: JsonToolValidationOptions): JsonToolResult {
    const blocked = (error: string): JsonToolResult => ({ tool: request.tool, ok: false, error, replayBlocked: false });
    const validated = validateJsonToolRequest(request, { ...access, resolveExistingInProjection: true });
    if (!validated.ok) return blocked(validated.error);
    const { path: original, oldText, newText } = validated.request.args as { path: string; oldText: string | null; newText: string };
    const snapshot = turn.snapshot;
    const target = this.workspacePath(original, access, true, snapshot);
    const mount = snapshot.mounts.find(item => target.startsWith(item.projectionDirectory + path.sep));
    if (!mount || mount.readOnly) return blocked('目标不在可写隔离副本中。');
    assertUnredirectedPath(path.dirname(target));
    const file = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (oldText === null ? !!file : !file?.isFile() || file.nlink !== 1n || file.size > BigInt(MAX_ISOLATED_EDIT_BYTES)) {
      return blocked('目标文件已存在，或待编辑文件不是可用的单链接小文本。');
    }
    const signal = this.input.params.abortController?.signal;
    let fd: number | undefined;
    let started = false;
    const read = (length: number) => {
      const data = Buffer.alloc(length + 1);
      let offset = 0;
      while (offset < data.length) {
        const size = fs.readSync(fd!, data, offset, data.length - offset, offset);
        if (!size) break;
        offset += size;
      }
      return data.subarray(0, offset);
    };
    const checkEntry = () => {
      assertUnredirectedPath(target);
      const pinned = fs.fstatSync(fd!, { bigint: true }), current = fs.lstatSync(target, { bigint: true });
      if (!pinned.isFile() || pinned.nlink !== 1n || !current.isFile() || current.dev !== pinned.dev || current.ino !== pinned.ino
        || (file && (file.dev !== pinned.dev || file.ino !== pinned.ino))) throw new Error('isolated_edit_target_changed');
      return pinned;
    };
    try {
      signal?.throwIfAborted();
      let next = newText;
      if (file && oldText !== null) {
        assertUnredirectedPath(target);
        fd = fs.openSync(target, 'r+');
        const stat = checkEntry();
        if (stat.size > BigInt(MAX_ISOLATED_EDIT_BYTES)) return blocked('待编辑文件超出大小限制。');
        const bytes = read(Number(stat.size));
        if (bytes.length !== Number(stat.size)) return blocked('编辑前文件发生变化。');
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) return blocked('目标不是可编辑的 UTF-8 文本。');
        const at = text.indexOf(oldText);
        if (at < 0 || text.indexOf(oldText, at + 1) !== -1) return blocked('原文没有唯一匹配，未替换任何内容。');
        next = text.slice(0, at) + newText + text.slice(at + oldText.length);
        const current = checkEntry();
        if (current.size !== stat.size || current.mtimeNs !== stat.mtimeNs) return blocked('编辑前文件发生变化。');
      }
      const bytes = Buffer.from(next, 'utf8');
      if (bytes.length > MAX_ISOLATED_EDIT_BYTES) return blocked('编辑结果超出大小限制。');
      signal?.throwIfAborted();
      this.requestWorkspaceReview(turn, true);
      started = true;
      fd ??= fs.openSync(target, 'wx+');
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!written) throw new Error('isolated_edit_short_write');
        offset += written;
      }
      fs.ftruncateSync(fd, bytes.length);
      fs.fsyncSync(fd);
      if (checkEntry().size !== BigInt(bytes.length) || !read(bytes.length).equals(bytes)) throw new Error('isolated_edit_result_changed');
      return { tool: request.tool, ok: true, data: { path: original, bytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'), isolation: 'windows_appcontainer' } };
    } catch {
      signal?.throwIfAborted();
      return started ? terminalToolFailure({ tool: request.tool, error: '隔离副本的写入结果未确认，请检查审阅。' }, { reason: 'execution_incomplete' })
        : blocked('无法按原字节安全读取待编辑文件。');
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  private workspacePath(value: string, access: JsonToolValidationOptions, allowMissing: boolean, snapshot: WindowsIsolationTurn['snapshot']): string {
    const original = path.resolve(access.workingDirectory || '', value);
    const validation = validateJsonToolRequest({ action: 'tool_request', tool: 'read_file', args: { path: original } }, { ...access, resolveExistingInProjection: true });
    if (!validation.ok) throw new Error('isolated_workspace_path_rejected');
    const mount = snapshot.mounts.filter(item => {
      const relative = path.relative(item.sourceDirectory, original);
      return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    }).sort((left, right) => right.sourceDirectory.length - left.sourceDirectory.length)[0];
    if (!mount) throw new Error('isolated_workspace_path_rejected');
    const target = path.join(mount.projectionDirectory, path.relative(mount.sourceDirectory, original));
    if (getWorkspacePathError(target, { allowedRoots: snapshot.mounts.map(item => item.projectionDirectory) }, allowMissing)) throw new Error('isolated_workspace_path_rejected');
    return target;
  }

  async executeWorkspaceOperation(operation: IsolatedWorkspaceOperation, access: JsonToolValidationOptions): Promise<JsonToolResult> {
    if (this.busy || this.sealed) throw new Error('isolated_turn_not_active');
    this.busy = true;
    try {
      const turn = await this.open(); const snapshot = turn.snapshot;
      this.input.params.abortController?.signal.throwIfAborted();
      const target = this.workspacePath(operation.path, access, operation.type === 'write_file', snapshot);
      const roots = snapshot.mounts.map(item => item.projectionDirectory);
      const safeFile = (file: string) => {
        const validation = validateJsonToolRequest({ action: 'tool_request', tool: 'read_file', args: { path: file } }, { workingDirectory: roots[0], allowedRoots: roots });
        const stat = fs.lstatSync(file);
        return validation.ok && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 1024 * 1024;
      };
      let output: string;
      if (operation.type === 'write_file') {
        const mount = snapshot.mounts.find(item => target.startsWith(item.projectionDirectory + path.sep));
        if (access.readOnly || !mount || mount.readOnly || Buffer.byteLength(operation.content, 'utf8') > 1024 * 1024
          || Buffer.from(operation.content, 'utf8').toString('utf8') !== operation.content) throw new Error('isolated_workspace_write_rejected');
        if (fs.existsSync(target) && !safeFile(target)) throw new Error('isolated_workspace_write_rejected');
        this.requestWorkspaceReview(turn, true);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        assertUnredirectedPath(path.dirname(target));
        fs.writeFileSync(target, operation.content, 'utf8');
        output = `write: ${path.resolve(access.workingDirectory || '', operation.path)}（仅隔离副本）`;
      } else if (operation.type === 'read_file') {
        if (!safeFile(target)) throw new Error('isolated_workspace_read_rejected');
        output = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(target)).slice(0, 4000);
      } else {
        if (operation.pattern.length > 512) throw new Error('isolated_search_pattern_too_large');
        const queue = [target], files: Array<{ file: string; source: string }> = []; let visited = 0, bytes = 0;
        while (queue.length && visited++ < 10000) {
          this.input.params.abortController?.signal.throwIfAborted();
          const next = queue.shift()!;
          if (getWorkspacePathError(next, { allowedRoots: roots })) continue;
          const stat = fs.lstatSync(next); if (stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) { queue.push(...fs.readdirSync(next).slice(0, Math.max(0, 10000 - visited - queue.length)).map(name => path.join(next, name))); continue; }
          if (!safeFile(next)) continue;
          if ((bytes += stat.size) > 16 * 1024 ** 2) break;
          const mount = snapshot.mounts.find(item => next.startsWith(item.projectionDirectory + path.sep))!;
          const source = path.join(mount.sourceDirectory, path.relative(mount.projectionDirectory, next));
          files.push({ file: next, source });
        }
        const inputPath = path.join(snapshot.projectionDirectory, 'home', `search-${crypto.randomUUID()}.json`);
        assertUnredirectedPath(path.dirname(inputPath));
        fs.writeFileSync(inputPath, JSON.stringify({ pattern: operation.pattern, files }), { encoding: 'utf8', flag: 'wx' });
        // Regex evaluation runs in the same bounded native Job, never on the daemon event loop.
        const program = "const fs=require('fs');const input=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const regex=new RegExp(input.pattern,'i');const out=[];for(const item of input.files){const stat=fs.lstatSync(item.file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>1048576)continue;let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(item.file))}catch{continue}const lines=text.split(/\\r?\\n/);for(let i=0;i<lines.length&&out.length<40;i++)if(regex.test(lines[i]))out.push(item.source+':'+(i+1)+': '+lines[i].slice(0,200));if(out.length>=40)break}process.stdout.write(JSON.stringify(out))";
        try {
          const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e', program, inputPath], timeoutMs: 5000 });
          if (result.exitCode !== 0) throw new Error('isolated_search_failed');
          const matches: unknown = JSON.parse(result.stdout);
          if (!Array.isArray(matches) || matches.some(value => typeof value !== 'string')) throw new Error('isolated_search_failed');
          output = matches.join('\n') || '未找到匹配';
        } finally { fs.unlinkSync(inputPath); }
      }
      this.input.params.abortController?.signal.throwIfAborted();
      return { tool: operation.type, ok: true, data: { output, isolation: 'windows_appcontainer' } };
    } catch (error) {
      if (error instanceof WindowsIsolationClientError || this.input.params.abortController?.signal.aborted) throw error;
      return { tool: operation.type, ok: false, error: 'isolated_workspace_operation_failed' };
    } finally { this.busy = false; }
  }

  async collectWorkspaceFiles(paths: readonly string[], access: JsonToolValidationOptions): Promise<string[]> {
    this.input.params.abortController?.signal.throwIfAborted();
    if (this.busy || this.sealed) throw new Error('isolated_turn_not_active');
    if (!paths.length) return [];
    this.busy = true;
    try {
      const snapshot = (await this.open()).snapshot;
      this.input.params.abortController?.signal.throwIfAborted();
      const files = [...new Set(paths)].map(value => this.workspacePath(value, access, false, snapshot));
      for (const file of files) {
        this.input.params.abortController?.signal.throwIfAborted();
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128 * 1024 ** 2) throw new Error('isolated_artifact_invalid');
      }
      return this.input.storage.registerArtifacts({ ...this.scope, files: files.map(filePath => ({ filePath })), source: { kind: 'tool_result', toolName: 'isolated_workspace_write' } }).map(record => record.filePath);
    } finally { this.busy = false; }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.sealed = true; this.finish?.();
      this.closing = (async () => { try { try { await this.opening; } catch { /* Preparation failed before native ownership. */ }
        this.finish?.(); await this.owner; this.closeConfirmed = true; } finally { this.releaseParentSignal(); } })();
    }
    return this.closing;
  }

  private requestWorkspaceReview(turn: WindowsIsolationTurn, attemptingMutation = false): void {
    turn.requestWorkspaceChangeReview();
    this.workspaceReviewRequested = true;
    this.workspaceMutationAttempted ||= attemptingMutation;
  }

  hasAttemptedWorkspaceMutation(): boolean { return this.workspaceMutationAttempted; }

  readWorkspaceReview(): { total: number } | null {
    if (!this.closeConfirmed || !this.workspaceReviewRequested || !this.isolationRequestId) return null;
    try {
      return this.input.storage.readWorkspaceReviewSummary({ ...this.scope, requestId: this.isolationRequestId });
    } catch {
      // No user-visible claim when the committed proof cannot be reread.
      console.warn('[isolated-turn] workspace_review_unavailable');
      return null;
    }
  }
}

export function createIsolatedLocalToolTurn(config: Config, params: StreamChatParams, bridge: McpBridge | undefined,
  toolScope: IsolatedTurnToolScope, options: { requireDiskCleanup?: boolean; runtimeManifestSnapshot?: IsolatedToolRuntimeSnapshot } = {}): IsolatedLocalToolTurn | undefined {
  if (config.toolIsolationMode !== 'windows_appcontainer') return undefined;
  const mcpIds = new Set(toolScope.mcpManifestIds);
  return new RuntimeIsolatedToolTurn({ params, storage: createRuntimeTurnStorage(config),
    toolRuntimeManifestPath: config.toolRuntimeManifestPath, toolScope, requireDiskCleanup: options.requireDiskCleanup,
    runtimeManifestSnapshot: options.runtimeManifestSnapshot,
    loadMcpDefinitions: bridge ? () => {
      const workspace = resolveProviderWorkspace(params);
      return bridge.listManifests().filter(manifest => mcpIds.has(manifest.id)
        && manifest.enabled !== false && manifest.type === 'stdio'
        && bridge.validateTurnWorkspace(manifest, { workingDirectory: workspace.workingDirectory, allowedRoots: workspace.allowedRoots,
          deniedRoots: params.workspacePlan?.deniedRoots.map(root => root.path) }).ok)
        .map(manifest => bridge.getIsolationDefinition(manifest, workspace.workingDirectory)).filter((item): item is McpIsolationDefinition => !!item);
    } : undefined,
    ...resolveWindowsIsolationHost(config) });
}
