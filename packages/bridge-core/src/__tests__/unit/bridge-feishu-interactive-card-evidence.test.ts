import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseFeishuInteractiveCardEvidence } from '../../lib/bridge/feishu-interactive-card-evidence.js';
import { buildFinalCardJson } from '../../lib/bridge/markdown/feishu.js';

describe('Feishu interactive card evidence boundary', () => {
  it('does not inject folded usage counters into a quoted task or suppress a real discussion of tokens', () => {
    const card = buildFinalCardJson('这里讨论模型与用量是否准确。', [], { status: '已完成', elapsed: '3s' },
      { model: 'gpt-5', tokenUsage: { input_tokens: 120, output_tokens: 15 } });
    const evidence = parseFeishuInteractiveCardEvidence(card);
    assert.match(evidence.visibleText, /这里讨论模型与用量是否准确/u);
    assert.doesNotMatch(evidence.visibleText, /gpt-5|缓存读|总计 135/u);
    assert.match(evidence.rawText, /总计 135/u);
  });
  it('separates terminal completion metadata from the business body', () => {
    const evidence = parseFeishuInteractiveCardEvidence(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: '这叫一鼓作气，不叫胜负心。' },
          { tag: 'markdown', content: '已完成 · 5.6s' },
        ],
      },
    }));

    assert.equal(evidence.visibleText, '这叫一鼓作气，不叫胜负心。');
    assert.deepEqual(evidence.textParts, ['这叫一鼓作气，不叫胜负心。']);
    assert.deepEqual(evidence.presentationTextParts, ['已完成 · 5.6s']);
    assert.equal(evidence.presentationMetadataRemoved, true);
  });

  it('separates the structured footer after a divider without dropping the result', () => {
    const evidence = parseFeishuInteractiveCardEvidence(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: '构建结果：全部通过。' },
          { tag: 'hr' },
          {
            tag: 'markdown',
            content: '<font color="grey">✓ 已完成 · 耗时：5.6s · 来源：Codex · 模型：gpt-5</font>',
            text_size: 'notation',
          },
        ],
      },
    }));

    assert.equal(evidence.visibleText, '构建结果：全部通过。');
    assert.equal(evidence.presentationMetadataRemoved, true);
    assert.match(evidence.rawText, /5\.6s/u);
  });

  it('removes notation-only execution badges and compound elapsed time', () => {
    const evidence = parseFeishuInteractiveCardEvidence(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: '正文结论。' },
          {
            tag: 'markdown',
            content: '<font color="green">● 结果已生成</font>　<font color="grey">● 仅文本回复</font>',
            text_size: 'notation',
          },
          { tag: 'hr' },
          { tag: 'markdown', content: '✅ · 耗时：1m 2s', text_size: 'notation' },
        ],
      },
    }));

    assert.equal(evidence.visibleText, '正文结论。');
    assert.deepEqual(evidence.presentationTextParts, [
      '<font color="green">● 结果已生成</font>　<font color="grey">● 仅文本回复</font>',
      '✅ · 耗时：1m 2s',
    ]);
  });

  it('keeps a card whose only business text genuinely discusses elapsed time', () => {
    const evidence = parseFeishuInteractiveCardEvidence(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: '任务已完成，用时 5.6 秒，主要瓶颈是网络。' },
        ],
      },
    }));

    assert.equal(evidence.visibleText, '任务已完成，用时 5.6 秒，主要瓶颈是网络。');
    assert.deepEqual(evidence.presentationTextParts, []);
    assert.equal(evidence.presentationMetadataRemoved, false);
  });
});
