import { it } from 'node:test';
import assert from 'node:assert/strict';
import { isMemoryOnlyTurn, normalizeMemoryIntentForTurn } from '../../lib/bridge/application/memory-intent-routing-policy.js';

it('ignores generic task clarification even when a memory specialist is confident', () => {
  for (const text of ['你查一下', '帮我检查家具表', '为什么没干活', '再试一下']) {
    for (const scope of ['temporary', 'group', undefined] as const) {
      const result = normalizeMemoryIntentForTurn(text, {
        action: 'clarify', scope, confidence: 0.99, candidates: [], clarification: '你想让我查什么？',
      });
      assert.equal(result?.action, 'ignore');
    }
    assert.equal(isMemoryOnlyTurn(text, false), false);
  }
});

it('preserves explicit memory scope clarification and implicit mapping candidates', () => {
  assert.equal(normalizeMemoryIntentForTurn('请记住这个命名', {
    action: 'clarify', confidence: 0.9, clarification: '保存到当前群吗？',
  })?.action, 'clarify');
  assert.equal(normalizeMemoryIntentForTurn('这个映射只在H项目生效：HSScene=医院', {
    action: 'clarify', scope: 'long_term', confidence: 0.9,
    candidates: [{ key: 'HSScene', value: '医院', text: 'HSScene=医院' }],
  })?.action, 'clarify');
});

it('keeps independent tasks executable when memory is also handled or blocked', () => {
  for (const text of ['检查家具表，并记住检查结果', '查一下，然后记住结果', '记住项目代号是夜航，然后检查当前目录', '重发并艾特乔治，后面也记住']) {
    assert.equal(isMemoryOnlyTurn(text, true), false, text);
  }
  for (const text of ['请你记住，项目代号是夜航', '记住HSScene里面的交互物相关：Assets/Actor/Prop', '把这条约束仅作为当前对话上下文处理。']) {
    assert.equal(isMemoryOnlyTurn(text, true), true, text);
  }
});
