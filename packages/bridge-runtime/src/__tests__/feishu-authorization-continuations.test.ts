import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeishuAuthorizationContinuations as Journal, protectFeishuContinuation } from '../feishu-authorization-continuations.js';
import { FeishuOAuthService, FeishuOAuthStateStore, FeishuOAuthTokenStore } from '../feishu-oauth.js';

function fixture(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-continuations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'journal.json');
}
const codec = async (op: string, text: string) => op === 'Protect'
  ? Buffer.from(text).toString('base64') : Buffer.from(text, 'base64').toString();
const req = { channelType: 'feishu', chatType: 'p2p', userId: 'ou_original', chatId: 'oc_private', sessionId: 'original-session',
  requesterRole: 'owner', bindingId: 'binding', workingDirectory: 'C:\\Private', text: '私人原任务 https://example.feishu.cn/docx/doc1', messageId: 'm1' };

test('real OAuth callback: encrypted request pointer, bound identity, duplicate suppression, offline and restart', async t => {
  const file = fixture(t);
  const journal = new Journal(file, async () => 'offline', codec);
  const stateStore = new FeishuOAuthStateStore(file + '.state');
  const options = {
    stateStore, continuations: journal,
    config: { mode: 'manual' as const, appId: 'app', appSecret: 'not-a-secret', scopes: ['docx:document:readonly'],
      waitForAuthorizationMs: 0, callbackPath: '/feishu/oauth/callback' },
    tokenStore: new FeishuOAuthTokenStore(file + '.tokens', { protect: async v => v, unprotect: async v => v }),
    fetch: async (url: string | URL | Request) => Response.json({ code: 0, data: String(url).endsWith('user_info')
      ? { open_id: req.userId } : { access_token: 'fake_token', scope: 'docx:document:readonly', expires_in: 600 } }),
  };
  const auth = new FeishuOAuthService(options);
  const result = await auth.requestUserAuthorization({ ...req, resourceClass: 'cloud_document', linkUrls: ['https://example.feishu.cn/docx/doc1'],
    requestedScopes: options.config.scopes });
  assert.equal(result.status, 'auth_required');
  assert.ok(result.authorizationRequestId);
  const text = 'http://127.0.0.1:17321/feishu/oauth/callback?code=fixture&state=' + result.authorizationRequestId;
  for (const p of [file, file + '.state']) assert.doesNotMatch(fs.readFileSync(p, 'utf8'), /私人原任务|example\.feishu|fake_token|Private/);
  const restarted = new FeishuOAuthService({ ...options, stateStore: new FeishuOAuthStateStore(file + '.state') });
  for (const bad of [{ userId: 'ou_other' }, { chatId: 'oc_other' }, { chatType: 'group' }]) {
    assert.equal((await restarted.handleManualCallbackText({ ...req, ...bad, text })).status, 'error');
  }
  const replies = await Promise.all([1, 2].map(() => restarted.handleManualCallbackText({ ...req, text })));
  assert.deepEqual(replies.map(r => r.status).sort(), ['bound', 'error']);
  await journal.drain();
  assert.equal(journal.status(req)[0].reason, 'offline');
  let calls = 0;
  const fresh = new Journal(file, async (original, claim) => {
    assert.equal(original.text, req.text);
    assert.equal(original.sessionId, req.sessionId);
    assert.ok(claim());
    assert.equal(claim(), false);
    calls++;
    return 'handed_off';
  }, codec);
  await Promise.all([fresh.drain(), fresh.drain()]);
  await fresh.drain();
  assert.equal(calls, 1);
  assert.equal(fresh.status(req)[0].phase, 'handed_off');
  assert.deepEqual(fresh.status({ ...req, userId: 'another' }), []);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /payload|original-session|ou_original|oc_private/);
});

test('after stop the old link cannot exchange tokens and a new request receives its own card', async t => {
  const file = fixture(t);
  const journal = new Journal(file, async () => assert.fail('unexpected dispatch'), codec);
  let exchanges = 0;
  const service = new FeishuOAuthService({
    config: { mode: 'manual', appId: 'app', appSecret: 'fixture', scopes: ['docx:document:readonly'],
      waitForAuthorizationMs: 0, callbackPath: '/callback' },
    stateStore: new FeishuOAuthStateStore(file + '.state'),
    tokenStore: new FeishuOAuthTokenStore(file + '.tokens'), continuations: journal,
    fetch: async () => { exchanges++; throw new Error('unauthorized exchange'); },
  });
  const send = (messageId: string) => service.requestUserAuthorization({
    ...req, messageId, resourceClass: 'cloud_document', linkUrls: [], requestedScopes: ['docx:document:readonly'],
  });
  const first = await send('first');
  assert.equal(first.status, 'auth_required');
  assert.equal(journal.cancel({ chatId: req.chatId, userId: req.userId }), 1);
  const next = await send('next');
  assert.equal(next.status, 'auth_required');
  assert.equal(next.cardDisposition, 'send');
  assert.notEqual(next.authorizationRequestId, first.authorizationRequestId);
  const callback = await service.handleOAuthCallback(new URL('http://localhost/callback?code=test&state=' + first.authorizationRequestId));
  assert.equal(callback.ok, false);
  assert.equal(exchanges, 0);
  assert.deepEqual(journal.status(req).map(row => row.phase), ['cancelled', 'waiting']);
});

test('a ready continuation expiring behind the session lock is never dispatched', async t => {
  let now = 10;
  const journal = new Journal(fixture(t), async (_request, claim) => {
    now = 30;
    assert.equal(claim(), false);
    return 'blocked';
  }, codec, () => now);
  const row = await journal.stage('document', req, 20);
  journal.authorize('document', [row], req.userId, req.chatId, true);
  await journal.drain();
  assert.equal(journal.status(req)[0].phase, 'expired');
});

test('authorization is scoped to identity, chat, kind and cannot revive cancelled or expired work', async t => {
  let now = 100;
  const journal = new Journal(fixture(t), async () => { assert.fail('no dispatch'); }, codec, () => now);
  const first = await journal.stage('document', req, 200);
  await assert.rejects(journal.stage('document', { ...req, chatType: 'group' }, 200));
  assert.equal(journal.authorize('document', [first], req.userId, 'oc_other', true), 0);
  assert.equal(journal.authorize('document', [first], 'ou_other', req.chatId, true), 0);
  assert.equal(journal.authorize('shared_cli', [first], req.userId, req.chatId, true), 0);
  assert.equal(journal.cancel({ chatId: req.chatId, userId: 'ou_other' }), 0);
  assert.equal(journal.cancel(req), 1);
  assert.equal(journal.authorize('document', [first], req.userId, req.chatId, true), 0);
  await journal.stage('document', { ...req, messageId: 'm2' }, 200);
  now = 201;
  await journal.drain();
  assert.deepEqual(journal.status(req).map(i => i.phase), ['cancelled', 'expired']);
});

test('restart after claim never replays a possible write, and CLI device codes are never restored', async t => {
  const file = fixture(t);
  const journal = new Journal(file, async (_request, claim) => {
    assert.ok(claim());
    const afterCrash = new Journal(file, async () => assert.fail('replay'), codec);
    assert.deepEqual(afterCrash.status(req).map(i => i.phase), ['unknown', 'blocked']);
    await afterCrash.drain();
    throw new Error('unknown outcome');
  }, codec);
  const row = await journal.stage('document', req, Date.now() + 60000);
  const cli = { ...req, messageId: 'm2', challenge: { deviceCode: 'cannot-persist' } };
  await journal.stage('shared_cli', cli, Date.now() + 60000);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.doesNotMatch(await codec('Unprotect', data.items[1].payload), /challenge|cannot-persist/);
  journal.authorize('document', [row], req.userId, req.chatId, true);
  await journal.drain();
  assert.equal(journal.status(req)[0].phase, 'unknown');
});

test('Windows protected continuation round-trips UTF-8 and rejects ciphertext with another binding', { skip: process.platform !== 'win32' }, async () => {
  const sealed = await protectFeishuContinuation('Protect', req.text, 'a'.repeat(64));
  assert.equal(await protectFeishuContinuation('Unprotect', sealed, 'a'.repeat(64)), req.text);
  await assert.rejects(protectFeishuContinuation('Unprotect', sealed, 'b'.repeat(64)));
});
