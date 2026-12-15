import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createBridgeScheduledTaskActionHost, createScheduledTaskRunExecutor } from '../scheduled-task-host.js';
import { createScheduledCheckInHost, scheduledCheckInCard } from '../scheduled-tasks/check-in-host.js';
import { createScheduledTaskCheckInStore } from '../scheduled-tasks/check-ins.js';
import { createScheduledTaskService } from '../scheduled-tasks/service.js';
import { createFileScheduledTaskStore } from '../scheduled-tasks/store.js';
import type { ScheduledTaskCreate, ScheduledTaskRun } from '../scheduled-tasks/types.js';

const taskId = 'task_checkin_fixture';
const chatId = 'oc_mock_group';
const action = {
  kind: 'check_in', text: '本轮签到', buttonText: '签到', successText: '已签到',
  audience: 'chat_members', windowMs: 15 * 60_000,
} as const;
const delivery = { channelType: 'feishu', chatId, chatType: 'group', mode: 'result' } as const;
const owner = { channelType: 'feishu', userId: 'ou_fixture_owner' };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
type Click = Parameters<ReturnType<typeof createScheduledCheckInHost>>[0];

async function fixture(t: TestContext, overrides: Partial<ScheduledTaskCreate> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-scheduled-clicks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clock = { ms: Date.parse('2026-12-14T01:55:00.000Z') };
  const now = () => new Date(clock.ms).toISOString();
  const store = createFileScheduledTaskStore(root, { idFactory: () => taskId, now });
  const task = await store.createTask({
    name: '互动打卡夹具', action, owner, delivery,
    schedule: { kind: 'cron', expression: '0 10,11,12,14,15,16,17,18,19 * * 1-5', timezone: 'Asia/Shanghai' },
    executionContext: { sourceSessionId: 'session_private_fixture', workspaceMode: 'none' },
    misfirePolicy: { mode: 'run_latest', maxLatenessMs: 15 * 60_000 },
    retryPolicy: { maxAttempts: 0, retryOn: [], backoffMs: [] },
    ...overrides,
  });
  const sends: { card?: string; text?: string; messageId: string; redelivery: boolean }[] = [];
  const transport = { reject: false };
  const execute = createScheduledTaskRunExecutor({
    resolveWorkspacePlan: async () => assert.fail('fixed cards must not mount a workspace'),
    runAgentTurn: async () => assert.fail('fixed cards must not use a model'),
    tools: new Map(),
    deliver: async ({ task, run, redelivery, payload }) => {
      const card = scheduledCheckInCard(task, run, clock.ms);
      const messageId = 'om_fixture_' + (sends.length + 1);
      sends.push({ card, text: payload.text, messageId, redelivery });
      return transport.reject ? { ok: false, errorKind: 'unknown', error: 'fixture transport failure' }
        : { ok: true, messageId };
    },
  });
  const service = createScheduledTaskService({ store, execute, now });
  const checkIn = createScheduledCheckInHost(root, store, () => clock.ms);
  const bridge = createBridgeScheduledTaskActionHost({ store, service, checkIn });
  const ledger = createScheduledTaskCheckInStore(root);
  const clickFor = (run: ScheduledTaskRun, version: number): Click => ({
    taskId, version, runHash: sha(run.runId), chatId, userId: 'ou_fixture_member', messageId: run.messageId!,
    verifyGroupMember: async () => true, allowed: () => true,
  });
  const deliverCard = async () => {
    const run = await service.runNow(task.id, task.version);
    assert.equal(run.executionStatus, 'ok');
    assert.equal(run.deliveryStatus, 'delivered');
    assert.equal(run.messageId, sends[0].messageId);
    assert.ok(sends[0].card);
    return { run, click: clickFor(run, task.version) };
  };
  return { root, clock, store, service, task, checkIn: bridge.checkIn!, ledger, sends, transport, clickFor, deliverCard };
}

test('resuming a stale check-in skips the expired slot and delivers one actionable card at the next due time', async t => {
  const f = await fixture(t);
  await f.service.ensureTaskState(taskId);
  const paused = await f.store.updateTask(taskId, 1, { enabled: false });
  f.clock.ms = Date.parse('2026-12-14T12:45:13.000Z');
  assert.equal(await f.service.tick(), 0);
  const resumed = await f.store.updateTask(taskId, paused.version, { enabled: true });
  assert.equal(resumed.version, 3);
  f.clock.ms = Date.parse('2026-12-14T12:45:26.000Z');
  assert.equal(await f.service.tick(), 1);
  const [missed] = await f.store.listRuns(taskId);
  assert.equal(missed.trigger, 'catch_up');
  assert.equal(missed.scheduledFor, '2026-12-14T11:00:00.000Z');
  assert.equal(missed.errorKind, 'misfire_skipped');
  assert.equal(missed.executionStatus, 'skipped');
  assert.equal(missed.deliveryStatus, 'not_requested');
  assert.equal(missed.startedAt, undefined);
  assert.equal(f.sends.length, 0);
  assert.equal((await f.store.getState(taskId))?.nextRunAt, '2026-12-15T02:00:00.000Z');
  f.clock.ms = Date.parse('2026-12-15T02:00:05.000Z');
  assert.equal(await f.service.tick(), 1);
  assert.equal(await f.service.tick(), 0);
  const [run] = await f.store.listRuns(taskId);
  assert.equal(run.executionStatus, 'ok');
  assert.equal(run.deliveryStatus, 'delivered');
  assert.equal(run.messageId, 'om_fixture_1');
  assert.equal(run.checkInVersion, resumed.version);
  assert.equal(f.sends.length, 1);
  const [sent] = f.sends;
  assert.equal(sent.redelivery, false);
  assert.equal(sent.text, action.text);
  assert.ok(sent.card);
  assert.doesNotMatch(sent.card, /ou_fixture|oc_mock|session_private|om_fixture/u);
  const card = JSON.parse(sent.card);
  assert.equal(card.header.title.content, resumed.name);
  assert.equal(card.body.elements[0].text.content, action.text);
  assert.match(card.body.elements[1].text.content, /10:15.*Asia\/Shanghai/u);
  const [button] = card.body.elements.filter((item: { tag: string }) => item.tag === 'button');
  assert.equal(button.text.content, action.buttonText);
  assert.deepEqual(button.behaviors, [{ type: 'callback', value: {
    callback_data: ['scheduled-check-in', taskId, 3, sha(run.runId)].join(':'),
  } }]);
  assert.equal(f.ledger.getCheckIns(taskId, run.slotKey, run.runId), null, 'delivery is not participation');
  assert.deepEqual(await f.checkIn(f.clickFor(run, resumed.version)), { status: 'recorded', count: 1 });
});

test('concurrent real Host callbacks deduplicate per sender and slot across a fresh store and Host', async t => {
  const f = await fixture(t);
  const { run, click } = await f.deliverCard();
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    f.checkIn({ ...click, userId: 'ou_member_' + i % 3 })));
  assert.equal(results.filter(result => result.status === 'recorded').length, 3);
  assert.equal(results.filter(result => result.status === 'duplicate').length, 9);
  const reopened = createFileScheduledTaskStore(f.root);
  const restart = createScheduledCheckInHost(f.root, reopened, () => f.clock.ms);
  f.clock.ms += 2_000;
  assert.deepEqual(await restart({ ...click, userId: 'ou_member_2' }), { status: 'duplicate', count: 3 });
  const saved = createScheduledTaskCheckInStore(f.root).getCheckIns(taskId, run.slotKey, run.runId);
  assert.deepEqual(saved?.entries.map(entry => entry.userId).sort(), ['ou_member_0', 'ou_member_1', 'ou_member_2']);
  assert.ok(saved?.entries.every(entry => entry.checkedInAt === run.startedAt));
  const second = await f.service.runNow(taskId, f.task.version);
  assert.notEqual(second.slotKey, run.slotKey);
  assert.deepEqual(await restart({ ...click, messageId: second.messageId! }), { status: 'denied' });
  assert.deepEqual(await restart({ ...f.clickFor(second, f.task.version), userId: 'ou_member_2' }),
    { status: 'recorded', count: 1 });
  assert.equal(f.ledger.getCheckIns(taskId, run.slotKey, run.runId)?.entries.length, 3);
  assert.equal(f.sends.length, 2);
});

test('rejects a foreign chat, sender, message, task, version, permission or unverified group member', async t => {
  const f = await fixture(t);
  const { run, click } = await f.deliverCard();
  let memberLookups = 0;
  for (const patch of [
    { taskId: 'task_another' }, { chatId: 'oc_other_group' }, { userId: '' }, { messageId: 'om_different' },
    { version: 2 }, { runHash: '0'.repeat(64) }, { allowed: () => false },
  ]) {
    assert.deepEqual(await f.checkIn({ ...click, ...patch, verifyGroupMember: async () => { memberLookups++; return true; } }),
      { status: 'denied' });
  }
  assert.equal(memberLookups, 0);
  assert.deepEqual(await f.checkIn({ ...click, verifyGroupMember: async () => false }), { status: 'denied' });
  assert.deepEqual(await f.checkIn({ ...click, verifyGroupMember: async () => { throw new Error('fixture'); } }),
    { status: 'unverified' });
  let allowed = true;
  assert.deepEqual(await f.checkIn({ ...click, allowed: () => allowed,
    verifyGroupMember: async () => { allowed = false; return true; } }), { status: 'denied' });
  assert.equal(f.ledger.getCheckIns(taskId, run.slotKey, run.runId), null);
});

test('owner-only cards still require positive group membership', async t => {
  const f = await fixture(t, { action: { ...action, audience: 'owner' } });
  const { click } = await f.deliverCard();
  assert.deepEqual(await f.checkIn(click), { status: 'denied' });
  const byOwner = { ...click, userId: owner.userId };
  assert.deepEqual(await f.checkIn({ ...byOwner, verifyGroupMember: async () => false }), { status: 'denied' });
  assert.deepEqual(await f.checkIn(byOwner), { status: 'recorded', count: 1 });
});

test('an unopened or expired slot cannot record; expiration is rechecked after membership lookup', async t => {
  const f = await fixture(t);
  const { click, run } = await f.deliverCard();
  const start = f.clock.ms;
  f.clock.ms = start - 1;
  assert.equal(scheduledCheckInCard(f.task, run, f.clock.ms), undefined);
  assert.deepEqual(await f.checkIn(click), { status: 'denied' });
  f.clock.ms = start + action.windowMs - 1;
  assert.deepEqual(await f.checkIn({ ...click, verifyGroupMember: async () => { f.clock.ms++; return true; } }),
    { status: 'expired' });
  assert.equal(scheduledCheckInCard(f.task, run, f.clock.ms), undefined);
  assert.deepEqual(await f.checkIn(click), { status: 'expired' });
  assert.equal(f.ledger.getCheckIns(taskId, run.slotKey, run.runId), null);
});

test('pause during member lookup and resume invalidate the old card even if its version is rewritten', async t => {
  const f = await fixture(t);
  const { run, click } = await f.deliverCard();
  const result = await f.checkIn({ ...click, verifyGroupMember: async () => {
    await f.store.updateTask(taskId, f.task.version, { enabled: false });
    return true;
  } });
  assert.deepEqual(result, { status: 'denied' });
  assert.deepEqual(await f.checkIn({ ...click, version: 2 }), { status: 'denied' });
  const resumed = await f.store.updateTask(taskId, 2, { enabled: true });
  assert.deepEqual(await f.checkIn(click), { status: 'denied' });
  assert.deepEqual(await f.checkIn({ ...click, version: resumed.version }), { status: 'denied' });
  assert.equal(f.ledger.getCheckIns(taskId, run.slotKey, run.runId), null);
});

test('a delivered notification never becomes a check-in receipt, even after editing the task action', async t => {
  const f = await fixture(t, { action: { kind: 'notify', text: '普通消息' } });
  const run = await f.service.runNow(taskId, f.task.version);
  assert.equal(run.deliveryStatus, 'delivered');
  assert.equal(run.checkInVersion, undefined);
  assert.equal(f.sends[0].card, undefined);
  assert.deepEqual(await f.checkIn(f.clickFor(run, f.task.version)), { status: 'denied' });
  const updated = await f.store.updateTask(taskId, f.task.version, { action });
  assert.deepEqual(await f.checkIn(f.clickFor(run, updated.version)), { status: 'denied' });
  assert.equal(f.ledger.getCheckIns(taskId, run.slotKey, run.runId), null);
});

test('an unconfirmed transport or a receipt changed during member lookup cannot create an entry', async t => {
  const f = await fixture(t);
  const { click, run } = await f.deliverCard();
  assert.deepEqual(await f.checkIn({ ...click, verifyGroupMember: async () => {
    await f.store.appendRun({ ...run, messageId: 'om_other' });
    return true;
  } }), { status: 'denied' });
  f.transport.reject = true;
  const failed = await f.service.runNow(taskId, f.task.version);
  assert.equal(failed.executionStatus, 'ok');
  assert.equal(failed.deliveryStatus, 'failed');
  assert.equal(failed.messageId, undefined);
  assert.deepEqual(await f.checkIn({ ...f.clickFor(failed, f.task.version), messageId: 'om_fixture_2' }),
    { status: 'unverified' });
  assert.equal(f.sends.length, 2);
  assert.equal(fs.existsSync(path.join(f.root, 'check-ins')), false);
});

test('malformed or private check-in tasks fail before any notification, workspace, tool or model action', async t => {
  for (const overrides of [
    { delivery: { ...delivery, chatType: 'p2p' } },
    { delivery: { ...delivery, notifyTargets: [{ atAll: true }] } },
    { action: { ...action, windowMs: 1 } },
    { action: { ...action, buttonText: '' } },
  ]) {
    const f = await fixture(t, overrides);
    const run = await f.service.runNow(taskId, f.task.version);
    assert.equal(run.executionStatus, 'error');
    assert.equal(run.errorKind, 'invalid_input');
    assert.equal(run.deliveryStatus, 'not_requested');
    assert.equal(f.sends.length, 0);
  }
});
