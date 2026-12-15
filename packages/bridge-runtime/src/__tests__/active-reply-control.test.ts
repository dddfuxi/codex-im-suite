import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ActiveReplyCancelRequest } from 'claude-to-im';
import { ACTIVE_REPLY_CONTROL_PROTOCOL, getActiveReplyControlDirectories, handleActiveReplyControlRequest, startActiveReplyControlService } from '../active-reply-control.js';
import { completeWorkflowRun, readWorkflowStatus, recordWorkflowRecoveryInfo, startWorkflowRun } from '../workflow-status.js';

describe('active reply control', () => {
  let tempHome = '';
  const originalCtiHome = process.env.CTI_HOME;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-active-reply-control-'));
    process.env.CTI_HOME = tempHome;
  });

  afterEach(() => {
    if (originalCtiHome === undefined) delete process.env.CTI_HOME;
    else process.env.CTI_HOME = originalCtiHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it('matches the persisted run to the in-memory turn and records one cancelled terminal state', async () => {
    const run = startWorkflowRun({
      sessionId: 'session-a',
      prompt: '生成一段很长的回复',
      channelType: 'feishu',
      chatId: 'chat-a',
    });
    recordWorkflowRecoveryInfo(run.id, {
      prompt: '生成一段很长的回复',
      turnId: 'message-a',
      executionRequirement: { kind: 'none', reason: 'test', requiredToolFamilies: [] },
    });
    const seen: ActiveReplyCancelRequest[] = [];
    const result = await handleActiveReplyControlRequest({
      protocol: ACTIVE_REPLY_CONTROL_PROTOCOL,
      requestId: 'request-a',
      action: 'cancel_reply',
      workflowRunId: run.id,
      requestedAt: new Date().toISOString(),
    }, async (input) => {
      seen.push(input);
      return { disposition: 'accepted', sessionId: input.sessionId, turnId: input.turnId, detail: 'accepted' };
    });

    assert.equal(result.disposition, 'accepted');
    assert.deepEqual(seen, [{ sessionId: 'session-a', turnId: 'message-a', channelType: 'feishu', chatId: 'chat-a' }]);
    assert.equal(readWorkflowStatus().runs.find((item) => item.id === run.id)?.status, 'cancelled');
    assert.equal(completeWorkflowRun(run.id)?.status, 'cancelled');
  });

  it('does not call Bridge for a run that has already completed', async () => {
    const run = startWorkflowRun({ sessionId: 'session-done', prompt: '完成', channelType: 'feishu', chatId: 'chat-done' });
    completeWorkflowRun(run.id);
    let calls = 0;
    const result = await handleActiveReplyControlRequest({
      protocol: ACTIVE_REPLY_CONTROL_PROTOCOL,
      requestId: 'request-done',
      action: 'cancel_reply',
      workflowRunId: run.id,
      requestedAt: new Date().toISOString(),
    }, async () => {
      calls += 1;
      return { disposition: 'accepted', sessionId: '', turnId: '', detail: '' };
    });
    assert.equal(result.disposition, 'already_terminal');
    assert.equal(result.workflowStatus, 'succeeded');
    assert.equal(calls, 0);
  });

  it('fails closed when the run has no durable turn identity', async () => {
    const run = startWorkflowRun({ sessionId: 'session-unsafe', prompt: '没有 turn', channelType: 'feishu', chatId: 'chat-unsafe' });
    let calls = 0;
    const result = await handleActiveReplyControlRequest({
      protocol: ACTIVE_REPLY_CONTROL_PROTOCOL,
      requestId: 'request-unsafe',
      action: 'cancel_reply',
      workflowRunId: run.id,
      requestedAt: new Date().toISOString(),
    }, async () => {
      calls += 1;
      return { disposition: 'accepted', sessionId: '', turnId: '', detail: '' };
    });
    assert.equal(result.disposition, 'conflict');
    assert.equal(calls, 0);
  });

  it('rejects expired, future and extended requests before reaching Bridge', async () => {
    let calls = 0;
    const now = new Date();
    const request = {
      protocol: ACTIVE_REPLY_CONTROL_PROTOCOL, requestId: 'request-expired', action: 'cancel_reply' as const,
      workflowRunId: 'run-test', requestedAt: now.toISOString(),
    };
    for (const candidate of [
      { ...request, requestedAt: new Date(now.getTime() - 10001).toISOString() },
      { ...request, requestedAt: new Date(now.getTime() + 1001).toISOString() },
      { ...request, sessionId: 'untrusted-session' },
    ]) {
      const result = await handleActiveReplyControlRequest(candidate, async (input) => {
        calls++;
        return { disposition: 'accepted', sessionId: input.sessionId, turnId: input.turnId, detail: '' };
      }, now);
      assert.equal(result.disposition, 'invalid_request');
    }
    assert.equal(calls, 0);
  });

  it('persists and reuses the receipt and binds disk command identity before dispatch', async () => {
    const run = startWorkflowRun({ sessionId: 'session-disk', prompt: 'test', channelType: 'feishu', chatId: 'chat-disk' });
    recordWorkflowRecoveryInfo(run.id, { prompt: 'test', turnId: 'turn-disk' });
    let calls = 0;
    const service = startActiveReplyControlService({ ctiHome: tempHome, pollMs: 60000, cancelActiveReply: async (input) => {
      calls++;
      return { disposition: 'accepted', sessionId: input.sessionId, turnId: input.turnId, detail: 'accepted-once' };
    } });
    const dirs = getActiveReplyControlDirectories(tempHome);
    const command = { protocol: ACTIVE_REPLY_CONTROL_PROTOCOL, requestId: 'disk-request', action: 'cancel_reply',
      workflowRunId: run.id, requestedAt: new Date().toISOString() };
    const requestPath = path.join(dirs.requests, 'disk-request.json');
    try {
      fs.writeFileSync(requestPath, JSON.stringify(command), 'utf8');
      await service.pollNow();
      const first = fs.readFileSync(path.join(dirs.responses, 'disk-request.json'), 'utf8');
      assert.equal(JSON.parse(first).disposition, 'accepted');
      fs.writeFileSync(requestPath, JSON.stringify(command), 'utf8');
      await service.pollNow();
      assert.equal(fs.readFileSync(path.join(dirs.responses, 'disk-request.json'), 'utf8'), first);
      assert.equal(calls, 1);
      assert.equal(fs.existsSync(requestPath), false);
      fs.writeFileSync(path.join(dirs.requests, 'wrong-id.json'), JSON.stringify(command), 'utf8');
      await service.pollNow();
      assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.responses, 'wrong-id.json'), 'utf8')).disposition, 'invalid_request');
      assert.equal(calls, 1);
    } finally { service.stop(); }
  });
});
