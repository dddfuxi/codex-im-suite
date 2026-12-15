export type PermissionIdentity = { channelType: string; userId: string; displayName: string };

/** Treat ID-shaped placeholders as missing, never as a person's name. */
export function feishuPersonName(displayName: string, userId: string): string {
  const name = displayName?.trim();
  if (!name || name === userId || /^(?:ou|oc|on|cli)_[a-z0-9_-]+$/iu.test(name)
    || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(name)) return '';
  return name;
}

export function shortOpenId(id: string): string {
  return id.length > 13 ? '…' + id.slice(-10) : id;
}

export function permissionConfirmation(item: PermissionIdentity): string {
  const name = item.channelType === 'feishu' ? feishuPersonName(item.displayName, item.userId) : item.displayName;
  return name ? name + ' (' + item.userId + ')' : item.userId;
}

// A projected name is not a request to overwrite the saved alias on a role edit.
export function permissionWriteName(item: PermissionIdentity, currentRole: string): string {
  if (item.channelType !== 'feishu') return item.displayName;
  return currentRole ? '' : feishuPersonName(item.displayName, item.userId);
}
