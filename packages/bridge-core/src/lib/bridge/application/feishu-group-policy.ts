import type { GroupFeature } from '@codex-im-suite/contracts/group-permissions';
import { getBridgeContext, hasBridgeContext } from '../context.js';
import type { ChannelAddress } from '../types.js';

const unrestricted = Object.freeze({
  ask: true, documents: true, tools: true, attachments: true, cancel: true, redeliver: true, invalid: false,
});
const invalid = Object.freeze({
  ask: false, documents: false, tools: false, attachments: false, cancel: false, redeliver: false, invalid: true,
});
export type GroupAccess = Readonly<Record<GroupFeature | 'invalid', boolean>>;

/** No new grants: the role, resource and workspace checks still apply after this ceiling. */
export function getGroupAccess(address: ChannelAddress, admitted?: GroupAccess): GroupAccess {
  if (admitted && admitted !== unrestricted) {
    const current = getGroupAccess(address);
    if (current.invalid || admitted.invalid) return invalid;
    return {
      ask: admitted.ask && current.ask, documents: admitted.documents && current.documents,
      tools: admitted.tools && current.tools, attachments: admitted.attachments && current.attachments,
      cancel: admitted.cancel && current.cancel, redeliver: admitted.redeliver && current.redeliver, invalid: false,
    };
  }
  if (address.channelType !== 'feishu' || address.chatType === 'p2p' || !hasBridgeContext()) return unrestricted;
  const read = getBridgeContext().feishuGroupLimits;
  if (!read) return unrestricted; // Other embedders have no group configuration.
  try {
    const denied = read(address.chatId, address.userId);
    if (!denied.size) return unrestricted;
    return {
      ask: !denied.has('ask'), documents: !denied.has('documents'),
      // Shell and native SDK tools can read documents outside the fixed Host path.
      tools: !denied.has('tools') && !denied.has('documents'),
      attachments: !denied.has('attachments'), cancel: !denied.has('cancel'),
      redeliver: !denied.has('redeliver'), invalid: false,
    };
  } catch { return invalid; }
}

export function canUseGroupFeature(address: ChannelAddress, feature: GroupFeature): boolean {
  return getGroupAccess(address)[feature];
}

const labels: Record<GroupFeature, string> = {
  ask: '问答', documents: '文档访问', tools: '工具执行', attachments: '文件和图片交付', cancel: '取消任务', redeliver: '补交',
};
export function groupDenial(access: GroupAccess, feature: GroupFeature): string {
  if (access.invalid) return '未完成：群聊权限配置无法核验，请管理员在中控「权限 → 群聊」检查。';
  if (feature === 'tools' && !access.documents) return '未完成：本群或你的成员设置已限制文档访问，通用工具也已停用。';
  return '未完成：本群或你的成员设置已限制「' + labels[feature] + '」。请联系管理员核对群聊权限。';
}

export function deniedGroupEntry(access: GroupAccess, request: {
  text: string; callback?: string; toolCommand: boolean; documentRead: boolean; documentWrite: boolean;
}): GroupFeature | null {
  const command = request.text.split(/\s+/, 1)[0].toLowerCase().split('@', 1)[0];
  // Real turn actions are consumed by the adapter's registry. A callback string alone grants nothing.
  if (access.invalid) return 'ask';
  if (command === '/stop' && !request.callback) return access.cancel ? null : 'cancel';
  if (request.callback?.startsWith('scheduled-task:retry-delivery:') && !access.redeliver) return 'redeliver';
  if (request.callback && !request.callback.startsWith('choice:select:')) return access.tools ? null : 'tools';
  if (!access.documents && (request.documentRead || request.documentWrite)) return 'documents';
  if (!access.tools && (request.documentWrite || request.toolCommand ||
      (command.startsWith('/') && !['/start', '/help', '/whoami'].includes(command)))) return 'tools';
  // An explicit document request may be allowed even when ordinary Q&A is not.
  if (!access.ask && !request.documentRead && !request.documentWrite && !request.toolCommand && !command.startsWith('/')) return 'ask';
  return null;
}
