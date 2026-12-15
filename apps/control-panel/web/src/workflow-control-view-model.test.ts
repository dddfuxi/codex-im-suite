import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { WorkflowPanelRunContract } from '@codex-im-suite/contracts/workflow';
import { canCancelActiveReply, cancelActiveReplyTitle, canDraftWorkspaceHandoff, canRetryWorkflow, workflowRetryLabel, workflowDeliverySummary, workflowRetryPayload, workflowStatusLabel } from './workflow-control-view-model.js';

function run(status: WorkflowPanelRunContract['status']): WorkflowPanelRunContract {
  return {
    id: `run-${status}`,
    sessionId: 'session-1',
    promptPreview: '测试回复',
    stage: status === 'succeeded' ? 'delivered' : status === 'running' ? 'executing' : 'failed',
    status,
    startedAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    events: [],
  };
}

describe('workflow active reply controls', () => {
  it('distinguishes delivery retry from execution and explains uncertain platform outcomes', () => {
    const item = run('failed');
    item.delivery = { status: 'unknown', resultHash: 'a'.repeat(64), attempts: 1, sentParts: 1, totalParts: 2 };
    assert.equal(canRetryWorkflow(item), true);
    assert.equal(workflowRetryLabel(item), '重试投递');
    assert.deepEqual(workflowRetryPayload(item), { id: item.id, action: 'retry_delivery', resultHash: item.delivery.resultHash, deliveryStatus: 'unknown' });
    assert.match(workflowDeliverySummary(item), /1\/2.*结果未知.*不会重新执行 Agent/u);
    for (const status of ['running', 'succeeded', 'cancelled', 'retry_pending', 'retrying'] as const) {
      assert.equal(canRetryWorkflow({ ...item, status }), false);
    }
    delete item.delivery;
    assert.equal(workflowRetryLabel(item), '重试执行');
    assert.deepEqual(workflowRetryPayload(item), { id: item.id, action: 'retry_execution' });
    assert.equal(canRetryWorkflow(item), false);
  });
  it('offers artifact-only recovery without presenting a completed original task', () => {
    const item = run('failed');
    item.delivery = { kind: 'partial_artifacts', status: 'pending', resultHash: 'a'.repeat(64), attempts: 0, sentParts: 0, totalParts: 0 };
    assert.equal(canRetryWorkflow(item), false);
    item.delivery.totalParts = 3;
    assert.equal(canRetryWorkflow(item), true);
    assert.equal(workflowRetryLabel(item), '补交产物');
    assert.deepEqual(workflowRetryPayload(item), { id: item.id, action: 'deliver_partial', resultHash: item.delivery.resultHash, deliveryStatus: 'pending' });
    assert.match(workflowDeliverySummary(item), /2 个产物/u);
    for (const [status, label] of [['retry_pending', '补交已排队'], ['retrying', '正在补交']] as const) {
      const inProgress = { ...item, status };
      assert.equal(canRetryWorkflow(inProgress), false);
      assert.equal(workflowRetryLabel(inProgress), label);
      assert.match(workflowDeliverySummary(inProgress), new RegExp(label, 'u'));
    }
    item.delivery.status = 'succeeded';
    item.delivery.sentParts = 3;
    assert.equal(canRetryWorkflow(item), false);
    assert.equal(workflowRetryLabel(item), '产物已补交');
    assert.match(workflowDeliverySummary(item), /原任务仍未完成/u);
  });
  it('shows replay denied even with saved input, and leaves separately verified delivery available', () => {
    const item = run('failed');
    item.recovery = { kind: 'recoverable', reason: '输入已保存', markedAt: item.startedAt, input: { prompt: '执行动作' } };
    item.execution = { replaySafety: 'unsafe_unknown' };
    item.retry = { status: 'exhausted', attempts: 1, maxAttempts: 3 };
    assert.equal(workflowStatusLabel(item), '不可重跑');
    assert.equal(canRetryWorkflow(item), false);
    item.retry.status = 'unavailable';
    assert.equal(workflowStatusLabel(item), '不可重跑');
    delete item.execution;
    item.retry.lastError = 'retry_budget_exhausted';
    assert.equal(workflowStatusLabel(item), '重试耗尽');
    assert.equal(canRetryWorkflow(item), true);
    delete item.retry.lastError;
    item.delivery = { kind: 'partial_artifacts', status: 'pending', resultHash: 'a'.repeat(64), attempts: 0, sentParts: 0, totalParts: 2 };
    assert.equal(workflowStatusLabel(item), '可补投递');
    assert.equal(canRetryWorkflow(item), true);
  });
  it('enables termination only for a currently running reply', () => {
    assert.equal(canCancelActiveReply(run('running')), true);
    for (const status of ['succeeded', 'failed', 'cancelled', 'retry_pending', 'retrying'] as const) {
      assert.equal(canCancelActiveReply(run(status)), false);
    }
  });

  it('explains terminal and non-active states without implying Bridge shutdown', () => {
    assert.match(cancelActiveReplyTitle(run('running')), /不会停止 Bridge/);
    assert.match(cancelActiveReplyTitle(run('cancelled')), /已终止/);
    assert.match(cancelActiveReplyTitle(run('succeeded')), /已完成，无法终止/);
    assert.match(cancelActiveReplyTitle(run('retrying')), /不是当前聊天的活动回复/);
  });
});

it('keeps desktop workspace handoff inside the exact currently bound original Feishu chat', () => {
  const conversation = { chatId: 'oc_original', chatType: 'p2p', channelType: 'feishu', sessionId: 'session-1', hasLocalBinding: true };
  const item = { ...run('succeeded'), chatId: 'oc_original', channelType: 'feishu' };
  assert.equal(canDraftWorkspaceHandoff(conversation, item), true);
  assert.equal(canDraftWorkspaceHandoff({ ...conversation, channelType: 'lark' }, item), true);
  for (const mismatch of [
    { chatId: 'oc_other' }, { channelType: 'telegram' }, { chatType: 'group' }, { sessionId: 'session-2' }, { hasLocalBinding: false },
  ]) assert.equal(canDraftWorkspaceHandoff({ ...conversation, ...mismatch }, item), false);
  assert.equal(canDraftWorkspaceHandoff(conversation, { ...item, chatId: undefined }), false);
  assert.equal(canDraftWorkspaceHandoff(conversation, { ...item, channelType: undefined }), false);
  assert.equal(canDraftWorkspaceHandoff(conversation, { ...item, recovery: {
    kind: 'recoverable', markedAt: item.startedAt, reason: '', input: { prompt: '', channelType: 'feishu', chatId: 'oc_replay_target' },
  } }), false);
});
