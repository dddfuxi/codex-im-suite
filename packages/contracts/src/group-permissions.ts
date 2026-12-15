/** Restrictions are keyed by native Feishu IDs, never labels or session aliases. */
export const GROUP_PERMISSIONS_PROTOCOL = 'cti-feishu-group-permissions/v1' as const;
export const GROUP_FEATURES = ['ask', 'documents', 'tools', 'attachments', 'cancel', 'redeliver'] as const;
export type GroupFeature = typeof GROUP_FEATURES[number];
export type GroupMemberLimits = { userId: string; denied: GroupFeature[] };
export type GroupLimits = { chatId: string; denied: GroupFeature[]; members: GroupMemberLimits[] };
export type GroupPermissionSnapshot = { protocol: typeof GROUP_PERMISSIONS_PROTOCOL; groups: GroupLimits[] };
export type GroupPermissionRead = { revision: string; snapshot: GroupPermissionSnapshot };
export type GroupPermissionSave = { expectedRevision: string; snapshot: GroupPermissionSnapshot };
export const GROUP_CHAT_ID = /^oc_[A-Za-z0-9_-]{1,120}$/u;
export const GROUP_USER_ID = /^ou_[A-Za-z0-9_-]{1,120}$/u;

function record(value: unknown, names: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
}
function validDenied(value: unknown): value is GroupFeature[] {
  return Array.isArray(value) && value.length <= GROUP_FEATURES.length
    && new Set(value).size === value.length && value.every(key => GROUP_FEATURES.includes(key));
}

/** Call after strict UTF-8 and duplicate-property validation at the storage boundary. */
export function parseGroupPermissionSnapshot(value: unknown): GroupPermissionSnapshot {
  const invalid = () => { throw new Error('group_permissions_invalid'); };
  if (!record(value, ['protocol', 'groups']) || value.protocol !== GROUP_PERMISSIONS_PROTOCOL
    || !Array.isArray(value.groups) || value.groups.length > 512) return invalid();
  const groups = new Set<string>();
  for (const group of value.groups) {
    if (!record(group, ['chatId', 'denied', 'members']) || typeof group.chatId !== 'string'
        || !GROUP_CHAT_ID.test(group.chatId) || groups.has(group.chatId) || !validDenied(group.denied)
        || !Array.isArray(group.members) || group.members.length > 2048) return invalid();
    groups.add(group.chatId);
    const users = new Set<string>();
    for (const member of group.members) {
      if (!record(member, ['userId', 'denied']) || typeof member.userId !== 'string'
          || !GROUP_USER_ID.test(member.userId) || users.has(member.userId) || !validDenied(member.denied)) return invalid();
      users.add(member.userId);
    }
  }
  return value as GroupPermissionSnapshot;
}

export function groupDenials(group: GroupLimits | undefined, userId?: string): ReadonlySet<GroupFeature> {
  if (!group) return new Set();
  // Unknown actors cannot bypass member-specific restrictions in a configured group.
  if (!userId || !GROUP_USER_ID.test(userId)) return new Set(GROUP_FEATURES);
  const denied = new Set(group.denied);
  for (const feature of group.members.find(item => item.userId === userId)?.denied || []) denied.add(feature);
  return denied;
}
