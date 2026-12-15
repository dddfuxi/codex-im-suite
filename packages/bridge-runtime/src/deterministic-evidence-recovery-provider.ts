import type { LLMProvider } from 'claude-to-im/host';
import { describeProviderTerminalFailure } from 'claude-to-im/host';
import type { Config } from './config.js';
import { McpBridge } from './mcp-bridge.js';
import { buildTurnToolAccess, TurnToolExecutor } from './turn-tool-executor.js';
import { createIsolatedLocalToolTurn, readIsolatedToolTerminalFailure, settleIsolatedToolFailure } from './isolated-turn-tools.js';
import { createToolTurnDeadline, readToolTurnIsolationFailure } from './tool-turn-deadline.js';

import {
  buildCtiFinalToolResponseEnvelope,
  buildDeterministicToolAnswer,
  buildVisibleToolOutcomeFallback,
  validateJsonToolRequest,
  type JsonToolRequest,
  type JsonToolResult,
} from './local-agent-tool-protocol.js';
import { maskSecrets } from './logger.js';
import { sseEvent } from './sse-utils.js';

type StreamParams = Parameters<LLMProvider['streamChat']>[0];

interface PreparedRecovery {
  request: JsonToolRequest;
  reason: string;
}

/** Only a whole, unambiguous directory question may bypass inference. Never
 * synthesize a path from model text, history, the system prompt or a shortcut. */
export class DeterministicEvidenceRecoveryProvider implements LLMProvider {
  constructor(private readonly provider: LLMProvider, private readonly config: Config) {}

  streamChat(params: StreamParams): ReturnType<LLMProvider['streamChat']> {
    return this.tryRead(params) ?? this.provider.streamChat(params);
  }

  tryRead(params: StreamParams, allowInitial = false): ReadableStream<string> | undefined {
    const recovery = this.prepareRecovery(params, allowInitial);
    if (!recovery) return;

    const deadline = createToolTurnDeadline(this.config.bridgeProcessingTimeoutMs, params.abortController?.signal);

    let done: Promise<void>;
    return new ReadableStream<string>({
      start: controller => {
        done = this.read(controller, { ...params, abortController: deadline.controller }, recovery)
          .finally(() => deadline.dispose());
        return done;
      },
      cancel: async reason => { deadline.controller.abort(reason); await done.catch(() => {}); },
    });
  }

  private async read(controller: ReadableStreamDefaultController<string>, params: StreamParams, recovery: PreparedRecovery): Promise<void> {
    const signal = params.abortController!.signal;
    signal.throwIfAborted();
    const access = { ...buildTurnToolAccess(params), readOnly: true };
    const executor = new TurnToolExecutor(new McpBridge(this.config));
    const owner = createIsolatedLocalToolTurn(this.config, params, undefined, { shell: false, mcpManifestIds: [] });

    const toolId = `runtime-read-recovery-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    controller.enqueue(sseEvent('tool_use', {
      id: toolId,
      name: `JsonTool:${recovery.request.tool}`,
      input: recovery.request.args,
    }));

    let result: JsonToolResult;
    let closing = false;
    try {
      try {
        result = await executor.execute(recovery.request, { access, localTurn: owner, signal });
      } finally {
        closing = true;
        await owner?.close();
        closing = false;
      }
    } catch (error) {
      const failure = readToolTurnIsolationFailure(error, false, closing);
      if (failure) {
        params.onProviderTerminalFailure?.(failure);
        controller.enqueue(sseEvent('error', describeProviderTerminalFailure(failure)));
        controller.close();
        return;
      }
      throw error;
    }
    signal.throwIfAborted();
    const detail = owner && readIsolatedToolTerminalFailure(result);
    if (owner && detail) {
      const failure = settleIsolatedToolFailure(owner, detail);
      params.onProviderTerminalFailure?.(failure);
      controller.enqueue(sseEvent('error', describeProviderTerminalFailure(failure)));
      controller.close();
      return;
    }
    controller.enqueue(sseEvent('tool_result', {
      tool_use_id: toolId,
      content: JSON.stringify(result, null, 2),
      is_error: !result.ok,
    }));
    controller.enqueue(sseEvent('status', {
      provider: 'runtime_evidence_recovery',
      requiredEvidenceKind: params.executionRequirement?.kind,
      evidenceProtocol: 'json_tool_request',
      requestedTool: recovery.request.tool,
      executedTool: recovery.request.tool,
      jsonToolFallbackUsed: params.noEvidenceRetryAttempted === true,
      evidenceSatisfied: result.ok,
      recoveryReason: recovery.reason,
    }));

    const body = result.ok
      ? buildDeterministicToolAnswer(result)
        || buildVisibleToolOutcomeFallback(params.prompt, [{ request: recovery.request, result }])
      : this.buildFailureReply(result);
    controller.enqueue(sseEvent('text', buildCtiFinalToolResponseEnvelope(body.replace(/\x60{3}/gu, '｀｀｀'), { images: [], files: [] }, 'plain')));
    controller.enqueue(sseEvent('result', {}));
    controller.close();
  }

  private prepareRecovery(params: StreamParams, allowInitial: boolean): PreparedRecovery | null {
    if (params.interactionMode !== 'agent') return null;
    if (!allowInitial && params.noEvidenceRetryAttempted !== true) return null;
    if (params.files?.length || params.abortController?.signal.aborted) return null;
    if (params.sourceChannelType === 'feishu' && !params.sourceUserId?.trim()) return null;
    if (params.executionRequirement?.kind !== 'local_read_required') return null;
    if (params.executionRequirement.strictToolEvidence === false) return null;
    if (!params.workspacePlan) return null;

    // workspacePlan 是本轮唯一权限事实源；不要把旧 workingDirectory 或全局允许根
    // 重新加入只读恢复范围，否则会让证据恢复层意外扩大本轮可访问边界。
    const question = params.prompt.normalize('NFKC').trim();
    if (!/^(?:请|麻烦你)?(?:帮我)?(?:列出|列一下|查看|看一下|看看|查一下|告诉我)?(?:当前(?:的)?(?:工作)?目录|工作目录|当前工作区)(?:里|下|里面|中|的)?(?:有哪些|有什么|有些什么)?(?:文件夹|文件和文件夹|文件夹和文件|文件|子目录|子项|内容)?(?:吗|呢)?[。!?]*$/u.test(question)
      || !/列出|列一下|有哪些|有什么|有些什么|文件|子目录|子项|内容/u.test(question)) return null;
    if (params.executionRequirement.requiredToolFamilies.some(family => !['read', 'search', 'shell', 'filesystem'].includes(family))) return null;
    const access = buildTurnToolAccess(params);
    if (!access.workingDirectory || !access.allowedRoots.length) return null;
    const kind = /文件夹|子目录/u.test(question) && !question.includes('和') ? 'folders'
      : /文件/u.test(question) && !question.includes('和') ? 'files' : 'all';
    const validation = validateJsonToolRequest({ action: 'tool_request', tool: 'list_dir',
      args: { path: '.', kind } }, { ...access, readOnly: true });
    if (!validation.ok) return null;

    return {
      request: validation.request,
      reason: 'bounded_current_directory',
    };
  }

  private buildFailureReply(result: JsonToolResult): string {
    return `未完成：自动只读检查执行失败：${maskSecrets(result.error || '工具没有返回具体错误。')}`;
  }
}
