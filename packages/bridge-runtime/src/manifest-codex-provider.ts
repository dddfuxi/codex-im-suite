import fs from 'node:fs';
import { describeProviderTerminalFailure, describeWorkspaceReviewAvailability, type LLMProvider, type RuntimeMcpFailure } from 'claude-to-im/host';
import type { Config } from './config.js';
import { buildManifestCodexSlimParams } from './manifest-codex-slim.js';
import { resolveProviderWorkspace, resolveWorkspaceSandboxMode } from './provider-workspace.js';
import { getWorkspacePathError } from './workspace-path-access.js';
import { collectRestrictedProviderText, RestrictedModelError } from './restricted-model-host.js';
import { RuntimeProcessError } from './runtime-process.js';
import { getLocalRouterMode } from './local-llm-router.js';
import { appendLocalLlmRouteSummary } from './local-llm-status.js';
import { loadMcpToolCallDefinitions, loadShellArtifactDefinitions, loadUnityMcpExecuteCodeDefinitions } from './local-agent-tool-registry.js';
import { buildCtiFinalToolResponseEnvelope, buildVisibleToolOutcomeFallback, collectJsonToolArtifacts, hasRequiredJsonToolArtifacts, parseJsonToolRequest, validateJsonToolRequest, type JsonToolRequest, type JsonToolResult, type JsonToolValidationOptions } from './local-agent-tool-protocol.js';
import { McpBridge } from './mcp-bridge.js';
import { TurnToolExecutor, TurnToolExecutionError, readMcpReadinessFailure } from './turn-tool-executor.js';
import { sseEvent } from './sse-utils.js';
import { createIsolatedLocalToolTurn, readIsolatedToolTerminalFailure, settleIsolatedToolFailure, type IsolatedLocalToolTurn } from './isolated-turn-tools.js';
import { createToolTurnDeadline, createToolTurnDeadlineFailure, readToolTurnIsolationFailure } from './tool-turn-deadline.js';

export class ManifestSlimCodexProvider implements LLMProvider {
  private readonly toolExecutor: TurnToolExecutor;
  private readonly mcpBridge: McpBridge;

  constructor(
    private readonly config: Config,
    private readonly provider: LLMProvider,
  ) {
    this.mcpBridge = new McpBridge(config);
    this.toolExecutor = new TurnToolExecutor(this.mcpBridge);
  }

  streamChat(params: Parameters<LLMProvider['streamChat']>[0]): ReturnType<LLMProvider['streamChat']> {
    const slim = buildManifestCodexSlimParams(params, {
      defaultWorkDir: this.config.defaultWorkDir,
      unityProjectPath: this.config.unityProjectPath,
      allowedWorkspaceRoots: this.config.allowedWorkspaceRoots,
      mcpToolCallDefinitions: loadMcpToolCallDefinitions(),
      unityMcpExecuteCodeDefinitions: loadUnityMcpExecuteCodeDefinitions(),
      shellArtifactDefinitions: loadShellArtifactDefinitions(),
    });
    if (!slim.plan) return this.provider.streamChat(params);

    const parentSignal = params.abortController?.signal;
    const deadline = createToolTurnDeadline(this.config.bridgeProcessingTimeoutMs, parentSignal);
    const abortController = deadline.controller;
    let consumerCancelled = false;
    let executionStarted = false;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const checkCancelled = () => {
      if (abortController.signal.aborted || parentSignal?.aborted) throw new RestrictedModelError('cancelled');
    };
    return new ReadableStream<string>({
      start: async (controller) => {
        const expected = slim.plan!.request;
        let localTurn: IsolatedLocalToolTurn | undefined;
        const emit = (type: string, data: unknown) => {
          if (!consumerCancelled) controller.enqueue(sseEvent(type, data));
        };
        try {
          checkCancelled();
          const manifest = this.config.toolIsolationMode === 'windows_appcontainer' ? this.toolExecutor.resolveMcpManifest(expected) : null;
          localTurn = createIsolatedLocalToolTurn(this.config, { ...params, abortController }, this.mcpBridge, {
            shell: expected.tool === 'shell_artifact', mcpManifestIds: manifest?.type === 'stdio' ? [manifest.id] : [],
          }, { requireDiskCleanup: true });
          const workspace = resolveProviderWorkspace(params);
          const access = { allowedRoots: workspace.allowedRoots, deniedRoots: params.workspacePlan?.deniedRoots.map((root) => root.path) };
          if (!workspace.workingDirectory || getWorkspacePathError(workspace.workingDirectory, access)
            || !fs.statSync(workspace.workingDirectory).isDirectory()) {
            throw new Error('manifest_workspace_unavailable');
          }
          appendLocalLlmRouteSummary(this.config, {
            timestamp: new Date().toISOString(),
            mode: getLocalRouterMode(this.config),
            taskKind: 'tool_request',
            decision: 'escalate_codex',
            provider: 'codex',
            reason: `配置型 manifest 命中，压缩上下文后交给 Codex 主链路规划 JSON 工具请求：${slim.plan!.reason}`,
            compressedPromptChars: 0,
            compressedHistoryChars: slim.compressedHistoryChars,
          });
          let usage: Record<string, unknown> | undefined;
          const text = await collectRestrictedProviderText(this.provider, {
            ...slim.params,
            systemPrompt: [localTurn?.describePlanningEnvironment(), slim.params.systemPrompt].filter(Boolean).join('\n\n'),
            // The planner gets the minimal workspace summary in text, never
            // executable directories, attachment capabilities or SDK state.
            workingDirectory: undefined, additionalDirectories: undefined, workspacePlan: undefined,
            artifactDirectory: undefined, files: undefined, abortController, onProviderTerminalFailure: undefined,
          }, deadline.timeoutMs, abortController.signal, (value) => { usage = value; });
          checkCancelled();
          const request = parseJsonToolRequest(text);
          if (!request || !this.isSameManifestToolBoundary(request, slim.plan!.request)) {
            params.onProviderTerminalFailure?.({ kind: 'runtime_tool_plan', phase: 'planning', reason: 'plan_rejected' });
            throw new Error('manifest_plan_invalid');
          }
          const validationOptions: JsonToolValidationOptions = {
            resolveExistingInProjection: !!localTurn,
            readOnly: resolveWorkspaceSandboxMode(params, 'workspace-write') === 'read-only',
            workingDirectory: workspace.workingDirectory,
            allowedRoots: request.tool === 'shell_artifact' && params.artifactDirectory
              ? [...workspace.allowedRoots, params.artifactDirectory] : workspace.allowedRoots,
            deniedRoots: access.deniedRoots,
            contextText: [slim.params.systemPrompt || '', params.prompt || ''].filter(Boolean).join('\n'),
          };
          const validation = validateJsonToolRequest(request, validationOptions);
          const executableRequest = validation.ok ? validation.request : request;
          const toolId = `manifest-codex-tool-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          checkCancelled();
          executionStarted = validation.ok;
          if (executionStarted) deadline.phase = 'execution';
          emit('tool_use', {
            id: toolId,
            name: `JsonTool:${executableRequest.tool}`,
            input: executableRequest.args,
          });
          let mcpSubmitted = false;
          const toolResult = validation.ok
            ? await this.executeValidatedJsonToolRequest(
              executableRequest,
              slim.params.executionRequirement?.requiredToolFamilies || [],
              slim.params.artifactDirectory,
              validationOptions,
              abortController.signal,
              localTurn,
              () => { mcpSubmitted = true; deadline.mcpOutcomeUnconfirmed = true; },
            )
            : { tool: executableRequest.tool, ok: false, error: validation.error } as JsonToolResult;
          checkCancelled();
          deadline.mcpOutcomeUnconfirmed = undefined;
          let mcpFailure: RuntimeMcpFailure | undefined = readMcpReadinessFailure(toolResult);
          if (mcpSubmitted && !toolResult.ok) {
            mcpFailure = { kind: 'runtime_mcp', phase: 'execution', reason: 'outcome_unconfirmed' };
          }
          if (mcpFailure) params.onProviderTerminalFailure?.(mcpFailure);
          await localTurn?.close();
          checkCancelled();
          const artifacts = collectJsonToolArtifacts(toolResult);
          const artifactEvidence = hasRequiredJsonToolArtifacts(params.executionRequirement?.kind, artifacts);
          const complete = toolResult.ok && artifactEvidence;
          if (mcpSubmitted && toolResult.ok && !artifactEvidence) {
            mcpFailure = { kind: 'runtime_mcp', phase: 'execution', reason: 'artifact_missing' };
            params.onProviderTerminalFailure?.(mcpFailure);
          }
          const isolationDetail = localTurn && !complete && !mcpFailure
            ? readIsolatedToolTerminalFailure(toolResult) ?? (localTurn.hasAttemptedWorkspaceMutation()
              ? { reason: toolResult.ok && !artifactEvidence ? 'artifact_missing' as const : 'execution_incomplete' as const } : undefined)
            : undefined;
          const isolationFailure = localTurn && isolationDetail ? settleIsolatedToolFailure(localTurn, isolationDetail) : undefined;
          if (isolationFailure) params.onProviderTerminalFailure?.(isolationFailure);
          emit('tool_result', {
            tool_use_id: toolId,
            content: JSON.stringify(toolResult, null, 2),
            is_error: !toolResult.ok,
          });
          emit('status', {
            provider: 'codex',
            codexProfile: 'official',
            modelSource: this.config.codexModelSource || 'official',
            requiredEvidenceKind: slim.params.executionRequirement?.kind,
            evidenceProtocol: 'json_tool_request',
            requestedTool: executableRequest.tool,
            executedTool: validation.ok ? executableRequest.tool : undefined,
            jsonToolFallbackUsed: false,
            evidenceSatisfied: complete,
          });
          const terminal = mcpFailure ?? isolationFailure;
          const finalBody = terminal ? `未完成：${describeProviderTerminalFailure(terminal)}。`
            : !artifactEvidence && toolResult.ok ? '未完成：工具已执行，但尚未生成并登记本轮要求的真实产物。'
            : toolResult.ok
            ? buildVisibleToolOutcomeFallback(params.prompt, [{ request: executableRequest, result: toolResult }])
            : this.buildFailedToolAnswer(toolResult);
          const finalText = buildCtiFinalToolResponseEnvelope(
            [finalBody, describeWorkspaceReviewAvailability(localTurn?.readWorkspaceReview()?.total)].filter(Boolean).join('\n'),
            artifacts,
            'markdown',
          );
          emit('text', finalText);
          emit('result', { ...(usage ? { usage } : {}), ...(!complete ? { is_error: true } : {}) });
        } catch (error) {
          // The command rejection can precede the owner's verified terminal receipt.
          let terminalError = error;
          let cleanupFailed = false;
          try { await localTurn?.close(); }
          catch (closeError) { cleanupFailed = true; terminalError = closeError; }
          if (!consumerCancelled && !parentSignal?.aborted) {
            const isolationFailure = (executionStarted || cleanupFailed)
              ? readToolTurnIsolationFailure(terminalError, deadline.expired, cleanupFailed) : undefined;
            const failure = isolationFailure ?? (deadline.expired
              ? createToolTurnDeadlineFailure('manifest_turn', deadline, localTurn?.readWorkspaceReview()?.total)
              : !executionStarted && error instanceof RestrictedModelError && error.code === 'timeout'
                ? { kind: 'runtime_tool_plan' as const, phase: 'planning' as const, reason: 'planning_timeout' as const }
                : undefined);
            if (failure) {
              params.onProviderTerminalFailure?.(failure);
              emit('error', `未完成：${describeProviderTerminalFailure(failure)}。`);
              return;
            }
          }
          // Provider text, local paths and credentials are never diagnostics.
          const code = abortController.signal.aborted ? 'cancelled'
            : error instanceof RestrictedModelError || error instanceof RuntimeProcessError || error instanceof TurnToolExecutionError ? error.code
            : error instanceof Error && error.message === 'manifest_workspace_unavailable' ? error.message : 'manifest_plan_invalid';
          emit('error', executionStarted ? code === 'cancelled'
              ? '未完成：工具调用已取消等待，远端执行状态未知，已发生的副作用仍需核验，请勿直接重放。'
              : '未完成：工具执行已中断或失败，已发生的副作用仍需核验，请勿直接重放。'
            : code === 'cancelled' ? '未完成：工具规划已取消。'
            : code === 'timeout' ? '未完成：工具规划超时，未执行预设动作。'
              : code === 'manifest_workspace_unavailable' ? '未完成：缺少有效工作区。'
                : `未完成：工具规划失败（${code}），未执行预设动作。`);
        } finally {
          try { await localTurn?.close(); }
          catch { /* The execution catch already reports failed native cleanup. */ }
          deadline.dispose();
          try { if (!consumerCancelled) controller.close(); }
          finally { finish(); }
        }
      },
      cancel: () => { consumerCancelled = true; abortController.abort(); return finished; },
    });
  }

  private isSameManifestToolBoundary(candidate: JsonToolRequest, expected: JsonToolRequest): boolean {
    if (candidate.tool !== expected.tool) return false;
    if (candidate.tool === 'mcp_call') {
      return String(candidate.args.manifestHint || '').trim().toLowerCase() === String(expected.args.manifestHint || '').trim().toLowerCase()
        && String(candidate.args.tool || '').trim() === String(expected.args.tool || '').trim();
    }
    if (candidate.tool === 'unity_mcp_execute_code') return true;
    if (candidate.tool === 'shell_artifact') {
      return String(candidate.args.command || '').trim() === String(expected.args.command || '').trim();
    }
    return false;
  }

  private async executeValidatedJsonToolRequest(
    request: JsonToolRequest,
    requiredFamilies: string[] = [],
    artifactDirectory?: string,
    access?: JsonToolValidationOptions,
    signal?: AbortSignal,
    localTurn?: IsolatedLocalToolTurn,
    onMcpDispatch?: () => void,
  ): Promise<JsonToolResult> {
    return this.toolExecutor.execute(request, { requiredFamilies, artifactDirectory, access, signal, localTurn, onMcpDispatch });
  }

  private buildFailedToolAnswer(result: JsonToolResult): string {
    return [
      `未完成：${result.error || '工具执行失败，但没有返回更具体的错误。'}`,
      `工具：${result.tool}`,
    ].join('\n');
  }
}
