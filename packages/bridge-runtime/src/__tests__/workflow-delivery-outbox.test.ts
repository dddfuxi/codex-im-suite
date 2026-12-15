import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { PreparedReplyDelivery } from 'claude-to-im/host';
import { hashWorkflowResult, openWorkflowDeliveryOutbox } from '../workflow-delivery-outbox.js';

let root = '';
const previousHome = process.env.CTI_HOME;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-delivery-outbox-'));
  process.env.CTI_HOME = path.join(root, 'home'); fs.mkdirSync(process.env.CTI_HOME);
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.CTI_HOME; else process.env.CTI_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});
const plan = (): PreparedReplyDelivery => ({ text: '中文结果', parseMode: 'Markdown', images: [], files: [] });
function open(extra: Partial<Parameters<typeof openWorkflowDeliveryOutbox>[0]> = {}) {
  return openWorkflowDeliveryOutbox({
    runId: 'run', sessionId: 'session', channelType: 'feishu', chatId: 'chat',
    resultHash: hashWorkflowResult('generated result'), result: 'generated result',
    access: { allowedRoots: [root] }, onState: () => {}, ...extra,
  });
}
const recordPath = () => path.join(process.env.CTI_HOME!, 'runtime', 'workflow-delivery', `${hashWorkflowResult('run')}.json`);

test('explicit final attachments cannot bypass workflow path or protected file checks', async () => {
  const workspace = path.join(root, 'project'); const managed = path.join(root, 'current');
  fs.mkdirSync(workspace); fs.mkdirSync(managed);
  const credential = path.join(workspace, '.ENV'); const manifest = path.join(managed, '产物清单.json');
  const otherTurn = path.join(root, 'previous.txt'); const hardlink = path.join(workspace, 'linked.txt');
  for (const file of [credential, manifest, otherTurn]) fs.writeFileSync(file, 'fixture');
  fs.linkSync(otherTurn, hardlink);
  const delivery = open({ access: { allowedRoots: [workspace] }, managedAccess: { allowedRoots: [managed] } });
  for (const file of [credential, manifest, otherTurn, hardlink]) {
    await assert.rejects(delivery.journal.prepare({ ...plan(), files: [file] }), /state_invalid/u);
    assert.equal(delivery.plan, undefined);
  }
});

test('confirmed document receipts reconstruct a missing final plan without repeating any cloud operation', async () => {
  const file = path.join(root, 'real-artifact.txt'); fs.writeFileSync(file, 'original attachment');
  const original = open({ requiresPreparedPlan: true });
  await original.journal.prepareDocumentRecovery!({ ...plan(), files: [file], text: '# secret model draft',
    feishuCardJson: 'expired callback', mentions: [],
  });
  let creates = 0;
  await original.journal.guardEffect!('document:create', async () => {
    creates++; return { title: '真实文档', url: 'https://example.feishu.cn/docx/created' };
  });
  const restored = open({ result: undefined });
  assert.equal(restored.plan, undefined);
  assert.equal(await restored.recoverDocumentPlan(), true);
  assert.equal(creates, 1);
  assert.match(restored.plan!.text, /docx\/created/u);
  assert.match(restored.plan!.text, /索引状态尚未重新核验/u);
  assert.doesNotMatch(restored.plan!.text, /secret model draft/u);
  assert.equal(restored.plan!.feishuCardJson, undefined); assert.equal(restored.plan!.mentions, undefined);
  assert.deepEqual(restored.plan!.files, [file]);
  assert.equal(await open({ result: undefined }).recoverDocumentPlan(), true);
});

test('document recovery preserves original attachment bytes and refuses unknown cloud effects', async () => {
  const file = path.join(root, 'before.txt'); fs.writeFileSync(file, 'original');
  const first = open({ requiresPreparedPlan: true });
  await first.journal.prepareDocumentRecovery!({ ...plan(), files: [file] });
  await first.journal.guardEffect!('document:create', async () => ({ title: '结果', url: 'https://example.feishu.cn/docx/created' }));
  fs.writeFileSync(file, 'changed');
  await assert.rejects(open({ result: undefined }).recoverDocumentPlan(), /state_invalid/u);
  fs.writeFileSync(file, 'original');
  await assert.rejects(first.journal.guardEffect!('document:guide', async () => { throw new Error('response lost'); }), /response lost/u);
  await assert.rejects(open({ result: undefined }).recoverDocumentPlan(), /requires_reconciliation/u);
  assert.equal(open({ result: undefined }).plan, undefined);
});

test('uncheckpointed, unconfirmed, invalid and downgraded document records never become a recovery plan', async () => {
  const first = open({ requiresPreparedPlan: true });
  await first.journal.prepareDocumentRecovery!(plan());
  assert.equal(await open({ result: undefined }).recoverDocumentPlan(), false);
  await first.journal.guardEffect!('document:create', async () => ({ title: '结果', url: 'https://evil.example/docx/a' }));
  assert.equal(await open({ result: undefined }).recoverDocumentPlan(), false);
  const record = JSON.parse(fs.readFileSync(recordPath(), 'utf8'));
  record.protocol = 'workflow-delivery/v1'; delete record.requiresPreparedPlan; delete record.effects;
  fs.writeFileSync(recordPath(), JSON.stringify(record));
  assert.throws(() => open({ result: undefined }), /json_invalid/u);
});

test('unknown cloud effects take priority over acknowledged delivery parts in every restored summary', async () => {
  const first = open({ requiresPreparedPlan: true });
  await assert.rejects(first.journal.guardEffect!('document:create', async () => { throw new Error('lost cloud reply'); }), /lost cloud reply/u);
  await first.journal.prepare(plan()); await first.journal.dispatch('text', async () => ({ ok: true }));
  assert.equal(first.snapshot().status, 'unknown'); assert.equal(open({ result: undefined }).snapshot().status, 'unknown');
});

test('durable result and per-part receipts survive restart and skip successful sends', async () => {
  const first = open(); first.beginAttempt(); await first.journal.prepare(plan());
  let sends = 0;
  const sent = await first.journal.dispatch('text', async () => { sends++; return { ok: true, messageId: 'message' }; });
  assert.equal(sent.ok, true);
  const restored = open({ result: undefined }); restored.beginAttempt();
  await restored.journal.prepare(restored.plan!);
  const replayed = await restored.journal.dispatch('text', async () => { sends++; throw new Error('must not send'); });
  assert.equal(replayed.messageId, 'message'); assert.equal(sends, 1);
  assert.deepEqual(restored.snapshot(), { status: 'succeeded', resultHash: hashWorkflowResult('generated result'), attempts: 2, sentParts: 1, totalParts: 1 });
});

test('partial delivery restores only the failed attachment and verifies its original bytes', async () => {
  const file = path.join(root, 'attachment.txt'); fs.writeFileSync(file, 'original');
  const original = open(); await original.journal.prepare({ ...plan(), files: [file] });
  await original.journal.dispatch('text', async () => ({ ok: true }));
  await original.journal.dispatch('file:0', async () => ({ ok: false, error: 'transport failed' }));
  let sends = 0;
  const automatic = open({ result: undefined });
  await assert.rejects(automatic.journal.dispatch('file:0', async () => { sends++; return { ok: true }; }), /outcome_unknown/);
  const manual = open({ result: undefined, allowUnknown: true });
  fs.writeFileSync(file, 'changed');
  await assert.rejects(manual.journal.dispatch('file:0', async () => { sends++; return { ok: true }; }), /state_invalid/);
  fs.writeFileSync(file, 'original');
  await manual.journal.dispatch('text', async () => { throw new Error('body must not be resent'); });
  await manual.journal.dispatch('file:0', async () => { sends++; return { ok: true }; });
  assert.equal(sends, 1); assert.equal(manual.snapshot().status, 'succeeded');
});

test('pending attachment inspection validates current paths and hashes while skipping deleted sent artifacts', async () => {
  const sent = path.join(root, 'sent.txt'); const pending = path.join(root, 'pending.txt');
  fs.writeFileSync(sent, 'sent bytes'); fs.writeFileSync(pending, 'pending bytes');
  const first = open(); await first.journal.prepare({ ...plan(), files: [sent, pending] });
  await first.journal.dispatch('file:0', async () => ({ ok: true })); fs.unlinkSync(sent);
  const restored = open({ result: undefined }); const inspected: string[][] = [];
  await restored.journal.inspectPendingAttachments!(async (files) => { inspected.push(files); });
  assert.deepEqual(inspected, [[pending]]);
  fs.writeFileSync(pending, 'changed');
  await assert.rejects(restored.journal.inspectPendingAttachments!(async () => { throw new Error('must not inspect unverified bytes'); }), /state_invalid/u);
  const restricted = open({ result: undefined, access: { allowedRoots: [] } });
  await assert.rejects(restricted.journal.inspectPendingAttachments!(async () => { throw new Error('must not inspect forbidden path'); }), /state_invalid/u);
});

test('crash after dispatch checkpoint is unknown and cannot be automatically resent', async () => {
  const first = open(); await first.journal.prepare(plan());
  const file = recordPath(); const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.parts.text.status = 'sending'; fs.writeFileSync(file, JSON.stringify(record));
  const restored = open({ result: undefined });
  assert.equal(restored.snapshot().status, 'unknown');
  await assert.rejects(restored.journal.dispatch('text', async () => ({ ok: true })), /outcome_unknown/);
});

test('missing, corrupted, rebound and hash-mismatched records fail closed', () => {
  assert.throws(() => open({ result: undefined }), /state_invalid/);
  open();
  assert.throws(() => open({ sessionId: 'another-session', result: undefined }), /state_invalid/);
  assert.throws(() => open({ chatId: 'another-chat', result: undefined }), /state_invalid/);
  const record = JSON.parse(fs.readFileSync(recordPath(), 'utf8'));
  record.result = 'tampered'; fs.writeFileSync(recordPath(), JSON.stringify(record));
  assert.throws(() => open({ result: undefined }), /json_invalid/);
  fs.writeFileSync(recordPath(), '{broken');
  assert.throws(() => open(), /json_invalid/);
});

test('stale writers cannot overwrite durable delivery progress', async () => {
  const first = open(); const stale = open({ result: undefined });
  await first.journal.prepare(plan());
  await assert.rejects(stale.journal.prepare(plan()), /json_conflict/);
  assert.ok(open({ result: undefined }).plan);
});

test('summary persistence failure prevents platform dispatch and leaves an unknown checkpoint', async () => {
  let rejectSummary = false; let sends = 0;
  const first = open({ onState() { if (rejectSummary) throw new Error('summary_write_failed'); } });
  await first.journal.prepare(plan()); rejectSummary = true;
  await assert.rejects(first.journal.dispatch('text', async () => { sends++; return { ok: true }; }), /summary_write_failed/);
  assert.equal(sends, 0);
  assert.equal(open({ result: undefined }).snapshot().status, 'unknown');
});

test('outgoing attachments must remain inside the current admitted filesystem scope', async () => {
  const file = path.join(root, 'forbidden.txt'); fs.writeFileSync(file, 'private');
  const first = open({ access: { allowedRoots: [] } });
  await assert.rejects(first.journal.prepare({ ...plan(), files: [file] }), /state_invalid/);
  assert.equal(open({ result: undefined }).plan, undefined);
});

test('cancellation interrupts attachment hashing without persisting a partially prepared plan', async () => {
  const file = path.join(root, 'large.bin'); fs.writeFileSync(file, Buffer.alloc(2 * 1024 * 1024));
  const controller = new AbortController(); const first = open({ signal: controller.signal });
  const pending = first.journal.prepare({ ...plan(), files: [file] }); controller.abort();
  await assert.rejects(pending, /workflow_delivery_cancelled/);
  assert.equal(open({ result: undefined }).plan, undefined);
});

test('normal-turn safety fields require v2 while legacy v1 deliveries remain readable', async () => {
  open();
  assert.equal(JSON.parse(fs.readFileSync(recordPath(), 'utf8')).protocol, 'workflow-delivery/v1');
  assert.equal(open({ result: undefined }).requiresPreparedPlan, false);
  const guarded = open({ runId: 'normal', requiresPreparedPlan: true });
  const file = path.join(process.env.CTI_HOME!, 'runtime', 'workflow-delivery', `${hashWorkflowResult('normal')}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.protocol, 'workflow-delivery/v2'); assert.equal(guarded.requiresPreparedPlan, true);
  record.protocol = 'workflow-delivery/v1'; fs.writeFileSync(file, JSON.stringify(record));
  assert.throws(() => open({ runId: 'normal', result: undefined }), /json_invalid/);
  const legacy = open({ result: undefined });
  await legacy.journal.guardEffect!('document:create', async () => ({ title: 'confirmed', url: 'https://example.feishu.cn/docx/created' }));
  assert.equal(JSON.parse(fs.readFileSync(recordPath(), 'utf8')).protocol, 'workflow-delivery/v2');
});
