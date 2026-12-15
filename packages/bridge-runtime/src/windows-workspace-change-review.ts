import crypto from 'node:crypto';
import path from 'node:path';
import { isWorkspaceProtectedBasename, type WindowsProjectionSnapshot } from '@codex-im-suite/contracts/windows-isolation';

type Entry = { kind: 'file'; bytes: number; sha256: string } | { kind: 'directory'; bytes: null; sha256: null };
type Change = { mountIndex: number; relativePath: string; before: Entry | null; after: Entry | null };
export interface WorkspaceChangeReview {
  schema: 'cti-workspace-change-review/v1';
  requestId: string;
  projectionSha256: string;
  changes: Change[];
}

const maxBlobBytes = 128 * 1024 ** 2;
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const invalid = (): never => { throw new Error('windows_change_review_invalid'); };
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
      || keys.some(key => !Object.hasOwn(value, key))) return invalid();
  return value as Record<string, unknown>;
}
function entry(value: unknown): Entry | null {
  if (value === null) return null;
  const { kind, bytes, sha256 } = record(value, ['kind', 'bytes', 'sha256']);
  if (kind === 'directory' && bytes === null && sha256 === null) return { kind, bytes, sha256 };
  if (kind === 'file' && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= maxBlobBytes && isHash(sha256))
    return { kind, bytes, sha256 };
  return invalid();
}
const equal = (a: Entry | null, b: Entry | null): boolean => a?.kind === b?.kind && a?.bytes === b?.bytes && a?.sha256 === b?.sha256;
const key = (index: number, relative: string): string => index + ':' + relative.toLowerCase();
const portable = (relative: string): string => relative.replaceAll('\\', '/');
function safeRelative(relative: unknown): relative is string {
  return typeof relative === 'string' && relative.length <= 1024 && Buffer.from(relative, 'utf8').toString('utf8') === relative
    && relative.split('/').every(part => !!part && part !== '.' && part !== '..' && !/[\p{Cc}\\:]/u.test(part) && !/[. ]$/u.test(part)
      && !isWorkspaceProtectedBasename(part));
}

/** Validate the private native review against the exact baseline and staged bytes. */
export function validateWorkspaceChangeReview(raw: unknown, requestId: string, snapshot: WindowsProjectionSnapshot,
  verifyBlob: (sha256: string, bytes: number) => boolean): WorkspaceChangeReview {
  const value = record(raw, ['schema', 'requestId', 'projectionSha256', 'changes']);
  if (value.schema !== 'cti-workspace-change-review/v1' || value.requestId !== requestId
      || value.projectionSha256 !== snapshot.sha256 || !Array.isArray(value.changes) || value.changes.length > 2048) return invalid();
  const nodes = new Map<string, { mountIndex: number; relativePath: string; value: Entry }>();
  const prefixes = snapshot.mounts.map(mount => portable(path.relative(snapshot.projectionDirectory, mount.projectionDirectory)) + '/');
  const baseline = (relativePath: string, value: Entry) => {
    const relative = portable(relativePath);
    const mountIndex = prefixes.findIndex(prefix => relative.toLowerCase().startsWith(prefix.toLowerCase()));
    if (mountIndex < 0 || snapshot.mounts[mountIndex].readOnly) return;
    const child = relative.slice(prefixes[mountIndex].length);
    nodes.set(key(mountIndex, child), { mountIndex, relativePath: child, value });
  };
  for (const directory of snapshot.directories) baseline(directory, { kind: 'directory', bytes: null, sha256: null });
  for (const file of snapshot.files) baseline(file.relativePath, { kind: 'file', bytes: file.bytes, sha256: file.sha256 });

  const blobs = new Map<string, number>();
  const changes: Change[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const rawChange of value.changes) {
    const { mountIndex, relativePath, before: rawBefore, after: rawAfter } = record(rawChange, ['mountIndex', 'relativePath', 'before', 'after']);
    if (typeof mountIndex !== 'number' || !Number.isSafeInteger(mountIndex)
        || !snapshot.mounts[mountIndex] || snapshot.mounts[mountIndex].readOnly || !safeRelative(relativePath)) return invalid();
    const id = key(mountIndex, relativePath), previous = changes.at(-1), existing = nodes.get(id);
    if (seen.has(id) || previous && (previous.mountIndex > mountIndex
        || previous.mountIndex === mountIndex && previous.relativePath >= relativePath)
        || existing && existing.relativePath !== relativePath) return invalid();
    seen.add(id);
    const before = entry(rawBefore), after = entry(rawAfter);
    if (!equal(before, existing?.value ?? null) || equal(before, after)) return invalid();
    if (after?.kind === 'file') {
      const present = blobs.get(after.sha256);
      if (present === undefined) {
        total += after.bytes;
        if (total > maxBlobBytes) return invalid();
        blobs.set(after.sha256, after.bytes);
      } else if (present !== after.bytes) return invalid();
    }
    if (after) nodes.set(id, { mountIndex, relativePath, value: after });
    else nodes.delete(id);
    changes.push({ mountIndex, relativePath, before, after });
  }
  for (const { mountIndex, relativePath } of nodes.values()) {
    const separator = relativePath.lastIndexOf('/');
    if (separator >= 0 && nodes.get(key(mountIndex, relativePath.slice(0, separator)))?.value.kind !== 'directory') return invalid();
  }
  for (const [sha256, bytes] of blobs) if (!verifyBlob(sha256, bytes)) return invalid();
  return { schema: value.schema, requestId, projectionSha256: snapshot.sha256, changes };
}

export const changeReviewDigest = (value: string | Buffer): string => crypto.createHash('sha256').update(value).digest('hex');
export function renderWorkspaceChangeReview(review: WorkspaceChangeReview): string {
  const humanPath = (value: string) => JSON.stringify(value).replace(/[<>&\p{Cf}]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  const describe = (value: Entry | null) => value?.kind === 'file' ? value.sha256 + ' (' + value.bytes + ' bytes)'
    : value?.kind === 'directory' ? '目录' : '无';
  return ['# 隔离工作区变更审阅', '', '仅记录普通文件字节和目录；项目未写回。',
    '挂载序号从 0 开始，对应同目录的工作区投影清单。候选文件按 SHA-256 保存在 lease/review-blobs 内。', '',
    '- 请求：' + review.requestId, '- 初始投影 SHA-256：' + review.projectionSha256, '- 变更项：' + review.changes.length, '',
    '~~~text', ...review.changes.map(change => change.mountIndex + ' ' + humanPath(change.relativePath) + ' | '
      + describe(change.before) + ' -> ' + describe(change.after)), '~~~', ''].join('\n');
}
