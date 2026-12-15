import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSameOrChildProjectPath, parseProjectRegistryDocument } from '@codex-im-suite/contracts';
import { isWorkspaceProtectedBasename, type WindowsProjectionSnapshot } from '@codex-im-suite/contracts/windows-isolation';
import type { WorkspaceChangeSelection } from 'claude-to-im/host';
import { parseStrictJsonRecord } from '../strict-json-record.js';
import { changeReviewDigest, validateWorkspaceChangeReview } from '../windows-workspace-change-review.js';
import { assertUnredirectedPath, readBoundedIsolationFile, readCommittedWorkspaceReview, workspaceMountIdentityDigest } from './isolation-lease.js';
type Code = 'invalid_selection' | 'review_unavailable' | 'project_unavailable' | 'selection_incomplete' | 'source_conflict' | 'source_limit';
export class WorkspaceChangePreviewError extends Error {
  constructor(readonly code: Code) { super(`workspace_change_${code}`); this.name = 'WorkspaceChangePreviewError'; }
}
const reject = (code: Code): never => { throw new WorkspaceChangePreviewError(code); };
const maxSourceBytes = 128 * 1024 ** 2;
const protectedNames = new Set(['.git', '.hg', '.svn']);
const asPortable = (value: string) => value.split(path.sep).join('/');
const safeParts = (value: string) => value.split('/').every(part => part && part !== '.' && part !== '..'
  && !/[<>:"\\|?*\p{Cc}\p{Cf}]|[. ]$/u.test(part) && !protectedNames.has(part.toLowerCase()) && !isWorkspaceProtectedBasename(part)
  && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])\s*(?:\.|$)/iu.test(part));
const sameLocation = (left: string, right: string) => path.relative(left, right) === '';

function sourceFileHash(file: string, expected: fs.BigIntStats): string {
  if (!expected.isFile() || expected.nlink !== 1n) return reject('source_conflict');
  const same = (current: fs.BigIntStats) => current.isFile() && current.nlink === 1n && current.size === expected.size
    && current.ino === expected.ino && current.dev === expected.dev && current.mtimeNs === expected.mtimeNs && current.ctimeNs === expected.ctimeNs;
  const fd = fs.openSync(file, 'r');
  try {
    if (!same(fs.fstatSync(fd, { bigint: true }))) return reject('source_conflict');
    const buffer = Buffer.alloc(64 * 1024), hash = crypto.createHash('sha256');
    let offset = 0;
    while (offset < Number(expected.size)) {
      const bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(expected.size) - offset), offset);
      if (!bytes) return reject('source_conflict');
      hash.update(buffer.subarray(0, bytes)); offset += bytes;
    }
    if (!same(fs.fstatSync(fd, { bigint: true })) || !same(fs.lstatSync(file, { bigint: true }))) return reject('source_conflict');
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function beforeDirectoryChildren(projection: WindowsProjectionSnapshot, destructivePaths: readonly string[]) {
  const children = new Map(destructivePaths.map(directory => [directory, new Set<string>()]));
  for (const relative of [...projection.directories, ...projection.files.map(file => file.relativePath)]) {
    const projected = path.join(projection.projectionDirectory, ...relative.split(/[\\/]/u));
    children.get(path.dirname(projected))?.add(path.basename(projected));
  }
  return children;
}

function verifyDirectoryChildren(target: string, expected: ReadonlySet<string>): void {
  const dir = fs.opendirSync(target);
  let count = 0;
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (!expected.has(entry.name) || ++count > expected.size) reject('source_conflict');
    }
  } finally { dir.closeSync(); }
  if (count !== expected.size) reject('source_conflict');
}

type Runtime = { scratchRoot: string; registryPath?: string; deniedRoots: readonly string[] };

function readWorkspaceChangeTargets(input: WorkspaceChangeSelection, runtime: Runtime, readOnly: boolean) {
  if (typeof input.projectId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(input.projectId)
      || !Array.isArray(input.selected) || !input.selected.length || input.selected.length > 2048
      || [...input.selected].some(index => !Number.isSafeInteger(index) || index < 0)
      || new Set(input.selected).size !== input.selected.length) return reject('invalid_selection');
  const selected = [...input.selected].sort((a, b) => a - b);
  let evidence;
  try { evidence = readCommittedWorkspaceReview(runtime.scratchRoot, input, readOnly ? { readOnly: true } : undefined); } catch { return reject('review_unavailable'); }
  const { review, projection, workspaceRootsSha256, candidateLease } = evidence;
  if (selected.some(index => index >= review.changes.length)) return reject('invalid_selection');
  const changes = selected.map(index => review.changes[index]);
  // The original validated blob set is already bound to the ledger. Revalidating this subset
  // against the original tree rejects orphaned additions and incomplete directory removals.
  try { validateWorkspaceChangeReview({ ...review, changes }, input.requestId, projection, () => true); }
  catch { return reject('selection_incomplete'); }

  if (!runtime.registryPath) return reject('project_unavailable');
  const registryPath = path.resolve(runtime.registryPath);
  let projects, registrySha256: string;
  try {
    const bytes = readBoundedIsolationFile(registryPath, 4 * 1024 ** 2);
    projects = parseProjectRegistryDocument(parseStrictJsonRecord(bytes), { deniedRoots: runtime.deniedRoots });
    registrySha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  } catch { return reject('project_unavailable'); }
  const project = projects.find(item => item.id === input.projectId && item.enabled && item.accessMode === 'read_write');
  if (!project) return reject('project_unavailable');
  const protectedRoots = [...runtime.deniedRoots, ...projects.filter(item => item.id !== project.id
    && isSameOrChildProjectPath(item.workspaceRoot, project.workspaceRoot)).map(item => item.workspaceRoot)];
  const targets = changes.map(change => {
    const mount = projection.mounts[change.mountIndex];
    const target = path.join(mount.sourceDirectory, ...change.relativePath.split('/'));
    const projectRelativePath = asPortable(path.relative(project.workspaceRoot, target));
    if (!isSameOrChildProjectPath(mount.sourceDirectory, project.workspaceRoot) || !safeParts(projectRelativePath)
        || !safeParts(asPortable(path.relative(path.parse(target).root, target)))
        || protectedRoots.some(root => isSameOrChildProjectPath(target, root) || isSameOrChildProjectPath(root, target)))
      return reject('project_unavailable');
    return { change, target, projectRelativePath,
      projected: path.join(mount.projectionDirectory, ...change.relativePath.split('/')) };
  });
  if (new Set(targets.map(({ projectRelativePath }) => projectRelativePath.toLowerCase())).size !== targets.length)
    return reject('selection_incomplete');
  return { selected, project, registryPath, registrySha256, targets, projection, workspaceRootsSha256, candidateLease };
}

/** A transaction may already have changed source bytes. Revalidate current write policy
 * and the original selected targets without comparing source bytes to the pre-write tree. */
export function validateWorkspaceRecoveryPolicy(input: WorkspaceChangeSelection, runtime: Runtime, originalPlan: Record<string, unknown>) {
  const { project, registryPath, registrySha256, targets, candidateLease } = readWorkspaceChangeTargets(input, runtime, true);
  const { entries, candidateLease: originalLease, registry } = originalPlan as Partial<ReturnType<typeof buildWorkspaceWritebackInputPlan>>;
  if (originalPlan.projectRoot !== project.workspaceRoot || registry?.file !== registryPath
      || originalLease?.directory !== candidateLease.directory || originalLease?.identity?.device !== candidateLease.identity.device
      || originalLease?.identity?.inode !== candidateLease.identity.inode || !Array.isArray(entries) || entries.length !== targets.length
      || targets.some(({ projectRelativePath, change }, index) => {
        const entry = entries[index];
        return entry?.relativePath !== projectRelativePath || entry.after !== (change.after?.kind ?? null)
          || (entry.before?.kind ?? null) !== (change.before?.kind ?? null)
          || (change.before?.kind === 'file' && (entry.before?.kind !== 'file' || entry.before.sha256 !== change.before.sha256 || entry.before.bytes !== change.before.bytes))
          || (change.after?.kind === 'file' && (entry.candidate?.sha256 !== change.after.sha256 || entry.candidate?.bytes !== change.after.bytes));
      })) return reject('project_unavailable');
  assertUnredirectedPath(project.workspaceRoot);
  return { file: registryPath, sha256: registrySha256 };
}

function inspectWorkspaceChangeSelection(input: WorkspaceChangeSelection, runtime: Runtime) {
  const { selected, project, registryPath, registrySha256, targets, projection, workspaceRootsSha256, candidateLease } = readWorkspaceChangeTargets(input, runtime, false);
  const destructive = beforeDirectoryChildren(projection, targets.filter(({ change }) => change.before?.kind === 'directory'
    && change.after?.kind !== 'directory').map(item => item.projected));
  const absentParents = new Map(targets.filter(({ change }) => change.after?.kind === 'directory' && change.before?.kind !== 'directory')
    .map(({ target, change }) => [target.toLowerCase(), change.before]));
  const mounts = projection.mounts.map(mount => mount.sourceDirectory);
  const verifyRoots = () => {
    assertUnredirectedPath(project.workspaceRoot);
    if (workspaceMountIdentityDigest(mounts) !== workspaceRootsSha256) reject('source_conflict');
  };
  let beforeBytes = 0;
  const identity = (stat: fs.BigIntStats) => [stat.dev.toString(), stat.ino.toString()] as const;
  const parentIdentities = new Map<string, readonly [string, string]>();
  let inspected;
  try {
    verifyRoots();
    inspected = targets.map(({ change, target, projected, projectRelativePath }, i) => {
      // A selected directory addition can be below another selected file-to-directory conversion.
      // Inspect only the real ancestor; its descendants are currently absent by construction.
      let virtual = false;
      for (let parent = path.dirname(target); !sameLocation(parent, project.workspaceRoot); parent = path.dirname(parent)) {
        if (parent === path.dirname(parent)) return reject('source_conflict');
        if (absentParents.has(parent.toLowerCase())) { virtual = true; break; }
      }
      const { before, after } = change;
      if (virtual && before !== null) return reject('source_conflict');
      const stat = virtual ? undefined : fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (!virtual) {
        assertUnredirectedPath(target, before === null);
        if (stat && path.basename(fs.realpathSync.native(target)) !== path.basename(target)) return reject('source_conflict');
        for (let parent = path.dirname(target); !parentIdentities.has(parent); parent = path.dirname(parent)) {
          const current = fs.lstatSync(parent, { bigint: true });
          if (!current.isDirectory() || path.basename(fs.realpathSync.native(parent)) !== path.basename(parent)) return reject('source_conflict');
          parentIdentities.set(parent, identity(current));
          if (sameLocation(parent, project.workspaceRoot)) break;
        }
      }
      if (before?.kind === 'file') {
        beforeBytes += before.bytes;
        if (beforeBytes > maxSourceBytes) return reject('source_limit');
        if (!stat || stat.size !== BigInt(before.bytes) || sourceFileHash(target, stat) !== before.sha256) return reject('source_conflict');
      } else if (before?.kind === 'directory') {
        if (!stat?.isDirectory()) return reject('source_conflict');
        const children = destructive.get(projected);
        if (children) verifyDirectoryChildren(target, children);
        const current = fs.lstatSync(target, { bigint: true });
        if (!current.isDirectory() || current.ino !== stat.ino || current.dev !== stat.dev || current.mtimeNs !== stat.mtimeNs) return reject('source_conflict');
      } else if (stat) return reject('source_conflict');
      return { index: selected[i], relativePath: projectRelativePath, before, after, sourceIdentity: stat ? identity(stat) : null };
    });
    verifyRoots();
    for (const [parent, [device, inode]] of parentIdentities) {
      const current = fs.lstatSync(parent, { bigint: true });
      if (!current.isDirectory() || current.dev.toString() !== device || current.ino.toString() !== inode) return reject('source_conflict');
    }
  } catch (error) { if (error instanceof WorkspaceChangePreviewError) throw error; return reject('source_conflict'); }
  const scope = { sessionId: input.sessionId, turnId: input.turnId, requestId: input.requestId, reviewSha256: input.reviewSha256 };
  const previewSha256 = changeReviewDigest(JSON.stringify(['cti-workspace-change-preview/v1', scope, project, workspaceRootsSha256, inspected, [...parentIdentities]]));
  return { preview: { ...scope, projectId: project.id, previewSha256,
    changes: inspected.map(({ sourceIdentity: _identity, ...item }) => item) }, projectRoot: project.workspaceRoot, parentIdentities, inspected, candidateLease,
    registry: { file: registryPath, sha256: registrySha256 } };
}

/** Read-only proposal; neither a role decision nor a capability to mutate a real workspace. */
export function previewWorkspaceChangeSelection(input: WorkspaceChangeSelection, runtime: Runtime) {
  return inspectWorkspaceChangeSelection(input, runtime).preview;
}

/** Builds native input expectations afresh from trusted ledgers. Keep these roots and identities private.
 * The trusted writeback owner must separately authorize and consume the approval. */
export function buildWorkspaceWritebackInputPlan(input: WorkspaceChangeSelection, expectedPreviewSha256: string, runtime: Runtime) {
  if (!Array.isArray(input.selected) || input.selected.length > 12 || !/^[a-f0-9]{64}$/u.test(expectedPreviewSha256))
    return reject('invalid_selection');
  const { projectRoot, preview, parentIdentities, inspected, candidateLease, registry } = inspectWorkspaceChangeSelection(input, runtime);
  if (preview.previewSha256 !== expectedPreviewSha256) return reject('source_conflict');
  const identity = ([device, inode]: readonly [string, string]) => ({ device, inode });
  const entries = inspected.map(({ relativePath, before, after, sourceIdentity }) => {
    if ((before === null) !== (sourceIdentity === null)) return reject('source_conflict');
    return { relativePath, before: before && sourceIdentity ? { ...before, identity: identity(sourceIdentity) } : null,
      after: after?.kind ?? null, candidate: after?.kind === 'file' ? { bytes: after.bytes, sha256: after.sha256 } : null };
  });
  return { projectRoot,
    directories: Object.fromEntries([...parentIdentities].map(([parent, id]) => [asPortable(path.relative(projectRoot, parent)), identity(id)])),
    entries, candidateLease, registry };
}
