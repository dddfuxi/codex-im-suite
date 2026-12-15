import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { WORKSPACE_WRITEBACK_RETENTION_PREFIX } from '@codex-im-suite/contracts/windows-isolation';
import type { WorkspaceChangeApprovalStore, WorkspaceRecoveryClaim } from './workspace-change-approval.js';
import { assertUnredirectedPath, matchesIsolationLeaseDirectory, readBoundedIsolationFile } from './isolation-lease.js';
import { runRuntimeProcess } from '../runtime-process.js';
import { parseStrictJsonRecord } from '../strict-json-record.js';
import type { resolveWindowsIsolationHost } from '../windows-isolation-recovery.js';

const transport = 'cti-workspace-writeback-host/v2';
const recoveryTransport = 'cti-workspace-writeback-recovery-host/v1';
const reconciliationTransport = 'cti-workspace-writeback-reconciliation-host/v1';
const reversalTransport = 'cti-workspace-writeback-reversal-host/v1';
const triageTransport = 'cti-workspace-writeback-triage-host/v1';
const manualClosureTransport = 'cti-workspace-writeback-manual-closure-host/v1';
const archiveTransport = 'cti-workspace-writeback-archive-host/v1';
const archiveReceiptName = 'retention-archived.json';
const manualRestorationName = 'manual-restored.json';
const manualRestorationSchema = 'cti-workspace-writeback-manual-restoration/v1';
const terminalStates = ['committed', 'rolled_back', 'recovery_required'] as const;
type Terminal = typeof terminalStates[number];
type ClaimResult = ReturnType<WorkspaceChangeApprovalStore['claimForWriteback']>;
type RecoveryProgress = { confirmed: number; total: number; terminal: 'missing' | 'failed'; reconciliationCandidate?: true };
export type WritebackApplyOutcome = { status: Exclude<Terminal, 'recovery_required'>; completed?: number }
  | { status: 'recovery_required'; completed?: number; recovery?: RecoveryProgress }
  | { status: 'reverted' | 'reversal_required'; completed: number; recovery?: RecoveryProgress }
  | { status: 'manual_restored'; verified: number; originalCommitted: boolean }
  | Exclude<ClaimResult, { status: 'claimed' }> | { status: 'cancelled' };
type Claim = NonNullable<ReturnType<WorkspaceChangeApprovalStore['readWritebackClaim']>>;
type Host = ReturnType<typeof resolveWindowsIsolationHost>;
const unknown: WritebackApplyOutcome = { status: 'recovery_required' };

export function formatWorkspaceWritebackOutcome(outcome: WritebackApplyOutcome, scope: { turnId: string; requestId: string }): { text: string } {
  const status = `/changes status ${scope.turnId} ${scope.requestId}`;
  const inspect = `/changes inspect ${scope.turnId} ${scope.requestId}`;
  switch (outcome.status) {
    case 'committed': return { text: `已写回 ${outcome.completed} 项选中的工作区变更，事务回执已保存。` };
    case 'rolled_back': return { text: '写回未提交。本次事务已回滚已写的变更，回执已保存。' };
    case 'reverted': return { text: `已撤销原来写回的 ${outcome.completed} 项变更。原提交与撤销回执均已保留。` };
    case 'manual_restored': {
      const history = outcome.originalCommitted ? '原写回仍有提交记录。' : '';
      return { text: `已记录人工恢复结案：核验时 ${outcome.verified} 项选中变更均与写回前一致。${history}原事务和保留文件继续留存。` };
    }
    case 'reversal_required': {
      const progress = outcome.recovery;
      const details = progress ? `已核验撤销步骤回执 ${progress.confirmed}/${progress.total}。` : '';
      const next = progress?.reconciliationCandidate ? `\n/changes reconcile ${scope.turnId} ${scope.requestId}` : `\n${inspect}`;
      return { text: `原写回的 ${outcome.completed} 项有提交记录。${details}撤销结果待核对，现场保留，不会自动继续。${next}` };
    }
    case 'recovery_required': {
      const progress = outcome.recovery;
      if (!progress) return { text: `暂不能确认写回结果。事务不会自动重跑，请用原命令核对状态：\n${status}` };
      const terminal = progress.terminal === 'failed' ? '恢复宿主已报告失败' : '尚未收到恢复终态';
      const summary = `已核验回滚步骤回执 ${progress.confirmed}/${progress.total}。${terminal}，暂不能确认项目已完整恢复。`;
      if (progress.reconciliationCandidate) return { text: `${summary}可以用下列命令核对原件和回执；对账不会修改项目。\n/changes reconcile ${scope.turnId} ${scope.requestId}` };
      return { text: `${summary}没有可用于对账的完整临时回执。请保留现场，可逐项检查当前文件。\n${inspect}` };
    }
    case 'already_claimed': return { text: `这次批准已交给一次写回事务，不能重复执行。请查询：\n${status}` };
    case 'role_required': return { text: '写回要求当前飞书个人身份为明确配置的 Owner。' };
    case 'expired': return { text: '批准已过期，请重新预览并批准。' };
    case 'stale': return { text: '项目、源文件或候选已和批准时不同。请重新预览。' };
    case 'unsupported_selection': return { text: '这批变更超出了写回计划上限，请减少选中的项目。' };
    case 'cancelled': return { text: '写回请求在提交到宿主前已取消。' };
    case 'invalid': return { text: '写回确认码或会话不匹配，请核对批准回复中的命令。' };
    default: return { text: '当前无法取得该事务，或此 Bridge 的写回宿主不可用。' };
  }
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const read = (location: string, limit: number) => parseStrictJsonRecord(readBoundedIsolationFile(location, limit));
const fileIdentity = /^[A-F0-9]{8}:[A-F0-9]{16}$/u;
function hexIdentity(value: unknown): string | undefined {
  if (!record(value) || typeof value.device !== 'string' || typeof value.inode !== 'string'
      || !/^(0|[1-9][0-9]{0,9})$/u.test(value.device) || !/^[1-9][0-9]{0,19}$/u.test(value.inode)) return;
  const device = BigInt(value.device), inode = BigInt(value.inode);
  if (device > 0xffffffffn || inode > 0xffffffffffffffffn) return;
  return `${device.toString(16).padStart(8, '0')}:${inode.toString(16).padStart(16, '0')}`.toUpperCase();
}
const leafMarker = (kind: 'attempt' | 'object' | 'step', index: number) => `${kind}-${String(index).padStart(2, '0')}.json`;

function readPreparedPlan(directory: string, prepared: Record<string, unknown>, claim: Claim) {
  const bytes = readBoundedIsolationFile(path.join(directory, 'intent-plan.json'), 256 * 1024);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== claim.inputPlanSha256) return;
  const plan = parseStrictJsonRecord(bytes);
  if (plan.projectRoot !== prepared.projectRoot || !record(plan.directories) || !record(prepared.directories)
      || !record(plan.candidateLease) || !record(plan.candidateLease.identity)
      || plan.candidateLease.identity.device !== claim.leaseDevice || plan.candidateLease.identity.inode !== claim.leaseInode
      || !Array.isArray(plan.entries) || plan.entries.length !== claim.count
      || !Array.isArray(prepared.entries) || prepared.entries.length !== claim.count) return;
  const parents = new Map<string, string>();
  for (const [relative, expectation] of Object.entries(plan.directories)) {
    const id = hexIdentity(expectation);
    if (!id || !Object.hasOwn(prepared.directories, relative) || prepared.directories[relative] !== id) return;
    parents.set(relative, id);
  }
  if (parents.size !== Object.keys(prepared.directories).length || parents.get('') !== prepared.projectIdentity) return;
  const projectIdentity = plan.directories[''];
  if (prepared.retentionLeaf !== undefined && prepared.retentionLeaf !== null
      && (prepared.retentionLeaf !== WORKSPACE_WRITEBACK_RETENTION_PREFIX + claim.claimId
        || !record(projectIdentity) || projectIdentity.device === claim.leaseDevice)) return;
  // The journal uses native execution order, while recovery admission matches
  // the approved selection in the original plan's order. Preserve both.
  const ordered = [...plan.entries] as Array<Record<string, unknown> & { relativePath: string }>;
  if (ordered.some(entry => !record(entry) || typeof entry.relativePath !== 'string')) return;
  const removedDirectories = ordered.filter(entry => record(entry.before) && entry.before.kind === 'directory').map(entry => entry.relativePath);
  const group = (relative: string) => removedDirectories.some(root => relative === root || relative.startsWith(root + '/')) ? 0 : 1;
  ordered.sort((left, right) => {
    const leftGroup = group(left.relativePath), rightGroup = group(right.relativePath);
    return leftGroup - rightGroup || (leftGroup === 0 ? -1 : 1) * (left.relativePath.split('/').length - right.relativePath.split('/').length)
      || (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);
  });
  for (const [index, entry] of ordered.entries()) {
    const saved: unknown = prepared.entries[index];
    if (!record(saved) || saved.relativePath !== entry.relativePath || saved.after !== entry.after
        || !isDeepStrictEqual(saved.before, entry.before) || !isDeepStrictEqual(saved.candidate, entry.candidate)) return;
  }
  return { parents, ordered, original: plan };
}

/** This only selects an interrupted candidate. The native owner must acquire the
 * transaction lock and perform the full recovery preflight before writing. */
export function readWorkspaceRecoveryIntent(leaseDirectory: string, claim: Claim): Record<string, unknown> {
  return readRecoveryPlan(leaseDirectory, claim, false);
}

/** Only selects an unpublished v2 terminal; Native independently validates and pins it. */
export function readWorkspaceReconciliationIntent(leaseDirectory: string, claim: Claim): Record<string, unknown> {
  const { directory, plan } = readWritebackPlan(leaseDirectory, claim);
  if (fs.lstatSync(path.join(directory, manualRestorationName), { throwIfNoEntry: false })) throw new Error('writeback_recovery_unavailable');
  if (claim.committedSha256) {
    const state = inspectWorkspaceWriteback(leaseDirectory, claim);
    if (state.status !== 'reversal_required' || !state.recovery?.reconciliationCandidate) throw new Error('writeback_recovery_unavailable');
    return plan.original;
  }
  return readRecoveryPlan(leaseDirectory, claim, true);
}

export function readWorkspaceReversalIntent(leaseDirectory: string, claim: Claim) {
  const { directory, plan } = readWritebackPlan(leaseDirectory, claim);
  const committed = path.join(directory, 'committed.json');
  const digest = () => crypto.createHash('sha256').update(readBoundedIsolationFile(committed, 16 * 1024)).digest('hex');
  const committedSha256 = digest();
  if (inspectWorkspaceWriteback(leaseDirectory, claim).status !== 'committed' || digest() !== committedSha256)
    throw new Error('writeback_recovery_unavailable');
  return { original: plan.original, committedSha256 };
}

export function readWorkspaceUnfinishedRecoveryIntent(leaseDirectory: string, claim: Claim): Record<string, unknown> {
  if (!claim.recoveryAuthorizationSha256 || inspectWorkspaceWriteback(leaseDirectory, claim).status
      !== (claim.committedSha256 ? 'reversal_required' : 'recovery_required')) throw new Error('writeback_recovery_unavailable');
  const { directory, plan } = readWritebackPlan(leaseDirectory, claim);
  if (fs.lstatSync(path.join(directory, manualRestorationName), { throwIfNoEntry: false })) throw new Error('writeback_recovery_unavailable');
  return plan.original;
}

function readWritebackPlan(leaseDirectory: string, claim: Claim) {
  if (claim.journalVersion !== 2 || !/^[a-f0-9]{32}$/u.test(claim.claimId)
      || !matchesIsolationLeaseDirectory(leaseDirectory, { leaseDeviceId: claim.leaseDevice, leaseFileId: claim.leaseInode }))
    throw new Error('writeback_recovery_unavailable');
  const directory = path.join(leaseDirectory, `writeback-${claim.claimId}`);
  assertUnredirectedPath(directory);
  const prepared = read(path.join(directory, 'prepared.json'), 512 * 1024);
  if (prepared.schema !== 'cti-workspace-writeback/v2' || prepared.claimId !== claim.claimId || prepared.inputPlanSha256 !== claim.inputPlanSha256)
    throw new Error('writeback_recovery_unavailable');
  const plan = readPreparedPlan(directory, prepared, claim);
  if (!plan) throw new Error('writeback_recovery_unavailable');
  return { directory, plan, retentionLeaf: prepared.retentionLeaf };
}

export function readWorkspaceRetentionArchiveIntent(leaseDirectory: string, claim: Claim) {
  const { directory, plan, retentionLeaf } = readWritebackPlan(leaseDirectory, claim);
  if (!claim.recoveryAuthorizationSha256 || retentionLeaf !== WORKSPACE_WRITEBACK_RETENTION_PREFIX + claim.claimId)
    throw new Error('writeback_archive_unavailable');
  const { status: closureKind } = inspectWorkspaceWriteback(leaseDirectory, claim);
  if (closureKind !== 'rolled_back' && closureKind !== 'reverted' && closureKind !== 'manual_restored')
    throw new Error('writeback_archive_unavailable');
  const closurePath = closureKind === 'manual_restored' ? path.join(directory, manualRestorationName)
    : closureKind === 'reverted' ? path.join(directory, 'reversal', 'rolled_back.json') : path.join(directory, 'rolled_back.json');
  const digest = () => crypto.createHash('sha256').update(readBoundedIsolationFile(closurePath, 16 * 1024)).digest('hex');
  const closureSha256 = digest();
  if (inspectWorkspaceWriteback(leaseDirectory, claim).status !== closureKind || digest() !== closureSha256)
    throw new Error('writeback_archive_unavailable');
  return { directory, original: plan.original, closureKind, closureSha256, retentionLeaf };
}

export async function dispatchWorkspaceRetentionArchive(host: Host, leaseDirectory: string, claim: WorkspaceRecoveryClaim,
  ownerMessageId: string): Promise<{ leaf: string; count: number } | undefined> {
  try {
    const ref = claim.reference;
    const { directory, closureKind, closureSha256, retentionLeaf } = readWorkspaceRetentionArchiveIntent(leaseDirectory, ref);
    const stdinBytes = Buffer.from(JSON.stringify({ protocol: archiveTransport, claimId: ref.claimId, inputPlanSha256: ref.inputPlanSha256,
      approvalSha256: claim.approvalSha256, ownerMessageId, closureKind, closureSha256 }), 'utf8');
    const process = await runRuntimeProcess({ executable: host.dotnetExecutable, cwd: leaseDirectory,
      args: [host.hostDll, '--workspace-writeback-archive'], stdinBytes, timeoutMs: 20_000, maxOutputBytes: 4096 });
    if (process.exitCode !== 0 || process.stderr) return;
    const response = parseStrictJsonRecord(Buffer.from(process.stdout, 'utf8'));
    const result = response.result;
    if (!only(response, ['protocol', 'inputPlanSha256', 'result']) || response.protocol !== archiveTransport || response.inputPlanSha256 !== ref.inputPlanSha256
        || !record(result) || !only(result, ['schema', 'claimId', 'inputPlanSha256', 'approvalSha256', 'closureKind', 'closureSha256',
          'ownerMessageId', 'directoryIdentity', 'entryIndices'])
        || result.schema !== 'cti-workspace-writeback-retention-archive/v1' || result.claimId !== ref.claimId || result.inputPlanSha256 !== ref.inputPlanSha256
        || result.approvalSha256 !== claim.approvalSha256 || result.closureKind !== closureKind || result.closureSha256 !== closureSha256
        || typeof result.ownerMessageId !== 'string' || !/^om_[A-Za-z0-9_-]{1,120}$/u.test(result.ownerMessageId)
        || typeof result.directoryIdentity !== 'string' || !fileIdentity.test(result.directoryIdentity)
        || !Array.isArray(result.entryIndices) || result.entryIndices.length > ref.count
        || result.entryIndices.some((item, i, list) => !Number.isInteger(item) || item < 0 || item >= ref.count || (i > 0 && item <= list[i - 1]))
        || !isDeepStrictEqual(result, read(path.join(directory, archiveReceiptName), 16 * 1024))) return;
    return { leaf: retentionLeaf + '-archived', count: result.entryIndices.length };
  } catch { return undefined; }
}

function readRecoveryPlan(leaseDirectory: string, claim: Claim, journalOnly: boolean): Record<string, unknown> {
  const { directory, plan } = readWritebackPlan(leaseDirectory, claim);
  const exists = (name: string) => !!fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
  if (terminalStates.some(state => exists(`${state}.json`)) || exists('reversal')
      || exists('recovery-started.json') !== journalOnly || exists('rolled_back.json.pending') !== journalOnly)
    throw new Error('writeback_recovery_unavailable');
  return plan.original;
}

type PreparedPlan = NonNullable<ReturnType<typeof readPreparedPlan>>;

/** Recovery writes in reverse order. Report a verified suffix only; a gap with an
 * earlier receipt is a conflict, and a missing receipt is not proof of no write. */
function inspectRecoveryReceipts(directory: string, claim: Claim, plan: PreparedPlan, authorizationSha256: string,
  combinedTerminal?: Record<string, unknown>, inspectPending = false, journal = directory) {
  const startedBytes = readBoundedIsolationFile(path.join(journal, 'recovery-started.json'), 64 * 1024);
  const started = parseStrictJsonRecord(startedBytes);
  const combined = started.schema === 'cti-workspace-writeback-rollback/v2';
  const keys = ['schema', 'claimId', 'inputPlanSha256', 'authorizationSha256', 'actions'];
  if (!only(started, combined ? [...keys, 'completed'] : keys)
      || (!combined && started.schema !== 'cti-workspace-writeback-rollback/v1') || started.claimId !== claim.claimId
      || started.inputPlanSha256 !== claim.inputPlanSha256 || started.authorizationSha256 !== authorizationSha256
      || !Array.isArray(started.actions) || started.actions.length > claim.count * 2) return;
  if (combined && (typeof started.completed !== 'number' || !Number.isInteger(started.completed)
      || started.completed < 0 || started.completed > claim.count
      || (started.completed < claim.count && fs.lstatSync(path.join(directory, leafMarker('step', started.completed)), { throwIfNoEntry: false })))) return;
  if (journal !== directory && (!combined || started.completed !== claim.count
      || started.actions.length !== plan.ordered.reduce((sum, entry) => {
        const before = record(entry.before) ? entry.before : undefined;
        const edit = before?.kind === 'file' && entry.after === 'file';
        return sum + (before ? 1 : 0) + (!edit && entry.after !== null ? 1 : 0);
      }, 0))) return;
  const entries = new Map(plan.ordered.map((entry, index) => [entry.relativePath, { entry, index }] as const));
  const seen = new Set<string>();
  let lastEntry = -1;
  let lastKind: string | undefined;
  for (const [index, action] of started.actions.entries()) {
    if (!record(action) || !only(action, ['index', 'relativePath', 'kind', 'objectIdentity']) || action.index !== index
        || typeof action.relativePath !== 'string' || typeof action.objectIdentity !== 'string' || !fileIdentity.test(action.objectIdentity)
        || typeof action.kind !== 'string') return;
    const target = entries.get(action.relativePath);
    if (!target || target.index < lastEntry || (target.index === lastEntry && lastKind !== 'restore_original')) return;
    const { entry } = target;
    const source = record(entry.before) ? entry.before : undefined;
    const edit = source?.kind === 'file' && entry.after === 'file';
    if (action.kind === 'restore_bytes' || action.kind === 'restore_original') {
      if (!source || action.kind !== (edit ? 'restore_bytes' : 'restore_original') || hexIdentity(source.identity) !== action.objectIdentity) return;
    } else if (action.kind === 'remove_empty_directory' || action.kind === 'retain_added_file') {
      if (edit || entry.after !== (action.kind === 'remove_empty_directory' ? 'directory' : 'file')) return;
      const created = read(path.join(directory, leafMarker('object', target.index)), 16 * 1024);
      if (!only(created, ['claimId', 'inputPlanSha256', 'index', 'relativePath', 'createdIdentity']) || created.claimId !== claim.claimId
          || created.inputPlanSha256 !== claim.inputPlanSha256 || created.index !== target.index || created.relativePath !== action.relativePath
          || created.createdIdentity !== action.objectIdentity) return;
    } else return;
    const key = `${action.relativePath}\n${action.kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    lastEntry = target.index;
    lastKind = action.kind;
  }
  if (combinedTerminal && (!combined
      || fs.lstatSync(path.join(journal, 'rolled_back.json.pending'), { throwIfNoEntry: false })
      || combinedTerminal.recoveryStartedSha256 !== crypto.createHash('sha256').update(startedBytes).digest('hex')
      || !record(combinedTerminal.result) || combinedTerminal.result.completed !== started.completed
      || !isDeepStrictEqual(combinedTerminal.lastAction, started.actions[0] ?? null))) return;
  let confirmed = 0;
  let missing = false;
  const separateFinalStep = path.join(journal, 'recovery-step-00.json');
  if (combined && fs.lstatSync(separateFinalStep, { throwIfNoEntry: false })) return;
  for (let index = started.actions.length - 1; index >= 0; index--) {
    if (combined && index === 0) {
      if (combinedTerminal && !missing) confirmed++;
      continue;
    }
    const file = path.join(journal, `recovery-step-${String(index).padStart(2, '0')}.json`);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) { missing = true; continue; }
    if (missing || !isDeepStrictEqual(read(file, 16 * 1024),
      { claimId: claim.claimId, inputPlanSha256: claim.inputPlanSha256, ...started.actions[index] })) return;
    confirmed++;
  }
  const total = started.actions.length;
  let reconciliationCandidate: true | undefined;
  if (inspectPending && combined && confirmed === Math.max(0, total - 1)) {
    // Advisory only. The Native Host must still acquire the transaction lock and
    // validate the same file handle, retained objects and actual project state.
    try {
      const pending = read(path.join(journal, 'rolled_back.json.pending'), 16 * 1024);
      if (only(pending, ['schema', 'inputPlanSha256', 'recoveryStartedSha256', 'lastAction', 'result'])
          && pending.schema === 'cti-workspace-writeback-result/v2' && pending.inputPlanSha256 === claim.inputPlanSha256
          && pending.recoveryStartedSha256 === crypto.createHash('sha256').update(startedBytes).digest('hex')
          && isDeepStrictEqual(pending.lastAction, started.actions[0] ?? null)
          && parseTerminal(pending.result, claim, 'rolled_back')?.completed === started.completed
          && record(pending.result) && pending.result.failure === 'writeback_interrupted' && pending.result.nativeError === null)
        reconciliationCandidate = true;
    } catch { /* Missing or malformed pending files do not invalidate earlier step receipts. */ }
  }
  return { combined, progress: { confirmed, total, ...(reconciliationCandidate ? { reconciliationCandidate } : {}) } };
}

function parseTerminal(value: unknown, claim: Claim, expected?: Terminal): { status: Terminal; completed: number } | undefined {
  if (!record(value) || !only(value, ['claimId', 'status', 'completed', 'failure', 'nativeError']) || value.claimId !== claim.claimId
      || !terminalStates.includes(value.status as Terminal) || (expected && value.status !== expected)
      || typeof value.completed !== 'number' || !Number.isInteger(value.completed) || value.completed < 0 || value.completed > claim.count
      || (value.nativeError !== null && (typeof value.nativeError !== 'number' || !Number.isSafeInteger(value.nativeError)))
      || (value.failure !== null && (typeof value.failure !== 'string' || !/^[a-z_]{1,64}$/u.test(value.failure)))) return undefined;
  if (value.status === 'committed' && (value.completed !== claim.count || value.failure !== null || value.nativeError !== null)) return undefined;
  if (value.status !== 'committed' && value.failure === null) return undefined;
  return { status: value.status as Terminal, completed: value.completed };
}

function parseManualRestoration(value: unknown, claim: Claim) {
  if (!claim.recoveryAuthorizationSha256 || !record(value)
      || !only(value, ['schema', 'claimId', 'inputPlanSha256', 'approvalSha256', 'committedSha256', 'ownerMessageId', 'verified', 'verifiedAt'])
      || value.schema !== manualRestorationSchema || value.claimId !== claim.claimId || value.inputPlanSha256 !== claim.inputPlanSha256
      || value.approvalSha256 !== claim.recoveryAuthorizationSha256 || value.committedSha256 !== (claim.committedSha256 ?? null)
      || typeof value.ownerMessageId !== 'string' || !/^om_[A-Za-z0-9_-]{1,120}$/u.test(value.ownerMessageId)
      || value.verified !== claim.count || typeof value.verifiedAt !== 'number' || !Number.isSafeInteger(value.verifiedAt)
      || value.verifiedAt < 1) return undefined;
  return value;
}

function inspectReversal(directory: string, claim: Claim, plan: PreparedPlan | undefined, commitBytes: Buffer, stageMatches: () => boolean): WritebackApplyOutcome {
  const journal = path.join(directory, 'reversal');
  const before = fs.lstatSync(journal, { bigint: true, throwIfNoEntry: false });
  if (!before && !claim.committedSha256) return { status: 'committed', completed: claim.count };
  const unresolved = { status: 'reversal_required' as const, completed: claim.count };
  if (!before?.isDirectory() || !claim.committedSha256 || !claim.recoveryAuthorizationSha256 || !plan
      || crypto.createHash('sha256').update(commitBytes).digest('hex') !== claim.committedSha256) return unresolved;
  try {
    assertUnredirectedPath(journal);
    const names = () => terminalStates.filter(status => fs.lstatSync(path.join(journal, `${status}.json`), { throwIfNoEntry: false }));
    const terminals = names();
    if (terminals.length > 1 || terminals[0] === 'committed') return unresolved;
    const terminal = terminals[0] ? read(path.join(journal, `${terminals[0]}.json`), 16 * 1024) : undefined;
    const success = terminals[0] === 'rolled_back';
    const result = terminal ? parseTerminal(terminal.result, claim, terminals[0]) : undefined;
    if (terminal && (!result || result.completed !== claim.count || terminal.inputPlanSha256 !== claim.inputPlanSha256
        || (success
          ? terminal.schema !== 'cti-workspace-writeback-result/v2'
            || !only(terminal, ['schema', 'inputPlanSha256', 'recoveryStartedSha256', 'lastAction', 'result'])
            || !record(terminal.result) || terminal.result.failure !== 'writeback_interrupted' || terminal.result.nativeError !== null
          : terminal.schema !== 'cti-workspace-writeback-result/v1' || !only(terminal, ['schema', 'inputPlanSha256', 'result'])))) return unresolved;
    const inspected = inspectRecoveryReceipts(directory, claim, plan, claim.recoveryAuthorizationSha256,
      success ? terminal : undefined, !terminal, journal);
    assertUnredirectedPath(journal);
    const after = fs.lstatSync(journal, { bigint: true });
    if (!inspected?.combined || !stageMatches() || before.dev !== after.dev || before.ino !== after.ino || !isDeepStrictEqual(terminals, names())) return unresolved;
    const { progress } = inspected;
    if (success) return progress.confirmed === progress.total ? { status: 'reverted', completed: claim.count } : unresolved;
    return { ...unresolved, recovery: { ...progress, terminal: terminal ? 'failed' : 'missing' } };
  } catch { return unresolved; }
}

/** Reconciles an existing claim read-only. Missing, conflicting and incomplete evidence cannot start a transaction. */
export function inspectWorkspaceWriteback(leaseDirectory: string, claim: Claim): WritebackApplyOutcome {
  try {
    const leaseIdentity = { leaseDeviceId: claim.leaseDevice, leaseFileId: claim.leaseInode };
    if (!/^[a-f0-9]{32}$/u.test(claim.claimId) || !/^[a-f0-9]{64}$/u.test(claim.inputPlanSha256)
        || !matchesIsolationLeaseDirectory(leaseDirectory, leaseIdentity)) return unknown;
    const directory = path.join(leaseDirectory, `writeback-${claim.claimId}`);
    assertUnredirectedPath(directory);
    const before = fs.lstatSync(directory, { bigint: true });
    if (!before.isDirectory()) return unknown;
    const prepared = read(path.join(directory, 'prepared.json'), 512 * 1024);
    if ((prepared.schema !== 'cti-workspace-writeback/v1' && prepared.schema !== 'cti-workspace-writeback/v2')
        || prepared.claimId !== claim.claimId || prepared.inputPlanSha256 !== claim.inputPlanSha256
        || !Array.isArray(prepared.entries) || prepared.entries.length !== claim.count) return unknown;
    const checkpointed = prepared.schema === 'cti-workspace-writeback/v2';
    if (checkpointed !== (claim.journalVersion === 2)) return unknown;
    const plan = checkpointed ? readPreparedPlan(directory, prepared, claim) : undefined;
    if (checkpointed ? !plan : fs.lstatSync(path.join(directory, 'intent-plan.json'), { throwIfNoEntry: false })) return unknown;
    const readTerminals = () => terminalStates.filter(status => fs.lstatSync(path.join(directory, `${status}.json`), { throwIfNoEntry: false }));
    const terminals = readTerminals();
    if (terminals.length > 1) return unknown;
    const terminalBytes = terminals.length ? readBoundedIsolationFile(path.join(directory, `${terminals[0]}.json`), 16 * 1024) : undefined;
    const terminal = terminalBytes ? parseStrictJsonRecord(terminalBytes) : undefined;
    const combinedTerminal = terminal?.schema === 'cti-workspace-writeback-result/v2' ? terminal : undefined;
    const stageMatches = () => {
      assertUnredirectedPath(directory);
      const after = fs.lstatSync(directory, { bigint: true });
      return after.isDirectory() && after.dev === before.dev && after.ino === before.ino && matchesIsolationLeaseDirectory(leaseDirectory, leaseIdentity);
    };
    const manualPath = path.join(directory, manualRestorationName);
    if (fs.lstatSync(manualPath, { throwIfNoEntry: false })) {
      if (!plan || !parseManualRestoration(read(manualPath, 16 * 1024), claim)
          || fs.lstatSync(manualPath + '.pending', { throwIfNoEntry: false })) return unknown;
      const reversalJournal = path.join(directory, 'reversal');
      if (claim.committedSha256) {
        if (terminals[0] !== 'committed' || !terminal || !terminalBytes || terminal.inputPlanSha256 !== claim.inputPlanSha256
            || terminal.schema !== 'cti-workspace-writeback-result/v1' || !only(terminal, ['schema', 'inputPlanSha256', 'result'])
            || !parseTerminal(terminal.result, claim, 'committed')
            || crypto.createHash('sha256').update(terminalBytes).digest('hex') !== claim.committedSha256) return unknown;
        assertUnredirectedPath(reversalJournal, true);
        if (fs.lstatSync(path.join(reversalJournal, 'rolled_back.json'), { throwIfNoEntry: false })) return unknown;
      } else if (terminals[0] === 'committed' || terminals[0] === 'rolled_back'
          || fs.lstatSync(reversalJournal, { throwIfNoEntry: false })) return unknown;
      if (!stageMatches() || !isDeepStrictEqual(readTerminals(), terminals)) return unknown;
      return { status: 'manual_restored', verified: claim.count, originalCommitted: !!claim.committedSha256 };
    }
    const started = fs.lstatSync(path.join(directory, 'recovery-started.json'), { throwIfNoEntry: false });
    if (terminals[0] !== 'committed' && (claim.committedSha256 || fs.lstatSync(path.join(directory, 'reversal'), { throwIfNoEntry: false }))) return unknown;
    const recoveryReceipt = plan && claim.recoveryAuthorizationSha256 && started && !claim.committedSha256
      ? inspectRecoveryReceipts(directory, claim, plan, claim.recoveryAuthorizationSha256, combinedTerminal, !terminal) : undefined;
    const recovery = recoveryReceipt?.progress;
    if (!terminal && recovery && stageMatches() && readTerminals().length === 0)
      return { status: 'recovery_required', recovery: { ...recovery, terminal: 'missing' } };
    if (!terminal || (combinedTerminal
      ? !only(terminal, ['schema', 'inputPlanSha256', 'recoveryStartedSha256', 'lastAction', 'result'])
      : !only(terminal, ['schema', 'inputPlanSha256', 'result']) || terminal.schema !== 'cti-workspace-writeback-result/v1')
        || terminal.inputPlanSha256 !== claim.inputPlanSha256) return unknown;
    const result = parseTerminal(terminal.result, claim, terminals[0]);
    if (!result) return unknown;
    if ((terminal.result as Record<string, unknown>).failure === 'writeback_interrupted' || combinedTerminal) {
      if ((terminal.result as Record<string, unknown>).failure !== 'writeback_interrupted'
          || (terminal.result as Record<string, unknown>).nativeError !== null || result.status !== 'rolled_back'
          || recoveryReceipt?.combined !== !!combinedTerminal || !recovery || recovery.confirmed !== recovery.total) return unknown;
    } else if (started) {
      if (result.status !== 'recovery_required' || !recovery) return unknown;
    }
    for (let index = 0; index < result.completed; index++) {
      const step = read(path.join(directory, leafMarker('step', index)), 16 * 1024);
      const entry: unknown = prepared.entries[index];
      if (!record(entry) || typeof entry.relativePath !== 'string' || !only(step, ['claimId', 'inputPlanSha256', 'index', 'relativePath', 'afterIdentity'])
          || step.claimId !== claim.claimId || step.inputPlanSha256 !== claim.inputPlanSha256 || step.index !== index || step.relativePath !== entry.relativePath
          || (entry.after === null ? step.afterIdentity !== null : (typeof step.afterIdentity !== 'string' || !fileIdentity.test(step.afterIdentity))))
        return unknown;
      if (plan) {
        const { relativePath, before: source, after: kind } = plan.ordered[index];
        const parent = relativePath.slice(0, Math.max(0, relativePath.lastIndexOf('/')));
        const bind = (marker: Record<string, unknown>, field: string) => only(marker, ['claimId', 'inputPlanSha256', 'index', 'relativePath', field])
          && marker.claimId === claim.claimId && marker.inputPlanSha256 === claim.inputPlanSha256 && marker.index === index && marker.relativePath === relativePath;
        const attempt = read(path.join(directory, leafMarker('attempt', index)), 16 * 1024);
        if (!bind(attempt, 'parentIdentity') || !plan.parents.has(parent) || attempt.parentIdentity !== plan.parents.get(parent)) return unknown;
        if (kind !== null) {
          if (record(source) && source.kind === 'file' && kind === 'file') {
            if (step.afterIdentity !== hexIdentity(source.identity)) return unknown;
          } else {
            const created = read(path.join(directory, leafMarker('object', index)), 16 * 1024);
            if (!bind(created, 'createdIdentity') || created.createdIdentity !== step.afterIdentity) return unknown;
            if (kind === 'directory') plan.parents.set(relativePath, created.createdIdentity as string);
          }
        }
      }
    }
    if (!stageMatches() || !isDeepStrictEqual(readTerminals(), terminals)) return unknown;
    if (result.status === 'committed') return inspectReversal(directory, claim, plan, terminalBytes!, stageMatches);
    return result.status === 'recovery_required'
      ? { ...result, status: 'recovery_required', ...(recovery ? { recovery: { ...recovery, terminal: 'failed' as const } } : {}) }
      : { status: result.status, completed: result.completed };
  } catch { return unknown; }
}

export function isWorkspaceWritebackHostAvailable(host: Host): boolean {
  if (process.platform !== 'win32') return false;
  try {
    return [host.dotnetExecutable, host.hostDll].every(file => {
      assertUnredirectedPath(file);
      return fs.lstatSync(file).isFile();
    });
  } catch { return false; }
}

/** Only use with the result from the trusted approval store. The native host independently checks the persisted claim. */
export async function dispatchWorkspaceWriteback(host: Host, leaseDirectory: string, claim: Extract<ClaimResult, { status: 'claimed' }>, signal?: AbortSignal): Promise<WritebackApplyOutcome> {
  const reference: Claim = { ...claim.claim, count: claim.selection.selected.length };
  if (signal?.aborted || reference.journalVersion !== 2 || path.relative(leaseDirectory, claim.plan.candidateLease.directory) !== '') return unknown;
  try {
    const planJson = JSON.stringify(claim.plan);
    if (Buffer.byteLength(planJson, 'utf8') > 256 * 1024) return unknown;
    const stdinBytes = Buffer.from(JSON.stringify({ protocol: transport, claimId: reference.claimId, inputPlanSha256: reference.inputPlanSha256,
      applyBefore: claim.applyBefore, planJson }), 'utf8');
    // Once dispatched, the native owner must settle or leave a recoverable journal.
    // Parent stop must not interrupt the write mid-step. A hard watchdog still bounds the private process.
    const result = await runRuntimeProcess({ executable: host.dotnetExecutable, cwd: leaseDirectory,
      args: [host.hostDll, '--workspace-writeback'], stdinBytes, timeoutMs: 120_000, maxOutputBytes: 16 * 1024 });
    if (result.exitCode === 0 && result.stderr === '') {
      const response = parseStrictJsonRecord(Buffer.from(result.stdout, 'utf8'));
      if (!only(response, ['protocol', 'inputPlanSha256', 'result']) || response.protocol !== transport
          || response.inputPlanSha256 !== reference.inputPlanSha256 || !parseTerminal(response.result, reference)) return unknown;
      const receipt = inspectWorkspaceWriteback(leaseDirectory, reference);
      const responseResult = parseTerminal(response.result, reference)!;
      return receipt.status === responseResult.status && 'completed' in receipt && receipt.completed === responseResult.completed ? receipt : unknown;
    }
  } catch { /* A lost process response is reconciled from the fixed on-disk receipt. */ }
  return inspectWorkspaceWriteback(leaseDirectory, reference);
}

/** No path, old approval code, or plan is supplied by a channel caller. */
export async function dispatchWorkspaceRecovery(host: Host, leaseDirectory: string, claim: WorkspaceRecoveryClaim): Promise<WritebackApplyOutcome> {
  return dispatchRecoveryJournal(host, leaseDirectory, claim, false);
}

export async function dispatchWorkspaceReconciliation(host: Host, leaseDirectory: string, claim: WorkspaceRecoveryClaim): Promise<WritebackApplyOutcome> {
  return dispatchRecoveryJournal(host, leaseDirectory, claim, true);
}

const observations = { before: '与写回前一致', after: '与写回后一致', both: '与前后均一致', different: '与前后均不一致', unknown: '无法核验' } as const;
type Observation = keyof typeof observations;

/** Only this report reads current project metadata and selected default streams.
 * It takes the exact original plan from the private journal, never caller paths. */
export async function dispatchWorkspaceTriage(host: Host, leaseDirectory: string, claim: WorkspaceRecoveryClaim): Promise<{ text: string } | undefined> {
  try {
    const reference = { ...claim.reference, recoveryAuthorizationSha256: claim.approvalSha256 };
    const original = readWorkspaceUnfinishedRecoveryIntent(leaseDirectory, reference);
    const entries = original.entries as Array<{ relativePath: string; before?: { kind?: string }; after?: string }>;
    const stdinBytes = Buffer.from(JSON.stringify({ protocol: triageTransport, claimId: reference.claimId,
      inputPlanSha256: reference.inputPlanSha256, approvalSha256: claim.approvalSha256 }), 'utf8');
    const result = await runRuntimeProcess({ executable: host.dotnetExecutable, cwd: leaseDirectory,
      args: [host.hostDll, '--workspace-writeback-triage'], stdinBytes, timeoutMs: 15_000, maxOutputBytes: 4096 });
    if (result.exitCode !== 0 || result.stderr !== '') return undefined;
    const response = parseStrictJsonRecord(Buffer.from(result.stdout, 'utf8'));
    if (!only(response, ['protocol', 'inputPlanSha256', 'result']) || response.protocol !== triageTransport
        || response.inputPlanSha256 !== reference.inputPlanSha256 || !Array.isArray(response.result)
        || response.result.length !== entries.length || response.result.some(item => typeof item !== 'string' || !Object.hasOwn(observations, item))) return undefined;
    const rows = (response.result as Observation[]).map((item, index) => {
      const entry = entries[index];
      const name = Array.from(entry.relativePath.replace(/[\p{Cc}\p{Cf}]/gu, '\uFFFD'));
      const label = name.length > 45 ? [...name.slice(0, 20), '…', ...name.slice(-24)].join('') : name.join('');
      return `${index + 1}. ${label}：${observations[item]}`;
    });
    return { text: ['工作区现场只读检查（按原批准顺序）', ...rows,
      '文件比对对象身份及默认数据流；目录只比对本项身份。结果是当前观察，不能代替回执或用于继续写入。'].join('\n') };
  } catch { return undefined; }
}

/** This operation writes one new journal marker, never project files. An
 * uncertain process result can only be resolved by inspecting that marker. */
export async function dispatchWorkspaceManualClosure(host: Host, leaseDirectory: string, claim: WorkspaceRecoveryClaim,
  ownerMessageId: string): Promise<WritebackApplyOutcome> {
  const reference: Claim = { ...claim.reference, recoveryAuthorizationSha256: claim.approvalSha256 };
  try {
    readWorkspaceUnfinishedRecoveryIntent(leaseDirectory, reference);
    const stdinBytes = Buffer.from(JSON.stringify({ protocol: manualClosureTransport, claimId: reference.claimId,
      inputPlanSha256: reference.inputPlanSha256, approvalSha256: claim.approvalSha256, ownerMessageId }), 'utf8');
    const process = await runRuntimeProcess({ executable: host.dotnetExecutable, cwd: leaseDirectory,
      args: [host.hostDll, '--workspace-writeback-manual-closure'], stdinBytes, timeoutMs: 20_000, maxOutputBytes: 4096 });
    if (process.exitCode === 0 && process.stderr === '') {
      const response = parseStrictJsonRecord(Buffer.from(process.stdout, 'utf8'));
      if (!only(response, ['protocol', 'inputPlanSha256', 'result']) || response.protocol !== manualClosureTransport
          || response.inputPlanSha256 !== reference.inputPlanSha256 || !parseManualRestoration(response.result, reference)) return unknown;
      const { directory } = readWritebackPlan(leaseDirectory, reference);
      if (!isDeepStrictEqual(response.result, read(path.join(directory, manualRestorationName), 16 * 1024))) return unknown;
    }
  } catch { /* The matching independent marker can survive a lost response. */ }
  const outcome = inspectWorkspaceWriteback(leaseDirectory, reference);
  return outcome.status === 'manual_restored' ? outcome : unknown;
}

async function dispatchRecoveryJournal(host: Host, leaseDirectory: string, claim: WorkspaceRecoveryClaim, journalOnly: boolean): Promise<WritebackApplyOutcome> {
  const reference: Claim = { ...claim.reference, recoveryAuthorizationSha256: claim.approvalSha256 };
  const reversal = !!reference.committedSha256;
  const protocol = journalOnly ? reconciliationTransport : reversal ? reversalTransport : recoveryTransport;
  if (journalOnly) {
    const local = inspectWorkspaceWriteback(leaseDirectory, reference);
    if (local.status !== (reversal ? 'reversal_required' : 'recovery_required') || !('recovery' in local) || !local.recovery?.reconciliationCandidate) return unknown;
  }
  try {
    const stdinBytes = Buffer.from(JSON.stringify({ protocol, claimId: reference.claimId,
      inputPlanSha256: reference.inputPlanSha256, approvalSha256: claim.approvalSha256 }), 'utf8');
    const result = await runRuntimeProcess({ executable: host.dotnetExecutable, cwd: leaseDirectory,
      args: [host.hostDll, journalOnly ? '--workspace-writeback-reconcile' : reversal ? '--workspace-writeback-reversal' : '--workspace-writeback-recovery'],
      stdinBytes, timeoutMs: 120_000, maxOutputBytes: 16 * 1024 });
    if (result.exitCode === 0 && result.stderr === '') {
      const response = parseStrictJsonRecord(Buffer.from(result.stdout, 'utf8'));
      if (!only(response, ['protocol', 'inputPlanSha256', 'result']) || response.protocol !== protocol
          || response.inputPlanSha256 !== reference.inputPlanSha256) return unknown;
      const parsed = parseTerminal(response.result, reference);
      const receipt = inspectWorkspaceWriteback(leaseDirectory, reference);
      const expected = reversal ? (parsed?.status === 'rolled_back' ? 'reverted' : 'reversal_required') : parsed?.status;
      return parsed && receipt.status === expected && 'completed' in receipt && receipt.completed === parsed.completed ? receipt : unknown;
    }
  } catch { /* Reconcile only the original claim; never dispatch again. */ }
  const receipt = inspectWorkspaceWriteback(leaseDirectory, reference);
  if (reversal) return receipt.status === 'reverted' || receipt.status === 'reversal_required' ? receipt : unknown;
  return receipt.status === 'rolled_back' || (receipt.status === 'recovery_required' && receipt.recovery) ? receipt : unknown;
}
