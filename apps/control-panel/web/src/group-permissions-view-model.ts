import {
  GROUP_CHAT_ID, GROUP_FEATURES, GROUP_USER_ID, parseGroupPermissionSnapshot,
  type GroupFeature, type GroupLimits, type GroupPermissionRead,
} from '@codex-im-suite/contracts/group-permissions';
import { feishuPersonName, shortOpenId, type PermissionIdentity } from './permission-identity.js';

export const GROUP_LABELS: Record<GroupFeature, string> = {
  ask: '普通问答', documents: '文档读取', tools: '工具执行', attachments: '文件与图片交付',
  cancel: '取消本人任务', redeliver: '补交本人产物',
};

export const GROUP_PRESETS: Record<string, GroupFeature[]> = {
  '仅问答': ['documents', 'tools', 'attachments', 'redeliver'],
  '只读协作': ['tools', 'attachments', 'redeliver'],
  '标准协作': [],
};

export type GroupSession = { chatId: string; channelType: string; chatType: string; sessionId: string; displayName: string };
export type GroupPerson = { userId: string; displayName: string };

export function parseGroupResponse(value: unknown): GroupPermissionRead {
  const data = value as GroupPermissionRead;
  if (!data || typeof data.revision !== 'string' || !/^(?:missing|[A-F0-9]{64})$/u.test(data.revision)) throw new Error('group_permissions_invalid');
  return { revision: data.revision, snapshot: parseGroupPermissionSnapshot(data.snapshot) };
}

export function groupSessions(sessions: GroupSession[], configured: GroupLimits[]): GroupSession[] {
  const byChat = new Map<string, GroupSession>();
  for (const session of sessions) {
    if (session.channelType !== 'feishu' || !['group', 'chat', 'topic_group'].includes(session.chatType)
        || !GROUP_CHAT_ID.test(session.chatId) || byChat.has(session.chatId)) continue;
    byChat.set(session.chatId, session);
  }
  for (const { chatId } of configured) {
    if (!byChat.has(chatId)) byChat.set(chatId, { chatId, channelType: 'feishu', chatType: 'group', sessionId: '', displayName: '已配置的群聊' });
  }
  return [...byChat.values()];
}

export function groupPeople(value: unknown, session: GroupSession): GroupPerson[] {
  const detail = value as { chatId?: string; sessionId?: string; people?: Array<GroupPerson & { senderType: string }> };
  if (!detail || detail.chatId !== session.chatId || detail.sessionId !== session.sessionId) throw new Error('group_session_mismatch');
  return (detail.people || []).filter(person => GROUP_USER_ID.test(person.userId) && !/^(?:app|bot)$/iu.test(person.senderType))
    .map(({ userId, displayName }) => ({ userId, displayName }));
}

export function groupParticipants(people: GroupPerson[], members: GroupLimits['members'],
  directory: PermissionIdentity[], userId: string, query: string) {
  // Keep the existing scope: recent people, configured restrictions and explicit IDs.
  // A directory lookup may supply a label but must never add someone to the group.
  const names = new Map<string, string>();
  for (const person of people) names.set(person.userId, feishuPersonName(person.displayName, person.userId));
  for (const { userId: id } of members) if (!names.has(id)) names.set(id, '');
  for (const id of [userId, query.trim()]) if (GROUP_USER_ID.test(id) && !names.has(id)) names.set(id, '');
  for (const person of directory) {
    if (person.channelType !== 'feishu' || names.get(person.userId) !== '') continue;
    names.set(person.userId, feishuPersonName(person.displayName, person.userId));
  }
  const tails = new Set<string>(), duplicates = new Set<string>();
  for (const id of names.keys()) {
    const tail = shortOpenId(id);
    if (tails.has(tail)) duplicates.add(tail);
    tails.add(tail);
  }
  const search = query.trim().toLowerCase();
  return [...names].filter(([id, name]) => id === userId || (name + ' ' + id).toLowerCase().includes(search))
    .map(([id, name]) => {
      const tail = shortOpenId(id);
      return { id, label: (name || '未获取姓名') + ' · ' + (duplicates.has(tail) ? id : tail) };
    });
}

export function updateLimits(group: GroupLimits, userId: string, denied: GroupFeature[]): GroupLimits {
  if (!userId) return { ...group, denied: [...denied] };
  if (!GROUP_USER_ID.test(userId)) throw new Error('group_user_invalid');
  const members = group.members.filter(member => member.userId !== userId);
  if (denied.length) members.push({ userId, denied });
  return { ...group, members };
}

export function savedGroupSnapshot(data: GroupPermissionRead, group: GroupLimits) {
  const groups = data.snapshot.groups.filter(item => item.chatId !== group.chatId);
  if (group.members.length || group.denied.length) groups.push(group);
  return parseGroupPermissionSnapshot({ ...data.snapshot, groups });
}

export function groupPreset(denied: GroupFeature[]) {
  return Object.entries(GROUP_PRESETS).find(([, limits]) => GROUP_FEATURES.every(
    feature => limits.includes(feature) === denied.includes(feature)))?.[0] ?? '自定义';
}
