import type { RuntimeMcpFailure, StreamChatParams } from 'claude-to-im/host';
import {
  executeJsonToolRequestAsync, injectMcpArtifactRoot, stripMcpArtifactRoot, validateJsonToolRequest,
  type JsonToolRequest, type JsonToolResult, type JsonToolValidationOptions,
} from './local-agent-tool-protocol.js';
import { isUnityEditorMcpManifest, McpBridge, McpOperationError, UnityMcpReadinessError, type McpManifestRecord, type McpToolInfo, type McpOperationOptions } from './mcp-bridge.js';
import { McpStdioTransportError } from './mcp-stdio-transport.js';
import { McpHttpTransportError } from './mcp-http-transport.js';
import { resolveProviderWorkspace, resolveWorkspaceSandboxMode } from './provider-workspace.js';
import { getWorkspacePathError } from './workspace-path-access.js';
import { IsolatedMcpDependencyError, type IsolatedLocalToolTurn } from './isolated-turn-tools.js';
import { isManagedUnityGameViewRequest, prepareUnityScreenshot } from './unity-screenshot-artifact.js';
import { isUnityPrefabPreviewRequest, prepareUnityPrefabPreview } from './unity-prefab-preview-artifact.js';
import { createMcpCallArtifactCheckpoint } from './mcp-artifact-output.js';

const readinessFailures = new WeakMap<JsonToolResult, RuntimeMcpFailure>();

export function readMcpReadinessFailure(result?: JsonToolResult): RuntimeMcpFailure | undefined {
  return result && readinessFailures.get(result);
}

function rejectMcpReadiness(error: unknown, tool: JsonToolResult['tool']): JsonToolResult | undefined {
  if (!(error instanceof UnityMcpReadinessError)) return;
  const result: JsonToolResult = { tool, ok: false, replayBlocked: true, error: error.message };
  readinessFailures.set(result, { kind: 'runtime_mcp', phase: 'execution',
    reason: error.code === 'editor_disconnected' ? 'editor_disconnected' : 'editor_unverified' });
  return result;
}

export function buildTurnToolAccess(params: StreamChatParams): JsonToolValidationOptions {
  const workspace = resolveProviderWorkspace(params);
  return {
    workingDirectory: workspace.workingDirectory, allowedRoots: workspace.allowedRoots,
    deniedRoots: params.workspacePlan?.deniedRoots.map(root => root.path),
    readOnly: resolveWorkspaceSandboxMode(params, 'workspace-write') === 'read-only',
  };
}

function familyTerms(manifest: McpManifestRecord): string {
  return [manifest.id, manifest.displayName, manifest.category, manifest.source, ...(manifest.aliases || [])]
    .filter(Boolean).join(' ').toLowerCase();
}

export function isWebSearchMcpManifest(manifest: McpManifestRecord): boolean {
  return /(^|\s|\.|-)web(\.|-| )?search(\s|$)/u.test(familyTerms(manifest));
}

export function isMcpManifestCompatibleWithFamilies(manifest: McpManifestRecord | null, families: string[] = []): boolean {
  if (!manifest) return false;
  const required = new Set(families.map(family => family.trim().toLowerCase()));
  if (required.has('web-search') && !isWebSearchMcpManifest(manifest)) return false;
  if (required.has('unity-mcp') && !/(^|\s|\.|-)unity(\s|\.|-|mcp|$)|unitymcp/u.test(familyTerms(manifest))) return false;
  return true;
}

export function parseMcpToolResultPayload(result: string): { success?: boolean; message?: string; error?: string; code?: string } | null {
  try {
    const parsed: unknown = JSON.parse(result);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as { success?: boolean; message?: string; error?: string; code?: string } : null;
  } catch { return null; }
}

export interface TurnToolExecutionOptions {
  access?: JsonToolValidationOptions;
  requiredFamilies?: string[];
  artifactDirectory?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  localTurn?: IsolatedLocalToolTurn;
  onMcpDispatch?: () => void;
}

export class TurnToolExecutionError extends Error {
  readonly code = 'cancelled';
  constructor() {
    super('未完成：工具执行已取消，远端结果仍需核验，请勿直接重放。');
    this.name = 'AbortError';
  }
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TurnToolExecutionError();
}

function scopeError(access?: JsonToolValidationOptions): string | undefined {
  if (!access?.workingDirectory || !access.allowedRoots.length) return 'Turn tool execution requires an explicit current workspace scope';
  return getWorkspacePathError(access.workingDirectory, access) || undefined;
}

/** Trusted Runtime dispatch, shared by inference providers. Model args never supply access or credentials.
 * This boundary provides admission and lifecycle consistency; it does not itself implement OS isolation. */
export class TurnToolExecutor {
  constructor(private readonly bridge: McpBridge) {}

  resolveMcpManifest(request: JsonToolRequest): McpManifestRecord | null {
    if (request.tool === 'mcp_call') return this.bridge.resolveManifestByHint(String(request.args.manifestHint || ''));
    if (request.tool === 'unity_mcp_execute_code') {
      const editorServices = this.bridge.listManifests().filter(isUnityEditorMcpManifest);
      const canonical = editorServices.filter(manifest => manifest.id.toLowerCase() === 'unitymcp');
      const candidates = canonical.length ? canonical : editorServices;
      return candidates.length === 1 ? candidates[0] : null;
    }
    return null;
  }

  /** Compare validated invocations, ignoring a model-provided output root
   * only where it will be replaced by the trusted dispatcher. */
  artifactInvocation(request: JsonToolRequest): readonly unknown[] | undefined {
    const manifest = this.resolveMcpManifest(request);
    if (!manifest) return undefined;
    if (request.tool === 'unity_mcp_execute_code') {
      return [manifest.id, 'execute_code', { action: 'execute', code: request.args.code,
        compiler: request.args.compiler, safety_checks: request.args.safety_checks }];
    }
    const args = request.args.arguments as Record<string, unknown>;
    const tool = String(request.args.tool);
    return [manifest.id, tool, stripMcpArtifactRoot(args)];
  }

  private mcpOptions(manifest: McpManifestRecord, options: TurnToolExecutionOptions): McpOperationOptions {
    if (manifest.type !== 'stdio' || !this.bridge.requiresStdioIsolation(manifest)) return {
      signal: options.signal, timeoutMs: options.timeoutMs, onToolDispatch: options.onMcpDispatch,
    };
    if (!options.localTurn) throw new Error('isolated_mcp_turn_owner_required');
    const definition = this.bridge.getIsolationDefinition(manifest, options.access?.workingDirectory);
    if (!definition) throw new Error('mcp_isolation_dependency_declaration_required');
    const localTurn = options.localTurn;
    return { signal: options.signal, timeoutMs: options.timeoutMs, onToolDispatch: options.onMcpDispatch,
      stdioExchange: (method, params, onToolDispatch) => localTurn.exchangeMcp(definition, method, params, options.access!, options.timeoutMs, options.signal, onToolDispatch) };
  }

  private isReadOnlyMcpCallAllowed(manifest: McpManifestRecord, options: TurnToolExecutionOptions, tool: string): boolean {
    return options.localTurn?.hasOnlyReadOnlyWorkspaceMounts() === true
      && this.bridge.isDeclaredIsolatedReadOnlyTool(manifest, tool);
  }

  admitMcp(manifest: McpManifestRecord, options: TurnToolExecutionOptions, execution: boolean | string = false): string | undefined {
    checkCancelled(options.signal);
    if (manifest.enabled === false) return 'MCP manifest is disabled';
    const error = scopeError(options.access);
    if (error) return error;
    if (execution && options.access!.readOnly
      && (typeof execution !== 'string' || !this.isReadOnlyMcpCallAllowed(manifest, options, execution))) {
      return 'MCP execution requires a writable workspace or an exact read-only tool declared for a fully read-only Windows isolation turn';
    }
    const workspace = this.bridge.validateTurnWorkspace(manifest, options.access!);
    if (!workspace.ok) return workspace.message;
    if (!isMcpManifestCompatibleWithFamilies(manifest, options.requiredFamilies)) return 'MCP manifest is not compatible with this turn tool family';
    return undefined;
  }

  canOfferMcpInCatalog(manifest: McpManifestRecord, options: TurnToolExecutionOptions, fullyReadOnly: boolean): boolean {
    if (this.admitMcp(manifest, options)) return false;
    if (manifest.type === 'stdio' && this.bridge.requiresStdioIsolation(manifest) && !manifest.isolation) return false;
    return !options.access?.readOnly || (fullyReadOnly
      && manifest.isolation?.readOnlyTools?.some(tool => this.bridge.isDeclaredIsolatedReadOnlyTool(manifest, tool)) === true);
  }

  async listMcpTools(manifest: McpManifestRecord, options: TurnToolExecutionOptions): Promise<string[]> {
    return (await this.listMcpToolDetails(manifest, options)).map(tool => tool.name);
  }

  async listMcpToolDetails(manifest: McpManifestRecord, options: TurnToolExecutionOptions, forExecution = false): Promise<McpToolInfo[]> {
    if (forExecution && !this.canOfferMcpInCatalog(manifest, options, options.localTurn?.hasOnlyReadOnlyWorkspaceMounts() === true)) return [];
    const error = this.admitMcp(manifest, options);
    if (error) throw new Error(error);
    const readOnlyCatalog = forExecution && options.access?.readOnly;
    const allowed = (tool: string) => this.isReadOnlyMcpCallAllowed(manifest, options, tool);
    const tools = await this.bridge.listToolDetails(manifest, this.mcpOptions(manifest, options));
    checkCancelled(options.signal);
    return readOnlyCatalog ? tools.filter(tool => allowed(tool.name)) : tools;
  }

  async execute(request: JsonToolRequest, options: TurnToolExecutionOptions): Promise<JsonToolResult> {
    checkCancelled(options.signal);
    const error = scopeError(options.access);
    if (error) return { tool: request.tool, ok: false, error };
    if (options.access?.resolveExistingInProjection && !options.localTurn)
      return { tool: request.tool, ok: false, error: 'projected requests require the isolated dispatcher' };
    const validation = validateJsonToolRequest(request, options.access!);
    if (!validation.ok) return { tool: request.tool, ok: false, error: validation.error };
    request = validation.request;
    if (request.tool !== 'mcp_call' && request.tool !== 'unity_mcp_execute_code') {
      const result = options.localTurn ? await options.localTurn.execute(request, options.access!)
        : await executeJsonToolRequestAsync(request, options.access, options.signal);
      checkCancelled(options.signal);
      return result;
    }
    const startedAt = Date.now();
    let checkpoint: ReturnType<typeof createMcpCallArtifactCheckpoint> | undefined;
    let checkpointDispatchUnconfirmed = false;
    try {
      const manifest = this.resolveMcpManifest(request);
      if (!manifest) return { tool: request.tool, ok: false, error: 'MCP manifest is not configured' };
      const toolName = request.tool === 'mcp_call' ? String(request.args.tool || '') : 'execute_code';
      const admission = this.admitMcp(manifest, {
        ...options, requiredFamilies: request.tool === 'mcp_call' ? options.requiredFamilies : [],
      }, request.tool === 'mcp_call' ? toolName : true);
      if (admission) return { tool: request.tool, ok: false, error: admission };
      const isolated = manifest.type === 'stdio' && this.bridge.requiresStdioIsolation(manifest);
      if (isolated && !manifest.isolation) return {
        tool: request.tool, ok: false, replayBlocked: true,
        error: 'MCP 缺少隔离依赖声明，本轮无法执行。',
      };
      const toolArgs = request.args.arguments as Record<string, unknown>;
      if (request.tool === 'mcp_call' && isUnityEditorMcpManifest(manifest) && isUnityPrefabPreviewRequest(toolName, toolArgs)) {
        const data = { server: manifest.id, tool: toolName };
        let dispatched = false;
        let prepared = false;
        try {
          const project = this.bridge.getLocalUnityEditorProjectRoot(manifest);
          if (!project || !options.artifactDirectory) throw new Error('unity_prefab_preview_requires_local_editor_and_turn_artifacts');
          const preview = prepareUnityPrefabPreview(project, options.artifactDirectory, options.access!, toolArgs);
          const operation = this.mcpOptions(manifest, options);
          prepared = true;
          const result = await this.bridge.callTool(manifest, toolName, preview.arguments, {
            ...operation, onToolDispatch: () => {
              preview.checkPaths();
              operation.onToolDispatch?.();
              dispatched = true;
            },
          });
          checkCancelled(options.signal);
          if (!result.ok) throw new Error('unity_prefab_preview_rpc_failed');
          const artifact = preview.collect(result.content, result.structuredContent, options.signal);
          return { tool: request.tool, ok: true, privateArtifactPaths: true, data: { ...data, artifacts: [artifact], durationMs: Date.now() - startedAt } };
        } catch (error) {
          checkCancelled(options.signal);
          const readiness = rejectMcpReadiness(error, request.tool);
          if (readiness) return readiness;
          return { tool: request.tool, ok: false, replayBlocked: true, data: { ...data, durationMs: Date.now() - startedAt },
            error: dispatched ? 'Unity Prefab 预览未交付：Editor 未返回可核验的图片，请核对 Editor 状态。'
              : prepared ? 'Unity Prefab 预览未派发：未能核验当前 Editor 项目或产物目录。'
              : 'Unity Prefab 预览未派发：需要授权的本机 Editor、Assets 下一个真实 Prefab 和本轮产物目录。' };
        }
      }
      const unityProject = request.tool === 'mcp_call' && options.artifactDirectory && isManagedUnityGameViewRequest(toolName, toolArgs)
        ? this.bridge.getLocalUnityEditorProjectRoot(manifest) : undefined;
      if (unityProject) {
        const data = { server: manifest.id, tool: toolName };
        const captureState = { startedPreflight: false, dispatched: false };
        try {
          const capture = prepareUnityScreenshot(unityProject, options.artifactDirectory!, options.access!);
          checkCancelled(options.signal);
          captureState.startedPreflight = true;
          const result = await this.bridge.callTool(manifest, toolName, capture.arguments(toolArgs), {
            ...this.mcpOptions(manifest, options), onToolDispatch: () => {
              capture.checkFreshSource();
              options.onMcpDispatch?.();
              captureState.dispatched = true;
            },
          });
          checkCancelled(options.signal);
          if (!result.ok) throw new Error('unity_screenshot_rpc_failed');
          const artifact = await capture.collect(result.content, options);
          checkCancelled(options.signal);
          return { tool: request.tool, ok: true, privateArtifactPaths: true, data: { ...data, artifacts: [artifact], durationMs: Date.now() - startedAt } };
        } catch (error) {
          checkCancelled(options.signal);
          const readiness = rejectMcpReadiness(error, request.tool);
          if (readiness) return readiness;
          return { tool: request.tool, ok: false, replayBlocked: true, data: { ...data, durationMs: Date.now() - startedAt },
            error: captureState.dispatched ? 'Unity 截图未交付：未能确认本次调用生成了完整图片，请核对 Unity 状态。'
              : captureState.startedPreflight ? 'Unity 截图未派发：无法核验当前 Editor 项目或截图目录。'
              : 'Unity 截图未执行：无法安全准备本轮截图目录。' };
        }
      }
      if (request.tool === 'mcp_call' && !options.access?.readOnly && !isolated && options.artifactDirectory) {
        checkpoint = createMcpCallArtifactCheckpoint(options.artifactDirectory);
      }
      const args = request.tool === 'mcp_call'
        ? injectMcpArtifactRoot(stripMcpArtifactRoot(toolArgs), checkpoint?.input)
        : { action: 'execute', code: String(request.args.code || ''),
          compiler: request.args.compiler === 'roslyn' || request.args.compiler === 'codedom' ? request.args.compiler : 'auto',
          safety_checks: request.args.safety_checks !== false };
      // Isolated stdio records dispatch only after its local dependency checks.
      const operation = this.mcpOptions(manifest, options);
      checkCancelled(options.signal);
      const result = await this.bridge.callTool(manifest, toolName, args, checkpoint ? {
        ...operation, onToolDispatch: () => {
          checkpoint!.checkInput();
          operation.onToolDispatch?.();
          checkpointDispatchUnconfirmed = true;
        },
      } : operation);
      checkpointDispatchUnconfirmed = false;
      checkCancelled(options.signal);
      const payload = parseMcpToolResultPayload(result.content);
      const structuredFailure = result.structuredContent as ReturnType<typeof parseMcpToolResultPayload>;
      const data = { server: manifest.id, tool: toolName, args, result: result.content, durationMs: Date.now() - startedAt };
      if (!result.ok || payload?.success === false || structuredFailure?.success === false) return {
        tool: request.tool, ok: false, data, replayBlocked: true,
        error: result.error || payload?.error || payload?.message || 'MCP tool reported failure',
      };
      const artifacts = options.access?.readOnly ? [] : isolated ? await options.localTurn!.collectMcpArtifacts()
        : await checkpoint?.collect(result.content, result.structuredContent, options.signal) ?? [];
      checkCancelled(options.signal);
      return { tool: request.tool, ok: true, data: { ...data, artifacts, ...(isolated ? { isolation: 'windows_appcontainer' } : {}) } };
    } catch (error) {
      checkCancelled(options.signal);
      const readiness = rejectMcpReadiness(error, request.tool);
      if (readiness) return readiness;
      return { tool: request.tool, ok: false, replayBlocked: true, data: { durationMs: Date.now() - startedAt },
        error: error instanceof IsolatedMcpDependencyError || error instanceof McpOperationError || error instanceof McpStdioTransportError || error instanceof McpHttpTransportError
          ? error.message : 'MCP tool execution failed; remote outcome may be unknown' };
    } finally { if (!checkpointDispatchUnconfirmed) checkpoint?.discardIfEmpty(); }
  }
}
