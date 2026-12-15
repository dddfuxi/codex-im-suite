import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { createScheduledTaskCheckInStore } from '../scheduled-tasks/check-ins.js';
import { makeScheduledRun } from './scheduled-task-test-fixtures.js';

// A v1 roster uses SHA-256(slotKey), not the run filename or the slot itself.
const taskId = 'task_legacy_001';
const slotKey = 'd2d73540281c800a7a038947435c86565531ce2296b3b635febf2ff6568dd495';
const runId = taskId + ':2026-11-20T03:00:00.000Z:1';
const first = { channelType: 'feishu', userId: 'ou_first', checkedInAt: '2026-11-20T03:04:53.102Z' };
const legacy = {
  schema: 'codex-im-suite/scheduled-task-check-in/v1', taskId, runId, slotKey,
  updatedAt: first.checkedInAt, entries: [first],
};
const click = {
  taskId, runId, slotKey, channelType: 'feishu', userId: 'ou_next', checkedInAt: '2026-11-20T03:05:00.000Z',
};

function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-check-in-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'scheduled-tasks');
  const file = path.join(root, 'check-ins', taskId, '0ad19297a7ebbbf4b06893d9817ac88747085413eb72f41b2d0d97ca63bcf937.json');
  const store = createScheduledTaskCheckInStore(root);
  const seed = (data: string | Buffer = JSON.stringify(legacy)) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  return { base, root, file, store, seed };
}

test('looks up one delivered run by its exact hash and refuses mismatches or unknown outcomes', t => {
  const { root, store } = fixture(t);
  const run = makeScheduledRun({
    taskId, slotKey, runId, scheduledFor: '2026-11-20T03:00:00.000Z', queuedAt: '2026-11-20T03:00:00.000Z',
    executionStatus: 'ok', deliveryStatus: 'delivered', messageId: 'om_fixture',
  });
  const hash = createHash('sha256').update(runId).digest('hex');
  const file = path.join(root, 'runs', taskId, hash + '.json');
  assert.equal(store.getDeliveredRun(taskId, hash), null);
  assert.throws(() => store.getDeliveredRun('../escape', hash));
  assert.throws(() => store.getDeliveredRun(taskId, hash.toUpperCase()));
  assert.throws(() => store.getDeliveredRun(taskId, hash.slice(1)));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(run));
  fs.writeFileSync(path.join(path.dirname(file), 'other.json'), '{broken');
  assert.deepEqual(store.getDeliveredRun(taskId, hash), run);
  for (const patch of [
    { schema: 'unknown' }, { taskId: 'task_other' }, { runId: runId + ':2' }, { slotKey: '../outside' },
    { executionStatus: 'skipped' }, { deliveryStatus: 'unknown' }, { messageId: ' ' }, { endedAt: 'not a time' },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...run, ...patch }));
    assert.throws(() => store.getDeliveredRun(taskId, hash), /投递回执/u);
  }
  fs.writeFileSync(file, JSON.stringify(run));
  fs.linkSync(file, path.join(root, 'alias.json'));
  assert.throws(() => store.getDeliveredRun(taskId, hash));
  assert.equal(fs.readFileSync(path.join(path.dirname(file), 'other.json'), 'utf8'), '{broken');
});

test('reads v1 records, preserves first click and rejects a mismatched run even for a duplicate sender', t => {
  const { root, file, store, seed } = fixture(t);
  assert.equal(store.getCheckIns(taskId, slotKey, runId), null);
  assert.equal(fs.existsSync(root), false);
  seed();
  assert.deepEqual(store.getCheckIns(taskId, slotKey, runId), legacy);
  assert.throws(() => store.getCheckIns(taskId, slotKey, 'wrong_run'));
  assert.throws(() => store.recordCheckIn({ ...click, userId: first.userId, runId: 'wrong_run' }));
  assert.deepEqual(store.recordCheckIn({ ...click, userId: first.userId }), { recorded: false, state: legacy });
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(legacy));
  const result = store.recordCheckIn(click);
  assert.equal(result.recorded, true);
  assert.deepEqual(createScheduledTaskCheckInStore(root).getCheckIns(taskId, slotKey, runId), {
    ...legacy, updatedAt: click.checkedInAt, entries: [first, {
      channelType: click.channelType, userId: click.userId, checkedInAt: click.checkedInAt,
    }],
  });
});

test('same-process concurrent callbacks across store instances persist each channel+sender once per slot', async t => {
  const { root, store } = fixture(t);
  const second = createScheduledTaskCheckInStore(root);
  const results = await Promise.all(Array.from({ length: 36 }, (_, i) => Promise.resolve().then(() =>
    (i % 2 ? store : second).recordCheckIn({ ...click, userId: 'ou_fixture_' + i % 9 }))));
  assert.equal(results.filter(item => item.recorded).length, 9);
  const entries = second.getCheckIns(taskId, slotKey, runId)!.entries;
  assert.equal(entries.length, 9);
  assert.equal(new Set(entries.map(item => item.userId)).size, 9);
  const another = { ...click, slotKey: 'slot_next', runId: 'different_run', userId: 'ou_fixture_0' };
  assert.equal(store.recordCheckIn(another).state.entries.length, 1);
  assert.equal(second.getCheckIns(taskId, slotKey, runId)!.entries.length, 9);
});

test('refuses corrupt, duplicate-key, oversized and cross-slot rosters without replacing any bytes', t => {
  const { file, store, seed } = fixture(t);
  const serialized = JSON.stringify(legacy);
  for (const data of [
    '{broken', Buffer.from([0xff, 0xfe]), Buffer.alloc(4 * 1024 * 1024 + 1),
    serialized.replace('{"schema":', '{"sch\\u0065ma":"wrong","schema":'),
    serialized.replace('"userId":', '"userId":"ou_hidden","userId":'),
    ...[
      { schema: 'unknown' }, { taskId: 'other_task' }, { slotKey: 'other_slot' }, { runId: 'other_run' },
      { updatedAt: 'invalid' }, { entries: [first, first] }, { entries: [{ ...first, userId: ' ' }] },
      { entries: [{ ...first, checkedInAt: '2026-02-30T01:00:00.000Z' }] }, { entries: [{}] },
    ].map(patch => JSON.stringify({ ...legacy, ...patch })),
  ]) {
    seed(data);
    assert.throws(() => store.getCheckIns(taskId, slotKey, runId), /无法安全读取/u);
    assert.throws(() => store.recordCheckIn(click), /未能安全保存/u);
    assert.ok(fs.readFileSync(file).equals(Buffer.from(data)));
  }
});

test('rejects invalid identities and traversal before creating any directories', t => {
  const { root, store } = fixture(t);
  assert.throws(() => createScheduledTaskCheckInStore('relative'));
  for (const patch of [
    { taskId: '../escape' }, { slotKey: 'slot:stream' }, { slotKey: '../outside' },
    { runId: ' ' }, { userId: ' ou_ambiguous' }, { userId: 'ou_invalid\0suffix' },
    { channelType: '' }, { checkedInAt: 'invalid' },
  ]) assert.throws(() => store.recordCheckIn({ ...click, ...patch }));
  assert.equal(fs.existsSync(root), false);
});

test('rejects redirected ancestors and hard-linked rosters without disclosing paths or altering the target', t => {
  const { base, root, file, store } = fixture(t);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(root);
  const redirect = path.join(root, 'check-ins');
  fs.symlinkSync(outside, redirect, 'junction');
  assert.throws(() => store.getCheckIns(taskId, slotKey, runId));
  assert.throws(() => store.recordCheckIn(click), { message: '打卡记录未能安全保存，请核对本轮账本。' });
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(redirect);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const hardLink = path.join(outside, 'source.json');
  fs.writeFileSync(hardLink, JSON.stringify(legacy));
  fs.linkSync(hardLink, file);
  assert.throws(() => store.getCheckIns(taskId, slotKey, runId));
  assert.throws(() => store.recordCheckIn(click));
  assert.equal(fs.readFileSync(hardLink, 'utf8'), JSON.stringify(legacy));
  assert.equal(fs.lstatSync(file).nlink, 2);
});

test('a failed rename or changed preimage leaves the prior data intact and no staged files', t => {
  const { file, store, seed } = fixture(t);
  seed();
  const failRename = t.mock.method(fs, 'renameSync', () => { throw new Error('fixture lock'); });
  try {
    assert.throws(() => store.recordCheckIn(click));
    assert.equal(failRename.mock.callCount(), 1);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(legacy));
  } finally { failRename.mock.restore(); }
  const originalSync = fs.fsyncSync;
  const change = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    originalSync(fd);
    fs.writeFileSync(file, 'changed while staging');
  });
  try { assert.throws(() => store.recordCheckIn(click)); } finally { change.mock.restore(); }
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed while staging');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});
