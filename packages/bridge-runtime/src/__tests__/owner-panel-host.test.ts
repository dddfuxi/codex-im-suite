import assert from 'node:assert/strict';
import child from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { OwnerProjectRequest, ScheduledTaskActionHost } from 'claude-to-im/host';
import type { PanelContext } from '../owner-panel/types.js';

// Bind the imported Runtime, store, workflow ledger and all discovery directories
// to the same disposable installation, even outside the package runner.
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cti-owner-panel-')));
const root = path.join(base, 'state'), home = path.join(base, 'codex'), suite = path.join(base, 'suite');
const project = path.join(base, 'project'), configPath = path.join(root, 'config.env');
const permissionFile = path.join(root, 'data', 'permissions.json');
const env = { CTI_HOME: root, CODEX_HOME: home, CTI_CODEX_GLOBAL_HOME: home, CODEX_IM_SUITE_ROOT: suite,
  CTI_CODEX_HOME: path.join(root, 'runtime', 'codex-home'), CTI_CODEX_OFFICIAL_HOME: path.join(root, 'runtime', 'codex-official'),
  CTI_CODEX_EXTERNAL_HOME: path.join(root, 'runtime', 'codex-external'), CTI_CODEX_LOCAL_PRIMARY_HOME: path.join(root, 'runtime', 'codex-local') };
const originalEnv = Object.keys(env).map(key => [key, process.env[key]] as const);
Object.assign(process.env, env);
for (const directory of [project, home, suite, path.dirname(permissionFile)]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(suite, 'suite.manifest.json'), '{}');
const { CTI_HOME, configToSettings, loadConfig } = await import('../config.js');
const { JsonFileStore } = await import('../store.js');
const { createOwnerPanelHost } = await import('../owner-panel/host.js');
assert.equal(CTI_HOME, root);
const changed = /owner_panel_context_changed/u;
const noCall = () => assert.fail('unexpected process or network request');
const fresh = () => new AbortController().signal;
const text = () => fs.readFileSync(configPath, 'utf8');
beforeEach(t => {
  assert.ok('mock' in t);
  const spawn = t.mock.method(child, 'spawn', noCall);
  const fetch = t.mock.method(globalThis, 'fetch', noCall);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    assert.equal(spawn.mock.callCount() + fetch.mock.callCount(), 0);
  });
});
after(() => {
  for (const [key, v] of originalEnv) if (v === undefined) delete process.env[key]; else process.env[key] = v;
  assert.equal(path.dirname(fs.realpathSync.native(base)), fs.realpathSync.native(os.tmpdir()));
  assert.match(path.basename(base), /^cti-owner-panel-[A-Za-z0-9]{6}$/u);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

function fixture() {
  const actor = { channel: 'feishu' as const, userId: 'ou_owner', chatId: 'oc_' + randomUUID(), messageId: 'om_open' };
  const authorize = (role = 'owner') => fs.writeFileSync(permissionFile, JSON.stringify({
    protocol: 'cti-permissions/v1', subjects: [{ channelType: 'feishu', userId: actor.userId, role }],
  }));
  authorize();
  fs.writeFileSync(configPath, [
    'CTI_RUNTIME=codex', 'CTI_CODEX_MODEL_SOURCE=official', 'CTI_FEISHU_OWNER_USERS=' + actor.userId,
    'CTI_DEFAULT_WORKDIR=' + project, 'CTI_MEMORY_REPO_DIR=' + path.join(root, 'memory'),
    'CTI_UPLOAD_CACHE_DIR=' + path.join(root, 'uploads'), 'CTI_CODEX_API_KEY=fixture-private-key',
    'CTI_BRIDGE_PROCESSING_TIMEOUT_MS=300000', '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(root, 'project-registry.json'), JSON.stringify({ schema: 'codex-im-suite/project-registry/v1',
    projects: [{ workspaceRoot: project, id: 'panel-project', displayName: '项目', enabled: true, type: 'generic', accessMode: 'read_only' }] }));
  const config = loadConfig({ configPath, requireExisting: true });
  const store = new JsonFileStore(configToSettings(config));
  const session = store.createSession('private name', 'fixture-model', undefined, project, 'ask');
  const binding = store.upsertChannelBinding({ channelType: 'feishu', chatId: actor.chatId, chatType: 'p2p',
    codepilotSessionId: session.id, workingDirectory: project, mode: 'ask', model: session.model, sdkSessionId: 'sdk-private' });
  const request: OwnerProjectRequest = { actor, bindingId: binding.id, sessionId: session.id, root: project };
  const daemon = new AbortController();
  const restart: unknown[] = [];
  const state = { idle: async () => false, list: async () => ({ ok: true, tasks: [] }) };
  const options = {
    root, store, config, signal: daemon.signal, lifecycle: {} as PanelContext['lifecycle'], registry: {} as PanelContext['registry'],
    tasks: { list: () => state.list() } as unknown as ScheduledTaskActionHost, restartIdle: () => state.idle(),
    bridge: { scheduleRestart: async (input: unknown) => { restart.push(input); return { ok: true }; } },
  };
  const host = createOwnerPanelHost(options);
  const open = (command: string, signal = fresh()) => host.open(request, command, signal);
  const preview = () => open('settings set bridgeProcessingTimeoutMs 90000');
  return { actor, authorize, binding, daemon, host, open, options, preview, request, restart, session, state, store };
}

test('the eight private home actions navigate to their real domains without locks, service calls or exposed credentials', async t => {
  const f = fixture();
  const before = text();
  const lock = t.mock.method(f.store, 'acquireSessionLock');
  const menu = await f.open('home');
  assert.ok(menu.current());
  assert.match(menu.text, /panel-project.*问答/u);
  const titles = new Map([
    ['sessions', /我的会话/u], ['models', /模型与推理/u], ['settings', /全局设置/u], ['tasks', /计划任务/u],
    ['admin', /管理与服务/u], ['mcp', /MCP/u], ['skills', /Skill/u], ['plugins', /Plugin/u],
  ]);
  assert.deepEqual(new Set(menu.actions?.map(item => item.command)), new Set(titles.keys()));
  for (const { command } of menu.actions!) {
    const page = await f.open(command);
    assert.match(page.title, titles.get(command)!, command);
    assert.ok(page.current() && !page.confirm && (page.actions?.length ?? 0) <= 8);
    assert.doesNotMatch(JSON.stringify(page), /fixture-private-key|cti-owner-panel-|sdk-private|private name/u);
  }
  const form = await f.open('settings');
  const edit = await f.open(form.actions!.find(a => a.command.endsWith('bridgeProcessingTimeoutMs'))!.command);
  const preview = await f.open(edit.actions!.find(a => a.command.endsWith(' 180000'))!.command);
  assert.ok(preview.confirm);
  assert.equal(text(), before);
  assert.equal(lock.mock.callCount(), 0);
  assert.equal(f.restart.length, 0);
});

test('private panel rejects impersonation, wrong binding, group, wrong roots, malformed permissions and closed daemon', async () => {
  const f = fixture();
  const before = text();
  for (const patch of [{ userId: 'ou_other' }, { chatId: 'oc_other' }, { messageId: 'not-native' }]) {
    await assert.rejects(f.host.open({ ...f.request, actor: { ...f.actor, ...patch } }, 'home', fresh()), changed);
  }
  for (const patch of [{ bindingId: 'other' }, { sessionId: 'other' }, { root: path.dirname(project) }, { root: '.' }]) {
    await assert.rejects(f.host.open({ ...f.request, ...patch }, 'home', fresh()), changed);
  }
  f.store.updateChannelBinding(f.binding.id, { chatType: 'group' });
  await assert.rejects(f.open('home'), changed);
  f.store.updateChannelBinding(f.binding.id, { chatType: 'p2p' });
  await assert.rejects(createOwnerPanelHost({ ...f.options, root: home }).open(f.request, 'home', fresh()), changed);
  for (const role of ['viewer', 'operator']) {
    f.authorize(role);
    await assert.rejects(f.open('home'), changed);
  }
  fs.writeFileSync(permissionFile, '{invalid');
  await assert.rejects(f.open('home'), changed);
  f.authorize();
  await assert.rejects(f.open('home', AbortSignal.abort()), changed);
  await assert.rejects(f.open('settings\nset other'), changed);
  f.daemon.abort();
  await assert.rejects(f.open('home'), changed);
  assert.equal(text(), before);
});

test('confirmation revalidates policy, identity, working directory, runtime and session before taking its lock', async () => {
  for (const change of ['role', 'binding', 'session', 'mode', 'fingerprint', 'provider', 'workspace', 'state-root', 'daemon']) {
    const f = fixture();
    const before = text();
    const page = await f.preview();
    assert.ok(page.current() && page.confirm);
    try {
      if (change === 'role') f.authorize('viewer');
      if (change === 'binding') f.store.updateChannelBinding(f.binding.id, { active: false });
      if (change === 'session') f.store.updateChannelBinding(f.binding.id, { codepilotSessionId: 'another' });
      if (change === 'mode') f.store.updateChannelBinding(f.binding.id, { mode: 'code' });
      if (change === 'fingerprint') f.store.updateChannelBinding(f.binding.id, { bridgeFingerprint: 'next' });
      if (change === 'provider') f.store.updateSessionProviderId(f.session.id, 'different');
      if (change === 'workspace') f.store.updateChannelBinding(f.binding.id, { workingDirectory: suite });
      if (change === 'state-root') process.env.CTI_HOME = suite;
      if (change === 'daemon') f.daemon.abort();
      assert.equal(page.current(), false, change);
      await assert.rejects(page.confirm.run(fresh()), changed, change);
      assert.equal(text(), before, change);
    } finally { process.env.CTI_HOME = root; }
  }
});

test('one confirmed write uses the original session lock and rereads settings; competing and replayed receipts cannot write', async t => {
  const f = fixture();
  const before = text();
  const first = await f.preview();
  const stale = await f.open('settings set bridgeProcessingTimeoutMs 60000');
  const acquire = t.mock.method(f.store, 'acquireSessionLock');
  const release = t.mock.method(f.store, 'releaseSessionLock');
  assert.equal(text(), before);
  const result = await first.confirm!.run(fresh());
  assert.match(result.title, /已保存/u);
  assert.ok(result.current());
  assert.equal(acquire.mock.callCount(), 1);
  const [id, token, holder] = acquire.mock.calls[0].arguments;
  assert.equal(id, f.session.id);
  assert.equal(holder, 'feishu-owner-panel');
  assert.deepEqual(release.mock.calls[0].arguments, [id, token]);
  assert.equal(loadConfig(configPath).bridgeProcessingTimeoutMs, 90000);
  await assert.rejects(first.confirm!.run(fresh()), changed);
  assert.equal(acquire.mock.callCount(), 1);
  assert.match((await stale.confirm!.run(fresh())).title, /未应用/u);
  assert.equal(loadConfig(configPath).bridgeProcessingTimeoutMs, 90000);
  assert.equal(release.mock.callCount(), 2);
});

test('expired, cancelled and busy confirmations do not write or take another task’s lock', async t => {
  const f = fixture();
  const before = text();
  const busy = await f.preview();
  assert.ok(f.store.acquireSessionLock(f.session.id, 'other', 'fixture-active-task', 120));
  assert.match((await busy.confirm!.run(fresh())).text, /正忙/u);
  assert.equal(f.store.acquireSessionLock(f.session.id, 'probe', 'probe', 10), false);
  f.store.releaseSessionLock(f.session.id, 'other');
  await assert.rejects(busy.confirm!.run(fresh()), changed);
  const cancelled = await f.preview();
  await assert.rejects(cancelled.confirm!.run(AbortSignal.abort()), changed);
  const old = await f.preview();
  const future = Date.now() + 300_001;
  t.mock.method(Date, 'now', () => future);
  await assert.rejects(old.confirm!.run(fresh()), changed);
  assert.equal(text(), before);
});

test('a role change while acquiring the lock or awaiting a read invalidates the operation and releases the lock', async t => {
  const f = fixture();
  const before = text();
  f.state.list = async () => {
    f.authorize('operator');
    return { ok: true, tasks: [] };
  };
  await assert.rejects(f.open('tasks'), changed);
  f.authorize();
  const pending = await f.preview();
  const acquire = f.store.acquireSessionLock.bind(f.store);
  const lock = t.mock.method(f.store, 'acquireSessionLock', (...args: Parameters<typeof acquire>) => {
    const result = acquire(...args);
    f.authorize('viewer');
    return result;
  });
  await assert.rejects(pending.confirm!.run(fresh()), changed);
  lock.mock.restore();
  assert.ok(acquire(f.session.id, 'probe', 'next-task', 10));
  f.store.releaseSessionLock(f.session.id, 'probe');
  assert.equal(text(), before);
});

test('a pending commit is exclusive until cleanup; cancellation during the idle check prevents the restart', async () => {
  const f = fixture();
  const before = text();
  let release!: (result: boolean) => void;
  const idle = new Promise<boolean>(resolve => { release = resolve; });
  f.state.idle = () => idle;
  const restart = await f.open('admin restart');
  const other = await f.preview();
  const controller = new AbortController();
  const running = restart.confirm!.run(controller.signal);
  try {
    assert.match((await other.confirm!.run(fresh())).text, /正忙/u);
    assert.equal(f.store.acquireSessionLock(f.session.id, 'probe', 'next-task', 10), false);
  } finally {
    controller.abort();
    release(true);
  }
  await assert.rejects(running, changed);
  await assert.rejects(restart.confirm!.run(fresh()), changed);
  assert.equal(f.restart.length, 0);
  assert.equal(text(), before);
  assert.ok(f.store.acquireSessionLock(f.session.id, 'probe', 'next-task', 10));
  f.store.releaseSessionLock(f.session.id, 'probe');
});
