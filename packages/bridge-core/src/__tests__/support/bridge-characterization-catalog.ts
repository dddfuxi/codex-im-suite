export type BridgeCharacterizationDomain =
  | 'inbound'
  | 'permission'
  | 'reminder'
  | 'direct_message'
  | 'history'
  | 'media'
  | 'sticker'
  | 'attachment'
  | 'card'
  | 'artifact'
  | 'delivery';

export interface BridgeCharacterizationEntry {
  domain: BridgeCharacterizationDomain;
  testFile: string;
  testTitle: string;
  additionalTests?: readonly { testFile: string; testTitle: string }[];
}

/**
 * Task 8 渐进拆分的最低行为护栏。
 * 目录只引用真实执行的回归测试，不复制实现，也不把测试标题当运行时协议。
 */
export const BRIDGE_CHARACTERIZATION_CATALOG: readonly BridgeCharacterizationEntry[] = [
  {
    domain: 'inbound',
    testFile: 'bridge-feishu-adapter.test.ts',
    testTitle: 'enqueues accepted text before slow chat and history evidence is prepared',
    additionalTests: [
      { testFile: 'bridge-manager.test.ts', testTitle: 'keeps judgment questions on the configured provider after the Jev rollback' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'serves start and help from one active command surface without invoking the provider' },
    ],
  },
  {
    domain: 'permission',
    testFile: 'bridge-permission-safety.test.ts',
    testTitle: 'requires owner before an operator can approve a high-risk permission card',
  },
  {
    domain: 'reminder',
    testFile: 'bridge-manager.test.ts',
    testTitle: 'executes cti-reminder through the real reminder host and only sends the host result',
  },
  {
    domain: 'direct_message',
    testFile: 'bridge-manager.test.ts',
    testTitle: 'executes cti-direct-message through the channel adapter and only confirms in the source chat',
  },
  {
    domain: 'history',
    testFile: 'bridge-feishu-history-index-sync.test.ts',
    testTitle: 'incrementally paginates until a page has no newer messages and writes normalized records once',
  },
  {
    domain: 'media',
    testFile: 'bridge-feishu-adapter.test.ts',
    testTitle: 'reuses stored sticker media for repeated sticker file keys without Feishu downloads',
    additionalTests: [
      { testFile: '../../lib/bridge/adapters/feishu-audio-delivery.test.ts', testTitle: '飞书语音 reply/create 两路固定上传 opus 并发送 audio' },
      { testFile: '../../lib/bridge/adapters/feishu-audio-inbound.test.ts', testTitle: '当前真实飞书语音显式标记 feishu_audio 并绑定同一 message_id/file_key/attachmentId' },
    ],
  },
  {
    domain: 'sticker',
    testFile: 'bridge-manager.test.ts',
    testTitle: 'records visually analyzed sticker candidates and sends the selected one for generic sticker requests',
  },
  {
    domain: 'attachment',
    testFile: 'conversation-engine.test.ts',
    testTitle: 'stages transient IM attachments in runtime upload cache instead of workspace',
  },
  {
    domain: 'card',
    testFile: 'bridge-feishu-adapter.test.ts',
    testTitle: 'persists original task and final result for a finalized streaming card',
  },
  {
    domain: 'artifact',
    testFile: 'bridge-manager.test.ts',
    testTitle: 'promotes a managed artifact only for an explicit owner project-write request',
  },
  {
    domain: 'delivery',
    additionalTests: [
      { testFile: 'bridge-manager.test.ts', testTitle: 'normal chat checkpoints its final plan and streaming receipt before workflow completion' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'normal chat refuses platform sends when its durable final plan cannot be saved' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'normal chat cannot report completion after a file send fails' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'never rediscovers an image after the encoding gate removed it' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'normal chat never reintroduces images rejected by encoding inspection' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'journaled delivery admits attachment paths before the encoding Host can read them' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'implicit image discovery cannot admit a sibling or a redirected workspace path' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'ordinary implicit images do not inherit global additional workspace roots' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'restored attachment inspection fails closed without acknowledging the original text' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'document turns guard cloud creation and freeze only the real document result for delivery' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'document creation never starts if its recovery checkpoint cannot be persisted' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'unknown cloud creation reports one explicit failure and never falls back to the model document body' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'restored sticker delivery refuses to reuse an expired turn authorization' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'stopping an ordinary turn releases a stalled final send and suppresses late completion' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'stopping during cloud creation releases the turn without indexing or delivering a late document' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'checkpoints proactive text and attachments before dispatch and skips acknowledged parts' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'does not create a cloud document when its index Host is unavailable or unreadable' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'reports the real created document when local indexing fails without creating another document' },
      { testFile: 'bridge-manager.test.ts', testTitle: 'records a created document and persists cloud-guide metadata through the injected Host' },
    ],
    testFile: 'bridge-manager.test.ts',
    testTitle: 'delivers cti-final markdown through the Feishu outbound path as markdown',
  },
];
