import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_CHANGE_SELECTION_LIMIT, WORKSPACE_REVIEW_CHANGE_LIMIT } from '@codex-im-suite/contracts/control-api';
import type { TurnStorageScope, WorkspaceChangeActor, WorkspaceChangeApprovalHost, WorkspaceChangeSelection } from 'claude-to-im/host';
import { ManagedFileTransaction } from '../managed-file-transaction.js';
import { parseStrictJsonRecord } from '../strict-json-record.js';
import { assertUnredirectedPath, readBoundedIsolationFile } from './isolation-lease.js';
import { resolveTurnDirectory } from './session-scratch.js';
import { WorkspaceChangePreviewError, type buildWorkspaceWritebackInputPlan, type previewWorkspaceChangeSelection } from './workspace-change-preview.js';

const STATE = 'workspace-approval.json';
const SCHEMA = 'cti-workspace-change-approval/v1';
const TTL = 5 * 60_000;
const MAX_PREVIEW_BYTES = 3_000;
const id = (value: unknown, expression: RegExp): value is string => typeof value === 'string' && expression.test(value);
const compactId = /^[A-Za-z0-9._:-]{1,180}$/u;
const hex32 = /^[0-9a-f]{32}$/u;
const hex64 = /^[0-9a-f]{64}$/u;
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const render = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
type Scope = TurnStorageScope & { requestId: string };
type Preview = ReturnType<typeof previewWorkspaceChangeSelection>;
type InputPlan = ReturnType<typeof buildWorkspaceWritebackInputPlan>;
type AuthorizedPlan = InputPlan & { permissions: { file: string; sha256: string } };
type Owner = Omit<WorkspaceChangeActor, 'messageId'>;
interface ApprovalBase { schema: typeof SCHEMA; selection: WorkspaceChangeSelection; owner: Owner; issuedByMessageId: string;
  nonceSha256: string; previewSha256: string; issuedAt: number; expiresAt: number }
interface ApprovalReceipt { approvedByMessageId: string; approvedAt: number; applyBefore: number }
interface ApplyClaim { claimId: string; claimedByMessageId: string; claimedAt: number; inputPlanSha256: string; leaseDevice: string; leaseInode: string; journalVersion?: 2 }
type RecoveryPolicy = { registrySha256: string; permissionsSha256: string };
interface RecoveryPreview { issuedByMessageId: string; nonceSha256: string; issuedAt: number; expiresAt: number; policy: RecoveryPolicy; committedSha256?: string }
type RecoveryAuthorization = RecoveryPreview & ({ status: 'pending' } | { status: 'claimed'; confirmedByMessageId: string; confirmedAt: number });
type ApprovalState = ApprovalBase & ({ status: 'pending' | 'stale' } | (ApprovalReceipt & (
  { status: 'approved' } | { status: 'apply_claimed'; claim: ApplyClaim; recovery?: RecoveryAuthorization })));
type ClaimResult = { status: 'claimed'; claim: ApplyClaim; plan: AuthorizedPlan; selection: WorkspaceChangeSelection; previewSha256: string; applyBefore: number }
  | { status: 'invalid' | 'role_required' | 'expired' | 'stale' | 'already_claimed' | 'unavailable' | 'unsupported_selection' };
type WritebackReference = Pick<ApplyClaim, 'claimId' | 'inputPlanSha256' | 'leaseDevice' | 'leaseInode' | 'journalVersion'>
  & { count: number; recoveryAuthorizationSha256?: string; committedSha256?: string };
export type WorkspaceRecoveryClaim = { reference: WritebackReference; approvalSha256: string };
type RecoveryValidator = (selection: WorkspaceChangeSelection, claim: WritebackReference) => AuthorizedPlan['registry'] & { committedSha256?: string };
export interface WorkspaceChangeApprovalStore extends Pick<WorkspaceChangeApprovalHost, 'prepare' | 'approve'> {
  /** Runtime owner only. Persist the one-shot handoff before exposing any private input plan. */
  claimForWriteback(scope: Scope & { nonce: string }, actor: WorkspaceChangeActor): ClaimResult;
  readWritebackClaim(scope: Scope, actor: WorkspaceChangeActor): WritebackReference | null;
  readRecoveryFollowupClaim(scope: Scope, actor: WorkspaceChangeActor, validate: RecoveryValidator): WorkspaceRecoveryClaim | null;
  prepareRecovery(scope: Scope, actor: WorkspaceChangeActor, validate: RecoveryValidator, reversal?: boolean): { text: string };
  claimRecovery(scope: Scope & { nonce: string }, actor: WorkspaceChangeActor, validate: RecoveryValidator, reversal?: boolean): WorkspaceRecoveryClaim | null;
}

function validScope(scope: Scope): boolean {
  return id(scope.sessionId, compactId) && id(scope.turnId, compactId) && id(scope.requestId, hex32);
}
function validSelection(selection: WorkspaceChangeSelection): boolean {
  return !!selection && validScope(selection) && id(selection.projectId, /^[a-z0-9][a-z0-9._-]{0,63}$/u)
    && id(selection.reviewSha256, hex64) && Array.isArray(selection.selected) && selection.selected.length > 0
    && selection.selected.length <= WORKSPACE_CHANGE_SELECTION_LIMIT && [...selection.selected].every(i => Number.isInteger(i) && i >= 0 && i < WORKSPACE_REVIEW_CHANGE_LIMIT)
    && new Set(selection.selected).size === selection.selected.length;
}
function validOwner(owner: Owner): boolean {
  return owner?.channel === 'feishu' && id(owner.userId, /^ou_[A-Za-z0-9_-]{1,120}$/u) && id(owner.chatId, /^oc_[A-Za-z0-9_-]{1,120}$/u);
}
const validMessageId = (value: unknown) => id(value, /^om_[A-Za-z0-9_-]{1,120}$/u);
const sameOwner = (a: Owner, b: Owner) => a.channel === b.channel && a.chatId === b.chatId && a.userId === b.userId;
const sameScope = (a: Scope, b: Scope) => a.sessionId === b.sessionId && a.turnId === b.turnId && a.requestId === b.requestId;
const hasOnly = (value: object, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function caseInsensitiveFields(value: unknown): Map<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('permission_snapshot_invalid');
  const result = new Map<string, unknown>();
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    if (result.has(normalized)) throw new Error('permission_snapshot_invalid');
    result.set(normalized, item);
  }
  return result;
}

/** For project writes, only an explicit current snapshot entry can grant Owner. */
export function currentOwnerSnapshot(snapshotPath: string, actor: WorkspaceChangeActor): AuthorizedPlan['permissions'] | null {
  if (!validOwner(actor) || !validMessageId(actor.messageId)) return null;
  try {
    const bytes = readBoundedIsolationFile(snapshotPath, 1024 ** 2);
    const snapshot = caseInsensitiveFields(parseStrictJsonRecord(bytes));
    const subjects = snapshot.get('subjects');
    if (snapshot.get('protocol') !== 'cti-permissions/v1' || !Array.isArray(subjects) || subjects.length > 4096) return null;
    let found = false;
    const identities = new Set<string>();
    for (const item of subjects) {
      const fields = caseInsensitiveFields(item);
      const rawChannel = fields.get('channeltype'), rawRole = fields.get('role'), user = fields.get('userid');
      if (typeof rawChannel !== 'string' || typeof rawRole !== 'string' || typeof user !== 'string' || !user.trim() || user.length > 180) return null;
      const channel = rawChannel.trim().toLowerCase(), role = rawRole.trim().toLowerCase();
      if (!['feishu', 'lark', 'telegram', 'tg', 'discord', 'qq', 'weixin', 'wechat'].includes(channel)
          || !['owner', 'operator', 'viewer'].includes(role)) return null;
      const canonical = ({ lark: 'feishu', tg: 'telegram', wechat: 'weixin' } as Record<string, string>)[channel] ?? channel;
      const key = `${canonical}:${user.trim()}`;
      if (identities.has(key)) return null;
      identities.add(key);
      if (canonical === actor.channel && user.trim() === actor.userId) found = role === 'owner';
    }
    return found ? { file: snapshotPath, sha256: crypto.createHash('sha256').update(bytes).digest('hex') } : null;
  } catch { return null; }
}

function readState(raw: string | null, scope: Scope): ApprovalState | null {
  if (raw === null) return null;
  const state = parseStrictJsonRecord(Buffer.from(raw, 'utf8')) as unknown as ApprovalState;
  if (state.schema !== SCHEMA || !validSelection(state.selection) || !sameScope(state.selection, scope) || !validOwner(state.owner)
      || !validMessageId(state.issuedByMessageId) || !id(state.nonceSha256, hex64) || !id(state.previewSha256, hex64)
      || !Number.isSafeInteger(state.issuedAt) || state.issuedAt <= 0 || state.expiresAt !== state.issuedAt + TTL
      || !['pending', 'stale', 'approved', 'apply_claimed'].includes(state.status) || raw !== render(state)) throw new Error('workspace_approval_invalid');
  const keys = ['schema', 'selection', 'owner', 'issuedByMessageId', 'nonceSha256', 'previewSha256', 'issuedAt', 'expiresAt', 'status'];
  if (state.status === 'approved' || state.status === 'apply_claimed') keys.push('approvedByMessageId', 'approvedAt', 'applyBefore');
  if (state.status === 'apply_claimed') {
    keys.push('claim');
    if (Object.hasOwn(state, 'recovery')) keys.push('recovery');
  }
  if (!hasOnly(state, keys) || !hasOnly(state.owner, ['channel', 'chatId', 'userId'])
      || !hasOnly(state.selection, ['sessionId', 'turnId', 'requestId', 'reviewSha256', 'projectId', 'selected'])
      || state.selection.selected.some((index, pos, selected) => pos > 0 && index <= selected[pos - 1])) throw new Error('workspace_approval_invalid');
  if ((state.status === 'approved' || state.status === 'apply_claimed') && (!validMessageId(state.approvedByMessageId) || state.issuedByMessageId === state.approvedByMessageId
      || !Number.isSafeInteger(state.approvedAt) || state.approvedAt < state.issuedAt || state.approvedAt >= state.expiresAt
      || state.applyBefore !== state.approvedAt + TTL)) throw new Error('workspace_approval_invalid');
  if (state.status === 'apply_claimed') {
    const claim = state.claim;
    const fields = ['claimId', 'claimedByMessageId', 'claimedAt', 'inputPlanSha256', 'leaseDevice', 'leaseInode'];
    if (claim?.journalVersion === 2) fields.push('journalVersion');
    if (!claim || !hasOnly(claim, fields)
        || !id(claim.claimId, hex32) || !id(claim.inputPlanSha256, hex64) || !validMessageId(claim.claimedByMessageId)
        || !id(claim.leaseDevice, /^(0|[1-9][0-9]{0,19})$/u) || !id(claim.leaseInode, /^[1-9][0-9]{0,19}$/u)
        || claim.claimedByMessageId === state.issuedByMessageId || claim.claimedByMessageId === state.approvedByMessageId
        || !Number.isSafeInteger(claim.claimedAt) || claim.claimedAt < state.approvedAt || claim.claimedAt >= state.applyBefore)
      throw new Error('workspace_approval_invalid');
    if (Object.hasOwn(state, 'recovery')) {
      const recovery = state.recovery;
      const previousMessages = [state.issuedByMessageId, state.approvedByMessageId, claim.claimedByMessageId];
      if (!recovery || claim.journalVersion !== 2 || !['pending', 'claimed'].includes(recovery.status)
          || !hasOnly(recovery, ['status', 'issuedByMessageId', 'nonceSha256', 'issuedAt', 'expiresAt', 'policy',
            ...(Object.hasOwn(recovery, 'committedSha256') ? ['committedSha256'] : []),
            ...(recovery.status === 'claimed' ? ['confirmedByMessageId', 'confirmedAt'] : [])])
          || (Object.hasOwn(recovery, 'committedSha256') && !id(recovery.committedSha256, hex64))
          || !validMessageId(recovery.issuedByMessageId) || previousMessages.includes(recovery.issuedByMessageId) || !id(recovery.nonceSha256, hex64)
          || !Number.isSafeInteger(recovery.issuedAt) || recovery.issuedAt < claim.claimedAt || recovery.expiresAt !== recovery.issuedAt + TTL
          || !recovery.policy || !hasOnly(recovery.policy, ['registrySha256', 'permissionsSha256'])
          || !id(recovery.policy.registrySha256, hex64) || !id(recovery.policy.permissionsSha256, hex64)
          || (recovery.status === 'claimed' && (!validMessageId(recovery.confirmedByMessageId) || previousMessages.includes(recovery.confirmedByMessageId)
            || recovery.confirmedByMessageId === recovery.issuedByMessageId || !Number.isSafeInteger(recovery.confirmedAt)
            || recovery.confirmedAt < recovery.issuedAt || recovery.confirmedAt >= recovery.expiresAt))) throw new Error('workspace_approval_invalid');
    }
  }
  return state;
}

const roleRequired = { text: '请先在权限面板把当前飞书个人身份明确设为 Owner，再发起或确认。' };
const invalid = { text: '变更或审批记录无效，请核对当前会话和审阅。' };
const refresh = { text: '项目、审阅或源文件与预览不一致，请重新预览。真实项目未写入。' };
const unavailable = { text: '无法核验或保存审批记录，真实项目未写入。' };
const alreadyApproved = { text: '此审阅已有批准记录。本次没有再次批准，也没有写回。' };
const alreadyClaimed = { text: '此审阅的批准已交给一次写回事务。请核对该事务状态。' };
const recoveryUnavailable = { text: '无法核验可恢复的中断事务。请核对当前会话、审阅和项目权限；本次未发起恢复。' };
function referenceOf(state: Extract<ApprovalState, { status: 'apply_claimed' }>): WritebackReference {
  const { claimId, inputPlanSha256, leaseDevice, leaseInode, journalVersion } = state.claim;
  return { claimId, inputPlanSha256, leaseDevice, leaseInode, journalVersion, count: state.selection.selected.length };
}
const isNewMessage = (state: Extract<ApprovalState, { status: 'apply_claimed' }>, actor: WorkspaceChangeActor) =>
  ![state.issuedByMessageId, state.approvedByMessageId, state.claim.claimedByMessageId, state.recovery?.issuedByMessageId].includes(actor.messageId);

export function createWorkspaceChangeApprovalHost(options: { scratchRoot: string; permissionsPath: string;
  preview: (selection: WorkspaceChangeSelection) => Preview;
  buildInputPlan: (selection: WorkspaceChangeSelection, previewSha256: string) => InputPlan; now?: () => number;
  showWritebackCommand?: boolean }): WorkspaceChangeApprovalStore {
  const now = () => options.now?.() ?? Date.now();
  const authorized = (actor: WorkspaceChangeActor) => currentOwnerSnapshot(options.permissionsPath, actor);
  const transaction = (scope: Scope, create: boolean) => {
    const review = path.join(resolveTurnDirectory(options.scratchRoot, scope), 'isolation', scope.requestId);
    assertUnredirectedPath(review);
    const root = path.join(review, 'approval');
    assertUnredirectedPath(root, create);
    if (create) fs.mkdirSync(root, { recursive: true });
    assertUnredirectedPath(root);
    const state = fs.lstatSync(path.join(root, STATE), { throwIfNoEntry: false });
    if (state && (!state.isFile() || state.nlink !== 1 || state.size > 32 * 1024)) throw new Error('workspace_approval_invalid');
    return new ManagedFileTransaction(root, [STATE]);
  };
  return {
    prepare(selection, actor) {
      if (!authorized(actor)) return roleRequired;
      if (!validSelection(selection)) return invalid;
      try {
        const { sessionId, turnId, requestId, reviewSha256, projectId, selected } = selection;
        const exact = { sessionId, turnId, requestId, reviewSha256, projectId, selected: [...selected].sort((a, b) => a - b) };
        const preview = options.preview(exact);
        const nonce = crypto.randomBytes(16).toString('hex');
        const rows = preview.changes.map(change => {
          const operation = !change.before ? '新增' : !change.after ? '删除' : change.before.kind === change.after.kind ? '修改' : '更换类型';
          const name = JSON.stringify(change.relativePath).replace(/[<>&@\[\]`\p{Cf}]/gu, part => `\\u{${part.codePointAt(0)!.toString(16)}}`);
          const type = (entry: typeof change.before) => !entry ? '无' : entry.kind === 'directory' ? '目录' : `文件 ${entry.bytes} 字节 #${entry.sha256.slice(0, 12)}`;
          return `${change.index + 1}. ${operation} ${name}（${type(change.before)} → ${type(change.after)}）`;
        });
        const response = { text: [`项目 ${projectId}：本次申请批准 ${rows.length} 项`, ...rows, `预检 SHA-256：${preview.previewSha256}`,
          '请核对整份清单。以下命令仅记录批准，现阶段不会写回；5 分钟内有效。', `/changes approve ${turnId} ${requestId} ${nonce}`].join('\n') };
        if (Buffer.byteLength(response.text, 'utf8') > MAX_PREVIEW_BYTES) return { text: '这次预览太长，请减少选中的项目。' };
        return transaction(exact, true).run(files => {
          const state = readState(files.get(STATE) ?? null, exact);
          if (!authorized(actor)) return { result: roleRequired };
          const issuedAt = now();
          if (state && (!sameOwner(state.owner, actor) || actor.messageId === state.issuedByMessageId || issuedAt < state.issuedAt)) return { result: invalid };
          if (state?.status === 'apply_claimed') return { result: alreadyClaimed };
          if (state?.status === 'approved' && issuedAt < state.applyBefore) return { result: alreadyApproved };
          if (state?.status === 'approved' && actor.messageId === state.approvedByMessageId) return { result: invalid };
          const next: ApprovalState = { schema: SCHEMA, selection: exact, owner: { channel: actor.channel, userId: actor.userId, chatId: actor.chatId },
            issuedByMessageId: actor.messageId, nonceSha256: hash(nonce), previewSha256: preview.previewSha256, issuedAt, expiresAt: issuedAt + TTL, status: 'pending' };
          return { result: response, writes: new Map([[STATE, render(next)]]) };
        });
      } catch (error) { return error instanceof WorkspaceChangePreviewError ? refresh : unavailable; }
    },
    approve(scope, actor) {
      if (!authorized(actor)) return roleRequired;
      if (!validScope(scope) || !id(scope.nonce, hex32)) return invalid;
      try {
        return transaction(scope, false).run(files => {
          const state = readState(files.get(STATE) ?? null, scope);
          if (!state || !sameOwner(state.owner, actor) || hash(scope.nonce) !== state.nonceSha256 || state.issuedByMessageId === actor.messageId)
            return { result: invalid };
          if (state.status === 'apply_claimed') return { result: alreadyClaimed };
          if (state.status === 'approved') return { result: now() < state.applyBefore ? alreadyApproved : { text: '批准已过期，请重新预览。' } };
          if (state.status === 'stale') return { result: refresh };
          const startedAt = now();
          if (startedAt < state.issuedAt || startedAt >= state.expiresAt) return { result: { text: '批准命令已过期，请重新预览。' } };
          const stale = () => ({ result: refresh, writes: new Map([[STATE, render({ ...state, status: 'stale' })]]) });
          try {
            if (options.preview(state.selection).previewSha256 !== state.previewSha256) return stale();
          } catch (error) { if (error instanceof WorkspaceChangePreviewError) return stale(); throw error; }
          const approvedAt = now();
          if (approvedAt < startedAt || approvedAt >= state.expiresAt) return { result: { text: '批准命令已过期，请重新预览。' } };
          if (!authorized(actor)) return { result: roleRequired };
          const next: ApprovalState = { ...state, status: 'approved', approvedAt, approvedByMessageId: actor.messageId, applyBefore: approvedAt + TTL };
          const how = options.showWritebackCommand
            ? `\n要写回这批选中项，请在五分钟内发出：\n/changes apply ${scope.turnId} ${scope.requestId} ${scope.nonce}` : '';
          return { result: { text: '已记录这批变更的 Owner 批准。真实项目尚未写回。' + how }, writes: new Map([[STATE, render(next)]]) };
        });
      } catch { return unavailable; }
    },
    claimForWriteback(scope, actor) {
      if (!authorized(actor)) return { status: 'role_required' };
      if (!validScope(scope) || !id(scope.nonce, hex32)) return { status: 'invalid' };
      try {
        return transaction(scope, false).run<ClaimResult>(files => {
          const state = readState(files.get(STATE) ?? null, scope);
          if (!state || !sameOwner(state.owner, actor) || hash(scope.nonce) !== state.nonceSha256) return { result: { status: 'invalid' } };
          if (state.status === 'apply_claimed') return { result: { status: 'already_claimed' } };
          if (state.status === 'stale') return { result: { status: 'stale' } };
          if (state.status !== 'approved' || actor.messageId === state.issuedByMessageId || actor.messageId === state.approvedByMessageId)
            return { result: { status: 'invalid' } };
          const startedAt = now();
          if (startedAt < state.approvedAt || startedAt >= state.applyBefore) return { result: { status: 'expired' } };
          let plan: InputPlan;
          try { plan = options.buildInputPlan(state.selection, state.previewSha256); }
          catch (error) {
            if (!(error instanceof WorkspaceChangePreviewError)) throw error;
            const { approvedByMessageId: _by, approvedAt: _at, applyBefore: _before, ...base } = state;
            return { result: { status: 'stale' }, writes: new Map([[STATE, render({ ...base, status: 'stale' })]]) };
          }
          const permissions = authorized(actor);
          if (!permissions) return { result: { status: 'role_required' } };
          const claimedAt = now();
          if (claimedAt < startedAt || claimedAt >= state.applyBefore) return { result: { status: 'expired' } };
          const authorizedPlan: AuthorizedPlan = { ...plan, permissions };
          const planJson = JSON.stringify(authorizedPlan);
          if (Buffer.byteLength(planJson, 'utf8') > 256 * 1024 || Buffer.byteLength(JSON.stringify(planJson), 'utf8') > 511 * 1024)
            return { result: { status: 'unsupported_selection' } };
          const claim: ApplyClaim = { claimId: crypto.randomBytes(16).toString('hex'), claimedByMessageId: actor.messageId, claimedAt,
            inputPlanSha256: hash(planJson), leaseDevice: plan.candidateLease.identity.device, leaseInode: plan.candidateLease.identity.inode, journalVersion: 2 };
          const next: ApprovalState = { ...state, status: 'apply_claimed', claim };
          return { result: { status: 'claimed', claim, plan: authorizedPlan, selection: state.selection, previewSha256: state.previewSha256, applyBefore: state.applyBefore },
            writes: new Map([[STATE, render(next)]]) };
        });
      } catch { return { status: 'unavailable' }; }
    },
    readWritebackClaim(scope, actor) {
      if (!authorized(actor) || !validScope(scope)) return null;
      try {
        return transaction(scope, false).inspect(files => {
          const state = readState(files.get(STATE) ?? null, scope);
          if (state?.status !== 'apply_claimed' || !sameOwner(state.owner, actor) || !authorized(actor)) return null;
          const recovery = state.recovery;
          return { ...referenceOf(state), ...(recovery?.status === 'claimed' ? {
            recoveryAuthorizationSha256: hash(render(state)), ...(recovery.committedSha256 ? { committedSha256: recovery.committedSha256 } : {}),
          } : {}) };
        });
      } catch { return null; }
    },
    readRecoveryFollowupClaim(scope, actor, validate) {
      if (!authorized(actor) || !validScope(scope) || !validMessageId(actor.messageId)) return null;
      try {
        return transaction(scope, false).inspect(files => {
          const state = readState(files.get(STATE) ?? null, scope);
          if (state?.status !== 'apply_claimed' || state.recovery?.status !== 'claimed' || !sameOwner(state.owner, actor)
              || !isNewMessage(state, actor) || state.recovery.confirmedByMessageId === actor.messageId) return null;
          const approvalSha256 = hash(render(state));
          const reference = { ...referenceOf(state), recoveryAuthorizationSha256: approvalSha256,
            ...(state.recovery.committedSha256 ? { committedSha256: state.recovery.committedSha256 } : {}) };
          const registry = validate(state.selection, reference);
          const permissions = authorized(actor);
          return registry.sha256 === state.recovery.policy.registrySha256 && permissions?.sha256 === state.recovery.policy.permissionsSha256
            ? { reference, approvalSha256 } : null;
        });
      } catch { return null; }
    },
    prepareRecovery(scope, actor, validate, reversal = false) {
      if (!authorized(actor)) return roleRequired;
      const unavailable = reversal ? { text: '无法核验可撤销的提交。请核对原会话、审阅和项目权限；本次未发起撤销。' } : recoveryUnavailable;
      if (!validScope(scope)) return unavailable;
      try {
        return transaction(scope, false).run(files => {
          const state = readState(files.get(STATE) ?? null, scope);
          if (state?.status !== 'apply_claimed' || state.claim.journalVersion !== 2 || !sameOwner(state.owner, actor)
              || !isNewMessage(state, actor) || state.recovery?.status === 'claimed') return { result: unavailable };
          const registry = validate(state.selection, referenceOf(state));
          if (reversal ? !id(registry.committedSha256, hex64) : registry.committedSha256 !== undefined) return { result: unavailable };
          const permissions = authorized(actor);
          const issuedAt = now();
          if (!permissions || issuedAt < (state.recovery?.issuedAt ?? state.claim.claimedAt)) return { result: unavailable };
          const nonce = crypto.randomBytes(16).toString('hex');
          const recovery = { status: 'pending' as const, issuedByMessageId: actor.messageId, issuedAt, expiresAt: issuedAt + TTL,
            nonceSha256: hash(nonce), policy: { registrySha256: registry.sha256, permissionsSha256: permissions.sha256 },
            ...(registry.committedSha256 ? { committedSha256: registry.committedSha256 } : {}) };
          const intent = reversal ? '撤销已提交的写回' : '回滚中断写回已造成的变更';
          return { result: { text: `要${intent}，请核对项目 ${state.selection.projectId} 的原审阅和事务 ${state.claim.claimId}。宿主发现冲突时会保留现场。确认命令五分钟内有效：\n/changes ${reversal ? 'revert' : 'recover'} ${scope.turnId} ${scope.requestId} ${nonce}` },
            writes: new Map([[STATE, render({ ...state, recovery })]]) };
        });
      } catch { return unavailable; }
    },
    claimRecovery(scope, actor, validate, reversal = false) {
      if (!authorized(actor) || !validScope(scope) || !id(scope.nonce, hex32)) return null;
      try {
        return transaction(scope, false).run<WorkspaceRecoveryClaim | null>(files => {
          const state = readState(files.get(STATE) ?? null, scope);
          if (state?.status !== 'apply_claimed' || state.recovery?.status !== 'pending' || !sameOwner(state.owner, actor)
              || reversal !== !!state.recovery.committedSha256
              || !isNewMessage(state, actor) || hash(scope.nonce) !== state.recovery.nonceSha256 || state.nonceSha256 === state.recovery.nonceSha256
              || now() < state.recovery.issuedAt || now() >= state.recovery.expiresAt) return { result: null };
          const reference = referenceOf(state);
          const registry = validate(state.selection, reference);
          const permissions = authorized(actor);
          const confirmedAt = now();
          if (!permissions || registry.committedSha256 !== state.recovery.committedSha256
              || registry.sha256 !== state.recovery.policy.registrySha256 || permissions.sha256 !== state.recovery.policy.permissionsSha256
              || confirmedAt < state.recovery.issuedAt || confirmedAt >= state.recovery.expiresAt) return { result: null };
          const next = render({ ...state, recovery: { ...state.recovery, status: 'claimed', confirmedByMessageId: actor.messageId, confirmedAt } });
          return { result: { reference: { ...reference, ...(registry.committedSha256 ? { committedSha256: registry.committedSha256 } : {}) },
            approvalSha256: hash(next) }, writes: new Map([[STATE, next]]) };
        });
      } catch { return null; }
    },
  };
}
