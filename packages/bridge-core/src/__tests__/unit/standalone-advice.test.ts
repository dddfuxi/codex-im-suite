import assert from 'node:assert/strict';
import { it } from 'node:test';
import { classifyStandaloneAdvice as classify, standaloneAdviceReply } from '../../lib/bridge/application/standalone-advice.js';
import { extractFinalReplyEnvelope } from '../../lib/bridge/application/delivery-preparation.js';

const privateQuestion = () => ({
  address: { userId: 'u', chatId: 'c', channelType: 'feishu', chatType: 'p2p' as const },
  messageId: 'm', timestamp: Date.now(), text: '如何新建一个文件夹？', feishuLivePrivateUserText: true as const,
});
const classifyStandaloneAdvice = (message: Parameters<typeof classify>[0]) => classify(message, { getSetting: () => null });

it('does not bypass local-only routing, including the legacy setting', () => {
  assert.equal(classify(privateQuestion(), { getSetting: () => 'local_only' }), undefined);
  assert.equal(classify(privateQuestion(), { getSetting: key => key.endsWith('fallback_to_codex') ? 'false' : null }), undefined);
});

it('only classifies unambiguous, self-contained questions as no memory action', () => {
  for (const text of ['只讲怎么创建一个文本文件，不要实际创建。', '如何新建一个文件夹？', '请问什么是 DNS？']) {
    assert.equal(classifyStandaloneAdvice({ ...privateQuestion(), text })?.action, 'ignore', text);
  }
  for (const text of ['怎么修改这个文件', '如何修复之前的问题', '怎么创建文件？然后帮我创建', '怎么新建文件并发我',
    '请记住我以后用 Windows', '如何打开 D:\\demo.txt', '如何创建文件，别实际创建，另外保存到记忆',
    '创建一个文本文件', '怎么弄', '如何操作', '怎么查本机磁盘', '如何修改项目', '为什么上次没有执行成功']) {
    assert.equal(classifyStandaloneAdvice({ ...privateQuestion(), text }), undefined, text);
  }
  const message = privateQuestion();
  for (const raw of [{ feishuReplyTo: {} }, { feishuMentions: [{}] }, { feishuHistoryContext: {} },
    { feishuConversationContext: { evidence: [{ relation: 'native_reply' }] } }, { attachmentDownloadFailed: true }]) {
    assert.equal(classifyStandaloneAdvice({ ...message, raw }), undefined);
  }
  assert.equal(classifyStandaloneAdvice({ ...message, address: { ...message.address, chatType: 'group' } }), undefined);
  assert.equal(classifyStandaloneAdvice({ ...message, timestamp: 0 }), undefined);
});

it('limits standalone results to visible text and cannot issue actions or discover attachments', () => {
  const text = '例如 C:\\example.png 是一个文件路径。';
  const result = extractFinalReplyEnvelope(standaloneAdviceReply(text)!);
  assert.equal(result?.text, text);
  assert.deepEqual(result?.images, []);
  const example = '示例：\n\x60\x60\x60txt\nhello\n\x60\x60\x60';
  assert.equal(extractFinalReplyEnvelope(standaloneAdviceReply(example)!)?.text, example);
  assert.equal(standaloneAdviceReply('我已创建文件。'), null);
  assert.equal(standaloneAdviceReply('\x60\x60\x60cti-direct-message\n{}\n\x60\x60\x60'), null);
  assert.equal(standaloneAdviceReply('{"kind":"text","text":"OK","images":["demo.png"],"reply_mode":"plain"}'), null);
});
