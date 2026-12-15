import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskUsage, type WorkflowPanelRunContract as Run } from '@codex-im-suite/contracts/workflow';
import { matchingSession, workbenchItems } from './workbench-model.js';

const time = '2026-12-01T00:00:00Z';
const base: Run = { id: 'r1', channelType: 'feishu', chatId: 'oc_a', sessionId: 's',
  promptPreview: '一份文件', startedAt: time, updatedAt: time, stage: 'failed', status: 'failed', events: [] };

test('old failures stay searchable; unbound fixtures stay out; undelivered output stays actionable', () => {
  const items = workbenchItems([base, { ...base, id: 'no-chat', chatId: undefined },
    { ...base, id: 'r2', delivery: { status: 'unknown', resultHash: 'a'.repeat(64), attempts: 1, sentParts: 1, totalParts: 2 } }],
    [], [], Date.parse(time) + 2 * 86_400_000);
  assert.deepEqual(items.map(i => [i.run?.id, i.attention]), [['r1',false],['r2',true]]);
});

test('a session id alone cannot link an unrelated group or ambiguous receipt', () => {
  type Sessions = Parameters<typeof matchingSession>[1];
  const sessions = [{ sessionId: 's', channelType: 'feishu', chatId: 'oc_b' }] as Sessions;
  assert.equal(matchingSession(base, sessions), undefined);
  const owner = { ...sessions[0], chatId: 'oc_a' };
  assert.equal(matchingSession(base, [...sessions, owner]), owner);
  assert.equal(matchingSession(base, [owner, owner]), undefined);
});

test('the inbox separates authorization from notification delivery and unknown usage from zero', () => {
  const event: Run['events'][number] = { id: 'a', runId: 'r1', stage: 'failed', type: 'workflow.goal.document',
    data: { outcome: 'waiting_authorization' }, at: time, message: '等待原发起人授权' };
  const [item] = workbenchItems([{ ...base, status: 'succeeded', events: [event] }], [], []);
  assert.equal(item.kind, 'waiting');
  assert.equal(item.attention, true);
  assert.equal(taskUsage({ input_tokens: 0 }).total, undefined);
  assert.equal(taskUsage({ input_tokens: 0, output_tokens: 0 }).total, 0);
});
