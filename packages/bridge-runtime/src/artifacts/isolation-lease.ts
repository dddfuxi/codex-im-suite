import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TurnWorkspacePlan } from 'claude-to-im/workspace';
import { ManagedFileTransaction } from '../managed-file-transaction.js';
import { getWorkspacePathError } from '../workspace-path-access.js';
import { CTI_HOME } from '../config.js';
import type { WindowsProjectionSnapshot } from '@codex-im-suite/contracts/windows-isolation';
import { validateProjectionSnapshot } from '../windows-isolation-projection.js';
import { parseIsolationOwnerLedger, type IsolationDispatchInterruption, type IsolationReviewCompletion } from '../windows-isolation-owner-ledger.js';
import { changeReviewDigest, renderWorkspaceChangeReview, validateWorkspaceChangeReview, type WorkspaceChangeReview } from '../windows-workspace-change-review.js';
import { resolveTurnDirectory, type TurnScope } from './session-scratch.js';

export class IsolationLeaseError extends Error {
  constructor(readonly code: 'invalid_lease' | 'lease_expired' | 'lease_used' | 'lease_conflict' | 'workspace_unavailable' | 'lease_storage_failed') {
    super(`windows_isolation_${code}`); this.name = 'IsolationLeaseError';
  }
}
export interface RuntimeIsolationLease { readonly requestId: string; readonly sessionId: string; readonly turnId: string }
export interface IsolationDiskCleanupProof {
  runtimePid: number;
  leaseFileId: string;
  leaseDeviceId: string;
  projectionFileId: string;
  terminalOwnerSha256: string;
}
type StartupCleanupIdentity = Omit<IsolationDiskCleanupProof, 'terminalOwnerSha256'>;
interface LeaseRecord {
  schema: 'cti-isolation-lease/v1';
  source: 'runtime_turn_storage';
  requestId: string; sessionId: string; turnId: string;
  createdAt: string; expiresAt: string; expiresAfterTurn: true;
  workspacePlanSha256: string;
  workspaceRootsSha256: string;
  phase: 'issued' | 'claimed' | 'succeeded' | 'failed' | 'cleanup_required';
  failureCode: string | null;
  diskCleanup?: 'pending' | 'removed' | 'retained';
  diskCleanupProof?: IsolationDiskCleanupProof;
  startupCleanupIdentity?: StartupCleanupIdentity;
  interruptionProof?: IsolationDispatchInterruption & { terminalOwnerSha256: string };
  projectionSha256?: string;
  reviewClosingSequence?: number;
  changeReviewSha256?: string;
  changeReviewOwnerSha256?: string;
  commands?: Array<{ sequence: number; commandSha256: string; resultSha256?: string }>;
}
interface LeaseState {
  root: string; leaseDirectory: string; plan: TurnWorkspacePlan; record: LeaseRecord;
  transaction: ManagedFileTransaction; machine: string;
  projectionMachine: string | null; projectionHuman: string | null;
  reviewMachine: string | null; reviewHuman: string | null;
}
const leases = new WeakMap<RuntimeIsolationLease, LeaseState>();
const MACHINE = 'execution.json', HUMAN = 'execution.md';
const PROJECTION = 'projection.json', PROJECTION_HUMAN = 'projection.md';
const REVIEW = 'workspace-review.json', REVIEW_HUMAN = 'workspace-review.md';
const digest = (value: string) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const ledgerFiles = [MACHINE, HUMAN, PROJECTION, PROJECTION_HUMAN, REVIEW, REVIEW_HUMAN];
const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

const uint64 = (id: unknown) => typeof id === 'string' && /^[1-9][0-9]{0,19}$/u.test(id) && BigInt(id) <= 0xffffffffffffffffn;
function validCleanupIdentity(value: StartupCleanupIdentity | undefined): value is StartupCleanupIdentity {
  return !!value && Number.isSafeInteger(value.runtimePid) && value.runtimePid > 0 && value.runtimePid <= 0xffffffff
    && uint64(value.leaseFileId) && typeof value.leaseDeviceId === 'string' && /^(0|[1-9][0-9]{0,19})$/u.test(value.leaseDeviceId)
    && uint64(value.projectionFileId);
}
function validCleanupProof(value: IsolationDiskCleanupProof | undefined): value is IsolationDiskCleanupProof {
  return validCleanupIdentity(value) && Object.keys(value).length === 5 && typeof value.terminalOwnerSha256 === 'string'
    && /^[a-f0-9]{64}$/u.test(value.terminalOwnerSha256);
}

function processDefinitelyGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

export function readBoundedIsolationFile(file: string, maxBytes: number): Buffer {
  assertUnredirectedPath(file);
  const expected = fs.lstatSync(file, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n || expected.size > BigInt(maxBytes)) throw new IsolationLeaseError('invalid_lease');
  const fd = fs.openSync(file, 'r');
  const matches = (stat: typeof expected) => stat.isFile() && stat.nlink === 1n && stat.size === expected.size
    && stat.ino === expected.ino && stat.dev === expected.dev && stat.mtimeNs === expected.mtimeNs;
  try {
    if (!matches(fs.fstatSync(fd, { bigint: true }))) throw new IsolationLeaseError('invalid_lease');
    const bytes = Buffer.alloc(Number(expected.size) + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
      if (!count) break;
      read += count;
    }
    if (BigInt(read) !== expected.size || !matches(fs.fstatSync(fd, { bigint: true }))) throw new IsolationLeaseError('invalid_lease');
    return bytes.subarray(0, read);
  } finally { fs.closeSync(fd); }
}

export function readIsolationOwnerLedger(directory: string): Buffer {
  return readBoundedIsolationFile(path.join(directory, 'profile-owner.json'), 4096);
}

function verifyReviewBlob(directory: string, sha256: string, size: number): boolean {
  const file = path.join(directory, 'review-blobs', sha256 + '.bin');
  assertUnredirectedPath(file);
  const expected = fs.lstatSync(file, { bigint: true });
  const matches = (stat: typeof expected) => stat.isFile() && stat.nlink === 1n && stat.size === BigInt(size)
    && stat.ino === expected.ino && stat.dev === expected.dev && stat.mtimeNs === expected.mtimeNs;
  if (!matches(expected)) return false;
  const handle = fs.openSync(file, 'r'), buffer = Buffer.alloc(64 * 1024), hash = crypto.createHash('sha256');
  try {
    if (!matches(fs.fstatSync(handle, { bigint: true }))) return false;
    let position = 0;
    while (position < size) {
      const length = fs.readSync(handle, buffer, 0, Math.min(buffer.length, size - position), position);
      if (!length) return false;
      position += length; hash.update(buffer.subarray(0, length));
    }
    return matches(fs.fstatSync(handle, { bigint: true })) && hash.digest('hex') === sha256;
  } finally { fs.closeSync(handle); }
}

function readWorkspaceReview(directory: string, requestId: string, snapshot: WindowsProjectionSnapshot, ownerSha256: string): WorkspaceChangeReview {
  const raw = readBoundedIsolationFile(path.join(directory, 'review-owner.json'), 4 * 1024 * 1024);
  if (changeReviewDigest(raw) !== ownerSha256) throw new IsolationLeaseError('invalid_lease');
  return validateWorkspaceChangeReview(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)), requestId, snapshot,
    (sha256, bytes) => verifyReviewBlob(directory, sha256, bytes));
}

export function matchesIsolationLeaseDirectory(directory: string, proof: Pick<IsolationDiskCleanupProof, 'leaseFileId' | 'leaseDeviceId'>): boolean {
  assertUnredirectedPath(directory);
  const stat = fs.lstatSync(directory, { bigint: true });
  return stat.isDirectory() && stat.ino.toString() === proof.leaseFileId && stat.dev.toString() === proof.leaseDeviceId;
}

/** Check before creating directories and again before every trusted-owner use. */
export function assertUnredirectedPath(value: string, allowMissing = false): void {
  try {
    if (!path.isAbsolute(value) || value.includes('\0') || (process.platform === 'win32' && (value.startsWith('\\\\') || value.slice(2).includes(':')))) throw new Error();
    const ancestors: string[] = [];
    for (let current = path.resolve(value); ; current = path.dirname(current)) {
      ancestors.push(current);
      if (path.dirname(current) === current) break;
    }
    // Verify each parent before touching a child path.
    for (const current of ancestors.reverse()) {
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat && !allowMissing) throw new Error();
      if (stat?.isSymbolicLink()) throw new Error();
      if (stat) {
        const actual = fs.realpathSync.native(current);
        const same = process.platform === 'win32' ? actual.toLowerCase() === current.toLowerCase() : actual === current;
        if (!same) throw new Error();
      }
    }
  } catch { throw new IsolationLeaseError('invalid_lease'); }
}

function overlapsMcpCredentialVault(vaultRoot: string, mountRoot: string): boolean {
  const within = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
  };
  return within(vaultRoot, mountRoot) || within(mountRoot, vaultRoot);
}

function checkPlan(plan: TurnWorkspacePlan): string {
  try {
    if (plan.version !== 'cti-turn-workspace/v1' || plan.expiresAfterTurn !== true
        || !Array.isArray(plan.temporaryMounts) || plan.temporaryMounts.length > 16 || !Array.isArray(plan.deniedRoots)
        || !Number.isFinite(Date.parse(plan.createdAt))) throw new Error();
    // The trusted lease is revalidated before Native receives a project request.
    // Do not let the installed Native copy inspect even an encrypted vault.
    if (!path.isAbsolute(CTI_HOME) || (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(CTI_HOME))) throw new Error();
    const vaultRoot = path.join(CTI_HOME, 'secrets', 'mcp-credentials');
    assertUnredirectedPath(vaultRoot, true);
    for (const mount of [plan.primaryWorkspace, ...plan.temporaryMounts]) {
      if (!mount || !path.isAbsolute(mount.path) || mount.expiresAfterTurn !== true
          || !['read_only', 'read_write'].includes(mount.accessMode) || !Array.isArray(mount.evidenceIds)
          || mount.evidenceIds.some(id => typeof id !== 'string' || !id)) throw new Error();
      assertUnredirectedPath(mount.path);
      if (overlapsMcpCredentialVault(vaultRoot, fs.realpathSync.native(mount.path))) throw new Error();
      if (getWorkspacePathError(mount.path, { allowedRoots: [mount.path], deniedRoots: plan.deniedRoots.map(item => item.path) })
          || !fs.statSync(mount.path).isDirectory()) throw new Error();
    }
    return workspaceMountIdentityDigest([plan.primaryWorkspace, ...plan.temporaryMounts].map(mount => mount.path));
  } catch { throw new IsolationLeaseError('workspace_unavailable'); }
}

export function workspaceMountIdentityDigest(mounts: readonly string[]): string {
  return digest(JSON.stringify(mounts.map(mount => {
    assertUnredirectedPath(mount);
    const stat = fs.lstatSync(mount, { bigint: true });
    if (!stat.isDirectory()) throw new IsolationLeaseError('workspace_unavailable');
    return [fs.realpathSync.native(mount), stat.dev.toString(), stat.ino.toString()];
  })));
}

function render(record: LeaseRecord): string {
  return ['# 隔离执行清单', '', '> 由 Runtime Turn Storage 根据 execution.json 确定性生成。', '',
    `- 请求：${record.requestId}`, `- 会话：${JSON.stringify(record.sessionId)}`, `- 回合：${JSON.stringify(record.turnId)}`,
    `- 来源：${record.source}`, `- 创建：${record.createdAt}`, `- 到期：${record.expiresAt}`,
    `- 工作区计划 SHA-256：${record.workspacePlanSha256}`, `- 工作区目录身份 SHA-256：${record.workspaceRootsSha256}`,
    `- 阶段：${record.phase}`, `- 失败码：${record.failureCode ?? '无'}`, '',
    ...(record.diskCleanup ? [`- 磁盘投影回收：${record.diskCleanup}`, ''] : []),
    ...(record.startupCleanupIdentity ? [`- 投影创建身份：${record.startupCleanupIdentity.leaseDeviceId}:${record.startupCleanupIdentity.leaseFileId}/${record.startupCleanupIdentity.projectionFileId}；Runtime PID ${record.startupCleanupIdentity.runtimePid}`, ''] : []),
    ...(record.diskCleanupProof ? [`- 清理凭证：${record.diskCleanupProof.terminalOwnerSha256}；目录身份 ${record.diskCleanupProof.leaseDeviceId}:${record.diskCleanupProof.leaseFileId}/${record.diskCleanupProof.projectionFileId}`, ''] : []),
    ...(record.interruptionProof ? [`- 原生中断凭证：${record.interruptionProof.terminalOwnerSha256}；宿主派发 ${record.interruptionProof.lastDispatchedSequence}，宿主确认收尾 ${record.interruptionProof.lastSettledSequence}；副本已保留。`, ''] : []),
    ...(record.projectionSha256 ? [`- 工作区投影 SHA-256：${record.projectionSha256}`, ''] : []),
    ...(record.changeReviewSha256 ? [`- 工作区变更审阅 SHA-256：${record.changeReviewSha256}（workspace-review.md）`, ''] : []),
    ...(record.commands?.map(command => `- 命令 ${command.sequence}：${command.commandSha256}；回执：${command.resultSha256 ?? '未确认'}`) ?? []),
    '仅拥有本轮私有 lease；不授予真实项目写回或产物提升权限。', ''].join('\n');
}

function persist(state: LeaseState, next: LeaseRecord, initial = false, projection?: WindowsProjectionSnapshot, review?: WorkspaceChangeReview): void {
  try {
    assertUnredirectedPath(state.root);
    const text = `${JSON.stringify(next, null, 2)}\n`;
    const projectionMachine = projection ? `${JSON.stringify(projection, null, 2)}\n` : state.projectionMachine;
    const projectionHuman = projection ? renderProjection(projection) : state.projectionHuman;
    const reviewMachine = review ? `${JSON.stringify(review, null, 2)}\n` : state.reviewMachine;
    const reviewHuman = review ? renderWorkspaceChangeReview(review) : state.reviewHuman;
    const committed = state.transaction.run(snapshot => {
      if (initial ? snapshot.get(MACHINE) !== null || snapshot.get(HUMAN) !== null
        : snapshot.get(MACHINE) !== state.machine || snapshot.get(HUMAN) !== render(state.record)) return { result: false };
      if (snapshot.get(PROJECTION) !== state.projectionMachine || snapshot.get(PROJECTION_HUMAN) !== state.projectionHuman) return { result: false };
      if (snapshot.get(REVIEW) !== state.reviewMachine || snapshot.get(REVIEW_HUMAN) !== state.reviewHuman) return { result: false };
      return { result: true, writes: new Map([[MACHINE, text], [HUMAN, render(next)], [PROJECTION, projectionMachine], [PROJECTION_HUMAN, projectionHuman],
        [REVIEW, reviewMachine], [REVIEW_HUMAN, reviewHuman]]) };
    });
    if (!committed) throw new IsolationLeaseError('lease_conflict');
    state.machine = text; state.record = next;
    state.projectionMachine = projectionMachine; state.projectionHuman = projectionHuman;
    state.reviewMachine = reviewMachine; state.reviewHuman = reviewHuman;
  } catch (error) {
    throw error instanceof IsolationLeaseError ? error : new IsolationLeaseError('lease_storage_failed');
  }
}

function renderProjection(snapshot: WindowsProjectionSnapshot): string {
  return ['# 工作区投影清单', '', '> Runtime 根据原生 owner 回执生成；不授权项目写回。', '',
    `- 投影 SHA-256：${snapshot.sha256}`, `- 复制目录：${snapshot.directories.length}`, `- 复制文件：${snapshot.files.length}`, `- 合计字节：${snapshot.totalBytes}`, '',
    ...snapshot.mounts.map(mount => `- ${JSON.stringify(mount.sourceDirectory)} → ${JSON.stringify(mount.projectionDirectory)}（${mount.readOnly ? '只读' : '读写副本'}）`), '',
    ...snapshot.directories.map(directory => `- 目录 ${JSON.stringify(directory)}`),
    ...snapshot.files.map(file => `- ${JSON.stringify(file.relativePath)} | ${file.bytes} bytes | SHA-256 ${file.sha256}`), ''].join('\n');
}

/** Called only by RuntimeTurnStorage with its existing session/turn scratch root. */
export function createRuntimeIsolationLease(input: {
  scratchDirectory: string; sessionId: string; turnId: string; workspacePlan: TurnWorkspacePlan; ttlMs?: number;
}): RuntimeIsolationLease {
  if (!input.sessionId?.trim() || !input.turnId?.trim() || input.sessionId.length > 1024 || input.turnId.length > 1024) throw new IsolationLeaseError('invalid_lease');
  const ttlMs = input.ttlMs ?? 30 * 60_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 30 * 60_000) throw new IsolationLeaseError('invalid_lease');
  const plan = structuredClone(input.workspacePlan); const workspaceRootsSha256 = checkPlan(plan);
  assertUnredirectedPath(input.scratchDirectory);
  const requestId = crypto.randomUUID().replaceAll('-', '');
  const parent = path.join(input.scratchDirectory, 'isolation');
  assertUnredirectedPath(parent, true); fs.mkdirSync(parent, { recursive: true }); assertUnredirectedPath(parent);
  const root = path.join(parent, requestId); fs.mkdirSync(root); assertUnredirectedPath(root);
  const leaseDirectory = path.join(root, 'lease'); fs.mkdirSync(leaseDirectory);
  const record: LeaseRecord = { schema: 'cti-isolation-lease/v1', source: 'runtime_turn_storage', requestId,
    sessionId: input.sessionId, turnId: input.turnId, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    expiresAfterTurn: true, workspacePlanSha256: digest(JSON.stringify(plan)), workspaceRootsSha256, phase: 'issued', failureCode: null };
  const state: LeaseState = { root, leaseDirectory, plan, record, machine: '', projectionMachine: null, projectionHuman: null,
    reviewMachine: null, reviewHuman: null,
    transaction: new ManagedFileTransaction(root, ledgerFiles) };
  persist(state, record, true);
  const token = Object.freeze({ requestId, sessionId: input.sessionId, turnId: input.turnId }); leases.set(token, state); return token;
}

/** An opaque in-process token, never reconstructed from model JSON or disk. */
export function claimRuntimeIsolationLease(token: RuntimeIsolationLease): Readonly<{ leaseDirectory: string; workspacePlan: TurnWorkspacePlan; expiresAt: string }> {
  const state = leases.get(token);
  if (!state) throw new IsolationLeaseError('invalid_lease');
  if (state.record.phase !== 'issued') throw new IsolationLeaseError('lease_used');
  if (Date.parse(state.record.expiresAt) <= Date.now()) throw new IsolationLeaseError('lease_expired');
  if (checkPlan(state.plan) !== state.record.workspaceRootsSha256) throw new IsolationLeaseError('workspace_unavailable');
  assertUnredirectedPath(state.leaseDirectory);
  if (fs.readdirSync(state.leaseDirectory).length !== 0) throw new IsolationLeaseError('lease_conflict');
  persist(state, { ...state.record, phase: 'claimed' });
  return { leaseDirectory: state.leaseDirectory, workspacePlan: structuredClone(state.plan), expiresAt: state.record.expiresAt };
}

export function revalidateRuntimeIsolationLease(token: RuntimeIsolationLease): void {
  const state = leases.get(token);
  if (!state || state.record.phase !== 'claimed') throw new IsolationLeaseError('invalid_lease');
  if (Date.parse(state.record.expiresAt) <= Date.now()) throw new IsolationLeaseError('lease_expired');
  if (checkPlan(state.plan) !== state.record.workspaceRootsSha256) throw new IsolationLeaseError('workspace_unavailable');
  assertUnredirectedPath(state.leaseDirectory);
  try {
    const matches = state.transaction.run(snapshot => {
      return { result: snapshot.get(MACHINE) === state.machine && snapshot.get(HUMAN) === render(state.record)
        && snapshot.get(PROJECTION) === state.projectionMachine && snapshot.get(PROJECTION_HUMAN) === state.projectionHuman
        && snapshot.get(REVIEW) === state.reviewMachine && snapshot.get(REVIEW_HUMAN) === state.reviewHuman };
    });
    if (!matches) throw new IsolationLeaseError('lease_conflict');
  } catch (error) { throw error instanceof IsolationLeaseError ? error : new IsolationLeaseError('lease_storage_failed'); }
}

/** Bind the original empty projection before native copy/dispatch can begin. */
export function recordRuntimeIsolationStartupIdentity(token: RuntimeIsolationLease, identity: Omit<StartupCleanupIdentity, 'runtimePid'>): void {
  revalidateRuntimeIsolationLease(token);
  const state = leases.get(token)!;
  const bound = { ...identity, runtimePid: process.pid };
  const projection = path.join(state.leaseDirectory, 'projection');
  assertUnredirectedPath(projection);
  const stat = fs.lstatSync(projection, { bigint: true });
  if (!validCleanupIdentity(bound) || Object.keys(bound).length !== 4 || state.record.startupCleanupIdentity || state.record.projectionSha256
      || state.record.commands || !matchesIsolationLeaseDirectory(state.leaseDirectory, bound) || !stat.isDirectory()
      || stat.dev.toString() !== bound.leaseDeviceId || stat.ino.toString() !== bound.projectionFileId)
    throw new IsolationLeaseError('invalid_lease');
  persist(state, { ...state.record, startupCleanupIdentity: bound });
}

/** Persist machine/human evidence before authorizing run; no model-supplied paths. */
export function recordRuntimeIsolationProjection(token: RuntimeIsolationLease, snapshot: WindowsProjectionSnapshot): void {
  revalidateRuntimeIsolationLease(token);
  const state = leases.get(token)!;
  if (state.projectionMachine !== null) throw new IsolationLeaseError('lease_used');
  const value = structuredClone(validateProjectionSnapshot(snapshot));
  if (path.resolve(value.projectionDirectory).toLowerCase() !== path.join(state.leaseDirectory, 'projection').toLowerCase()
      || value.mounts.length !== state.plan.temporaryMounts.length + 1
      || value.mounts.some((mount, index) => {
        const planned = [state.plan.primaryWorkspace, ...state.plan.temporaryMounts][index];
        return path.resolve(mount.sourceDirectory).toLowerCase() !== path.resolve(planned.path).toLowerCase()
          || mount.readOnly !== (planned.accessMode === 'read_only');
      })) throw new IsolationLeaseError('invalid_lease');
  persist(state, { ...state.record, projectionSha256: value.sha256 }, false, value);
}

export function settleRuntimeIsolationLease(token: RuntimeIsolationLease, input: {
  succeeded: boolean; cleanupConfirmed: boolean; failureCode: string | null; diskCleanup?: 'pending' | 'retained';
  diskCleanupProof?: Omit<IsolationDiskCleanupProof, 'runtimePid'>;
  changeReviewOwnerSha256?: string;
}): void {
  const state = leases.get(token);
  const proof = input.diskCleanupProof && { ...input.diskCleanupProof, runtimePid: process.pid };
  if (!state || state.record.phase !== 'claimed' || (input.diskCleanup === 'pending' && (!input.cleanupConfirmed || !validCleanupProof(proof)))
      || (proof && input.diskCleanup !== 'pending')
      || (input.failureCode !== null && !/^[a-z][a-z0-9_]{0,63}$/u.test(input.failureCode))) throw new IsolationLeaseError('invalid_lease');
  let review: WorkspaceChangeReview | undefined;
  if (input.changeReviewOwnerSha256 !== undefined) {
    if (!input.cleanupConfirmed || !input.succeeded || !state.projectionMachine || !proof) throw new IsolationLeaseError('invalid_lease');
    review = readWorkspaceReview(state.leaseDirectory, token.requestId, validateProjectionSnapshot(JSON.parse(state.projectionMachine)), input.changeReviewOwnerSha256);
  }
  persist(state, { ...state.record, phase: !input.cleanupConfirmed ? 'cleanup_required' : input.succeeded ? 'succeeded' : 'failed',
    failureCode: input.failureCode, ...(input.diskCleanup ? { diskCleanup: input.diskCleanup } : {}), ...(proof ? { diskCleanupProof: proof } : {}),
    ...(review ? { changeReviewSha256: changeReviewDigest(`${JSON.stringify(review, null, 2)}\n`), changeReviewOwnerSha256: input.changeReviewOwnerSha256 } : {}) }, false, undefined, review);
}

/** A disk receipt cannot change command/Job outcome or make a turn replayable. */
export function recordRuntimeIsolationDiskCleanup(token: RuntimeIsolationLease, removed: boolean): void {
  const state = leases.get(token);
  if (!state || state.record.diskCleanup !== 'pending') throw new IsolationLeaseError('invalid_lease');
  persist(state, { ...state.record, diskCleanup: removed ? 'removed' : 'retained' });
}

function readBoundReview(files: ReadonlyMap<string, string | null>, record: LeaseRecord, leaseDirectory: string,
  projection: WindowsProjectionSnapshot): WorkspaceChangeReview {
  if (!record.changeReviewSha256 || !record.changeReviewOwnerSha256) throw new IsolationLeaseError('invalid_lease');
  const review = readWorkspaceReview(leaseDirectory, record.requestId, projection, record.changeReviewOwnerSha256);
  const machine = `${JSON.stringify(review, null, 2)}\n`;
  if (changeReviewDigest(machine) !== record.changeReviewSha256 || files.get(REVIEW) !== machine
      || files.get(REVIEW_HUMAN) !== renderWorkspaceChangeReview(review)) throw new IsolationLeaseError('invalid_lease');
  return review;
}

const recoveredReviewFailure = 'runtime_disconnected_after_review';
function isRecoveredReviewPhase(record: { phase?: unknown; failureCode?: unknown; reviewClosingSequence?: unknown }): boolean {
  return record.phase === 'failed' && record.failureCode === recoveredReviewFailure
    && typeof record.reviewClosingSequence === 'number' && Number.isSafeInteger(record.reviewClosingSequence)
    && record.reviewClosingSequence >= 1 && record.reviewClosingSequence <= 256;
}

export function isCommittedIsolationReviewPhase(record: { phase?: unknown; failureCode?: unknown; reviewClosingSequence?: unknown }): boolean {
  return (record.phase === 'succeeded' && record.failureCode === null) || isRecoveredReviewPhase(record);
}

function allCommandsSettled(commands: LeaseRecord['commands'], sequence: number): boolean {
  return Array.isArray(commands) && commands.length === sequence && commands.every((command, index) =>
    !!command && Object.keys(command).length === 3 && command.sequence === index + 1
    && validHash(command.commandSha256) && validHash(command.resultSha256));
}

function matchesReviewCompletion(record: LeaseRecord, completion: IsolationReviewCompletion, runtimePid: number): boolean {
  return completion.runtimePid === runtimePid && completion.sequence === record.reviewClosingSequence
    && validHash(record.workspacePlanSha256) && validHash(record.workspaceRootsSha256)
    && validHash(record.projectionSha256) && allCommandsSettled(record.commands, completion.sequence);
}

function verifyRecoveredRemovalReceipt(leaseDirectory: string, requestId: string, proof: IsolationDiskCleanupProof): void {
  const expected = `cti-isolation-disk-reclaim/v1\n${requestId}\n${proof.leaseFileId}\n${proof.projectionFileId}\n${proof.terminalOwnerSha256}\n`;
  if (!readBoundedIsolationFile(path.join(leaseDirectory, 'projection-reclaim.receipt'), 512)
    .equals(Buffer.from(expected, 'ascii'))) throw new IsolationLeaseError('invalid_lease');
}

function verifyRecoveredReview(leaseDirectory: string, record: LeaseRecord, proof: IsolationDiskCleanupProof,
  nativeBytes: Buffer): void {
  const { reviewCompletion } = parseIsolationOwnerLedger(nativeBytes, record.requestId, 'terminal');
  const identity = record.startupCleanupIdentity;
  if (!reviewCompletion || !matchesReviewCompletion(record, reviewCompletion, proof.runtimePid)
      || !validCleanupIdentity(identity) || Object.keys(identity).length !== 4 || identity.runtimePid !== proof.runtimePid
      || identity.leaseDeviceId !== proof.leaseDeviceId || identity.leaseFileId !== proof.leaseFileId
      || identity.projectionFileId !== proof.projectionFileId
      || reviewCompletion.reviewSha256 !== record.changeReviewOwnerSha256) throw new IsolationLeaseError('invalid_lease');
  if (record.diskCleanup === 'removed') verifyRecoveredRemovalReceipt(leaseDirectory, record.requestId, proof);
}

/** Reads committed evidence; a cancellable inspector verifies a stable snapshot without locking the writer. */
export function readCommittedWorkspaceReview(scratchRoot: string, scope: TurnScope & { requestId: string; reviewSha256: string },
  options?: { readOnly: true }) {
  if (!/^[a-f0-9]{32}$/u.test(scope.requestId) || !/^[a-f0-9]{64}$/u.test(scope.reviewSha256)
      || !scope.sessionId?.trim() || scope.sessionId.length > 1024 || !scope.turnId?.trim() || scope.turnId.length > 1024)
    throw new IsolationLeaseError('invalid_lease');
  const root = path.join(resolveTurnDirectory(scratchRoot, scope), 'isolation', scope.requestId);
  const leaseDirectory = path.join(root, 'lease');
  assertUnredirectedPath(leaseDirectory);
  for (const name of ledgerFiles) {
    const stat = fs.lstatSync(path.join(root, name));
    if (!stat.isFile() || stat.nlink !== 1) throw new IsolationLeaseError('invalid_lease');
  }
  const transaction = new ManagedFileTransaction(root, ledgerFiles);
  const inspect = (files: ReadonlyMap<string, string | null>) => {
    const machine = files.get(MACHINE);
    if (!machine || machine.length > 128 * 1024) throw new IsolationLeaseError('invalid_lease');
    const record = JSON.parse(machine) as LeaseRecord;
    const proof = record.diskCleanupProof;
    if (record.schema !== 'cti-isolation-lease/v1' || record.source !== 'runtime_turn_storage'
        || record.requestId !== scope.requestId || record.sessionId !== scope.sessionId || record.turnId !== scope.turnId
        || record.expiresAfterTurn !== true || !isCommittedIsolationReviewPhase(record)
        || record.diskCleanup !== 'removed' || record.changeReviewSha256 !== scope.reviewSha256
        || !validCleanupProof(proof) || !/^[a-f0-9]{64}$/u.test(record.workspaceRootsSha256)
        || machine !== `${JSON.stringify(record, null, 2)}\n` || files.get(HUMAN) !== render(record)
        || !matchesIsolationLeaseDirectory(leaseDirectory, proof)
        || fs.lstatSync(path.join(leaseDirectory, 'projection'), { throwIfNoEntry: false })) throw new IsolationLeaseError('invalid_lease');
    const nativeBytes = readIsolationOwnerLedger(leaseDirectory);
    if (changeReviewDigest(nativeBytes) !== proof.terminalOwnerSha256) throw new IsolationLeaseError('invalid_lease');
    if (isRecoveredReviewPhase(record)) verifyRecoveredReview(leaseDirectory, record, proof, nativeBytes);
    const projection = validateProjectionSnapshot(JSON.parse(files.get(PROJECTION) ?? 'null'));
    if (projection.sha256 !== record.projectionSha256 || files.get(PROJECTION_HUMAN) !== renderProjection(projection)
        || path.relative(path.join(leaseDirectory, 'projection'), projection.projectionDirectory) !== '')
      throw new IsolationLeaseError('invalid_lease');
    return { projection, review: readBoundReview(files, record, leaseDirectory, projection), workspaceRootsSha256: record.workspaceRootsSha256,
      candidateLease: { directory: leaseDirectory, identity: { device: proof.leaseDeviceId, inode: proof.leaseFileId } } };
  };
  return options?.readOnly ? transaction.inspect(inspect) : transaction.run(files => ({ result: inspect(files) }));
}

function matchesInterruptedCommands(commands: LeaseRecord['commands'], interruption: IsolationDispatchInterruption): boolean {
  return Array.isArray(commands) && commands.length === interruption.lastDispatchedSequence && commands.every((command, index) => {
    if (!command || Object.keys(command).length !== (command.resultSha256 === undefined ? 2 : 3)
        || command.sequence !== index + 1 || !validHash(command.commandSha256)) return false;
    if (command.resultSha256 === undefined) return index === commands.length - 1;
    return command.sequence <= interruption.lastSettledSequence && validHash(command.resultSha256);
  });
}

/** No execution token is reconstructed. A nonterminal receipt only authorizes a bounded reread. */
export function openInterruptedProjectionRecovery(scratchRoot: string, root: string) {
  const requestId = path.basename(root);
  if (!/^[a-f0-9]{32}$/u.test(requestId)) return null;
  assertUnredirectedPath(root);
  const machinePath = path.join(root, MACHINE);
  const machineStat = fs.lstatSync(machinePath, { throwIfNoEntry: false });
  if (!machineStat?.isFile() || machineStat.nlink !== 1 || machineStat.size > 128 * 1024) return null;
  const machine = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readBoundedIsolationFile(machinePath, 128 * 1024));
  const record = JSON.parse(machine) as LeaseRecord;
  if (record.schema !== 'cti-isolation-lease/v1' || record.source !== 'runtime_turn_storage'
      || record.requestId !== requestId || record.expiresAfterTurn !== true || record.interruptionProof !== undefined
      || typeof record.sessionId !== 'string' || typeof record.turnId !== 'string'
      || root !== path.join(resolveTurnDirectory(scratchRoot, record), 'isolation', requestId)
      || machine !== `${JSON.stringify(record, null, 2)}\n`) return null;
  const leaseDirectory = path.join(root, 'lease');
  let interruption: IsolationDispatchInterruption | undefined;
  let recoverableReview: IsolationReviewCompletion | undefined;
  let proof: IsolationDiskCleanupProof;
  const terminal = record.diskCleanupProof;
  if (record.diskCleanup === 'pending' && ['failed', 'succeeded'].includes(record.phase)
      && validCleanupProof(terminal) && processDefinitelyGone(terminal.runtimePid)) proof = terminal;
  else {
    const identity = record.startupCleanupIdentity;
    // No review, prior failure or normal terminal decision can be overridden.
    if (record.phase !== 'claimed' || record.failureCode !== null
        || record.diskCleanup !== undefined || terminal !== undefined || record.changeReviewSha256 !== undefined
        || record.changeReviewOwnerSha256 !== undefined || !validCleanupIdentity(identity) || Object.keys(identity).length !== 4
        || !processDefinitelyGone(identity.runtimePid) || !matchesIsolationLeaseDirectory(leaseDirectory, identity)) return null;
    const bytes = readIsolationOwnerLedger(leaseDirectory);
    const native = parseIsolationOwnerLedger(bytes, requestId);
    if (native.ownerPid === identity.runtimePid) return null;
    if ((native.phase === 'idle' || native.phase === 'running')
        && (!record.commands?.length || !validHash(record.projectionSha256))) return null;
    if (native.phase !== 'terminal' || !processDefinitelyGone(native.ownerPid)) return { kind: 'wait' as const };
    if (native.reviewCompletion) {
      if (!matchesReviewCompletion(record, native.reviewCompletion, identity.runtimePid)) return null;
      recoverableReview = native.reviewCompletion;
    } else if (native.interruption) {
      if (native.interruption.runtimePid !== identity.runtimePid || !validHash(record.projectionSha256)
          || !matchesInterruptedCommands(record.commands, native.interruption)) return null;
      interruption = native.interruption;
    } else if (record.commands !== undefined || native.abandonedRuntimePid !== identity.runtimePid
        || (native.abandonedDuringPreparation && record.projectionSha256 !== undefined)) return null;
    proof = { ...identity, terminalOwnerSha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  const ownerMatches = () => matchesIsolationLeaseDirectory(leaseDirectory, proof)
    && crypto.createHash('sha256').update(readIsolationOwnerLedger(leaseDirectory)).digest('hex') === proof.terminalOwnerSha256;
  const projectionDirectory = path.join(leaseDirectory, 'projection');
  const projectionMatches = (allowNativeReview = false) => {
    assertUnredirectedPath(projectionDirectory);
    const projection = fs.lstatSync(projectionDirectory, { bigint: true });
    return projection.isDirectory() && projection.dev.toString() === proof.leaseDeviceId && projection.ino.toString() === proof.projectionFileId
      && !fs.lstatSync(path.join(leaseDirectory, 'projection-reclaim.receipt'), { throwIfNoEntry: false })
      && (allowNativeReview || !fs.lstatSync(path.join(leaseDirectory, 'review-owner.json'), { throwIfNoEntry: false }));
  };
  if (!ownerMatches()) return null;
  for (const name of ledgerFiles) {
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return null;
  }
  const transaction = new ManagedFileTransaction(root, ledgerFiles);
  const before = transaction.run(files => {
    if (files.get(MACHINE) !== machine || files.get(HUMAN) !== render(record)) return { result: null };
    const raw = files.get(PROJECTION);
    if (raw) {
      const snapshot = validateProjectionSnapshot(JSON.parse(raw));
      if (snapshot.sha256 !== record.projectionSha256 || snapshot.projectionDirectory.toLowerCase() !== path.join(leaseDirectory, 'projection').toLowerCase()
          || files.get(PROJECTION_HUMAN) !== renderProjection(snapshot)) return { result: null };
      if (record.changeReviewSha256 !== undefined) {
        if (isRecoveredReviewPhase(record)) verifyRecoveredReview(leaseDirectory, record, proof, readIsolationOwnerLedger(leaseDirectory));
        readBoundReview(files, record, leaseDirectory, snapshot);
      }
    } else if (raw !== null || record.projectionSha256 || files.get(PROJECTION_HUMAN) !== null) return { result: null };
    if (record.changeReviewSha256 === undefined && (record.changeReviewOwnerSha256 !== undefined || files.get(REVIEW) !== null || files.get(REVIEW_HUMAN) !== null)
        || record.changeReviewSha256 !== undefined && !raw) return { result: null };
    return { result: files };
  });
  if (!before) return null;
  if (recoverableReview) {
    const completion = recoverableReview;
    return { kind: 'review' as const, confirmReview: () => transaction.run(files => {
      if (ledgerFiles.some(name => files.get(name) !== before.get(name)) || !ownerMatches() || !projectionMatches(true)) return { result: false };
      const snapshot = validateProjectionSnapshot(JSON.parse(files.get(PROJECTION) ?? 'null'));
      const review = readWorkspaceReview(leaseDirectory, requestId, snapshot, completion.reviewSha256);
      if (!ownerMatches() || !projectionMatches(true)) return { result: false };
      const text = `${JSON.stringify(review, null, 2)}\n`;
      const next: LeaseRecord = { ...record, phase: 'failed', failureCode: recoveredReviewFailure, diskCleanup: 'pending',
        diskCleanupProof: proof, changeReviewSha256: changeReviewDigest(text), changeReviewOwnerSha256: completion.reviewSha256 };
      return { result: true, writes: new Map([[MACHINE, `${JSON.stringify(next, null, 2)}\n`], [HUMAN, render(next)],
        [REVIEW, text], [REVIEW_HUMAN, renderWorkspaceChangeReview(review)]]) };
    }) };
  }
  if (interruption) {
    const interruptionProof = { ...interruption, terminalOwnerSha256: proof.terminalOwnerSha256 };
    return { kind: 'retain' as const, confirmRetained: () => transaction.run(files => {
      if (ledgerFiles.some(name => files.get(name) !== before.get(name)) || !ownerMatches() || !projectionMatches()) return { result: false };
      const next: LeaseRecord = { ...record, phase: 'failed', failureCode: 'parent_disconnected', diskCleanup: 'retained', interruptionProof };
      return { result: true, writes: new Map([[MACHINE, `${JSON.stringify(next, null, 2)}\n`], [HUMAN, render(next)]]) };
    }) };
  }
  return { kind: 'remove' as const, requestId, leaseDirectory, proof, confirmRemoved: () => {
    if (!ownerMatches() || fs.lstatSync(path.join(leaseDirectory, 'projection'), { throwIfNoEntry: false })) return false;
    return transaction.run(files => {
      if (ledgerFiles.some(name => files.get(name) !== before.get(name))) return { result: false };
      if (isRecoveredReviewPhase(record)) verifyRecoveredRemovalReceipt(leaseDirectory, requestId, proof);
      const next: LeaseRecord = record.phase === 'claimed'
        ? { ...record, phase: 'failed', failureCode: 'parent_disconnected', diskCleanup: 'removed', diskCleanupProof: proof }
        : { ...record, diskCleanup: 'removed' };
      return { result: true, writes: new Map([[MACHINE, `${JSON.stringify(next, null, 2)}\n`], [HUMAN, render(next)]]) };
    });
  } };
}

/** A durable dispatch barrier and receipt hash; command text/output stay out of this ledger. */
export function recordRuntimeIsolationCommand(token: RuntimeIsolationLease, input: {
  sequence: number; commandSha256?: string; resultSha256?: string;
}): void {
  revalidateRuntimeIsolationLease(token);
  const state = leases.get(token)!;
  const commands = structuredClone(state.record.commands ?? []);
  if (!state.record.projectionSha256 || state.record.reviewClosingSequence !== undefined
      || !Number.isSafeInteger(input.sequence) || input.sequence < 1 || input.sequence > 256)
    throw new IsolationLeaseError('invalid_lease');
  if (input.commandSha256 !== undefined) {
    if (!validHash(input.commandSha256) || input.resultSha256 !== undefined || input.sequence !== commands.length + 1
        || commands.at(-1) && !commands.at(-1)!.resultSha256) throw new IsolationLeaseError('invalid_lease');
    commands.push({ sequence: input.sequence, commandSha256: input.commandSha256 });
  } else {
    const command = commands.at(-1);
    if (!command || command.sequence !== input.sequence || command.resultSha256 || !validHash(input.resultSha256))
      throw new IsolationLeaseError('invalid_lease');
    command.resultSha256 = input.resultSha256;
  }
  persist(state, { ...state.record, commands });
}

/** Seal the exact acknowledged command prefix before authorizing the native review. */
export function recordRuntimeIsolationReviewIntent(token: RuntimeIsolationLease, sequence: number): void {
  revalidateRuntimeIsolationLease(token);
  const state = leases.get(token)!;
  if (!state.record.startupCleanupIdentity || !state.record.projectionSha256 || state.record.reviewClosingSequence !== undefined
      || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > 256 || !allCommandsSettled(state.record.commands, sequence))
    throw new IsolationLeaseError('invalid_lease');
  persist(state, { ...state.record, reviewClosingSequence: sequence });
}
