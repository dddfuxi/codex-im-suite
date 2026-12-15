import type {
  FeishuCloudDocumentHost,
  FeishuCloudLinkResolveResult,
  StreamChatParams,
} from 'claude-to-im/host';
import type { WorkflowRun } from './workflow-status.js';
import { classifyToolResultQuality } from 'claude-to-im/evidence';
import { getWorkspacePlanRoots } from 'claude-to-im/workspace';
import type { WorkflowRecoveryWorkspaceResult } from './workflow-recovery-workspace.js';
import type { RuntimeTurnStorage } from './turn-storage.js';

/** Pair actual tool events within this execution attempt. Raw model text is never a receipt. */
export function createWorkflowRetryArtifactObserver(storage: RuntimeTurnStorage, scope: {
  sessionId: string; turnId: string; workspacePlan?: StreamChatParams['workspacePlan'];
}) {
  const pending = new Map<string, string | undefined>();
  const ids = new Set<string>();
  return {
    artifactIds: () => ids.size <= 12 ? [...ids] : [],
    onToolEvent(type: 'tool_use' | 'tool_result', value: unknown) {
      if (ids.size > 12) return;
      if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { return; }
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const data = value as Record<string, unknown>;
      if (type === 'tool_use') {
        if (typeof data.id !== 'string' || !data.id || data.id.length > 256) return;
        if (pending.has(data.id)) pending.set(data.id, undefined);
        else if (pending.size < 256 && typeof data.name === 'string' && data.name.length <= 256 && data.name.trim()) {
          pending.set(data.id, data.name.trim());
        }
        return;
      }
      if (typeof data.tool_use_id !== 'string') return;
      const toolName = pending.get(data.tool_use_id);
      if (!toolName) return;
      pending.set(data.tool_use_id, undefined);
      if (!classifyToolResultQuality(data.content, data.is_error === true).ok) return;
      try {
        for (const receipt of storage.registerToolResultArtifacts({
          ...scope, toolUseId: data.tool_use_id, toolName, content: data.content, isError: false,
        }, { managedOnly: true })) {
          if (receipt.recoverableManagedOutput) ids.add(receipt.id);
          if (ids.size > 12) break;
        }
      } catch {
        // A failed registration cannot make a result eligible for recovery.
        console.warn('[workflow-retry] artifact_registration_failed');
      }
    },
  };
}

export type WorkflowRetryExecutionPreparation =
  | { status: 'ready'; params: StreamChatParams }
  | { status: 'blocked'; text: string; feishuCardJson?: string };

export async function prepareWorkflowRetryExecution(options: {
  run: WorkflowRun;
  cloudDocuments?: FeishuCloudDocumentHost;
  resolveWorkspace: (run: WorkflowRun) => WorkflowRecoveryWorkspaceResult | Promise<WorkflowRecoveryWorkspaceResult>;
  signal?: AbortSignal;
}): Promise<WorkflowRetryExecutionPreparation> {
  const input = options.run.recovery?.input;
  if (!input?.prompt) {
    return { status: 'blocked', text: '缺少可重试输入' };
  }

  const workspace = await options.resolveWorkspace(options.run);
  if (options.signal?.aborted) return { status: 'blocked', text: '恢复准备已取消。' };
  if (!workspace.ok) return { status: 'blocked', text: workspace.error };

  const params: StreamChatParams = {
    prompt: input.prompt,
    sessionId: options.run.sessionId,
    model: input.model,
    systemPrompt: input.systemPrompt,
    workingDirectory: workspace.workspacePlan.primaryWorkspace.path,
    workspacePlan: workspace.workspacePlan,
    additionalDirectories: getWorkspacePlanRoots(workspace.workspacePlan).slice(1),
    executionRequirement: input.executionRequirement,
    turnId: input.turnId,
    forceFreshThread: true,
    // A persisted auto-approval mode is not fresh authorization for a background turn.
    permissionMode: 'default',
    sourceUserId: input.userId,
    sourceUserDisplayName: input.userDisplayName,
    sourceMessageId: input.messageId,
    sourceChannelType: input.channelType || options.run.channelType,
    sourceChatId: input.chatId || options.run.chatId,
  };

  const channelType = input.channelType || options.run.channelType || '';
  const chatId = input.chatId || options.run.chatId || '';
  if (channelType !== 'feishu' || !chatId || !options.cloudDocuments) {
    return { status: 'ready', params };
  }

  const resolved = await options.cloudDocuments.resolveFeishuCloudLinks({
    text: input.prompt,
    channelType,
    chatId,
    userId: input.userId,
    userDisplayName: input.userDisplayName,
    messageId: input.messageId,
  });
  if (options.signal?.aborted) return { status: 'blocked', text: '恢复准备已取消。' };

  // OAuth/network waits can outlive registry or binding changes. Re-admit at
  // the execution boundary rather than using the preflight's expired mounts.
  const currentWorkspace = await options.resolveWorkspace(options.run);
  if (!currentWorkspace.ok) return { status: 'blocked', text: currentWorkspace.error };
  params.workspacePlan = currentWorkspace.workspacePlan;
  params.workingDirectory = currentWorkspace.workspacePlan.primaryWorkspace.path;
  params.additionalDirectories = getWorkspacePlanRoots(currentWorkspace.workspacePlan).slice(1);

  if (resolved.status === 'no_links') {
    return { status: 'ready', params };
  }

  if (resolved.status === 'resolved' && resolved.systemPrompt) {
    return {
      status: 'ready',
      params: {
        ...params,
        systemPrompt: [params.systemPrompt, resolved.systemPrompt].filter(Boolean).join('\n\n'),
      },
    };
  }

  return {
    status: 'blocked',
    text: buildFeishuCloudBlockerMessage(resolved),
    feishuCardJson: resolved.feishuCardJson,
  };
}

function buildFeishuCloudBlockerMessage(result: FeishuCloudLinkResolveResult): string {
  const fallback = result.status === 'auth_required'
    ? '需要你登录飞书后，我才能安全读取这个云文档。'
    : result.status === 'permission_denied'
      ? '未完成：当前登录飞书用户也没有这个云文档权限，请让文档所有者分享给你或导出内容。'
      : '未完成：读取飞书云文档失败。';
  return result.userMessage?.trim() || result.error?.trim() || fallback;
}
