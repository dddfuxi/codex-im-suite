import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { FeishuAdapter } from '../../lib/bridge/adapters/feishu-adapter.js';
import { projectCommand, resetProjectActions } from '../../lib/bridge/application/owner-development.js';
import { cancelPanelActions, ownerPanelCommand } from '../../lib/bridge/application/owner-panel.js';
import { _testOnly } from '../../lib/bridge/bridge-manager.js';
import { getBridgeContext, initBridgeContext } from '../../lib/bridge/context.js';
import type { BridgeStore, OwnerDevelopmentHost, OwnerPanelHost, OwnerPanelScreen, OwnerProjectAccess, OwnerProjectRequest } from '../../lib/bridge/host.js';
import type { ChannelBinding, InboundMessage, OutboundMessage, SendResult } from '../../lib/bridge/types.js';

afterEach(() => { resetProjectActions(); cancelPanelActions(); });

const actor = { channelType: 'feishu', chatType: 'p2p', chatId: 'oc_private', userId: 'ou_owner' };
const fingerprint = 'a'.repeat(64);
type Button = { behaviors: Array<{ type: string; value: { callback_data: string } }> };
type NativeAdapter = {
  running: boolean;
  handleIncomingEvent(data: unknown, live: boolean): Promise<void>;
  handleCardAction(data: unknown): Promise<unknown>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function fixture() {
  resetProjectActions();
  const settings: Record<string, string> = {
    bridge_feishu_owner_users: 'ou_owner,ou_other', bridge_delivery_rate_limit_max_messages: '0',
    bridge_default_work_dir: process.cwd(), bridge_allowed_workspace_roots: process.cwd(),
    bridge_runtime_fingerprint: 'runtime', bridge_tooling_fingerprint: 'tools',
  };
  const binding: ChannelBinding = {
    ...actor, id: 'binding-1', active: true, codepilotSessionId: 'session-1', sdkSessionId: 'sdk-1',
    workingDirectory: process.cwd(), model: '', mode: 'code', bridgeFingerprint: 'runtime', toolingFingerprint: 'tools',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const audit: string[] = [];
  const sent: OutboundMessage[] = [];
  const dedup = new Set<string>();
  const inspections: { request: OwnerProjectRequest; forPull: boolean }[] = [];
  const classified: string[] = [];
  const pulls: Parameters<OwnerDevelopmentHost['pull']>[] = [];
  const state = {
    access: { status: 'writable', projectId: 'project-a', fingerprint } as OwnerProjectAccess,
    receipt: undefined as SendResult | undefined,
    classify: async (_signal: AbortSignal) => true,
    execute: async (_signal: AbortSignal): ReturnType<OwnerDevelopmentHost['pull']> =>
      ({ status: 'updated', after: 'b'.repeat(40) }),
  };
  const host: OwnerDevelopmentHost = {
    inspect(request, forPull = false) {
      inspections.push({ request, forPull });
      if (binding.id !== request.bindingId || binding.codepilotSessionId !== request.sessionId
        || binding.workingDirectory !== request.root || !binding.active) return { status: 'changed' };
      return state.access;
    },
    classifyPull(text, signal) { classified.push(text); return state.classify(signal); },
    pull(...args) { pulls.push(args); return state.execute(args[2]); },
  };
  initBridgeContext({
    store: {
      getSetting: (key: string) => settings[key] ?? null,
      getChannelBinding: (channel: string, chat: string) => channel === 'feishu' && chat === binding.chatId ? binding : null,
      getSession: (id: string) => id === binding.codepilotSessionId ? { id, working_directory: binding.workingDirectory } : null,
      insertAuditLog: (row: { summary: string }) => audit.push(row.summary),
      insertOutboundRef() {}, checkDedup: (key: string) => dedup.has(key), insertDedup: (key: string) => dedup.add(key),
      cleanupExpiredDedup() {}, listPendingPermissionLinksByChat: () => [],
    } as unknown as BridgeStore,
    permissions: { resolvePendingPermission: () => false }, lifecycle: {}, ownerDevelopment: host,
    llm: { streamChat: () => assert.fail('an access query or pull challenge is not an unrestricted Agent turn') },
  });
  const adapter = new FeishuAdapter();
  const native = adapter as unknown as NativeAdapter;
  // Keep real ingress, callback stamping and queueing; no REST metadata fetch or persistent chat index.
  Object.assign(adapter, {
    resolveChatDisplayName: async () => 'Fixture', persistChatIndex() {}, reconcileP2pAliasBinding() {},
    syncIndexedChatHistory: async () => {},
  });
  adapter.send = async message => {
    sent.push(message);
    if (message.feishuCardJson && state.receipt) return state.receipt;
    return { ok: true, messageId: 'om_card_' + sent.length };
  };
  let serial = 0;
  const message = (text: string): InboundMessage => ({
    address: { ...actor }, text, messageId: 'om_source_' + ++serial, timestamp: Date.now(),
    feishuLivePrivateUserText: true, feishuLiveTurnUser: true,
  });
  const dispatch = async (msg: InboundMessage, internal?: 'manual_callback' | 'claimed_continuation') => {
    await _testOnly.handleMessage(adapter, msg, internal);
    return sent.at(-1)!;
  };
  const receive = async (text: string, live = true) => {
    const source = message(text);
    await native.handleIncomingEvent({
      sender: { sender_type: 'user', sender_id: { open_id: actor.userId } },
      message: { message_id: source.messageId, chat_id: actor.chatId, chat_type: 'p2p',
        message_type: 'text', content: JSON.stringify({ text }), create_time: String(source.timestamp) },
    }, live);
    const inbound = await adapter.consumeOne();
    assert.ok(inbound);
    return dispatch(inbound);
  };
  const card = () => {
    const index = sent.findLastIndex(row => !!row.feishuCardJson);
    assert.notEqual(index, -1, 'expected a native confirmation card');
    const row = sent[index];
    assert.equal(row.feishuRequireInteractive, true);
    const body = JSON.parse(row.feishuCardJson!);
    assert.equal(body.schema, '2.0');
    const buttons = (body.body.elements as (Button & { text: { content: string } })[]).filter(item => item.behaviors);
    assert.deepEqual(buttons.map(item => item.text.content), ['仅允许本次拉取', '保留未跟踪文件并拉取', '取消']);
    const [once, keep, cancel] = buttons.map(item => item.behaviors[0].value.callback_data);
    assert.match(once, /^owner-pull:once:[a-f0-9]{32}$/u);
    assert.match(keep, /^owner-pull:keep:[a-f0-9]{32}$/u);
    assert.match(cancel, /^owner-pull:cancel:[a-f0-9]{32}$/u);
    assert.ok([once, cancel].every(key => key.split(':')[2] !== keep.split(':')[2]));
    return { once, keep, cancel, id: 'om_card_' + (index + 1), row };
  };
  const event = (key: string, id: string, userId = actor.userId, chatId = actor.chatId) => ({
    context: { open_chat_id: chatId, open_message_id: id }, operator: { open_id: userId },
    action: { value: { callback_data: key, chatId: actor.chatId, open_id: actor.userId } },
  });
  const enqueue = async (data: unknown) => {
    native.running = true;
    try { await native.handleCardAction(data); } finally { native.running = false; }
    return adapter.consumeOne();
  };
  const click = async (...args: Parameters<typeof event>) => {
    const result = await enqueue(event(...args));
    assert.ok(result, 'native action should reach the local adapter queue');
    return result;
  };
  return { adapter, state, settings, binding, host, sent, audit, inspections, pulls, classified,
    message, dispatch, receive, card, event, click, enqueue };
}

test('access stays read-only, including “添加权限”; malformed parameters never enter audit or the model', async () => {
  const f = fixture();
  const original = { ...f.binding };
  for (const text of ['/access', '添加权限', '查看工作区权限', '当前项目权限']) {
    const reply = await f.receive(text);
    assert.match(reply.text, /project-a.*已登记读写/u);
    assert.match(reply.text, /没有改变权限/u);
    assert.equal(reply.feishuCardJson, undefined);
  }
  for (const command of ['/pull fixture-private-argument', '/access fixture-private-argument']) {
    assert.match((await f.receive(command)).text, /不接受/u);
  }
  assert.ok(f.inspections.length >= 4 && f.inspections.every(row => !row.forPull));
  assert.deepEqual(f.binding, original);
  assert.equal(f.pulls.length + f.classified.length, 0);
  assert.doesNotMatch(JSON.stringify([f.sent, f.audit]), /fixture-private-argument/u);
});

test('current project access questions use the native Host without planning, mutation or a permission card', async () => {
  const f = fixture();
  const original = { ...f.binding };
  const questions = ['项目能不能改读写权限', '为啥还是只读呢？', '为什么还是只读模式？', '现在是只读模式吗',
    '能不能改成读写', '项目读写权限怎么改？', '当前工作区可以写入吗？', '你能修改项目代码吗？',
    '什么情况，为啥还是只读呢', '现在怎么是只读模式，应该从哪授权或者改', '为什么当前项目还是只读？'];
  for (const question of questions) {
    const reply = await f.receive(question);
    assert.match(reply.text, /project-a.*开发模式.*已登记读写/u, question);
    assert.match(reply.text, /查权限、看状态时只读.*本轮写入/u);
    assert.equal(reply.feishuCardJson, undefined);
  }
  assert.equal(f.inspections.length, questions.length);
  assert.deepEqual(f.binding, original);
  for (const [status, expected] of [['mode', /\/mode code/u], ['read_only', /登记为只读/u],
    ['restricted', /本机策略/u], ['unregistered', /未命中/u]] as const) {
    f.state.access = { status };
    assert.match((await f.receive(questions[0])).text, expected);
  }
  assert.equal(f.pulls.length + f.classified.length, 0);
  assert.ok(f.inspections.every(row => !row.forPull));
  const count = f.inspections.length;
  await f.receive(questions[0], false);
  await f.dispatch({ ...f.message(questions[0]), address: { ...actor, userId: 'ou_viewer' } });
  await f.dispatch({ ...f.message(questions[0]), address: { ...actor, chatType: 'group' } });
  await f.dispatch({ ...f.message(questions[0]), timestamp: Date.now() - 301_000 });
  assert.equal(f.inspections.length, count);
  for (const text of ['修复只读模式 bug', '修改项目权限校验代码', '先核对权限，再改 README', '只读检查项目，不要修改',
    '飞书文档为什么只读', '另一个项目能不能改读写权限', '改成读写并执行 git pull', '你能写吗', '怎么改写', '项目可以写入吗\n修改 main.ts']) {
    assert.equal(projectCommand(text), undefined, text);
  }
});

test('an explicit pull still requires a fresh, original, unmodified private Owner message', async () => {
  const f = fixture();
  await f.receive('/pull', false);
  const original = f.message('/pull');
  for (const patch of [
    { address: { ...actor, userId: 'ou_viewer' } }, { address: { ...actor, chatType: 'group' } },
    { address: { ...actor, chatId: 'oc_other' } }, { timestamp: Date.now() - 301_000 },
    { timestamp: Date.now() + 30_000 }, { feishuLivePrivateUserText: undefined, raw: original },
  ]) await f.dispatch({ ...f.message('/pull'), ...patch });
  await f.dispatch(f.message('/pull'), 'manual_callback');
  await f.dispatch(f.message('/pull'), 'claimed_continuation');
  assert.equal(f.inspections.length + f.classified.length + f.pulls.length, 0);
  assert.ok(f.sent.every(row => !row.feishuCardJson));
});

test('natural pull requires affirmative classification; refusals and classifier failures give a safe explicit fallback', async () => {
  for (const text of ['如何执行 git pull？', '不要拉取', 'git pull origin main', '先给我一个拉取计划', '拉取后再推送']) {
    assert.equal(projectCommand(text), undefined, text);
  }
  const f = fixture();
  f.state.classify = async () => false;
  assert.match((await f.receive('帮我拉取最新代码')).text, /未执行.*\/pull/u);
  f.state.classify = async () => { throw new Error('fixture-classifier-private'); };
  assert.match((await f.receive('git pull')).text, /未执行.*\/pull/u);
  assert.ok(f.sent.every(row => !row.feishuCardJson));
  assert.doesNotMatch(JSON.stringify(f.sent), /fixture-classifier-private/u);
  f.state.classify = async () => true;
  await f.receive('请执行 git pull --ff-only');
  assert.deepEqual(f.classified, ['帮我拉取最新代码', 'git pull', '请执行 git pull --ff-only']);
  assert.equal(f.pulls.length, 0);
  const card = f.card();
  assert.match(card.row.feishuCardJson!, /仅允许本次拉取/u);
  assert.doesNotMatch(card.row.feishuCardJson!, /ou_owner|oc_private|om_source|session-1|fixture-classifier-private/u);
  assert.ok(!card.row.feishuCardJson!.includes(fingerprint));
});

test('a blocked project is not elevated and never reaches the classifier or a pull challenge', async () => {
  const f = fixture();
  for (const [status, reason] of [
    ['denied', /Owner/u], ['unregistered', /登记/u], ['changed', /变化/u], ['unavailable', /不可用/u],
    ['read_only', /只读/u], ['restricted', /策略/u], ['mode', /mode code/u],
  ] as const) {
    f.state.access = { status };
    assert.match((await f.dispatch(f.message('git pull'))).text, reason, status);
  }
  assert.ok(f.inspections.every(row => row.forPull));
  assert.ok(f.sent.every(row => !row.feishuCardJson));
  assert.equal(f.pulls.length + f.classified.length, 0);
});

test('only the native action with the actual operator, receipt, chat and original key can approve', async () => {
  const f = fixture();
  await f.receive('/pull');
  const { once, cancel, id } = f.card();
  const event = f.event(once, id);
  for (const fake of [
    { ...event, operator: {}, open_id: actor.userId },
    { ...event, context: { open_message_id: id } },
    { ...event, context: { open_chat_id: actor.chatId }, open_message_id: id },
    f.event(once + 'suffix', id),
  ]) assert.equal(await f.enqueue(fake), null);
  f.adapter.isAuthorized = () => false;
  assert.equal(await f.enqueue(event), null);
  f.adapter.isAuthorized = () => true;
  const real = await f.click(once, id);
  const forged = { ...real, address: { ...real.address } };
  const edited = await f.click(cancel, id);
  edited.callbackData = once;
  const renamed = await f.click(once, id, 'ou_other');
  renamed.address.userId = actor.userId;
  for (const invalid of [
    forged, edited, renamed, await f.click(once, id, 'ou_other'), await f.click(once, 'om_wrong_card'),
    await f.click(once, id, actor.userId, 'oc_other'),
  ]) {
    assert.match((await f.dispatch(invalid)).text, /无效|过期/u);
    assert.equal(f.pulls.length, 0);
  }
  const result = await f.dispatch(real);
  assert.equal(f.pulls.length, 1);
  assert.equal(f.classified.length, 0, 'explicit /pull must not invoke the intent classifier');
  assert.ok(f.inspections.every(row => row.forPull));
  const [request, proof] = f.pulls[0];
  assert.deepEqual(request, { actor: { channel: 'feishu', chatId: actor.chatId, userId: actor.userId, messageId: 'om_source_1' },
    bindingId: f.binding.id, sessionId: f.binding.codepilotSessionId, root: f.binding.workingDirectory });
  assert.equal(proof, fingerprint);
  assert.equal(f.pulls[0][3], false);
  assert.match(result.text, /已快进.*bbbbbbbbbb/u);
  assert.doesNotMatch(result.text, /b{11}/u);
  assert.doesNotMatch(JSON.stringify(f.audit), /owner-pull:|ou_owner|om_source_|a{64}/u);
});

test('preserving untracked files needs the original keep action, not a relabelled or copied approval', async () => {
  const f = fixture();
  await f.receive('/pull');
  const { once, keep, cancel, id } = f.card();
  const edited = await f.click(once, id);
  edited.callbackData = keep;
  const real = await f.click(keep, id);
  for (const invalid of [
    edited, { ...real }, await f.click(once.replace(':once:', ':keep:'), id),
    await f.click(cancel.replace(':cancel:', ':keep:'), id), await f.click(keep.replace(':keep:', ':once:'), id),
    await f.click(keep.replace(':keep:', ':cancel:'), id), await f.click(keep, 'om_wrong_card'),
    await f.click(keep, id, 'ou_other'), await f.click(keep, id, actor.userId, 'oc_other'),
  ]) {
    assert.match((await f.dispatch(invalid)).text, /无效|过期/u);
    assert.equal(f.pulls.length, 0);
  }
  assert.match((await f.dispatch(real)).text, /已快进/u);
  assert.equal(f.pulls.length, 1);
  assert.equal(f.pulls[0][3], true);
  assert.doesNotMatch(JSON.stringify(f.audit), /owner-pull:|ou_owner|om_source_|a{64}/u);
});

test('pull blockers explain the next action without exposing raw Git diagnostics or retrying', async () => {
  for (const [status, reason, choice, expected] of [
    ['dirty', 'untracked', 'once', /未跟踪文件.*\/pull.*保留未跟踪文件并拉取.*冲突/u],
    ['dirty', 'local_collision', 'keep', /上游.*路径.*本地.*冲突.*核对/u],
    ['failed', 'ssh_auth', 'keep', /SSH 认证未通过.*读取权限.*不要在聊天中发送密钥/u],
  ] as const) {
    const f = fixture();
    const raw = 'fixture-private-git-error';
    f.state.execute = async () => ({ status, reason, before: raw, after: raw, stderr: raw, message: raw });
    await f.receive('/pull');
    const card = f.card();
    const reply = await f.dispatch(await f.click(card[choice], card.id));
    assert.match(reply.text, expected);
    assert.doesNotMatch(JSON.stringify([f.sent, f.audit]), /fixture-private-git-error|已快进更新/u);
    assert.deepEqual(f.pulls.map(args => args[3]), [choice === 'keep']);
  }
});

test('missing or failed interactive receipts leave no usable grant, even with a plausible callback', async () => {
  for (const receipt of [{ ok: false, messageId: 'om_card_1' }, { ok: true }, { ok: true, messageId: '' }]) {
    const f = fixture();
    f.state.receipt = receipt;
    assert.match((await f.receive('/pull')).text, /未确认授权卡送达/u);
    assert.equal(f.sent.filter(row => row.feishuCardJson).length, 1, 'no duplicate card on ambiguous delivery');
    const { once, keep, id } = f.card();
    assert.match((await f.dispatch(await f.click(once, id))).text, /无效|过期/u);
    assert.match((await f.dispatch(await f.click(keep, id))).text, /无效|过期/u);
    assert.equal(f.pulls.length, 0);
  }
});

test('approval expires after five minutes and a newer receipt replaces the previous card', async t => {
  const f = fixture();
  await f.receive('/pull');
  const first = f.card();
  await f.receive('/pull');
  const second = f.card();
  assert.notEqual(first.once, second.once);
  assert.notEqual(first.keep, second.keep);
  assert.match((await f.dispatch(await f.click(first.once, first.id))).text, /无效|过期/u);
  assert.match((await f.dispatch(await f.click(first.keep, first.id))).text, /无效|过期/u);
  const future = Date.now() + 300_001;
  t.mock.method(Date, 'now', () => future);
  assert.match((await f.dispatch(await f.click(second.once, second.id))).text, /无效|过期/u);
  assert.match((await f.dispatch(await f.click(second.keep, second.id))).text, /无效|过期/u);
  assert.equal(f.pulls.length, 0);
});

test('binding, identity, policy, project or Host drift never transfers a previously issued authorization', async () => {
  for (const change of ['role', 'session', 'binding', 'workspace', 'inactive', 'read-only', 'fingerprint', 'host', 'restart']) {
    const f = fixture();
    await f.receive('/pull');
    const { once, id } = f.card();
    if (change === 'role') f.settings.bridge_feishu_owner_users = 'ou_other';
    if (change === 'session') f.binding.codepilotSessionId = 'session-2';
    if (change === 'binding') f.binding.id = 'binding-2';
    if (change === 'workspace') f.binding.workingDirectory += '-other';
    if (change === 'inactive') f.binding.active = false;
    if (change === 'read-only') f.state.access = { status: 'read_only' };
    if (change === 'fingerprint') f.state.access = { status: 'writable', projectId: 'project-a', fingerprint: 'c'.repeat(64) };
    if (change === 'host') getBridgeContext().ownerDevelopment = { ...f.host };
    if (change === 'restart') resetProjectActions();
    await f.dispatch(await f.click(once, id));
    assert.equal(f.pulls.length, 0, change);
    assert.doesNotMatch(f.sent.at(-1)!.text, /已快进|无需快进/u);
  }
});

test('once, keep and cancel compete for a single grant on the same card', async () => {
  for (const winner of ['once', 'keep', 'cancel'] as const) {
    const f = fixture();
    await f.receive('/pull');
    const card = f.card();
    const actions = ['once', 'keep', 'cancel'] as const;
    const order = [winner, ...actions.filter(action => action !== winner)];
    const clicks = [];
    for (const action of order) clicks.push(await f.click(card[action], card.id));
    await Promise.all(clicks.map(click => f.dispatch(click)));
    const replies = f.sent.slice(1).map(row => row.text);
    assert.equal(replies.filter(text => /无效|过期/u.test(text)).length, 2, winner);
    assert.equal(replies.filter(text => (winner === 'cancel' ? /已取消/u : /已快进/u).test(text)).length, 1, winner);
    assert.deepEqual(f.pulls.map(args => args[3]), winner === 'cancel' ? [] : [winner === 'keep']);
  }
});

test('concurrent native approvals spend one grant before waiting for the Host; an unknown outcome is not replayed', async () => {
  const f = fixture();
  const entered = deferred<void>();
  const outcome = deferred<never>();
  f.state.execute = async () => { entered.resolve(); return outcome.promise; };
  await f.receive('/pull');
  const { once, keep, cancel, id } = f.card();
  const first = f.dispatch(await f.click(once, id));
  await entered.promise;
  for (const key of [once, keep, cancel]) assert.match((await f.dispatch(await f.click(key, id))).text, /无效|过期/u);
  outcome.reject(new Error('fixture-private-host-error'));
  const result = await first;
  assert.match(result.text, /结果未确认.*未自动重试/u);
  assert.doesNotMatch(result.text, /fixture-private-host-error/u);
  await f.dispatch(await f.click(once, id));
  assert.equal(f.pulls.length, 1);
});

test('cancel button, original message withdrawal and /stop invalidate the matching pending pull only', async () => {
  for (const kind of ['button', 'recall', 'stop']) {
    const f = fixture();
    await f.receive('/pull');
    const { once, cancel, id } = f.card();
    if (kind === 'button') assert.match((await f.dispatch(await f.click(cancel, id))).text, /已取消.*未授予/u);
    if (kind === 'recall') await f.dispatch({ ...f.message(''), control: { type: 'message_withdrawn', targetMessageId: 'om_source_1' } });
    if (kind === 'stop') assert.match((await f.receive('/stop')).text, /撤销/u);
    assert.match((await f.dispatch(await f.click(once, id))).text, /无效|过期/u);
    assert.equal(f.pulls.length, 0);
  }
  const f = fixture();
  await f.receive('/pull');
  const { once, id } = f.card();
  await f.dispatch({ ...f.message(''), control: { type: 'message_withdrawn', targetMessageId: 'om_unrelated' } });
  await f.dispatch({ ...f.message('/stop'), address: { ...actor, userId: 'ou_other' } });
  await f.dispatch(await f.click(once, id));
  assert.equal(f.pulls.length, 1);
});

test('/stop during classification suppresses a late affirmative decision', async () => {
  const f = fixture();
  const entered = deferred<AbortSignal>();
  const answer = deferred<boolean>();
  f.state.classify = signal => { entered.resolve(signal); return answer.promise; };
  const intent = f.receive('拉取最新代码');
  const signal = await entered.promise;
  const result = await f.receive('/stop');
  answer.resolve(true);
  await intent;
  assert.match(result.text, /撤销/u);
  assert.equal(signal.aborted, true);
  assert.equal(f.sent.length, 1, 'only the stop response may be sent');
  assert.equal(f.pulls.length, 0);
});

test('an interactive delivery receipt arriving after /stop cannot reactivate a grant', async () => {
  const f = fixture();
  const entered = deferred<void>();
  const receipt = deferred<SendResult>();
  const send = f.adapter.send;
  f.adapter.send = async row => {
    if (!row.feishuCardJson) return send(row);
    f.sent.push(row);
    entered.resolve();
    return receipt.promise;
  };
  const request = f.receive('/pull');
  await entered.promise;
  const { once, id } = f.card();
  const result = await f.receive('/stop');
  receipt.resolve({ ok: true, messageId: id });
  await request;
  assert.match(result.text, /撤销/u);
  assert.match((await f.dispatch(await f.click(once, id))).text, /无效|过期/u);
  assert.equal(f.pulls.length, 0);
});

test('/stop aborts the in-flight Host signal without promising rollback or dispatching a second pull', async () => {
  const f = fixture();
  const entered = deferred<AbortSignal>();
  const outcome = deferred<{ status: 'unknown' }>();
  f.state.execute = signal => { entered.resolve(signal); return outcome.promise; };
  await f.receive('/pull');
  const { once, id } = f.card();
  const first = f.dispatch(await f.click(once, id));
  const signal = await entered.promise;
  const stopped = await f.receive('/stop');
  outcome.resolve({ status: 'unknown' });
  const result = await first;
  assert.equal(signal.aborted, true);
  assert.match(stopped.text, /请求停止.*核对仓库/u);
  assert.match(result.text, /结果未确认/u);
  await f.dispatch(await f.click(once, id));
  assert.equal(f.pulls.length, 1);
});

test('authorization is checked again after classification, not inferred from the classifier response', async () => {
  const f = fixture();
  f.state.classify = async () => {
    f.state.access = { status: 'writable', projectId: 'project-a', fingerprint: 'd'.repeat(64) };
    return true;
  };
  assert.match((await f.receive('拉取最新代码')).text, /无效|过期/u);
  assert.equal(f.pulls.length, 0);
  assert.ok(f.sent.every(row => !row.feishuCardJson));
});

function panelFixture() {
  cancelPanelActions();
  const f = fixture();
  const opened: Array<{ command: string; request: OwnerProjectRequest }> = [];
  const applied: Array<{ command: string; signal: AbortSignal }> = [];
  const state = {
    valid: true,
    run: async (_signal: AbortSignal): Promise<OwnerPanelScreen> => ({ title: '已保存', text: '已回读核对', current: () => true }),
  };
  const panel: OwnerPanelHost = {
    async open(request, command) {
      opened.push({ command, request });
      const current = () => state.valid && f.binding.active && f.binding.id === request.bindingId
        && f.binding.codepilotSessionId === request.sessionId && f.binding.workingDirectory === request.root;
      if (command === 'home') return { title: '中控', text: '选择入口', current, actions: [{ label: '模型', command: 'models' }] };
      if (command === 'models') return { title: '模型', text: '选择模型', current,
        actions: [{ label: '切换模型', command: 'models use internal-model-id' }] };
      return { title: '确认变更', text: '仅本次修改', current,
        confirm: { label: '确认应用', async run(signal) {
          applied.push({ command, signal });
          return state.run(signal);
        } } };
    },
  };
  getBridgeContext().ownerPanel = panel;
  function panelCard() {
    const index = f.sent.findLastIndex(row => !!row.feishuCardJson);
    assert.ok(index >= 0, 'expected an interactive panel card');
    const row = f.sent[index];
    assert.equal(row.feishuRequireInteractive, true);
    assert.doesNotMatch(row.feishuCardJson!, /internal-model-id|session-1|binding-1|ou_owner|oc_private|om_source|models use/u);
    const body = JSON.parse(row.feishuCardJson!);
    assert.equal(body.schema, '2.0');
    const keys = (body.body.elements as Button[]).filter(button => !!button.behaviors).map((button, i) => {
      const [behavior] = button.behaviors;
      assert.equal(behavior.type, 'callback');
      assert.deepEqual(Object.keys(behavior.value), ['callback_data']);
      const key = behavior.value.callback_data;
      assert.match(key, /^owner-panel:[a-f0-9]{32}:[0-8]$/u);
      assert.equal(key.split(':').at(-1), String(i));
      return key;
    });
    assert.ok(keys.length > 0 && keys.length <= 9);
    return { id: 'om_card_' + (index + 1), keys, row };
  }
  async function press(index = 0) {
    const { keys, id } = panelCard();
    return f.dispatch(await f.click(keys[index], id));
  }
  return { ...f, opened, applied, panel, panelState: state, panelCard, press };
}

test('panel navigation binds native card receipts to one private request and ignores action payload arguments', async () => {
  const f = panelFixture();
  await f.receive('/panel');
  const home = f.panelCard();
  assert.deepEqual(f.opened.map(row => row.command), ['home']);
  await f.press();
  const choices = f.panelCard();
  assert.notEqual(home.keys[0], choices.keys[0]);
  assert.match(choices.row.feishuCardJson!, /返回中控/u);
  const event = f.event(choices.keys[0], choices.id);
  Object.assign(event.action.value, { command: 'models use forged', index: 1, apply: true, sessionId: 'other' });
  const click = await f.enqueue(event);
  assert.ok(click);
  await f.dispatch(click);
  const confirmation = f.panelCard();
  assert.match(confirmation.row.feishuCardJson!, /确认应用.*取消/u);
  assert.equal(confirmation.keys.length, 2);
  assert.equal(f.applied.length, 0);
  assert.deepEqual(f.opened.map(row => row.command), ['home', 'models', 'models use internal-model-id']);
  for (const item of f.opened) assert.deepEqual(item.request, {
    actor: { channel: 'feishu', chatId: actor.chatId, userId: actor.userId, messageId: 'om_source_1' },
    sessionId: f.binding.codepilotSessionId, bindingId: f.binding.id, root: f.binding.workingDirectory,
  });
  assert.match((await f.dispatch(await f.click(home.keys[0], home.id))).text, /过期/u);
  assert.match((await f.press()).text, /已回读核对/u);
  assert.deepEqual(f.applied.map(row => row.command), ['models use internal-model-id']);
  assert.match((await f.dispatch(await f.click(confirmation.keys[0], confirmation.id))).text, /过期/u);
  assert.equal(f.applied.length, 1);
  assert.doesNotMatch(JSON.stringify(f.audit), /owner-panel:|internal-model-id|forged|om_source_|ou_owner/u);
  assert.equal(f.classified.length + f.pulls.length, 0);
});

test('only explicit controls route to the panel; ordinary model, skill and session questions remain conversations', async () => {
  for (const text of ['如何切换模型？', '我想知道有哪些模型可用', '你推荐什么模型？', '解释一下 /panel 的作用',
    '列出当前项目中用到的 MCP，并解释作用', '分析一下会话列表的问题', '帮我设计一个插件管理面板', '不要启动 MCP example']) {
    assert.equal(ownerPanelCommand(text), undefined, text);
  }
  const f = panelFixture();
  for (const [text, command] of [
    ['打开中控面板', 'home'], ['模型列表', 'models'], ['/model internal-model-id', 'models use internal-model-id'],
    ['切换模型到 internal-model-id', 'models use internal-model-id'], ['我的会话', 'sessions'],
    ['/bind previous', 'sessions switch previous'], ['/new', 'sessions new'], ['技能管理', 'skills'],
    ['禁用技能 fixture', 'skills disable fixture'], ['检查 MCP fixture', 'mcp check fixture'], ['插件管理', 'plugins'],
    ['面板设置', 'settings'], ['/settings set localAiTimeoutMs 60000', 'settings set localAiTimeoutMs 60000'],
  ]) {
    await f.receive(text);
    assert.equal(f.opened.at(-1)?.command, command, text);
  }
  assert.equal(f.applied.length, 0);
  assert.doesNotMatch(JSON.stringify(f.audit), /internal-model-id|previous|localAiTimeoutMs|60000/u);
});

test('history, internal redispatch, attachments, non-owners and groups cannot open a private panel', async () => {
  const f = panelFixture();
  await f.receive('/panel', false);
  for (const patch of [
    { address: { ...actor, userId: 'ou_viewer' } }, { address: { ...actor, chatType: 'group' } },
    { timestamp: Date.now() - 301_000 }, { timestamp: Date.now() + 30_000 },
    { feishuLivePrivateUserText: undefined, raw: { feishuLivePrivateUserText: true } },
    { attachments: [{ id: 'file', name: 'fixture.txt', type: 'text/plain', data: 'QQ==', size: 1 }] },
  ]) await f.dispatch({ ...f.message('/models'), ...patch });
  await f.dispatch(f.message('/panel'), 'manual_callback');
  await f.dispatch(f.message('/panel'), 'claimed_continuation');
  assert.equal(f.opened.length + f.applied.length, 0);
  assert.ok(f.sent.every(row => !row.feishuCardJson));
});

test('forged, altered, wrong-card and cross-actor callbacks cannot spend a private panel confirmation', async () => {
  const f = panelFixture();
  await f.receive('/models use internal-model-id');
  const { keys: [apply, cancel], id } = f.panelCard();
  const event = f.event(apply, id);
  for (const fake of [
    { ...event, operator: {}, open_id: actor.userId }, { ...event, context: { open_message_id: id } },
    { ...event, context: { open_chat_id: actor.chatId }, open_message_id: id }, f.event(apply + 'suffix', id),
  ]) assert.equal(await f.enqueue(fake), null);
  f.adapter.isAuthorized = () => false;
  assert.equal(await f.enqueue(event), null);
  f.adapter.isAuthorized = () => true;
  const real = await f.click(apply, id);
  const edited = await f.click(cancel, id);
  edited.callbackData = apply;
  const renamed = await f.click(apply, id, 'ou_other');
  renamed.address.userId = actor.userId;
  for (const invalid of [
    { ...real, address: { ...real.address } }, edited, renamed, await f.click(apply, id, 'ou_other'),
    await f.click(apply, 'om_wrong'), await f.click(apply, id, actor.userId, 'oc_other'),
  ]) {
    assert.match((await f.dispatch(invalid)).text, /过期|无效/u);
    assert.equal(f.applied.length, 0);
  }
  await f.dispatch(real);
  await f.dispatch(real);
  assert.equal(f.applied.length, 1);
});

test('a failed or missing panel receipt never arms the confirmation, including a guessed receipt ID', async () => {
  for (const receipt of [{ ok: false, messageId: 'om_card_1' }, { ok: true }, { ok: true, messageId: '' }]) {
    const f = panelFixture();
    f.state.receipt = receipt;
    const response = await f.receive('/models use internal-model-id');
    assert.equal(response.feishuCardJson, undefined);
    assert.match(response.text, /未送达|未确认/u);
    assert.equal(f.sent.filter(row => row.feishuCardJson).length, 1);
    assert.match((await f.press()).text, /过期|无效/u);
    assert.equal(f.applied.length, 0);
  }
});

test('panel grants expire, and identity, host or session changes cannot transfer a previous confirmation', async t => {
  for (const change of ['role', 'session', 'binding', 'directory', 'inactive', 'host', 'invalidated', 'restart']) {
    const f = panelFixture();
    await f.receive('/models use internal-model-id');
    if (change === 'role') f.settings.bridge_feishu_owner_users = 'ou_other';
    if (change === 'session') f.binding.codepilotSessionId = 'another';
    if (change === 'binding') f.binding.id = 'rebound';
    if (change === 'directory') f.binding.workingDirectory += '-other';
    if (change === 'inactive') f.binding.active = false;
    if (change === 'host') getBridgeContext().ownerPanel = { ...f.panel };
    if (change === 'invalidated') f.panelState.valid = false;
    if (change === 'restart') cancelPanelActions();
    await f.press();
    assert.equal(f.applied.length, 0, change);
  }
  const f = panelFixture();
  await f.receive('/models use internal-model-id');
  const later = Date.now() + 300_001;
  t.mock.method(Date, 'now', () => later);
  assert.match((await f.press()).text, /过期/u);
  assert.equal(f.applied.length, 0);
});

test('cancel, withdrawal of the original or current card, and /stop retire only matching panel actions', async () => {
  for (const kind of ['cancel', 'original', 'card', 'stop']) {
    const f = panelFixture();
    await f.receive('/panel');
    await f.press();
    await f.press();
    const { keys: [apply], id } = f.panelCard();
    if (kind === 'cancel') assert.match((await f.press(1)).text, /已取消/u);
    if (kind === 'original' || kind === 'card') await f.dispatch({ ...f.message(''), control: {
      type: 'message_withdrawn', targetMessageId: kind === 'card' ? id : 'om_source_1',
    } });
    if (kind === 'stop') assert.match((await f.receive('/stop')).text, /撤销.*中控/u);
    assert.match((await f.dispatch(await f.click(apply, id))).text, /过期|无效/u);
    assert.equal(f.applied.length, 0, kind);
  }
  const f = panelFixture();
  await f.receive('/models use internal-model-id');
  await f.dispatch({ ...f.message(''), control: { type: 'message_withdrawn', targetMessageId: 'om_unrelated' } });
  await f.dispatch({ ...f.message('/stop'), address: { ...actor, userId: 'ou_other' } });
  await f.press();
  assert.equal(f.applied.length, 1);
});

test('concurrent panel approvals claim once, and cancellation suppresses a late result without claiming rollback', async () => {
  const f = panelFixture();
  const entered = deferred<AbortSignal>();
  const outcome = deferred<OwnerPanelScreen>();
  f.panelState.run = async signal => { entered.resolve(signal); return outcome.promise; };
  await f.receive('/models use internal-model-id');
  const { keys: [apply], id } = f.panelCard();
  const execution = f.press();
  const signal = await entered.promise;
  assert.match((await f.dispatch(await f.click(apply, id))).text, /过期|无效/u);
  const stop = await f.receive('/stop');
  assert.equal(signal.aborted, true);
  assert.match(stop.text, /已派发.*核对/u);
  const count = f.sent.length;
  outcome.resolve({ title: '迟到结果', text: '不得作为成功再次投递', current: () => true });
  await execution;
  assert.equal(f.sent.length, count);
  assert.equal(f.applied.length, 1);
  assert.doesNotMatch(JSON.stringify(f.sent), /迟到结果|已回滚/u);
});

test('a late panel receipt after /stop cannot revive a pending approval', async () => {
  const f = panelFixture();
  const entered = deferred<void>();
  const receipt = deferred<SendResult>();
  const send = f.adapter.send;
  f.adapter.send = async row => {
    if (!row.feishuCardJson) return send(row);
    f.sent.push(row);
    entered.resolve();
    return receipt.promise;
  };
  const opening = f.receive('/models use internal-model-id');
  await entered.promise;
  const { keys: [apply], id } = f.panelCard();
  await f.receive('/stop');
  receipt.resolve({ ok: true, messageId: id });
  await opening;
  assert.match((await f.dispatch(await f.click(apply, id))).text, /过期|无效/u);
  assert.equal(f.applied.length, 0);
});
