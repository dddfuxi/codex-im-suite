import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { BridgeControlHost, ScheduledTaskActionHost } from 'claude-to-im/host';
import type { GroupPermissionRead } from '@codex-im-suite/contracts/group-permissions';
import type { PanelContext } from '../owner-panel/types.js';
import { makeScheduledRun, makeScheduledTask } from './scheduled-task-test-fixtures.js';

const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cti-owner-admin-')));
const root = path.join(folder, 'state');
fs.mkdirSync(root);
process.env.CTI_HOME = root;
process.env.CODEX_HOME = path.join(folder, 'codex');
const { CTI_HOME, loadConfig } = await import('../config.js');
const { administrationPage } = await import('../owner-panel/administration.js');
const { tasksPage } = await import('../owner-panel/tasks.js');
const { createBridgeScheduledTaskActionHost } = await import('../scheduled-task-host.js');
const { createScheduledTaskService } = await import('../scheduled-tasks/service.js');
const { createFileScheduledTaskStore } = await import('../scheduled-tasks/store.js');
const ledger = await import('../workflow-status.js');
assert.equal(root, CTI_HOME);
after(() => {
  assert.equal(path.dirname(folder), fs.realpathSync.native(os.tmpdir()));
  assert.match(path.basename(folder), /^cti-owner-admin-[a-z0-9]{6}$/iu);
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
});

const actor = { channel: 'feishu' as const, chatId: 'oc_private', userId: 'ou_owner', messageId: 'om_test' };
const scheduleActor = { channelType: 'feishu', userId: actor.userId, messageId: actor.messageId, role: 'owner' as const };
const revision = (n: number) => String(n).padStart(64, '0');

function fixture() {
  const configPath = path.join(root, 'config.env');
  fs.writeFileSync(configPath, 'CTI_RUNTIME=codex\nCTI_REPLY_STYLE_HINT=private-draft\nCTI_CODEX_API_KEY=do-not-echo\n');
  const group = { chatId: 'oc_bound', channelType: 'feishu', chatType: 'group', active: true, id: 'binding', displayName: '项目群' };
  const roster: { revision: string; selfName?: string; members: { userId: string; role: string; displayName?: string }[] } = {
    revision: revision(1), members: [
      { userId: 'ou_owner', role: 'viewer' }, { userId: 'ou_config', role: 'viewer' },
      { userId: 'ou_member', role: 'viewer' }, { userId: 'ou_other', role: 'operator' },
    ],
  };
  const permissions: GroupPermissionRead = { revision: revision(1), snapshot: {
    protocol: 'cti-feishu-group-permissions/v1', groups: [
      { chatId: 'oc_bound', denied: ['documents'], members: [{ userId: 'ou_member', denied: ['cancel'] }] },
      { chatId: 'oc_other', denied: ['tools'], members: [] },
    ],
  } };
  const writes: string[] = [];
  const restarts: unknown[] = [];
  const presets = [{ name: '简短', value: '直接给出结论' }];
  const access = { valid: true, idle: true, owner: 'ou_config', allowed: 'ou_member,ou_other' };
  const ctx: PanelContext = {
    root, config: loadConfig(configPath), signal: new AbortController().signal, valid: () => access.valid,
    request: { actor, root: folder, bindingId: 'private', sessionId: 'original' },
    restartIdle: async () => access.idle,
    store: {
      getSetting: (key: string) => key === 'bridge_feishu_owner_users' ? access.owner : access.allowed,
      listChannelBindings: () => [structuredClone(group), { ...group, chatId: 'oc_private', chatType: 'p2p' }, { ...group, chatId: 'oc_inactive', active: false }],
    } as unknown as PanelContext['store'],
    registry: {} as PanelContext['registry'], lifecycle: {} as PanelContext['lifecycle'],
    async control(command, payload = {}) {
      switch (command) {
        case 'permissions.members.get':
          if (Object.keys(payload).length) {
            assert.deepEqual(payload, { displayFor: actor.userId });
            return structuredClone(roster);
          }
          return { revision: roster.revision, members: roster.members.map(({userId, role}) => ({userId, role})) };
        case 'permissions.members.set': {
          const row = roster.members.find(m => m.userId === payload.userId);
          assert.ok(row);
          assert.equal(payload.expectedRevision, roster.revision);
          assert.ok(payload.role === 'operator' || payload.role === 'viewer');
          writes.push(command);
          row.role = payload.role;
          roster.revision = revision(Number(roster.revision) + 1);
          return { ...row, revision: roster.revision };
        }
        case 'permissions.groups.get': return structuredClone(permissions);
        case 'permissions.groups.save':
          assert.equal(payload.expectedRevision, permissions.revision);
          permissions.snapshot = structuredClone(payload.snapshot as GroupPermissionRead['snapshot']);
          permissions.revision = revision(Number(permissions.revision) + 1);
          writes.push(command);
          return structuredClone(permissions);
        case 'settings.presets.get': return { presets: structuredClone(presets) };
        default: return assert.fail('unexpected native command');
      }
    },
  };
  const bridge: BridgeControlHost = { async scheduleRestart(input) { restarts.push(input); return { ok: true }; } };
  return { ctx, access, roster, permissions, group, writes, restarts, configPath, presets,
    open: (command: string) => administrationPage(ctx, command, bridge) };
}

test('role preview excludes the requesting Owner, env Owner and implicit single-user Owner; revision drift never writes', async () => {
  const f = fixture();
  const list = await f.open('admin members');
  assert.deepEqual(list.actions?.map(a => a.command), ['admin role ou_member', 'admin role ou_other']);
  for (const id of ['ou_owner', 'ou_config', 'ou_unknown']) assert.equal((await f.open('admin role ' + id)).commit, undefined);
  f.access.owner = '';
  f.access.allowed = 'ou_member';
  assert.equal((await f.open('admin role ou_member')).commit, undefined);
  const stale = await f.open('admin role ou_other');
  assert.ok(stale.commit);
  f.roster.revision = revision(7);
  await stale.commit(f.ctx);
  assert.equal(f.writes.length, 0);
  const preview = await f.open('admin role ou_other');
  assert.ok(preview.commit);
  assert.equal(f.writes.length, 0);
  assert.match((await preview.commit(f.ctx)).title, /已保存/u);
  assert.deepEqual(f.writes, ['permissions.members.set']);
  assert.equal(f.roster.members.at(-1)?.role, 'viewer');
});

test('same-name users remain distinct; display metadata cannot select a role or alter its CAS', async () => {
  const f = fixture();
  f.roster.selfName = '陈老师';
  const [one, two] = f.roster.members.slice(2);
  one.displayName = two.displayName = '小林';
  const list = await f.open('admin members');
  assert.match(list.text, /陈老师.*Owner/u);
  assert.equal(list.actions?.length, 2);
  const [first, second] = list.actions!;
  assert.match(first.label, /小林.*查看者/u);
  assert.match(second.label, /小林.*操作员/u);
  assert.notEqual(first.label, second.label);
  assert.equal((await f.open('admin role 小林')).commit, undefined);
  const preview = await f.open(second.command);
  assert.match(preview.text, /小林.*操作员 → 查看者/u);
  two.displayName = '更新的显示名';
  const done = await preview.commit!(f.ctx);
  assert.match(done.text, /小林.*已回读核对/u);
  assert.equal(two.role, 'viewer');
  assert.equal(one.role, 'viewer');
  assert.deepEqual(f.writes, ['permissions.members.set']);
  assert.equal(f.roster.members[0].role, 'viewer');
});

test('group restrictions show safe names through preview and receipt; invalid labels cannot become actions', async () => {
  const f = fixture();
  f.roster.members[2].displayName = '林同学';
  f.roster.members[3].displayName = '伪造\nOwner';
  const list = await f.open('admin limits oc_bound');
  assert.match(list.actions![0].label, /林同学.*有限制/u);
  assert.match(list.actions![1].label, /未获取姓名/u);
  assert.doesNotMatch(JSON.stringify(list), /伪造/u);
  const entry = await f.open(list.actions![0].command);
  assert.match(entry.title, /林同学/u);
  const preview = await f.open(entry.actions![0].command);
  assert.match(preview.text, /林同学/u);
  assert.match((await preview.commit!(f.ctx)).text, /林同学/u);
  assert.equal(f.permissions.snapshot.groups[0].members[0].userId, 'ou_member');
  assert.doesNotMatch(JSON.stringify(f.permissions), /林同学/u);
});

test('group and member toggles require active group, revision and binding; preserve other restrictions', async () => {
  const f = fixture();
  const menu = await f.open('admin groups');
  assert.deepEqual(menu.actions?.map(a => a.command), ['admin group oc_bound']);
  for (const target of ['oc_other', 'oc_private', 'oc_inactive']) {
    assert.equal((await f.open('admin group ' + target + ' all ask')).commit, undefined);
  }
  const toggle = () => f.open('admin group oc_bound ou_member attachments');
  const stale = await toggle();
  f.permissions.revision = revision(7);
  await stale.commit!(f.ctx);
  const staleBinding = await toggle();
  f.group.id = 'replacement';
  await staleBinding.commit!(f.ctx);
  const denied = await toggle();
  f.access.valid = false;
  await denied.commit!(f.ctx);
  f.access.valid = true;
  assert.equal(f.writes.length, 0);
  const preview = await toggle();
  assert.match((await preview.commit!(f.ctx)).title, /已保存/u);
  assert.deepEqual(f.permissions.snapshot.groups[0].members, [{ userId: 'ou_member', denied: ['cancel', 'attachments'] }]);
  const whole = await f.open('admin group oc_bound all documents');
  await whole.commit!(f.ctx);
  assert.deepEqual(f.permissions.snapshot.groups[0].denied, []);
  assert.deepEqual(f.permissions.snapshot.groups[1], { chatId: 'oc_other', denied: ['tools'], members: [] });
  assert.deepEqual(f.writes, ['permissions.groups.save', 'permissions.groups.save']);
});

test('restart requires both global scheduler idle and no active workflow in another session; success is acceptance only', async () => {
  const f = fixture();
  // Core applies its cross-session busy check to this exact canonical command only.
  assert.equal((await f.open('admin restart extra')).commit, undefined);
  const invoke = async (ctx: PanelContext) => (await f.open('admin restart')).commit!(ctx);
  await invoke({ ...f.ctx, restartIdle: undefined });
  f.access.idle = false;
  await invoke(f.ctx);
  f.access.idle = true;
  f.access.valid = false;
  await invoke(f.ctx);
  f.access.valid = true;
  const other = ledger.startWorkflowRun({ sessionId: 'another-session', channelType: 'feishu', chatId: 'oc_else', prompt: 'private' });
  assert.match((await invoke(f.ctx)).title, /暂未重启/u);
  ledger.completeWorkflowRun(other.id);
  assert.deepEqual(f.restarts, []);
  assert.match((await invoke(f.ctx)).title, /请求已受理/u);
  assert.deepEqual(f.restarts, [{ requestedBy: { channelType: 'feishu', chatId: actor.chatId, userId: actor.userId, messageId: actor.messageId } }]);
});

test('only the selected built-in reply style can be saved, with exact readback and no secret projection', async () => {
  const f = fixture();
  const open = () => f.open('admin presets 0');
  const before = fs.readFileSync(f.configPath, 'utf8');
  assert.equal((await f.open('admin presets 8')).commit, undefined);
  const stale = await open();
  assert.ok(stale.commit);
  f.presets[0].value = '更新的预设';
  await stale.commit(f.ctx);
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before);
  const current = await open();
  const saved = await current.commit!(f.ctx);
  assert.match(saved.title, /已保存/u);
  assert.match(saved.text, /重启/u);
  assert.doesNotMatch(JSON.stringify([current, saved]), /private-draft|do-not-echo/u);
  const updated = fs.readFileSync(f.configPath, 'utf8');
  assert.ok(updated.includes('更新的预设'));
  assert.ok(updated.includes('CTI_CODEX_API_KEY=do-not-echo'));
  assert.equal(f.restarts.length, 0);
});

function taskFixture() {
  const { ctx, access } = fixture();
  const task = makeScheduledTask({ id: 'task_private', name: 'secret: hidden-name',
    delivery: { channelType: 'feishu', chatType: 'group', chatId: 'oc_private_test_group', mode: 'summary' } });
  const state = { taskId: task.id, runningRunId: '', lastExecutionStatus: 'ok', lastDeliveryStatus: 'failed' };
  const writes: { action: string; version?: number; run?: string }[] = [];
  const mutation = (action: string): ScheduledTaskActionHost['cancelRun'] => async input => {
    assert.deepEqual(input.actor, scheduleActor);
    assert.equal(input.taskId, task.id);
    writes.push({ action, version: input.expectedVersion, run: input.runId });
    if (action === 'pause' || action === 'resume') {
      task.version++;
      task.enabled = action === 'resume';
    }
    return { ok: true, taskId: task.id };
  };
  const host: ScheduledTaskActionHost = {
    list: async () => ({ ok: true, tasks: Array.from({ length: 13 }, (_, index) => ({ ...task, id: 'item_' + index })) }),
    get: async () => ({ ok: true, ...structuredClone({ task, state }) }),
    history: async ({ limit }) => {
      assert.equal(limit, 6);
      return { ok: true, runs: [
        makeScheduledRun({ taskId: task.id, executionStatus: 'ok', deliveryStatus: 'failed', error: 'private-error' }),
        makeScheduledRun({ taskId: 'foreign', executionStatus: 'cancelled' }),
      ] };
    },
    pause: input => mutation('pause')({ ...input, runId: '' }),
    resume: input => mutation('resume')({ ...input, runId: '' }),
    runNow: input => mutation('runNow')({ ...input, runId: '' }),
    cancelRun: mutation('cancelRun'),
    create: async () => assert.fail('unexpected create'), delete: async () => assert.fail('unexpected delete'),
    retryDelivery: async () => assert.fail('unexpected delivery'),
  };
  return { ctx, access, task, state, writes, host, open: (op: string) => tasksPage(ctx, 'tasks ' + op + ' ' + task.id, host) };
}

test('task pages bound actions, sanitize titles, and keep execution and delivery separate', async () => {
  const f = taskFixture();
  const page = await tasksPage(f.ctx, 'tasks page 2', f.host);
  assert.equal(page.actions?.length, 8);
  const detail = await f.open('show');
  const history = await f.open('history');
  for (const result of [detail, history]) assert.match(result.text, /执行：成功 · 投递：失败/u);
  assert.match(detail.text, /群聊/u);
  assert.doesNotMatch(JSON.stringify([page, detail, history]), /private-error|hidden-name|oc_private_test_group|已取消|执行：取消/u);
  assert.equal((await f.open('delete')).commit, undefined);
  assert.equal((await f.open('retryDelivery')).commit, undefined);
  assert.equal(f.writes.length, 0);
});

test('task confirmation pins version and active run; pause and resume require readback, run and cancellation only acknowledge acceptance', async () => {
  const f = taskFixture();
  const stale = await f.open('pause');
  f.task.version++;
  await stale.commit!(f.ctx);
  const denied = await f.open('runNow');
  f.access.valid = false;
  await denied.commit!(f.ctx);
  f.access.valid = true;
  const pause = await f.open('pause');
  assert.equal(f.writes.length, 0);
  assert.match((await pause.commit!(f.ctx)).title, /已暂停/u);
  assert.equal((await f.open('runNow')).commit, undefined);
  assert.equal((await f.open('show')).actions?.some(a => a.command.includes('runNow')), false);
  assert.match((await (await f.open('resume')).commit!(f.ctx)).title, /已恢复/u);
  const start = await (await f.open('runNow')).commit!(f.ctx);
  assert.match(start.title, /已受理/u);
  f.state.runningRunId = 'run-one';
  const cancel = await f.open('cancelRun');
  f.state.runningRunId = 'run-two';
  await cancel.commit!(f.ctx);
  assert.equal((await f.open('runNow')).commit, undefined);
  assert.match((await (await f.open('cancelRun')).commit!(f.ctx)).title, /已受理/u);
  assert.deepEqual(f.writes, [
    { action: 'pause', version: 2, run: '' }, { action: 'resume', version: 3, run: '' },
    { action: 'runNow', version: 4, run: '' }, { action: 'cancelRun', version: 4, run: 'run-two' },
  ]);
  f.host.pause = async () => ({ ok: true, taskId: f.task.id });
  assert.match((await (await f.open('pause')).commit!(f.ctx)).title, /未核实/u);
});

test('real scheduled task host rejects stale expectedVersion before queueing, mutation, or cancellation; manual starts return before execution finishes', async t => {
  const taskId = 'task_versioned';
  const now = () => '2026-07-18T08:00:00.000Z';
  const store = createFileScheduledTaskStore(fs.mkdtempSync(path.join(folder, 'task-')), { now, idFactory: () => taskId });
  let executed = 0;
  let aborted = false;
  const service = createScheduledTaskService({ store, now, execute: async ({ signal }) => {
    executed++;
    assert.ok(signal);
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    aborted = true;
    return { executionStatus: 'cancelled', deliveryStatus: 'not_requested' };
  } });
  t.after(() => service.stopActiveRuns('fixture closed'));
  const host = createBridgeScheduledTaskActionHost({ store, service });
  const created = await host.create({
    actor: scheduleActor, name: '离线计划', taskAction: { kind: 'notify', text: 'fixture' },
    schedule: { kind: 'cron', expression: '30 10 * * 1-5', timezone: 'Asia/Shanghai' },
    executionContext: { sourceSessionId: 'original', workspaceMode: 'none' },
    delivery: { mode: 'none', target: { channelType: 'feishu', chatId: actor.chatId, chatType: 'p2p' } },
  });
  assert.equal(created.taskId, taskId);
  const version = (await store.getTask(taskId))!.version;
  const stale = { taskId, actor: scheduleActor, expectedVersion: version + 1 };
  for (const op of ['pause', 'resume', 'runNow'] as const) {
    const result = await host[op](stale);
    assert.equal(result.ok, false);
    assert.match(result.error || '', /版本/u);
  }
  assert.equal(executed, 0);
  assert.equal((await store.getTask(taskId))?.version, version);
  assert.deepEqual(await store.listRuns(taskId, 10), []);
  const current = { ...stale, expectedVersion: version };
  const timeout = setTimeout(() => service.stopActiveRuns('not admitted in time'), 3000);
  try {
    assert.equal((await host.runNow(current)).ok, true);
    assert.equal(executed, 1);
    assert.equal(aborted, false);
    const runId = (await store.getState(taskId))?.runningRunId;
    assert.ok(runId);
    const refused = await host.cancelRun({ ...stale, runId });
    assert.equal(refused.ok, false);
    assert.match(refused.error || '', /版本/u);
    assert.equal(aborted, false);
    assert.equal((await host.cancelRun({ ...current, runId })).ok, true);
    for (let i = 0; i < 100 && (await store.getState(taskId))?.runningRunId; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(aborted, true);
    assert.equal((await store.listRuns(taskId, 1))[0].executionStatus, 'cancelled');
  } finally { clearTimeout(timeout); }
});
