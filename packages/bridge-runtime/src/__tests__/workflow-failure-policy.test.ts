import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeProviderTerminalFailure } from 'claude-to-im/host';

import {
  decideWorkflowFailureRetry,
  normalizeWorkflowFailureText,
} from '../workflow-failure-policy.js';

it('does not retry a Runtime execution deadline without a terminal Provider receipt', () => {
  for (const message of ['Codex turn exceeded the 300s safety limit.', ...(['compatible_api_turn', 'manifest_turn'] as const)
    .map(kind => `未完成：${describeProviderTerminalFailure({ kind, phase: 'execution', reason: 'deadline',
      timeoutMs: 300_000, mcpOutcomeUnconfirmed: true })}。`)]) {
    assert.deepEqual(decideWorkflowFailureRetry(new Error(message)), {
      category: 'cancelled', autoRetry: false, reasonCode: 'execution_deadline_must_not_restart',
    });
  }
});

it('never upgrades a recorded OSS termination to permission to automatically rerun', () => {
  for (const failure of [
    { kind: 'codex_oss', phase: 'planning', reason: 'deadline', timeoutMs: 300_000 },
    { kind: 'codex_oss', phase: 'finalizing', reason: 'incomplete_stream' },
    { kind: 'codex_oss', phase: 'answering', reason: 'process_failed' },
  ] as const) {
    const message = `${describeProviderTerminalFailure(failure)}。`;
    const decision = decideWorkflowFailureRetry(new Error(message));
    assert.equal(decision.autoRetry, false);
    assert.equal(decision.reasonCode, failure.reason === 'deadline' ? 'execution_deadline_must_not_restart' : 'oss_terminal_must_not_restart');
  }
});

it('does not retry a recorded initial tool plan rejection or timeout', () => {
  for (const reason of ['plan_rejected', 'planning_timeout'] as const) {
    const diagnosis = describeProviderTerminalFailure({ kind: 'runtime_tool_plan', phase: 'planning', reason });
    assert.deepEqual(decideWorkflowFailureRetry(new Error(`未完成：${diagnosis}。`)), {
      category: 'provider_protocol', reasonCode: 'tool_plan_requires_correction', autoRetry: false,
    });
  }
});

describe('workflow failure retry policy', () => {
  it('does not retry a wrapped Chinese Codex login-expired failure', () => {
    const decision = decideWorkflowFailureRetry(
      new Error('Codex 主模型失败，自动切换链未启用可用来源：Codex 登录已失效，请重新登录。'),
    );

    assert.deepEqual(decision, {
      category: 'authentication',
      autoRetry: false,
      reasonCode: 'authentication_requires_user_action',
    });
  });

  it('reads nested causes instead of depending only on the outer message', () => {
    const error = new Error('provider failed', {
      cause: Object.assign(new Error('401 Unauthorized: refresh token expired'), { code: 'AUTH_EXPIRED' }),
    });

    assert.match(normalizeWorkflowFailureText(error), /refresh token expired/);
    assert.equal(decideWorkflowFailureRetry(error).category, 'authentication');
  });

  it('does not restart an aborted turn', () => {
    const decision = decideWorkflowFailureRetry(new Error('The operation was aborted'));

    assert.equal(decision.autoRetry, false);
    assert.equal(decision.category, 'cancelled');
  });

  it('keeps one automatic retry for transient network failures', () => {
    const decision = decideWorkflowFailureRetry(new Error('fetch failed: ECONNRESET'));

    assert.equal(decision.autoRetry, true);
    assert.equal(decision.category, 'transient');
  });

  it('preserves the existing one-retry fallback for unknown failures', () => {
    const decision = decideWorkflowFailureRetry(new Error('unexpected provider failure'));

    assert.equal(decision.autoRetry, true);
    assert.equal(decision.category, 'unknown');
  });
});
