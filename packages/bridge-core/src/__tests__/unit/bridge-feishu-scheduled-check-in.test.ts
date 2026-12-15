import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeishuAdapter } from '../../lib/bridge/adapters/feishu-adapter.js';
import { initBridgeContext } from '../../lib/bridge/context.js';
import type { BridgeStore, ScheduledTaskActionHost } from '../../lib/bridge/host.js';

function setup() {
  const settings: Record<string, string> = { bridge_feishu_group_policy: 'allowlist', bridge_feishu_group_allow_from: 'oc_group' };
  const denied = new Set<'tools'>();
  const seen: string[] = [];
  const adapter = new FeishuAdapter() as unknown as {
    running: boolean; enqueue(): void;
    handleCardAction(event: unknown): Promise<{ toast: { type: string; content: string } }>;
    getAuthContext(): object; fetchTenantAccessToken(): Promise<string>;
  };
  adapter.running = true;
  adapter.enqueue = () => assert.fail('a check-in must not enter a conversation');
  adapter.getAuthContext = () => ({ appId: 'fixture', appSecret: 'fixture', baseUrl: 'https://fixture.invalid' });
  adapter.fetchTenantAccessToken = async () => 'fixture';
  const checkIn: ScheduledTaskActionHost['checkIn'] = async input => {
    seen.push(input.userId);
    if (!await input.verifyGroupMember() || !input.allowed()) return { status: 'denied' };
    return { status: 'recorded', count: 1 };
  };
  initBridgeContext({ store: { getSetting: (key: string) => settings[key] } as unknown as BridgeStore,
    scheduledTasks: { checkIn } as ScheduledTaskActionHost, feishuGroupLimits: () => denied,
    permissions: { resolvePendingPermission: () => false }, lifecycle: {}, llm: { streamChat: () => assert.fail() } });
  const event = {
    context: { open_chat_id: 'oc_group', open_message_id: 'om_card' }, operator: { open_id: 'ou_sender' },
    action: { value: { callback_data: 'scheduled-check-in:task_fixture:3:' + 'a'.repeat(64),
      chatId: 'oc_group', userId: 'ou_forged', messageId: 'om_card' } },
  };
  return { adapter, settings, event, seen, denied };
}

test('only native click identities in allowed groups reach the check-in host', async () => {
  const { adapter, settings, event, seen, denied } = setup();
  for (const invalid of [{ ...event, context: {} }, { ...event, operator: {} },
    { ...event, context: { ...event.context, open_chat_id: 'oc_copy' } }]) {
    assert.equal((await adapter.handleCardAction(invalid)).toast.type, 'info');
  }
  denied.add('tools');
  await adapter.handleCardAction(event);
  denied.clear();
  settings.bridge_feishu_group_policy = 'disabled';
  await adapter.handleCardAction(event);
  assert.deepEqual(seen, []);
});

test('membership uses an exact official open ID even without display names, and rechecks limits after lookup', async t => {
  const { adapter, event, seen, denied } = setup();
  const prior = globalThis.fetch;
  t.after(() => { globalThis.fetch = prior; });
  let pages = 0;
  globalThis.fetch = async url => {
    assert.equal(new URL(String(url)).pathname, '/open-apis/im/v1/chats/oc_group/members');
    pages++;
    if (pages === 3) denied.add('tools');
    return Response.json({ code: 0, data: { items: [{ member_id: pages === 1 ? 'ou_other' : 'ou_sender',
      member_id_type: 'open_id', name: pages === 1 ? 'ou_sender' : '' }] } });
  };
  assert.equal((await adapter.handleCardAction(event)).toast.type, 'info');
  assert.equal((await adapter.handleCardAction(event)).toast.type, 'success');
  assert.equal((await adapter.handleCardAction(event)).toast.type, 'info');
  assert.deepEqual(seen, ['ou_sender', 'ou_sender', 'ou_sender']);
});
