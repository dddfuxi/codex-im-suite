import { isWorkspaceChangeCommandScope, parseWorkspaceChangeDisplayIndices, WORKSPACE_CHANGE_SELECTION_LIMIT } from '@codex-im-suite/contracts/control-api';
import type { WorkspaceChangeApprovalHost } from '../host.js';
import type { InboundMessage } from '../types.js';

const usage = [
  '用法（飞书私聊 Owner）：',
  '/changes preview <原消息ID> <审阅请求ID> <审阅SHA-256> <项目ID> <序号列表>',
  `序号从 1 开始，用英文逗号分隔，每次最多 ${WORKSPACE_CHANGE_SELECTION_LIMIT} 项；批准命令随完整预览给出。`,
  '批准后按提示明确发起写回；/changes status <原消息ID> <审阅请求ID> 只查询状态。',
  '写回中断后可用 /changes recovery <原消息ID> <审阅请求ID> 申请恢复，再按新的确认提示操作。',
  '已提交的写回可用 /changes reversal <原消息ID> <审阅请求ID> 申请撤销，再按新的确认提示操作。',
  '若恢复或撤销中断，可用 /changes reconcile <原消息ID> <审阅请求ID> 核验并发布已写完的回执，不重跑事务。',
  '若仍待核对，可用 /changes inspect <原消息ID> <审阅请求ID> 逐项检查当前项目，不写文件。',
  '手工恢复后可用 /changes close-restored <原消息ID> <审阅请求ID> 申请核验并记录人工结案。',
  '回滚、撤销或人工结案后，可用 /changes archive-retention <原消息ID> <审阅请求ID> 归档跨卷保留目录。只改名，不删除文件。',
].join('\n');

export const isWorkspaceChangeCommandText = (text: string): boolean => /^\s*\/changes(?=\s|@|$)/iu.test(text);

export async function runWorkspaceChangeCommand(input: { message: InboundMessage; sessionId: string | undefined;
  host?: WorkspaceChangeApprovalHost; now?: number }): Promise<string> {
  const { message, sessionId, host } = input;
  const age = (input.now ?? Date.now()) - message.timestamp;
  if (message.feishuLivePrivateUserText !== true || message.address.channelType !== 'feishu' || message.address.chatType !== 'p2p'
      || !message.address.userId || message.callbackData !== undefined || !Number.isFinite(age) || age < -10_000 || age > 5 * 60_000)
    return '工作区变更审批只接受本人在飞书私聊中刚发送的文本命令。';
  if (!host) return '当前 Bridge 未加载工作区变更审批。';
  if (!sessionId) return '当前私聊没有已绑定的会话，请先打开产生变更的会话。';
  const [command, action, turnId, requestId, digestOrNonce, projectId, indices, ...rest] = message.text.trim().split(/\s+/u);
  // Parse the adapter's original text; never use rewritten prompts or text recovered from earlier turns.
  if (command.toLowerCase() !== '/changes' || !isWorkspaceChangeCommandScope(turnId ?? '', requestId ?? '') || rest.length) return usage;
  const actor = { channel: 'feishu' as const, chatId: message.address.chatId, userId: message.address.userId, messageId: message.messageId };
  const scope = { sessionId, turnId, requestId };
  try {
    if (action === 'preview' && /^[a-f0-9]{64}$/u.test(digestOrNonce ?? '') && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(projectId ?? '')) {
      const displayIndices = parseWorkspaceChangeDisplayIndices(indices ?? '');
      if (!displayIndices) return usage;
      const selected = displayIndices.map(index => index - 1);
      return host.prepare({ ...scope, reviewSha256: digestOrNonce, projectId, selected }, actor).text;
    }
    if (action === 'approve' && /^[a-f0-9]{32}$/u.test(digestOrNonce ?? '') && projectId === undefined && indices === undefined)
      return host.approve({ ...scope, nonce: digestOrNonce }, actor).text;
    if (action === 'apply' && /^[a-f0-9]{32}$/u.test(digestOrNonce ?? '') && projectId === undefined && indices === undefined)
      return host.apply ? (await host.apply({ ...scope, nonce: digestOrNonce }, actor)).text : '当前 Bridge 未启用工作区写回。';
    if (action === 'status' && digestOrNonce === undefined)
      return host.status ? host.status(scope, actor).text : '当前 Bridge 未启用写回状态查询。';
    if (action === 'recovery' && digestOrNonce === undefined)
      return host.prepareRecovery ? host.prepareRecovery(scope, actor).text : '当前 Bridge 未启用写回中断恢复。';
    if (action === 'recover' && /^[a-f0-9]{32}$/u.test(digestOrNonce ?? '') && projectId === undefined && indices === undefined)
      return host.recover ? (await host.recover({ ...scope, nonce: digestOrNonce }, actor)).text : '当前 Bridge 未启用写回中断恢复。';
    if (action === 'reversal' && digestOrNonce === undefined)
      return host.prepareReversal ? host.prepareReversal(scope, actor).text : '当前 Bridge 未启用已提交写回的撤销。';
    if (action === 'revert' && /^[a-f0-9]{32}$/u.test(digestOrNonce ?? '') && projectId === undefined && indices === undefined)
      return host.revert ? (await host.revert({ ...scope, nonce: digestOrNonce }, actor)).text : '当前 Bridge 未启用已提交写回的撤销。';
    if (action === 'reconcile' && digestOrNonce === undefined)
      return host.reconcileRecovery ? (await host.reconcileRecovery(scope, actor)).text : '当前 Bridge 未启用恢复回执核对。';
    if (action === 'inspect' && digestOrNonce === undefined)
      return host.inspectRecovery ? (await host.inspectRecovery(scope, actor)).text : '当前 Bridge 未启用工作区现场核对。';
    if (action === 'close-restored' && digestOrNonce === undefined)
      return host.closeRestoredRecovery ? (await host.closeRestoredRecovery(scope, actor)).text : '当前 Bridge 未启用人工恢复结案。';
    if (action === 'archive-retention' && digestOrNonce === undefined)
      return host.archiveWorkspaceRetention ? (await host.archiveWorkspaceRetention(scope, actor)).text : '当前 Bridge 未启用保留目录归档。';
  } catch {
    if (action === 'archive-retention') return '暂不能确认保留目录归档，请保留原回执和目录；没有自动删除。';
    if (action === 'apply' || action === 'status' || action === 'recover' || action === 'revert' || action === 'reconcile' || action === 'close-restored')
      return `无法确认事务结果，请按原变更查询状态，不要重试。\n/changes status ${turnId} ${requestId}`;
    return '无法核验或保存审批记录，真实项目未写入。';
  }
  return usage;
}
