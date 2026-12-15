import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initBridgeContext } from '../../lib/bridge/context.js';
import type { BridgeStore } from '../../lib/bridge/host.js';
import type { ChannelBinding, InboundMessage } from '../../lib/bridge/types.js';
import { FeishuAdapter } from '../../lib/bridge/adapters/feishu-adapter.js';
import { captureFeishuTurnAuthority, cancelTurnAction, redeliverTurnAction } from '../../lib/bridge/application/feishu-turn-actions.js';
import { FeishuTurnActionRegistry } from '../../lib/bridge/channels/feishu/cards/turn-action-registry.js';

const receipt = { userId: 'ou_orig', chatId: 'oc_orig', messageId: 'om_card' };
function fixture(chatType: 'group' | 'p2p' = 'group') {
  const settings: Record<string, string> = { bridge_allowed_workspace_roots: process.cwd() };
  const binding = { id: 'binding', channelType: 'feishu', chatType, active: true, chatId: receipt.chatId,
    codepilotSessionId: 'session', workingDirectory: process.cwd(), updatedAt: new Date().toISOString() } as ChannelBinding;
  const message: InboundMessage = { messageId: 'om_source', text: 'private command', feishuLiveTurnUser: true, timestamp: Date.now(),
    address: { channelType: 'feishu', chatId: receipt.chatId, userId: receipt.userId, chatType } };
  const state = { role: 'operator', submissions: 0 };
  const denied = new Set<'redeliver' | 'attachments' | 'cancel'>();
  initBridgeContext({
    store: { getChannelBinding: () => binding, getSession: () => ({ working_directory: process.cwd() }),
      getSetting: (key: string) => settings[key], insertOutboundRef: () => {} } as unknown as BridgeStore,
    llm: { streamChat: () => { throw new Error('no provider'); } }, permissions: { resolvePendingPermission: () => false },
    lifecycle: {}, feishuGroupLimits: () => denied,
  });
  const authority = captureFeishuTurnAuthority(message, binding, () => state.role);
  assert.ok(authority);
  const cancel = cancelTurnAction(authority, () => { state.submissions++; return true; })!;
  const retry = redeliverTurnAction(authority, message.messageId, {
    getFeishuDeliveryAction: () => ({ needsConfirmation: true, submit: (confirmed: boolean) => {
      assert.equal(confirmed, true); state.submissions++; return true;
    } }),
  })!;
  return { binding, message, settings, cancel, retry, state, denied };
}

test('only fresh live events are eligible, not backfill, callback-like raw text or rehydrated history', () => {
  const { binding, message } = fixture();
  assert.equal(captureFeishuTurnAuthority({ ...message, feishuLiveTurnUser: undefined, raw: { feishuLiveTurnUser: true } }, binding, () => 'operator'), undefined);
  assert.equal(captureFeishuTurnAuthority({ ...message, timestamp: Date.now() - 301_000 }, binding, () => 'operator'), undefined);
});

test('a bound callback is single-use, ignores copied buttons and requires the actual card receipt', () => {
  const { cancel, state } = fixture();
  const registry = new FeishuTurnActionRegistry();
  assert.equal(registry.issue(cancel, receipt.chatId, 'om_other'), undefined);
  const ticket = registry.issue(cancel, receipt.chatId, 'om_source')!;
  const key = ticket.element.behaviors[0].value.callback_data;
  assert.doesNotMatch(JSON.stringify(ticket.element), /ou_orig|oc_orig|om_source|private command/);
  registry.handle(key, receipt);
  ticket.bind(receipt.messageId);
  for (const changed of [{ userId: 'ou_other' }, { chatId: 'oc_other' }, { messageId: 'om_other' }]) {
    registry.handle(key, { ...receipt, ...changed });
  }
  assert.equal(state.submissions, 0);
  registry.handle(key, receipt);
  registry.handle(key, receipt);
  assert.equal(state.submissions, 1);
});

test('expiry, teardown, role, group, membership, binding, session and workspace drift fail closed', () => {
  for (const change of ['ttl', 'restart', 'finalized', 'role', 'group', 'member', 'binding', 'session', 'workspace']) {
    let now = 100;
    const { cancel, settings, state, denied, binding } = fixture();
    const registry = new FeishuTurnActionRegistry(() => now);
    const offer = registry.issue(cancel, receipt.chatId, 'om_source')!;
    offer.bind(receipt.messageId);
    if (change === 'ttl') now += 3_600_000;
    if (change === 'restart') registry.clear();
    if (change === 'finalized') registry.close(receipt.messageId);
    if (change === 'role') state.role = 'viewer';
    if (change === 'group') settings.bridge_feishu_group_policy = 'allowlist';
    if (change === 'member') denied.add('cancel');
    if (change === 'binding') binding.id = 'other';
    if (change === 'session') binding.codepilotSessionId = 'other';
    if (change === 'workspace') binding.workingDirectory = 'other';
    registry.handle(offer.element.behaviors[0].value.callback_data, receipt);
    assert.equal(state.submissions, 0, change);
  }
});

test('unknown delivery issues a distinct confirmation tied to the same card and rechecks current group policy', () => {
  for (const change of ['same', 'expired', 'denied']) {
    let now = 20;
    const { retry, state, denied } = fixture();
    const registry = new FeishuTurnActionRegistry(() => now);
    const offer = registry.issue(retry, receipt.chatId, 'om_source')!;
    offer.bind(receipt.messageId);
    const key = offer.element.behaviors[0].value.callback_data;
    const result = registry.handle(key, receipt) as any;
    assert.match(result.toast.content, /未知/);
    const confirmKey = result.card.data.body.elements.at(-1).behaviors[0].value.callback_data;
    assert.notEqual(key, confirmKey);
    registry.handle(key, receipt);
    registry.handle(confirmKey, { ...receipt, userId: 'ou_other' });
    assert.equal(state.submissions, 0);
    if (change === 'expired') now += 120_001;
    if (change === 'denied') denied.add('attachments');
    registry.handle(confirmKey, receipt);
    registry.handle(confirmKey, receipt);
    assert.equal(state.submissions, change === 'same' ? 1 : 0);
  }
});

test('real adapter uses original IM source and rejects synthetic chat IDs, removes cancellation at finalization', async () => {
  const { cancel, retry, state } = fixture('p2p');
  const adapter = new FeishuAdapter() as any;
  adapter.running = true;
  const cards: any[] = [];
  adapter.restClient = {
    cardkit: { v2: { card: {
      create: async (value: any) => { cards.push(JSON.parse(value.data.data)); return { data: { card_id: 'card' } }; },
      streamContent: async () => ({}), update: async (value: any) => { cards.push(JSON.parse(value.data.data)); },
    } } },
    im: { message: { reply: async (value: any) => {
      assert.equal(value.path.message_id, 'om_source'); return { data: { message_id: receipt.messageId } };
    } }, messageReaction: { create: async () => ({}) } },
  };
  adapter.lastIncomingMessageId.set(receipt.chatId, 'om_different');
  adapter.onMessageStart(receipt.chatId, { sourceMessageId: 'om_source', mobileAction: cancel });
  await adapter.streamingCards.getCreation(receipt.chatId);
  const key = cards[0].body.elements.at(-1).behaviors[0].value.callback_data;
  const event = { operator: { open_id: receipt.userId }, action: { value: { callback_data: key, chatId: receipt.chatId } },
    context: { open_message_id: receipt.messageId } };
  await adapter.handleCardAction(event);
  assert.equal(state.submissions, 0);
  const finalized = await adapter.onStreamEnd(receipt.chatId, 'error', '未完成：文件发送失败', undefined, [], undefined,
    { mobileAction: retry, sourceMessageId: 'om_source', noticeOnly: true });
  assert.equal(finalized, true);
  const real = { ...event, context: { ...event.context, open_chat_id: receipt.chatId } };
  await adapter.handleCardAction(real);
  assert.equal(state.submissions, 0);
  const next = await adapter.handleCardAction({ ...real, action: { value: cards[1].body.elements.at(-1).behaviors[0].value } });
  assert.match(next.toast.content, /未知/);
  await adapter.handleCardAction({ ...real, action: { value: next.card.data.body.elements.at(-1).behaviors[0].value } });
  assert.equal(state.submissions, 1);
});
