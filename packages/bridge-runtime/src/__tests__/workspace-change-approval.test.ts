import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { WorkspaceChangeActor, WorkspaceChangeSelection } from 'claude-to-im/host';
import { createWorkspaceChangeApprovalHost } from '../artifacts/workspace-change-approval.js';
import { WorkspaceChangePreviewError } from '../artifacts/workspace-change-preview.js';

const actor: WorkspaceChangeActor = { channel: 'feishu', chatId: 'oc_private', userId: 'ou_owner', messageId: 'om_preview' };
const click = { ...actor, messageId: 'om_approve' };
const apply = { ...actor, messageId: 'om_apply' };
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-workspace-approval-'));
  t.after(() => { assert(root.startsWith(os.tmpdir() + path.sep)); fs.rmSync(root, { recursive: true, force: true }); });
  const scope = { sessionId: 'session_1', turnId: 'om_turn', requestId: 'a'.repeat(32) };
  fs.mkdirSync(path.join(root, 'session_1', 'om_turn', 'isolation', scope.requestId), { recursive: true });
  const ledger = path.join(root, 'session_1', 'om_turn', 'isolation', scope.requestId, 'approval', 'workspace-approval.json');
  const permissionsPath = path.join(root, 'permissions.json');
  const permission = (role = 'owner') => ({ ChannelType: 'feishu', UserId: 'ou_owner', Role: role });
  const setSubjects = (...subjects: unknown[]) => fs.writeFileSync(permissionsPath, JSON.stringify({ Protocol: 'cti-permissions/v1', Subjects: subjects }));
  let time = 1_700_000_000_000, sha = 'd'.repeat(64), calls = 0, planReads = 0;
  let onPlan: (() => void) | undefined;
  const makeHost = () => createWorkspaceChangeApprovalHost({ scratchRoot: root, permissionsPath, now: () => time,
    preview: selection => {
      calls++;
      return { ...selection, previewSha256: sha, changes: selection.selected.map(index => ({ index, relativePath: '@人[表情包].txt',
        before: null, after: { kind: 'file', bytes: 1, sha256: 'e'.repeat(64) } })) };
    }, buildInputPlan: (selection, previewSha256) => {
      planReads++;
      onPlan?.();
      if (previewSha256 !== sha) throw new WorkspaceChangePreviewError('source_conflict');
      return { projectRoot: path.join(root, 'private-project-root'), directories: {}, entries: selection.selected.map(index => ({
        relativePath: `file-${index}.txt`, before: null, after: 'file' as const, candidate: { bytes: 1, sha256: 'e'.repeat(64) },
      })), candidateLease: { directory: path.join(root, 'private-review-location'), identity: { device: '0', inode: '1' } },
      registry: { file: path.join(root, 'project-registry.json'), sha256: 'e'.repeat(64) } };
    } });
  const selection: WorkspaceChangeSelection = { ...scope, reviewSha256: 'b'.repeat(64), projectId: 'test-project', selected: [2, 0] };
  return { selection, scope, makeHost, permission, setSubjects, permissionsPath, ledger,
    calls: () => calls, planReads: () => planReads, onPlan: (next?: () => void) => { onPlan = next; },
    advance: (ms: number) => { time += ms; }, changePreview: () => { sha = 'f'.repeat(64); } };
}

const readNonce = (text: string) => {
  const nonce = text.match(/ ([a-f0-9]{32})$/u)?.[1];
  assert.ok(nonce, text);
  return nonce;
};

test('only an explicit, valid current snapshot grants workspace Owner approval', t => {
  const f = fixture(t), host = f.makeHost();
  const deny = () => assert.match(host.prepare(f.selection, actor).text, /设为 Owner/u);
  deny();
  f.setSubjects(f.permission('viewer')); deny();
  f.setSubjects(f.permission(), { ...f.permission('viewer'), ChannelType: 'lark' }); deny();
  f.setSubjects({ ...f.permission(), role: 'viewer' }); deny();
  fs.writeFileSync(f.permissionsPath, '{"Protocol":"cti-permissions/v1","Subjects":[],"Subjects":[{}]}'); deny();
  assert.equal(fs.existsSync(f.ledger), false);
  assert.equal(f.calls(), 0);
  f.setSubjects(f.permission());
  const preview = host.prepare(f.selection, actor).text;
  assert.doesNotMatch(preview, /@人|\[表情包\]/u, 'project paths cannot inject Feishu mention/sticker syntax');
  assert.match(preview, /\\u\{40\}人\\u\{5b\}表情包\\u\{5d\}/u);
  const nonce = readNonce(preview);
  assert.ok(!fs.readFileSync(f.ledger, 'utf8').includes(nonce), 'store only the nonce digest');
});

test('approval survives restart, binds actor, session and exact preview, and is committed once', t => {
  const f = fixture(t), host = f.makeHost();
  f.setSubjects(f.permission(), { ...f.permission(), UserId: 'ou_other' });
  const nonce = readNonce(host.prepare(f.selection, actor).text);
  const pending = fs.readFileSync(f.ledger, 'utf8');
  const restored = f.makeHost();
  const submit = (participant = click) => restored.approve({ ...f.scope, nonce }, participant).text;
  assert.match(submit({ ...click, userId: 'ou_other' }), /无效/u);
  assert.match(submit({ ...click, chatId: 'oc_other' }), /无效/u);
  assert.match(submit(actor), /无效/u);
  assert.doesNotMatch(restored.approve({ ...f.scope, sessionId: 'session_other', nonce }, click).text, /已记录/u);
  f.setSubjects(f.permission('operator')); assert.match(submit(), /设为 Owner/u);
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), pending);
  f.setSubjects(f.permission());
  const contaminated = `${JSON.stringify({ ...JSON.parse(pending), targetPath: 'not-in-the-approved-schema' }, null, 2)}\n`;
  fs.writeFileSync(f.ledger, contaminated);
  assert.match(submit(), /无法核验/u);
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), contaminated);
  fs.writeFileSync(f.ledger, pending);
  assert.match(submit(), /已记录.*尚未写回/u);
  const raw = fs.readFileSync(f.ledger, 'utf8'), receipt = JSON.parse(raw);
  assert.deepEqual(receipt.selection.selected, [0, 2]);
  assert.equal(receipt.status, 'approved');
  assert.equal(receipt.approvedByMessageId, click.messageId);
  assert.match(submit({ ...click, messageId: 'om_replay' }), /已有批准/u);
  assert.match(restored.prepare({ ...f.selection, selected: [1] }, { ...actor, messageId: 'om_change' }).text, /已有批准/u);
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), raw);
});

test('a stale preview and expired nonce cannot become approval', t => {
  const f = fixture(t), host = f.makeHost();
  f.setSubjects(f.permission());
  const nonce = readNonce(host.prepare(f.selection, actor).text);
  f.changePreview();
  assert.match(host.approve({ ...f.scope, nonce }, click).text, /重新预览/u);
  assert.equal(JSON.parse(fs.readFileSync(f.ledger, 'utf8')).status, 'stale');
  const second = readNonce(host.prepare(f.selection, { ...actor, messageId: 'om_new' }).text);
  assert.notEqual(second, nonce);
  f.advance(300_000);
  assert.match(host.approve({ ...f.scope, nonce: second }, click).text, /已过期/u);
  assert.equal(JSON.parse(fs.readFileSync(f.ledger, 'utf8')).status, 'pending');
  const third = readNonce(host.prepare(f.selection, { ...actor, messageId: 'om_latest' }).text);
  assert.notEqual(third, second);
  assert.match(host.approve({ ...f.scope, nonce }, click).text, /无效/u);
  assert.match(host.approve({ ...f.scope, nonce: third }, { ...click, messageId: 'om_new_approve' }).text, /已记录/u);
});

test('one-shot writeback handoff binds current Owner, message and exact plan and survives restart', t => {
  const f = fixture(t), host = f.makeHost();
  f.setSubjects(f.permission(), { ...f.permission(), UserId: 'ou_other' });
  const nonce = readNonce(host.prepare(f.selection, actor).text);
  const scope = { ...f.scope, nonce };
  assert.equal(host.claimForWriteback(scope, apply).status, 'invalid');
  assert.match(host.approve({ ...f.scope, nonce }, click).text, /已记录/u);
  assert.equal(host.claimForWriteback(scope, click).status, 'invalid');
  assert.equal(host.claimForWriteback(scope, { ...apply, userId: 'ou_other' }).status, 'invalid');
  assert.equal(host.claimForWriteback(scope, { ...apply, chatId: 'oc_other' }).status, 'invalid');
  assert.equal(f.planReads(), 0);
  f.onPlan(() => assert.equal(f.makeHost().claimForWriteback(scope, apply).status, 'unavailable', 'another owner cannot claim while the lock is held'));
  const handedOff = host.claimForWriteback(scope, apply);
  assert.equal(handedOff.status, 'claimed');
  assert.deepEqual(handedOff.selection.selected, [0, 2]);
  assert.equal(handedOff.claim.inputPlanSha256, crypto.createHash('sha256').update(JSON.stringify(handedOff.plan)).digest('hex'));
  const raw = fs.readFileSync(f.ledger, 'utf8');
  assert.deepEqual(JSON.parse(raw).claim, handedOff.claim);
  assert.doesNotMatch(raw, /private-project-root|private-review-location/u);
  f.advance(300_000);
  const restored = f.makeHost();
  assert.equal(restored.claimForWriteback(scope, { ...apply, messageId: 'om_again' }).status, 'already_claimed');
  assert.match(restored.prepare(f.selection, { ...actor, messageId: 'om_repeat' }).text, /已交给/u);
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), raw);
  assert.equal(f.planReads(), 1);
  assert.equal(restored.readWritebackClaim(f.scope, apply)?.journalVersion, 2);
  const pending = path.join(path.dirname(f.ledger), '.cti-file-transaction.json');
  const interrupted = JSON.stringify({ schema: 'cti-managed-files/v1', phase: 'prepared',
    changes: [{ name: 'workspace-approval.json', before: null, after: raw }] });
  fs.writeFileSync(pending, interrupted);
  assert.equal(restored.readWritebackClaim(f.scope, apply), null);
  assert.equal(fs.readFileSync(pending, 'utf8'), interrupted);
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), raw);
});

test('writeback rechecks current role and deadline after planning; expired unused approval can be renewed', t => {
  const f = fixture(t), host = f.makeHost();
  f.setSubjects(f.permission());
  const nonce = readNonce(host.prepare(f.selection, actor).text);
  assert.match(host.approve({ ...f.scope, nonce }, click).text, /已记录/u);
  const raw = fs.readFileSync(f.ledger, 'utf8');
  f.onPlan(() => f.setSubjects(f.permission('viewer')));
  assert.equal(host.claimForWriteback({ ...f.scope, nonce }, apply).status, 'role_required');
  f.setSubjects(f.permission());
  f.onPlan(() => f.advance(300_000));
  assert.equal(host.claimForWriteback({ ...f.scope, nonce }, apply).status, 'expired');
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), raw);
  f.onPlan();
  const renewed = readNonce(host.prepare(f.selection, { ...actor, messageId: 'om_renew' }).text);
  assert.notEqual(renewed, nonce);
  assert.match(host.approve({ ...f.scope, nonce: renewed }, { ...click, messageId: 'om_renew_approve' }).text, /已记录/u);
  assert.equal(host.claimForWriteback({ ...f.scope, nonce }, apply).status, 'invalid', 'old apply command cannot consume a renewed approval');
  assert.equal(host.claimForWriteback({ ...f.scope, nonce: renewed }, apply).status, 'claimed');
});

test('changed source invalidates an unclaimed approval even if bytes are restored later', t => {
  const f = fixture(t), host = f.makeHost();
  f.setSubjects(f.permission());
  const nonce = readNonce(host.prepare(f.selection, actor).text);
  assert.match(host.approve({ ...f.scope, nonce }, click).text, /已记录/u);
  f.changePreview();
  assert.equal(host.claimForWriteback({ ...f.scope, nonce }, apply).status, 'stale');
  assert.equal(JSON.parse(fs.readFileSync(f.ledger, 'utf8')).status, 'stale');
  assert.equal(host.claimForWriteback({ ...f.scope, nonce }, apply).status, 'stale');
  const newNonce = readNonce(host.prepare(f.selection, { ...actor, messageId: 'om_new_preview' }).text);
  assert.notEqual(newNonce, nonce);
});

test('recovery requires a fresh confirmation bound to the original owner, claim, session and unchanged current policies', t => {
  const f = fixture(t), host = f.makeHost();
  f.setSubjects(f.permission(), { ...f.permission(), UserId: 'ou_other' });
  const oldNonce = readNonce(host.prepare(f.selection, actor).text);
  host.approve({ ...f.scope, nonce: oldNonce }, click);
  const applyClaim = host.claimForWriteback({ ...f.scope, nonce: oldNonce }, apply);
  assert.equal(applyClaim.status, 'claimed');
  f.advance(301_000);
  const next = (messageId: string) => ({ ...actor, messageId });
  let policy = '8'.repeat(64);
  const validate: Parameters<typeof host.prepareRecovery>[2] = (selection, claim) => {
    assert.equal(claim.claimId, applyClaim.claim.claimId);
    assert.deepEqual(selection.selected, [0, 2]);
    assert.equal(selection.reviewSha256, f.selection.reviewSha256);
    return { file: applyClaim.plan.registry.file, sha256: policy };
  };
  const code = readNonce(host.prepareRecovery(f.scope, next('om_recovery_preview'), validate).text);
  assert.notEqual(code, oldNonce);
  const pending = fs.readFileSync(f.ledger, 'utf8');
  assert.equal(JSON.parse(pending).status, 'apply_claimed');
  assert.equal(JSON.parse(pending).recovery.status, 'pending');
  assert.ok(!pending.includes(code));
  assert.doesNotMatch(pending, /project-registry\.json|permissions\.json/u, 'the approval ledger retains policy digests, not paths');
  const restored = f.makeHost(), confirmation = { ...f.scope, nonce: code };
  const confirm = (messageId = 'om_recovery_confirm') => restored.claimRecovery(confirmation, next(messageId), validate);
  assert.equal(restored.claimRecovery({ ...confirmation, nonce: oldNonce }, next('om_recovery_old'), validate), null);
  assert.equal(restored.claimRecovery({ ...confirmation, sessionId: 'wrong' }, next('om_recovery_wrong_scope'), validate), null);
  assert.equal(restored.claimRecovery(confirmation, { ...next('om_other'), userId: 'ou_other' }, validate), null);
  assert.equal(confirm('om_recovery_preview'), null);
  policy = '9'.repeat(64);
  assert.equal(confirm(), null);
  policy = '8'.repeat(64);
  f.setSubjects(f.permission('viewer'));
  assert.equal(confirm(), null);
  f.setSubjects(f.permission(), { ...f.permission(), UserId: 'ou_other' });
  f.advance(300_000);
  assert.equal(confirm(), null);
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), pending);
  const fresh = readNonce(restored.prepareRecovery(f.scope, next('om_fresh_recovery'), validate).text);
  const claimed = restored.claimRecovery({ ...f.scope, nonce: fresh }, next('om_fresh_confirm'), validate);
  assert.ok(claimed);
  assert.equal(claimed.approvalSha256, crypto.createHash('sha256').update(fs.readFileSync(f.ledger)).digest('hex'));
  assert.equal(f.makeHost().readWritebackClaim(f.scope, actor)?.recoveryAuthorizationSha256, claimed.approvalSha256);
  assert.equal(f.makeHost().claimRecovery({ ...f.scope, nonce: fresh }, next('om_replay_recovery'), validate), null);
  assert.equal(f.makeHost().claimForWriteback({ ...f.scope, nonce: oldNonce }, next('om_replay_apply')).status, 'already_claimed');
});

test('reversal confirmation is single-use, expires and is bound to exact committed receipt bytes', t => {
  const f = fixture(t), host = f.makeHost();
  f.setSubjects(f.permission());
  const oldNonce = readNonce(host.prepare(f.selection, actor).text);
  host.approve({ ...f.scope, nonce: oldNonce }, click);
  const original = host.claimForWriteback({ ...f.scope, nonce: oldNonce }, apply);
  assert.equal(original.status, 'claimed');
  const next = (messageId: string) => ({ ...actor, messageId });
  let committedSha256 = '9'.repeat(64);
  const validate = () => ({ ...original.plan.registry, committedSha256 });
  const prepare = (messageId: string) => readNonce(host.prepareRecovery(f.scope, next(messageId), validate, true).text);
  const expired = prepare('om_first_reversal');
  f.advance(300_000);
  assert.equal(host.claimRecovery({ ...f.scope, nonce: expired }, next('om_expired'), validate, true), null);
  const code = prepare('om_second_reversal');
  assert.notEqual(code, expired);
  const confirm = () => f.makeHost().claimRecovery({ ...f.scope, nonce: code }, next('om_confirm_reversal'), validate, true);
  assert.equal(host.claimRecovery({ ...f.scope, nonce: code }, next('om_wrong_operation'), validate), null);
  committedSha256 = '8'.repeat(64);
  assert.equal(confirm(), null);
  committedSha256 = '9'.repeat(64);
  const claimed = confirm();
  assert.ok(claimed);
  assert.equal(claimed.reference.committedSha256, committedSha256);
  assert.equal(confirm(), null);
  assert.equal(f.makeHost().readWritebackClaim(f.scope, actor)?.committedSha256, committedSha256);
});
