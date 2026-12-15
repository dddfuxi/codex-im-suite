import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FeishuCloudDocumentHost } from 'claude-to-im/host';
import type { WorkflowRun } from '../workflow-status.js';
import { prepareWorkflowRetryExecution } from '../workflow-retry.js';
import { resolveTurnWorkspacePlan } from 'claude-to-im/workspace';

const resolveWorkspace = () => ({ ok: true as const, workspacePlan: resolveTurnWorkspacePlan({
  prompt: '', currentWorkingDirectory: process.cwd(),
}) });

function createRetryRun(input: Partial<NonNullable<WorkflowRun['recovery']>['input']> = {}): WorkflowRun {
  return {
    id: 'run_1',
    sessionId: 'session_1',
    channelType: 'feishu',
    chatId: 'oc_retry',
    promptPreview: '总结飞书云文档',
    stage: 'failed',
    status: 'retrying',
    startedAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:01:00.000Z',
    recovery: {
      kind: 'recoverable',
      reason: 'test',
      markedAt: '2026-05-09T00:01:00.000Z',
      input: {
        prompt: '总结 https://example.feishu.cn/sheets/sht_abc',
        channelType: 'feishu',
        chatId: 'oc_retry',
        userId: 'ou_liudan',
        userDisplayName: '刘丹',
        messageId: 'm_retry',
        ...input,
      },
    },
    retry: {
      status: 'retrying',
      attempts: 1,
      maxAttempts: 1,
    },
    events: [],
  };
}

describe('workflow retry cloud document precheck', () => {
  it('injects resolved Feishu cloud document context before retrying the LLM', async () => {
    const calls: unknown[] = [];
    const cloudDocuments: FeishuCloudDocumentHost = {
      resolveFeishuCloudLinks: async (input) => {
        calls.push(input);
        return {
          status: 'resolved',
          linkCount: 1,
          systemPrompt: '飞书真实内容：问题收集表',
        };
      },
    };

    const result = await prepareWorkflowRetryExecution({
      run: createRetryRun({ systemPrompt: '原始系统提示' }),
      cloudDocuments,
      resolveWorkspace,
    });

    assert.equal(result.status, 'ready');
    assert.match(result.params.systemPrompt || '', /原始系统提示/);
    assert.match(result.params.systemPrompt || '', /飞书真实内容/);
    assert.deepEqual(calls[0], {
      text: '总结 https://example.feishu.cn/sheets/sht_abc',
      channelType: 'feishu',
      chatId: 'oc_retry',
      userId: 'ou_liudan',
      userDisplayName: '刘丹',
      messageId: 'm_retry',
    });
  });

  it('blocks workflow retry and returns the Feishu authorization card when cloud document access needs login', async () => {
    const cloudDocuments: FeishuCloudDocumentHost = {
      resolveFeishuCloudLinks: async () => ({
        status: 'auth_required',
        linkCount: 1,
        userMessage: '需要刘丹登录飞书授权',
        feishuCardJson: '{"card":"login"}',
      }),
    };

    const result = await prepareWorkflowRetryExecution({
      run: createRetryRun(),
      cloudDocuments,
      resolveWorkspace,
    });

    assert.equal(result.status, 'blocked');
    assert.match(result.text, /需要刘丹登录飞书授权/);
    assert.equal(result.feishuCardJson, '{"card":"login"}');
  });

  it('blocks before cloud access when the current workspace cannot be admitted', async () => {
    let cloudCalls = 0;
    const result = await prepareWorkflowRetryExecution({
      run: createRetryRun(),
      resolveWorkspace: () => ({ ok: false, error: 'workspace blocked' }),
      cloudDocuments: { resolveFeishuCloudLinks: async () => { cloudCalls++; return { status: 'no_links', linkCount: 0 }; } },
    });
    assert.equal(result.status, 'blocked');
    assert.equal(cloudCalls, 0);
  });

  it('revalidates after cloud access and never restores a saved approval mode', async () => {
    let checks = 0;
    const result = await prepareWorkflowRetryExecution({
      run: createRetryRun({ permissionMode: 'bypassPermissions', executionRequirement: {
        kind: 'local_read_required', reason: 'read', requiredToolFamilies: ['read'],
      }, turnId: 'original-turn' }),
      resolveWorkspace: () => { checks++; return resolveWorkspace(); },
      cloudDocuments: { resolveFeishuCloudLinks: async () => ({ status: 'resolved', linkCount: 1, systemPrompt: 'recovered text' }) },
    });
    assert.equal(checks, 2);
    assert.equal(result.status, 'ready');
    if (result.status !== 'ready') return;
    assert.equal(result.params.permissionMode, 'default');
    assert.equal(result.params.executionRequirement?.kind, 'local_read_required');
    assert.equal(result.params.turnId, 'original-turn');
    assert.equal(result.params.sourceChannelType, 'feishu');
    assert.equal(result.params.sourceChatId, 'oc_retry');
    assert.equal(result.params.forceFreshThread, true);
    assert.deepEqual(result.params.additionalDirectories, []);
  });

  it('refuses a workspace revoked during cloud preparation', async () => {
    let checks = 0;
    const result = await prepareWorkflowRetryExecution({
      run: createRetryRun(),
      resolveWorkspace: () => ++checks === 1 ? resolveWorkspace() : { ok: false, error: 'workspace revoked' },
      cloudDocuments: { resolveFeishuCloudLinks: async () => ({ status: 'no_links', linkCount: 0 }) },
    });
    assert.deepEqual(result, { status: 'blocked', text: 'workspace revoked' });
  });
});
