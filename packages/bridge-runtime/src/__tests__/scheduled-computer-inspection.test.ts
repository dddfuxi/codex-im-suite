import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createComputerInspection, collectComputerInspection, inspectionHealth, type InspectionReadings } from '../scheduled-tasks/computer-inspection.js';
import { createScheduledTaskHost, createScheduledTaskRunExecutor } from '../scheduled-task-host.js';
import { createScheduledTaskService } from '../scheduled-tasks/service.js';
import { createFileScheduledTaskStore } from '../scheduled-tasks/store.js';
import { executeScheduledTaskRun } from '../scheduled-tasks/executors.js';
import { makeScheduledRun, makeScheduledTask } from './scheduled-task-test-fixtures.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-inspection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse('2026-07-20T02:30:00.000Z');
  const now = () => new Date(clock).toISOString();
  const permissionsPath = path.join(root, 'permissions.json');
  const permissions = (role = 'owner') => fs.writeFileSync(permissionsPath, JSON.stringify({
    Protocol: 'cti-permissions/v1', Subjects: [{ ChannelType: 'feishu', Role: role, UserId: 'ou_owner' }],
  }));
  permissions();
  const actor = { role: 'owner' as const, channelType: 'feishu', userId: 'ou_owner', messageId: 'om_create' };
  const task = makeScheduledTask({ action: { kind: 'controlled_tool', toolName: 'computer.inspect', input: {} },
    schedule: { kind: 'every', everyMs: 60_000, anchorAt: now() },
    delivery: { channelType: 'feishu', chatId: 'oc_test', chatType: 'p2p', mode: 'summary' } });
  let count = 0;
  let denyBinding = false;
  let fail = false;
  let afterCollect = () => {};
  const sent: string[] = [];
  const sample: InspectionReadings = { cpu: { text: '98%', abnormal: true }, memory: { text: '40%', abnormal: false },
    disk: { text: '50%', abnormal: false }, gpu: { text: '未知' }, processes: '100 个', bridge: { text: '正常', abnormal: false },
    feishu: { text: '未知' }, model: { text: '未启用' } };
  const open = () => {
    const store = createFileScheduledTaskStore(path.join(root, 'tasks'), { now, idFactory: () => task.id });
    const inspection = createComputerInspection({
      store, permissionsPath, runtimeSignal: new AbortController().signal,
      boundPrivateSession: (chat, session) => !denyBinding && chat === task.delivery.chatId && session === task.executionContext.sourceSessionId,
      collect: async () => { count++; afterCollect(); return sample; },
    });
    const execute = createScheduledTaskRunExecutor({
      tools: inspection.tools, resolveWorkspacePlan: async () => assert.fail('no workspace'),
      runAgentTurn: async () => assert.fail('inspection must not call any model'),
      deliver: async ({ payload }) => {
        sent.push(payload.text!);
        return fail ? { ok: false, error: 'no receipt', errorKind: 'permission' } : { ok: true, messageId: 'om_done' };
      },
    });
    const service = createScheduledTaskService({ store, execute, now });
    const host = createScheduledTaskHost({ service, store, ...inspection });
    return { ...inspection, host, execute, store, service };
  };
  return { root, open, sample, actor, task, sent, permissions, count: () => count, revokeBinding: () => { denyBinding = true; },
    tick: async () => { clock += 60_000; const { service, store } = open(); assert.equal(await service.tick(), 1); return (await store.listRuns(task.id, 1))[0]!; },
    fail: (value: boolean) => { fail = value; }, after: (cb: () => void) => { afterCollect = cb; } };
}

test('Owner query and controlled tasks never resolve workspaces, invoke a model or accept command arguments', async t => {
  const f = fixture(t);
  const { host, inspectComputer, execute, store } = f.open();
  const request = { actor: f.actor, chatId: 'oc_test', signal: new AbortController().signal };
  assert.match((await inspectComputer(request)).text, /CPU 98%.*显存 未知/u);
  assert.deepEqual(await store.listTasks(), []);
  for (const altered of [
    { action: { kind: 'controlled_tool' as const, toolName: 'computer.inspect', input: { command: 'invalid' } } },
    { action: { kind: 'controlled_tool' as const, toolName: 'computer.inspect', input: [], timeoutMs: 100 } },
    { action: { kind: 'controlled_tool' as const, toolName: 'shell', input: {} } },
    { delivery: { ...f.task.delivery, chatType: 'group' } },
    { delivery: { ...f.task.delivery, chatId: 'oc_other' } },
    { delivery: { ...f.task.delivery, notifyTargets: [{ atAll: true }] } },
    { executionContext: { ...f.task.executionContext, sourceSessionId: 'another' } },
  ]) {
    const task = { ...f.task, ...altered };
    await assert.rejects(host.create({ actor: f.actor, task }));
    assert.equal((await execute({ task, run: makeScheduledRun(), mode: 'full' })).executionStatus, 'error');
  }
  await assert.rejects(host.create({ actor: { ...f.actor, role: 'operator' }, task: f.task }));
  assert.equal(f.count(), 1);
  assert.deepEqual(f.sent, []);
});

test('consecutive anomalies survive restart, dedupe only delivered items and reset after recovery', async t => {
  const f = fixture(t);
  await f.open().host.create({ actor: f.actor, task: f.task });
  assert.equal((await f.tick()).deliveryStatus, 'not_requested');
  f.fail(true);
  const failed = await f.tick();
  assert.equal(failed.executionStatus, 'ok');
  assert.equal(failed.deliveryStatus, 'failed');
  f.fail(false);
  assert.equal((await f.tick()).deliveryStatus, 'delivered');
  assert.equal((await f.tick()).deliveryStatus, 'not_requested');
  f.sample.memory = { text: '91%', abnormal: true };
  assert.equal((await f.tick()).deliveryStatus, 'not_requested');
  assert.match((await f.tick()).summary!, /^连续两次异常：内存\n/u);
  f.sample.cpu = { text: '40%', abnormal: false };
  await f.tick();
  f.sample.cpu = { text: '94%', abnormal: true };
  assert.equal((await f.tick()).deliveryStatus, 'not_requested');
  assert.match((await f.tick()).summary!, /^连续两次异常：CPU\n/u);
  assert.equal(f.count(), 9);
  assert.equal(f.sent.length, 4);
  assert.ok(f.sent.every(item => !/ou_owner|oc_test|om_create|session_test/u.test(item)));
});

test('revocation blocks scheduled collection, delivery-only dispatch, in-flight results and history', async t => {
  const f = fixture(t);
  const { host, execute, inspectComputer } = f.open();
  await host.create({ task: f.task, actor: f.actor });
  await assert.rejects(host.history(f.task.id, { ...f.actor, role: 'operator' }));
  f.after(() => f.permissions('viewer'));
  const immediate = await inspectComputer({ actor: f.actor, chatId: 'oc_test', signal: new AbortController().signal });
  assert.doesNotMatch(immediate.text, /98%/u);
  const revoked = await f.tick();
  assert.equal(revoked.errorKind, 'permission');
  assert.equal(revoked.executionStarted, false);
  await assert.rejects(host.history(f.task.id, f.actor));
  f.permissions();
  f.revokeBinding();
  const previousRun = makeScheduledRun({ executionStatus: 'ok', deliveryStatus: 'failed', deliveryPayload: { text: 'private' } });
  const retry = await execute({ task: f.task, run: previousRun, previousRun, mode: 'delivery_only' });
  assert.equal(retry.deliveryStatus, 'failed');
  assert.equal(f.count(), 1);
  assert.deepEqual(f.sent, []);
});

test('silent history stores a real sample, while an empty result is still a delivery failure', async t => {
  const f = fixture(t);
  const task = { ...f.task, delivery: { ...f.task.delivery, mode: 'none' as const } };
  await f.open().host.create({ actor: f.actor, task });
  const run = await f.tick();
  assert.equal(run.deliveryStatus, 'not_requested');
  assert.match(run.summary!, /CPU 98%/u);
  assert.equal(run.deliveryPayload, undefined);
  assert.deepEqual(f.sent, []);
  const empty = await executeScheduledTaskRun({ task: f.task, run: makeScheduledRun(), executeAction: async () => ({ ok: true, deliveryPayload: { text: ' ' } }),
    deliver: async () => assert.fail('cannot substitute a task name for blank output') });
  assert.equal(empty.deliveryStatus, 'failed');
});

test('stale or foreign health is unknown; local collector returns aggregate metrics and obeys cancellation', async () => {
  const stale = new Date(Date.now() - 30 * 60_000).toISOString();
  const health = { audit: { pid: process.pid + 1, lastHeartbeatAt: stale, feishuWs: { state: 'connected' as const, updatedAt: stale } },
    local: { enabled: true, serverReachable: true, lastCheckAt: stale } };
  const snapshot = inspectionHealth(health);
  assert.ok(Object.values(snapshot).every(item => item.text === '未知' && item.abnormal === undefined));
  await assert.rejects(collectComputerInspection(health, AbortSignal.abort()));
  const reading = await collectComputerInspection(health, AbortSignal.timeout(10_000));
  assert.match(reading.cpu.text, /^(?:\d{1,3}\.\d%|未知)$/u);
  assert.match(reading.disk.text, /^\d{1,3}\.\d%$/u);
  assert.match(reading.memory.text, /^\d{1,3}\.\d%$/u);
  if (process.platform === 'win32') assert.match(reading.processes, /^\d+ 个，最大工作集 (?:\d+ MiB|未知)$/u);
});
