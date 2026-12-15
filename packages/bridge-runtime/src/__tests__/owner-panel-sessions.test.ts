import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { PanelContext } from '../owner-panel/types.js';
import type { BridgeSession } from 'claude-to-im/host';

// Always isolate before importing Runtime (including when the file is run outside the package harness).
const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cti-session-panel-')));
const root = path.join(folder, 'state');
process.env.CTI_HOME = root;
process.env.CODEX_HOME = path.join(folder, 'codex');
const { configToSettings, loadConfig, CTI_HOME } = await import('../config.js');
const { JsonFileStore } = await import('../store.js');
const { sessionsPage } = await import('../owner-panel/sessions.js');
const ledger = await import('../workflow-status.js');
assert.equal(CTI_HOME, root);
after(() => {
  assert.equal(path.dirname(folder), fs.realpathSync.native(os.tmpdir()));
  assert.match(path.basename(folder), /^cti-session-panel-[a-z0-9]{6}$/iu);
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
});

function fixture() {
  const base = fs.mkdtempSync(path.join(folder, 'fixture-'));
  const original = path.join(base, 'original'), other = path.join(base, 'other');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(original);
  fs.mkdirSync(other);
  const configPath = path.join(root, 'config.env');
  const registry = path.join(root, 'project-registry.json');
  fs.writeFileSync(configPath, [
    'CTI_RUNTIME=codex', 'CTI_DEFAULT_WORKDIR=' + other, 'CTI_PROJECT_REGISTRY_PATH=' + registry,
    'CTI_MEMORY_REPO_DIR=' + path.join(root, 'memory'), 'CTI_UPLOAD_CACHE_DIR=' + path.join(root, 'uploads'),
  ].join('\n'), 'utf8');
  const register = (enabled = true) => fs.writeFileSync(registry, JSON.stringify({
    schema: 'codex-im-suite/project-registry/v1',
    projects: [original, other].map((workspaceRoot, i) => ({
      workspaceRoot, id: i ? 'second' : 'first', displayName: '工程 ' + i, type: 'generic',
      accessMode: i ? 'read_only' : 'read_write', enabled: i ? enabled : true,
    })),
  }));
  register();
  const config = loadConfig({ configPath, requireExisting: true });
  const restart = () => new JsonFileStore(configToSettings(config));
  const store = restart();
  const actor = { channel: 'feishu' as const, userId: 'ou_original', chatId: 'oc_private_' + randomUUID(), messageId: 'om_source' };
  const create = (cwd = original) => store.createSession('name', 'model', undefined, cwd, 'ask');
  const first = create();
  const bind = (session: BridgeSession, chatId = actor.chatId, chatType = 'p2p') => store.upsertChannelBinding({
    channelType: 'feishu', chatId, chatType, codepilotSessionId: session.id, sdkSessionId: 'sdk-old',
    workingDirectory: session.working_directory, mode: 'ask', model: session.model,
  });
  const initial = bind(first);
  const context = (liveStore = store) => {
    const binding = liveStore.getChannelBinding('feishu', actor.chatId)!;
    return {
      store: liveStore, config, root, signal: new AbortController().signal, valid: () => true,
      request: { actor, root: binding.workingDirectory, bindingId: binding.id, sessionId: binding.codepilotSessionId },
    } as PanelContext;
  };
  const card = (session: BridgeSession, chatId = actor.chatId, purpose = 'streaming_card') => store.insertOutboundRef({
    channelType: 'feishu', chatId, codepilotSessionId: session.id, platformMessageId: 'om_' + randomUUID(), purpose,
  });
  const workflow = (session: BridgeSession, userId = actor.userId, chatId = actor.chatId, finish = true) => {
    const run = ledger.startWorkflowRun({ channelType: 'feishu', chatId, sessionId: session.id, prompt: 'private-contents' });
    ledger.recordWorkflowRecoveryInfo(run.id, {
      channelType: 'feishu', chatId, userId, messageId: 'om_history', prompt: 'private-contents',
      workingDirectory: session.working_directory, permissionMode: 'default',
    });
    if (finish) ledger.completeWorkflowRun(run.id);
    return run;
  };
  return { store, actor, initial, first, original, other, register, create, bind, restart, context, workflow, card };
}

test('only this private chat’s verified legacy workflows and native cards are selectable, never shared projects or ambiguous sessions', async () => {
  const f = fixture();
  const old = f.create(f.other), cardOnly = f.create();
  f.workflow(old);
  f.card(old);
  f.card(cardOnly);
  const foreign = [f.create(), f.create(), f.create(), f.create(), f.create(), f.create()];
  f.card(foreign[1], f.actor.chatId, 'response');
  f.workflow(foreign[2], 'ou_other');
  f.card(foreign[2]);
  f.workflow(foreign[3], f.actor.userId, 'oc_group');
  f.workflow(foreign[4]);
  f.bind(foreign[4], 'oc_group', 'group');
  f.card(foreign[5]);
  f.card(foreign[5], 'oc_other');
  const history = await sessionsPage(f.context(), 'sessions');
  assert.equal(history.actions?.length, 3);
  assert.match(history.text, /second · 询问/u);
  assert.match(history.text, /first · 计划/u);
  assert.ok(!history.text.includes('private-contents'));
  for (const session of foreign) {
    assert.ok(!history.text.includes(session.id.slice(0, 8)));
    assert.equal((await sessionsPage(f.context(), 'sessions switch ' + session.id)).commit, undefined);
  }
  assert.equal((await sessionsPage(f.context(), 'sessions switch ../other')).commit, undefined);
  assert.ok((await sessionsPage(f.context(), 'sessions switch ' + old.id.slice(0, 8))).commit);
});

test('menu, confirmation and reload use the first useful private user topic; duplicate titles never choose the destination', async t => {
  const f = fixture();
  const a = f.create(), b = f.create();
  for (const session of [a, b]) {
    f.workflow(session);
    f.store.addMessage(session.id, 'assistant', '助手回复不能做标题');
    for (const text of ['/sessions', '你好', '可以', '请问如何创建文本文件？', '修改另外一个问题'])
      f.store.addMessage(session.id, 'user', text);
  }
  const restored = f.restart();
  const read = t.mock.method(restored, 'getMessages', () => assert.fail('menu must not compact history'));
  const ctx = f.context(restored);
  const list = await sessionsPage(ctx, 'sessions');
  assert.equal(list.text.match(/如何创建文本文件/gu)?.length, 2);
  assert.doesNotMatch(list.text, /助手回复|修改另外|private-contents|请问/u);
  const buttons = list.actions!.filter(a => a.label.includes('如何创建文本文件'));
  assert.equal(buttons.length, 2);
  assert.notEqual(buttons[0].label, buttons[1].label);
  const preview = await sessionsPage(ctx, buttons.find(button => button.command.endsWith(b.id))!.command);
  assert.ok(preview.text.startsWith('如何创建文本文件\n') && preview.text.includes(b.id.slice(0, 8)));
  assert.equal((await preview.commit!(ctx)).text, preview.text.split('\n').slice(0, 2).join('\n'));
  const after = f.context(f.restart());
  assert.equal(after.request.sessionId, b.id);
  assert.match((await sessionsPage(after, 'sessions')).text, /^当前：如何创建文本文件/u);
  const fresh = await sessionsPage(after, 'sessions new');
  assert.doesNotMatch(fresh.text, /创建文本文件/u);
  assert.match((await fresh.commit!(after)).text, /^新会话\n/u);
  assert.equal(read.mock.callCount(), 0);
});

test('titles reject the entire sensitive turn and metadata, omit conflicting users and do not grant project access', async () => {
  const f = fixture();
  const mine = f.create(), foreign = f.create(), retired = f.create(path.join(folder, 'retired'));
  f.card(mine);
  f.card(foreign);
  f.workflow(foreign, 'ou_other');
  f.card(retired);
  f.store.addMessage(retired.id, 'user', '旧项目地形优化');
  f.store.addMessage(foreign.id, 'user', '别人的标题');
  f.store.addMessage(f.first.id, 'user', '未经核验的当前会话');
  for (const text of ['<!--files:[{"name":"保密附件"}]-->附件描述', '[[CTI_SUMMARY]] 历史摘要',
    '只截第一句也不行\nＡＰＩ＿ＫＥＹ＝abcd', '手机号 13800000000', '查找 C:\\Users\\demo',
    '检查 https://example.com', '账户 ou_exampleid', '设备码是 abc', '看看这个\u202e标题', '参考 /etc/hosts',
    '帮我分析渲染效果' + '𠮷'.repeat(30)]) f.store.addMessage(mine.id, 'user', text);
  const list = await sessionsPage(f.context(), 'sessions');
  assert.doesNotMatch(JSON.stringify(list), /别人的|未经核验|保密附件|附件描述|历史摘要|只截第一句|手机号|查找|检查|账户|设备码|看看|参考/u);
  assert.match(list.text, /旧项目地形优化\n项目未登记/u);
  assert.ok(!list.actions!.some(action => action.command.endsWith(retired.id)));
  assert.equal((await sessionsPage(f.context(), 'sessions switch ' + retired.id)).commit, undefined);
  const title = list.text.split('\n').find(line => line.includes('分析渲染效果'))!.replace(/^\d+\. /u, '');
  assert.equal(Array.from(title).length, 28);
  assert.ok(title.endsWith('…') && !/[\p{Cs}]/u.test(title));
});

test('broken, oversized, duplicate-key and linked histories degrade individually without changing any bytes', async () => {
  const f = fixture();
  const files: string[] = [];
  const trap = path.join(folder, 'trap.json');
  fs.writeFileSync(trap, JSON.stringify([{ role: 'user', content: '不应读取链接' }]));
  for (const data of [null, Buffer.from([0xff, 0x80]), '[{"role":"assistant","role":"user","content":"禁止重复字段"}]',
    JSON.stringify([{ role: 'user', content: '超大记录' }, { role: 'assistant', content: 'a'.repeat(256 * 1024) }])]) {
    const old = f.create();
    f.card(old);
    const file = path.join(root, 'data', 'messages', old.id + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (data === null) fs.linkSync(trap, file);
    else fs.writeFileSync(file, data);
    files.push(file);
  }
  const before = files.map(file => fs.readFileSync(file));
  const normal = f.create();
  f.card(normal);
  f.store.addMessage(normal.id, 'user', '检查任务进度');
  const list = await sessionsPage(f.context(), 'sessions');
  assert.match(list.text, /检查任务进度/u);
  assert.doesNotMatch(JSON.stringify(list), /不应读取|禁止重复|超大记录/u);
  assert.equal(list.actions!.length, 6);
  assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
});

test('confirmed new session preserves non-default project and mode; SDK is cleared and both sessions survive restart', async () => {
  const f = fixture();
  f.store.recordPrivateSessionOrigin(f.initial.id, f.first.id, f.actor.chatId, f.actor.userId);
  f.store.updateSdkSessionId(f.first.id, 'sdk-first');
  f.store.addMessage(f.first.id, 'user', 'private-contents');
  const ctx = f.context();
  const preview = await sessionsPage(ctx, 'sessions new');
  assert.ok(preview.commit);
  assert.equal(f.restart().getChannelBinding('feishu', f.actor.chatId)?.codepilotSessionId, f.first.id);
  assert.equal((await preview.commit(ctx)).title, '已新建会话');
  const restored = f.restart();
  const next = restored.getChannelBinding('feishu', f.actor.chatId)!;
  assert.notEqual(next.codepilotSessionId, f.first.id);
  assert.equal(next.workingDirectory, f.original);
  assert.equal(next.mode, 'ask');
  assert.equal(next.sdkSessionId, '');
  assert.deepEqual(restored.getMessages(next.codepilotSessionId).messages, []);
  assert.match((await sessionsPage(f.context(restored), 'sessions')).text, new RegExp(f.first.id.slice(0, 8)));
  const back = await sessionsPage(f.context(restored), 'sessions switch 1');
  assert.ok(back.commit);
  assert.equal((await back.commit(f.context(restored))).title, '已切换会话');
  const final = f.restart();
  assert.equal(final.getChannelBinding('feishu', f.actor.chatId)?.codepilotSessionId, f.first.id);
  assert.equal(final.getChannelBinding('feishu', f.actor.chatId)?.sdkSessionId, '');
  assert.equal(final.getMessages(f.first.id).messages[0].content, 'private-contents');
  assert.ok((await sessionsPage(f.context(final), 'sessions switch ' + next.codepilotSessionId)).commit);
  assert.equal((await preview.commit(ctx)).title, '未切换会话');
});

test('target lock, workflow, membership, actor, permission and directory changes invalidate a confirmation', async () => {
  const f = fixture();
  const target = f.create(f.other);
  f.workflow(target);
  const ctx = f.context();
  const confirmation = async () => {
    const action = await sessionsPage(ctx, 'sessions switch 1');
    assert.ok(action.commit);
    return action.commit;
  };
  const denied = async (live = ctx, pending = confirmation()) => {
    assert.equal((await (await pending)(live)).title, '未切换会话');
    assert.equal(f.context().request.sessionId, f.first.id);
  };
  assert.ok(f.store.acquireSessionLock(target.id, 'other', 'busy', 60));
  await denied();
  f.store.releaseSessionLock(target.id, 'other');
  const run = f.workflow(target, f.actor.userId, f.actor.chatId, false);
  await denied();
  ledger.completeWorkflowRun(run.id);
  await denied({ ...ctx, valid: () => false });
  await denied({ ...ctx, request: { ...ctx.request, actor: { ...ctx.request.actor, userId: 'ou_other' } } });
  assert.ok(f.store.acquireSessionLock(target.id, 'probe', 'after-failure', 60));
  f.store.releaseSessionLock(target.id, 'probe');
  const policyChange = await confirmation();
  f.register(false);
  await denied(ctx, Promise.resolve(policyChange));
  f.register();
  const moved = await confirmation(), replaced = await confirmation();
  fs.renameSync(f.other, path.join(path.dirname(f.other), 'moved'));
  await denied(ctx, Promise.resolve(moved));
  fs.mkdirSync(f.other);
  await denied(ctx, Promise.resolve(replaced));
  f.workflow(target, 'ou_other');
  assert.equal((await sessionsPage(ctx, 'sessions switch 1')).commit, undefined);
});

test('only a fresh binding can record a workspace origin; a later mode change survives another workspace switch', async () => {
  const f = fixture();
  const record = () => f.store.recordPrivateSessionOrigin(f.initial.id, f.first.id, f.actor.chatId, f.actor.userId);
  f.bind(f.first);
  record();
  assert.equal(f.store.privateSessionOrigins(f.actor.chatId, f.actor.userId).some(row => row.id === f.first.id || row.owned), false);
  const next = f.create();
  const binding = f.bind(next);
  f.store.recordPrivateSessionOrigin(binding.id, next.id, f.actor.chatId, f.actor.userId);
  f.store.updateChannelBinding(binding.id, { mode: 'plan' });
  f.bind(f.create(f.other));
  const ctx = f.context(f.restart());
  assert.match((await sessionsPage(ctx, 'sessions')).text, /first · 计划/u);
  assert.equal((await sessionsPage({ ...ctx, request: { ...ctx.request,
    actor: { ...ctx.request.actor, userId: 'ou_intruder' } } }, 'sessions switch ' + next.id)).commit, undefined);
});

test('workspace provenance cannot be assigned after restart; missing current directory never falls back to default', async () => {
  const f = fixture();
  const reloaded = f.restart();
  reloaded.recordPrivateSessionOrigin(f.initial.id, f.first.id, f.actor.chatId, f.actor.userId);
  assert.equal(reloaded.privateSessionOrigins(f.actor.chatId, f.actor.userId).some(row => row.id === f.first.id || row.owned), false);
  const target = f.create(f.other);
  f.workflow(target);
  fs.renameSync(f.original, path.join(path.dirname(f.original), 'gone'));
  assert.equal((await sessionsPage(f.context(), 'sessions new')).commit, undefined);
  const recovery = await sessionsPage(f.context(), 'sessions switch 1');
  assert.ok(recovery.commit);
  assert.equal((await recovery.commit(f.context())).title, '已切换会话');
  assert.equal(f.context().request.sessionId, target.id);
  assert.equal(f.context().request.root, f.other);
  assert.equal((await sessionsPage(f.context(), 'sessions switch ' + f.first.id)).commit, undefined);
});

test('session page buttons remain bounded and a numbered preview is pinned to the original session', async () => {
  const f = fixture();
  for (let i = 0; i < 13; i++) f.card(f.create());
  const ctx = f.context();
  const page = await sessionsPage(ctx, 'sessions page 2');
  assert.equal(page.actions?.length, 8);
  const target = page.actions![1].command.split(' ').at(-1);
  const preview = await sessionsPage(ctx, 'sessions switch 6');
  assert.ok(preview.commit);
  f.card(f.create());
  assert.equal((await preview.commit(ctx)).title, '已切换会话');
  assert.equal(f.context().request.sessionId, target);
});
