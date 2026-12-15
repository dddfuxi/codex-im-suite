import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { FeishuDesktopProgress } from 'claude-to-im/host';
import {
  FeishuDesktopDispatch, readFeishuDesktopDispatchConfig,
  type DesktopView, type FeishuDesktopObservation, type FeishuDesktopTransport,
} from '../feishu-desktop-dispatch.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const now = Date.now();
function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-desktop-test-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const workingDirectory = path.join(home, 'workspace');
  fs.mkdirSync(workingDirectory);
  const input: FeishuDesktopObservation = {
    userId: 'ou_owner_fixture', chatId: 'oc_private_fixture', messageId: 'om_fixture',
    sessionId: 'bound-private-session', workingDirectory, text: '今天检查一下电脑', receivedAt: now,
  };
  const config = {
    schema: 'feishu-desktop-dispatch/v1', enabled: true, enabledAt: now - 5000,
    ownerSha256: sha(input.userId), chatSha256: sha(input.chatId),
    notificationSha256: sha('om_notification'), threadId: randomUUID(),
    codexPath: path.join(home, 'codex.exe'), codexSha256: sha('test fixture'),
  };
  const settings = path.join(home, 'feishu-desktop-dispatch.json');
  const file = path.join(home, 'feishu-desktop-dispatch', 'state.json');
  const write = (data: unknown = config) => fs.writeFileSync(settings, JSON.stringify(data), 'utf8');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const calls: unknown[] = [];
  const transport: FeishuDesktopTransport = {
    async createThread(args) { calls.push(['create', args]); return randomUUID(); },
    async projectText(args) { calls.push(['project', args]); },
    async wakeLinkedThread(args) { calls.push(['wake', args]); },
  };
  const dispatch = () => new FeishuDesktopDispatch({ home, transport, now: () => now });
  return { home, config, input, settings, file, calls, transport, read, write, dispatch };
}

// Transport is deliberately in-memory. A fresh dispatcher reads the durable cursor on every event.
function progressFixture(t: TestContext) {
  const f = fixture(t);
  f.write();
  const root = path.dirname(f.file);
  const starts: { target: string; directory: string; previous?: string; proof: string; board?: string }[] = [];
  let epoch = now;
  let current = true;
  const progress = (): FeishuDesktopProgress => {
    const startedAt = ++epoch;
    return {
      current: () => ({ stage: 'ended', outcome: 'answered', delivery: 'confirmed', startedAt, updatedAt: startedAt,
        succeeded: 0, failed: 0, active: 0 }),
      isCurrent: () => current, subscribe: () => () => {},
    };
  };
  const send = (messageId: string, changes: Partial<FeishuDesktopObservation> = {}) =>
    f.dispatch().observe({ ...f.input, messageId, ...changes }, progress());
  const cursors = () => fs.existsSync(root) ? fs.readdirSync(root)
    .filter(name => /^inbox-[a-f0-9]{64}\.json$/u.test(name)).map(name => path.join(root, name)) : [];
  const readCursor = (file = cursors()[0]) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const append = (target: string, directory: string, view?: DesktopView) => {
    const proof = sha(randomUUID());
    starts.push({ target, directory, previous: view?.previousProof, board: view?.board, proof });
    view?.recordProof(proof);
  };
  f.transport.createThread = async ({ workingDirectory }, allowed, view) => {
    if (!allowed()) throw new Error('blocked');
    const id = randomUUID();
    append(id, workingDirectory, view);
    return id;
  };
  f.transport.projectText = async ({ threadId, workingDirectory }, allowed, view) => {
    if (!allowed()) throw new Error('blocked');
    append(threadId, workingDirectory, view);
  };
  return { ...f, root, starts, cursors, readCursor, send, progress, revoke: () => { current = false; } };
}

test('progress inbox survives concurrent claims, session renewal and restart but is isolated by workspace', async t => {
  const f = progressFixture(t);
  const sibling = path.join(f.home, 'another-project');
  fs.mkdirSync(sibling);
  await Promise.all([f.send('first'), f.send('first'), f.send('second', { sessionId: 'renewed' })]);
  await f.send('third', { workingDirectory: sibling, sessionId: 'renewed' });
  await f.send('fourth', { sessionId: 'fresh-session' });
  const [first, second, other, last] = f.starts;
  assert.equal(f.starts.length, 4);
  assert.deepEqual([first.previous, second.previous, other.previous, last.previous], [undefined, first.proof, undefined, second.proof]);
  assert.deepEqual([second.target, last.target], [first.target, first.target]);
  assert.notEqual(other.target, first.target);
  assert.ok(first.board && fs.existsSync(first.board));
  assert.equal(first.board, last.board);
  assert.notEqual(first.board, other.board);
  assert.equal(f.cursors().length, 2);
  const state = f.read();
  assert.equal(state.bindings.length, 2);
  assert.deepEqual(state.receipts.map((r: { threadId: string }) => r.threadId), f.starts.map(item => item.target));
  assert.ok(state.receipts.every((r: { status: string }) => r.status === 'projected'));
  for (const file of [f.file, ...f.cursors(), first.board]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fresh-session|another-project|ou_owner_fixture|oc_private_fixture|今天检查一下电脑/u);
  }
});

test('a busy verified inbox cannot rotate or be redirected; the next message still uses the previous proof', async t => {
  const f = progressFixture(t);
  await f.send('first');
  const cursor = f.readCursor();
  const checks: boolean[] = [];
  const project = f.transport.projectText;
  f.transport.projectText = async (_, allowed, view) => {
    checks.push(allowed(), allowed(true));
    view?.recordProof(sha('untrusted-rotation'));
    return { kind: 'continued', threadId: randomUUID() };
  };
  await f.send('busy', { sessionId: 'renewed' });
  await f.send('busy');
  assert.deepEqual(checks, [true, false]);
  assert.deepEqual(f.readCursor(), cursor);
  assert.equal(f.read().bindings.length, 1);
  assert.equal(f.read().receipts.at(-1).status, 'unknown');
  f.transport.projectText = project;
  await f.send('subsequent');
  assert.equal(f.starts[1].target, cursor.threadId);
  assert.equal(f.starts[1].previous, cursor.proof);
});

test('only the latest legacy notice inbox can migrate once, keeping old v1 receipts and denying further branches', async t => {
  const f = progressFixture(t);
  await f.dispatch().observe(f.input);
  const legacy = randomUUID();
  f.transport.projectText = async (_, allowed) => {
    if (!allowed(true)) throw new Error('cannot prepare old chain');
    return { kind: 'continued', threadId: legacy };
  };
  await f.dispatch().observe({ ...f.input, messageId: 'legacy-successor' });
  const before = f.read();
  const migrated = randomUUID();
  const attempts: unknown[] = [];
  f.transport.projectText = async ({ threadId }, allowed, view) => {
    const canMigrate = allowed(true);
    attempts.push([threadId, view?.previousProof, canMigrate]);
    if (!canMigrate) throw new Error('busy');
    view?.recordProof(sha('migrated'));
    return { kind: 'continued', threadId: migrated };
  };
  await f.send('migration');
  await f.send('busy-again', { sessionId: 'renewed' });
  assert.deepEqual(attempts, [[legacy, undefined, true], [migrated, sha('migrated'), false]]);
  const state = f.read();
  assert.equal(state.schema, 'feishu-desktop-receipts/v1');
  assert.equal(state.bindings.length, 3);
  assert.deepEqual(state.bindings.slice(0, 2), before.bindings);
  assert.deepEqual(state.receipts.slice(0, 2), before.receipts);
  assert.deepEqual(state.receipts.slice(2).map((r: { status: string }) => r.status), ['projected', 'unknown']);
  assert.equal(f.readCursor().threadId, migrated);
});

test('a disconnected or unproved progress turn cannot be replayed, overwrite the cursor, or persist error details', async t => {
  const f = progressFixture(t);
  await f.send('first');
  const cursor = f.readCursor();
  let calls = 0;
  f.transport.projectText = async (_, _allowed, view) => {
    calls++;
    if (calls === 1) throw new Error('private disconnect detail');
    if (calls === 2) return;
    view!.recordProof(sha('unconfirmed'));
    view!.recordProof(sha('conflicting'));
  };
  for (const id of ['offline', 'missing-proof', 'double-proof']) {
    await f.send(id);
    await f.send(id, { sessionId: 'after-restart' });
  }
  assert.equal(calls, 3);
  assert.deepEqual(f.readCursor(), cursor);
  assert.equal(f.read().bindings.length, 1);
  assert.deepEqual(f.read().receipts.slice(1).map((row: { status: string }) => row.status), ['unknown', 'unknown', 'unknown']);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /private disconnect detail|after-restart|missing-proof/u);
});

test('a changed cursor blocks before dispatch and preserves the unfamiliar bytes', async t => {
  const f = progressFixture(t);
  await f.send('first');
  const file = f.cursors()[0];
  const before = f.readCursor();
  for (const change of [{ threadId: randomUUID() }, { scope: sha('wrong') }, { bindingSha256: sha('wrong') },
    { proof: 'incomplete' }, { proof: sha('different-turn') }, { seal: sha('wrong') }, { extra: true }]) {
    const bytes = JSON.stringify({ ...before, ...change });
    fs.writeFileSync(file, bytes);
    await assert.rejects(f.send('other'), /feishu_desktop_dispatch_unavailable/u);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }
  assert.equal(f.starts.length, 1);
  assert.equal(f.read().receipts.length, 1);
});

test('a missing progress cursor never falls back to treating the same workspace as a legacy notice inbox', async t => {
  const f = progressFixture(t);
  await f.send('first');
  const file = f.cursors()[0];
  const state = fs.readFileSync(f.file, 'utf8');
  fs.unlinkSync(file);
  await assert.rejects(f.send('missing', { sessionId: 'new-session' }), /feishu_desktop_dispatch_unavailable/u);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), state);
  assert.equal(f.starts.length, 1);
});

test('a matching pair stolen from another workspace does not substitute its inbox or its proof', async t => {
  const f = progressFixture(t);
  await f.send('first');
  const original = f.cursors()[0];
  await f.send('other', { workingDirectory: f.home });
  const foreign = f.readCursor(f.cursors().find(file => file !== original)!);
  const forged = { ...foreign, scope: f.readCursor(original).scope };
  // A checksum detects drift, not authorization. The workspace association must independently agree.
  forged.seal = sha(JSON.stringify([forged.scope, forged.bindingSha256, forged.threadId, forged.proof]));
  fs.writeFileSync(original, JSON.stringify(forged));
  await assert.rejects(f.send('forged'), /feishu_desktop_dispatch_unavailable/u);
  assert.equal(f.starts.length, 2);
  assert.deepEqual(f.readCursor(original), forged);
});

test('an available legacy inbox is upgraded in place, then reused with its verified turn across sessions', async t => {
  const f = progressFixture(t);
  await f.dispatch().observe(f.input);
  const original = f.read();
  await f.send('upgrade');
  await f.send('restart', { sessionId: 'new-session' });
  assert.equal(f.starts.length, 3);
  assert.deepEqual(f.starts.map(s => s.target), Array(3).fill(original.bindings[0].threadId));
  assert.deepEqual(f.starts.map(s => s.previous), [undefined, undefined, f.starts[1].proof]);
  assert.deepEqual(f.read().bindings, original.bindings);
  assert.equal(f.readCursor().proof, f.starts[2].proof);
  assert.equal(f.cursors().length, 1);
});

test('changed permission or cursor while waiting cannot grant a new transport attempt or replace a newer proof', async t => {
  for (const reason of ['owner', 'config', 'cursor']) {
    const f = progressFixture(t);
    await f.send('first');
    const file = f.cursors()[0];
    const original = f.readCursor();
    const replacement = { ...original, proof: sha('independent-change') };
    const checked: boolean[] = [];
    f.transport.projectText = async (_, allowed) => {
      checked.push(allowed());
      if (reason === 'owner') f.revoke();
      else if (reason === 'config') f.write({ ...f.config, enabled: false });
      else fs.writeFileSync(file, JSON.stringify(replacement));
      checked.push(allowed());
      throw new Error('blocked');
    };
    await f.send('in-flight');
    await f.send('in-flight');
    if (reason !== 'cursor') await f.send('new');
    assert.deepEqual(checked, [true, false]);
    assert.equal(f.read().receipts.length, 2);
    assert.equal(f.read().receipts.at(-1).status, 'unknown');
    assert.deepEqual(f.readCursor(), reason === 'cursor' ? replacement : original);
  }
});

test('progress never bypasses content filtering, control commands, the linked wake boundary, or an inactive source', async t => {
  const f = progressFixture(t);
  for (const [i, text] of ['/access', '/inspect', '/pull', '凭证维护', '密码：123456', '请处理\n/stop'].entries())
    await f.send('blocked-' + i, { text });
  await f.send('linked', { replyToMessageId: 'om_notification', text: '授权码不可外发' });
  f.revoke();
  await f.send('inactive');
  await f.send('inactive-linked', { replyToMessageId: 'om_notification' });
  assert.equal(f.read().receipts.length, 7);
  assert.equal(f.read().receipts.at(-1).status, 'linked');
  assert.equal(f.read().receipts.at(-1).wake, undefined);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.starts, []);
  assert.deepEqual(fs.readdirSync(f.root), ['state.json']);
});

test('no inferred opt-in, foreign user/chat, stale replay, invalid workspace or ambiguous CLI pin', async t => {
  const f = fixture(t);
  const observer = f.dispatch();
  await observer.observe(f.input);
  for (const change of [{ enabled: false }, { extra: true }, { codexSha256: undefined }, { codexPath: 'relative.exe' },
    { enabledAt: now + 1 }, { threadId: 'unknown' }, { enabledAt: now - 100 }]) {
    f.write({ ...f.config, ...change });
    await observer.observe({ ...f.input, receivedAt: now - 101 });
  }
  fs.writeFileSync(f.settings, JSON.stringify(f.config).replace('{', '{"enabled":false,'));
  assert.equal(readFeishuDesktopDispatchConfig(f.home), undefined);
  await observer.observe(f.input);
  f.write();
  assert.deepEqual(readFeishuDesktopDispatchConfig(f.home), f.config);
  for (const change of [{ userId: 'ou_other' }, { chatId: 'oc_group' }, { sessionId: '' }, { messageId: '' },
    { receivedAt: now + 100_000 }, { workingDirectory: 'relative' }, { workingDirectory: f.settings },
    { workingDirectory: path.join(f.home, 'missing') }])
    await observer.observe({ ...f.input, ...change, replyToMessageId: 'om_notification' });
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(f.file), false);
});

test('native notification reply is locally linked before the fixed wake, never echoed or attached to the work thread', async t => {
  const f = fixture(t);
  f.write();
  f.transport.wakeLinkedThread = async args => {
    assert.equal(f.read().receipts[0].status, 'linked');
    f.calls.push(['wake', args]);
  };
  const specific = { ...f.input, replyToMessageId: 'om_notification' };
  await Promise.all([f.dispatch().observe(specific), f.dispatch().observe(specific)]);
  await f.dispatch().observe({ ...specific, sessionId: 'changed', text: 'second delivery' });
  assert.deepEqual(f.calls, [['wake', { threadId: f.config.threadId }]]);
  assert.equal(f.read().receipts[0].wake, 'accepted');
  assert.deepEqual(f.read().bindings, []);
  await f.dispatch().observe({ ...f.input, messageId: 'om_second', text: 'om_notification' });
  assert.equal(f.read().receipts[1].status, 'filtered');
  await f.dispatch().observe({ ...f.input, messageId: 'om_third', replyToMessageId: 'om_unrelated' });
  assert.equal(f.read().receipts[2].status, 'projected');
  assert.notEqual(f.read().bindings[0].threadId, f.config.threadId);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /om_|ou_|oc_|bound-private|检查|workspace|CTI-Desktop/i);
});

test('serialize duplicate arrivals through create+first text; restart reuses only the correct session and working directory', async t => {
  const f = fixture(t);
  f.write();
  const dedicated = randomUUID();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const create = f.transport.createThread;
  f.transport.createThread = async args => {
    f.calls.push(['create', args]);
    await blocked;
    return dedicated;
  };
  const first = f.dispatch().observe(f.input);
  const second = f.dispatch().observe({ ...f.input, messageId: 'om_next', text: '再查一下磁盘' });
  const duplicate = f.dispatch().observe(f.input);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, [['create', { workingDirectory: f.input.workingDirectory, text: f.input.text }]]);
  assert.equal(f.read().receipts[0].status, 'pending');
  release();
  await Promise.all([first, second, duplicate]);
  f.transport.createThread = create;
  await f.dispatch().observe({ ...f.input, messageId: 'om_later' });
  assert.deepEqual(f.calls.slice(1), ['再查一下磁盘', f.input.text].map(text =>
    ['project', { workingDirectory: f.input.workingDirectory, text, threadId: dedicated }]));
  await f.dispatch().observe({ ...f.input, messageId: 'om_new_session', sessionId: 'different' });
  await f.dispatch().observe({ ...f.input, messageId: 'om_new_project', workingDirectory: f.home });
  assert.equal(f.read().bindings.length, 3);
  assert.equal(f.read().receipts.length, 5);
  assert.equal(f.calls.length, 5);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /磁盘|检查|private-session|om_|ou_|oc_|workspace/);
});

test('sensitive content, slash commands, control frames and links never enter transport or local receipt', async t => {
  const f = fixture(t);
  f.write();
  const samples = ['/authcancel', '文档\n/changes revert', 'ｐａｓｓｗｏｒｄ＝abc', 'api_key: abc', '这是我的密钥',
    'Bearer fixture', '凭证轮换', '不要同步这条', 'https://example.org/callback?code=abc', 'a@example.org',
    '153 1234 5678', '123456', 'a\u200bb', 'abc'.repeat(1800), 'sk-abcdef', '<cti-final>隐式提示</cti-final>',
    'example.feishu.cn/docx/foobar', 'do not share the following', '这是机密'];
  for (const [i, text] of samples.entries()) await f.dispatch().observe({ ...f.input, text, messageId: 'm' + i });
  await f.dispatch().observe({ ...f.input, text: '验证码：123456', replyToMessageId: 'om_notification' });
  assert.deepEqual(f.calls, []);
  assert.equal(f.read().receipts.filter((row: { status: string }) => row.status === 'filtered').length, samples.length);
  assert.equal(f.read().receipts.at(-1).status, 'linked');
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /fixture|验证码|example|authcancel|信息|轮换/);
});

test('busy inbox continuations preserve v1 history and restart on the newest inbox for that binding only', async t => {
  const f = fixture(t);
  f.write();
  await f.dispatch().observe(f.input);
  const before = f.read();
  const first = before.bindings[0].threadId;
  const second = randomUUID(), third = randomUUID();
  const calls: string[] = [];
  f.transport.projectText = async ({ threadId }, stillAllowed) => {
    calls.push(threadId);
    if (threadId === third) return;
    assert.ok(stillAllowed() && stillAllowed(true));
    return { kind: 'continued', threadId: threadId === first ? second : third };
  };
  const later = (n: number) => ({ ...f.input, messageId: 'next-' + n });
  for (const n of [1, 2, 3, 2, 1]) await f.dispatch().observe(later(n));
  await f.dispatch().observe({ ...later(4), sessionId: 'another-session' });
  await f.dispatch().observe(later(5));
  assert.deepEqual(calls, [first, second, third, third]);
  const state = f.read();
  assert.deepEqual(state.bindings[0], before.bindings[0]);
  assert.deepEqual(state.receipts[0], before.receipts[0]);
  assert.deepEqual(state.bindings.map((r: any) => r.threadId), [first, second, third, state.receipts[4].threadId]);
  assert.equal(state.schema, 'feishu-desktop-receipts/v1');
  assert.equal(state.receipts.length, 6);
  for (const receipt of state.receipts) {
    assert.equal(receipt.status, 'projected');
    assert.equal(state.bindings.find((b: any) => b.bindingSha256 === receipt.bindingSha256)?.threadId, receipt.threadId);
  }
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /检查|private-session|next-|another-session|workspace/u);
});

test('changed opt-in, missing continuation authority and conflicting destinations cannot redirect a prior inbox', async t => {
  const f = fixture(t);
  f.write();
  await f.dispatch().observe(f.input);
  const initial = f.read();
  const oldId = initial.bindings[0].threadId;
  let attempts = 0;
  const permissions: boolean[] = [];
  f.transport.projectText = async ({ threadId }, stillAllowed) => {
    assert.equal(threadId, oldId);
    const i = ++attempts;
    if (i === 1) f.write({ ...f.config, codexSha256: sha('changed') });
    if (i !== 2) permissions.push(stillAllowed(true));
    return { kind: 'continued', threadId: i === 3 ? oldId : i === 4 ? f.config.threadId : randomUUID() };
  };
  for (const i of [1, 2, 3, 4]) {
    f.write();
    const item = { ...f.input, messageId: 'blocked-' + i };
    await f.dispatch().observe(item);
    await f.dispatch().observe(item);
  }
  assert.equal(attempts, 4);
  assert.deepEqual(permissions, [false, true, true]);
  assert.deepEqual(f.read().bindings, initial.bindings);
  assert.deepEqual(f.read().receipts.slice(1).map((r: any) => [r.threadId, r.status]), Array(4).fill([oldId, 'unknown']));
});

test('uncertain transport and interruption receipts suppress redelivery without persisting exception details', async t => {
  const f = fixture(t);
  f.write();
  let attempts = 0;
  const fail = async () => { attempts++; throw new Error('private transport detail'); };
  f.transport.createThread = fail;
  f.transport.wakeLinkedThread = fail;
  const reply = { ...f.input, messageId: 'om_reply', replyToMessageId: 'om_notification' };
  for (const input of [f.input, reply, f.input, reply]) await f.dispatch().observe(input);
  assert.equal(attempts, 2);
  const state = f.read();
  assert.equal(state.receipts[0].status, 'unknown');
  assert.equal(state.receipts[1].status, 'linked');
  assert.equal(state.receipts[1].wake, 'unknown');
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /private transport detail/);
  state.receipts[0].status = 'pending';
  state.receipts[1].wake = 'pending';
  fs.writeFileSync(f.file, JSON.stringify(state));
  await Promise.all([f.dispatch().observe(f.input), f.dispatch().observe(reply)]);
  assert.equal(attempts, 2);
});

test('an invalid create result cannot become a binding and existing bindings cannot target the active thread', async t => {
  const f = fixture(t);
  f.write();
  f.transport.createThread = async () => f.config.threadId;
  await f.dispatch().observe(f.input);
  assert.equal(f.read().receipts[0].status, 'unknown');
  assert.deepEqual(f.read().bindings, []);
  const dedicated = randomUUID();
  f.transport.createThread = async () => dedicated;
  await f.dispatch().observe({ ...f.input, messageId: 'om_new' });
  f.write({ ...f.config, threadId: dedicated });
  await assert.rejects(f.dispatch().observe({ ...f.input, messageId: 'om_after' }), /feishu_desktop_dispatch_unavailable/);
  assert.deepEqual(f.calls, []);
});

test('the opt-in is rechecked for waiting events and a damaged receipt store is never replaced', async t => {
  const f = fixture(t);
  f.write();
  f.transport.createThread = async () => {
    f.write({ ...f.config, enabled: false });
    return randomUUID();
  };
  await Promise.all([f.dispatch().observe(f.input), f.dispatch().observe({ ...f.input, messageId: 'om_waiting' })]);
  assert.equal(f.read().receipts.length, 1);
  f.write();
  const content = fs.readFileSync(f.file, 'utf8');
  for (const damaged of ['{}', content.replace('{', '{"bindings":[],'),
    content.replace('"projected"', '"other"'), content.replace('{', '{"unexpected":true,')]) {
    fs.writeFileSync(f.file, damaged);
    await assert.rejects(f.dispatch().observe(f.input), /^Error: feishu_desktop_dispatch_unavailable$/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), damaged);
  }
  assert.deepEqual(f.calls, []);
});

test('reject redirected workspace, hardlinked opt-in or state, and preserve unfamiliar write locks', async t => {
  const f = fixture(t);
  f.write();
  const alias = path.join(f.home, 'linked');
  fs.symlinkSync(f.input.workingDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await f.dispatch().observe({ ...f.input, workingDirectory: alias });
  const linkedFile = path.join(f.home, 'linked-file');
  fs.linkSync(f.settings, linkedFile);
  await f.dispatch().observe(f.input);
  assert.equal(fs.existsSync(f.file), false);
  fs.unlinkSync(linkedFile);
  fs.mkdirSync(path.dirname(f.file));
  const lock = f.file + '.write.lock';
  fs.writeFileSync(lock, 'unconfirmed owner');
  await assert.rejects(f.dispatch().observe(f.input), /feishu_desktop_dispatch_unavailable/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'unconfirmed owner');
  fs.unlinkSync(lock);
  fs.writeFileSync(f.file, JSON.stringify({ schema: 'feishu-desktop-receipts/v1', receipts: [], bindings: [] }));
  fs.linkSync(f.file, linkedFile);
  await assert.rejects(f.dispatch().observe(f.input), /feishu_desktop_dispatch_unavailable/);
  assert.deepEqual(f.calls, []);
});
