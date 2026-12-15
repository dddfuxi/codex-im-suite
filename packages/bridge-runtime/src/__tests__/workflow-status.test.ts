import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  appendWorkflowEvent,
  completeWorkflowRun,
  cancelWorkflowRun,
  completeWorkflowRetry,
  failWorkflowRetry,
  failWorkflowRun,
  claimNextWorkflowRetry,
  markInterruptedWorkflowRuns,
  readWorkflowStatus,
  recordDocumentGoal,
  recordWorkflowRecoveryInfo,
  recordWorkflowDeliveryState,
  requestWorkflowRetry,
  setWorkflowExecutor,
  startWorkflowRun,
  startProviderWorkflowRun,
} from '../workflow-status.js';

describe('workflow status store', () => {
  let tempHome = '';
  const originalCtiHome = process.env.CTI_HOME;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-workflow-status-'));
    process.env.CTI_HOME = tempHome;
  });

  afterEach(() => {
    if (originalCtiHome === undefined) delete process.env.CTI_HOME;
    else process.env.CTI_HOME = originalCtiHome;
    if (tempHome) {
      fs.rmSync(tempHome, { recursive: true, force: true });
      tempHome = '';
    }
  });

  it('never upgrades a group-restricted answer into a tool-capable retry', () => {
    const run = startProviderWorkflowRun({
      sessionId: 's', prompt: '说明如何整理文件', interactionMode: 'response_only', groupTextOnly: true,
      sourceUserId: 'ou_sender', sourceMessageId: 'msg', turnId: 'turn', systemPrompt: 'private system data',
    }, { channelType: 'feishu', chatId: 'oc_group' });
    assert.equal(run.recovery?.input?.userId, 'ou_sender');
    assert.doesNotMatch(JSON.stringify(run), /private system data/);
    markInterruptedWorkflowRuns('restart');
    assert.equal(requestWorkflowRetry(run.id)?.retry?.status, 'unavailable');
    assert.equal(claimNextWorkflowRetry('worker'), null);
  });

  it('never upgrades a failed standalone explanation into an executable retry', () => {
    const run = startProviderWorkflowRun({
      sessionId: 's', prompt: '如何新建文件夹', interactionMode: 'response_only', standaloneAdvice: true,
      sourceMessageId: 'msg', turnId: 'turn', systemPrompt: 'private system data',
    }, { channelType: 'feishu', chatId: 'chat' });
    assert.equal(run.recovery?.input?.messageId, 'msg');
    assert.equal(run.recovery?.input?.turnId, 'turn');
    assert.doesNotMatch(JSON.stringify(run), /private system data/);
    markInterruptedWorkflowRuns('restart');
    assert.equal(requestWorkflowRetry(run.id)?.retry?.status, 'unavailable');
    assert.equal(claimNextWorkflowRetry('worker'), null);
  });

  it('never treats a delivered partial draft or reverified document inputs as a completed or replayable task', () => {
    const source = { sessionId: 'session', chatId: 'chat', messageId: 'source-message' };
    recordDocumentGoal({ ...source, waiting: true, resumed: false, notice: 'delivered', steps: [
      { index: 1, resource: 'docx', status: 'read', source: 'tenant', truncated: false },
      { index: 2, resource: 'docx', status: 'blocked', reason: 'user_oauth' },
    ] });
    const [before] = readWorkflowStatus().runs;
    assert.equal(before.events[0].data?.outcome, 'waiting_authorization');
    assert.equal(before.events[0].data?.read, 1);
    assert.equal(before.recovery?.input, undefined);
    assert.equal(requestWorkflowRetry(before.id)?.retry?.status, 'unavailable');
    assert.equal(claimNextWorkflowRetry('worker'), null);
    recordDocumentGoal({ ...source, waiting: false, resumed: true, notice: 'not_applicable', steps: [
      { index: 1, resource: 'docx', status: 'read', source: 'tenant', truncated: false },
      { index: 2, resource: 'docx', status: 'read', source: 'user', truncated: false },
    ] });
    const rows = readWorkflowStatus().runs;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].events.at(-1)?.data?.outcome, 'inputs_reverified');
    assert.notEqual(rows[0].status, 'succeeded');
    assert.doesNotMatch(JSON.stringify(rows), /source-message/);
  });

  it('does not replay legacy stored cloud evidence even when the pre-dispatch input was complete', () => {
    const run = startWorkflowRun({ sessionId: 'legacy-document', prompt: 'summarize' });
    recordWorkflowRecoveryInfo(run.id, { prompt: 'summarize', systemPrompt:
      'Channel context\nFeishu cloud document evidence prompt (agent context, not a final reply):\nold body' });
    const [interrupted] = markInterruptedWorkflowRuns('restart');
    assert.equal(interrupted.status, 'failed');
    assert.equal(requestWorkflowRetry(run.id)?.retry?.lastError, 'cloud_document_requires_reauthorization');
    assert.equal(claimNextWorkflowRetry('worker'), null);
  });

  it('preserves corrupt or incompatible state instead of overwriting it with an empty store', () => {
    const file = path.join(tempHome, 'runtime', 'workflow-runs.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const original of ['{broken', JSON.stringify({ protocol: 'future/v2', runs: [] })]) {
      fs.writeFileSync(file, original, 'utf8');
      assert.throws(() => readWorkflowStatus(), /workflow_state_unreadable/u);
      assert.throws(() => startWorkflowRun({ sessionId: 'new', prompt: 'new' }), /workflow_state_unreadable/u);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
    }
  });

  it('rejects invalid delivery summaries without erasing the execution replay barrier', () => {
    const run = startWorkflowRun({ sessionId: 'delivery', prompt: 'done' });
    const summary = { status: 'pending' as const, resultHash: 'a'.repeat(64), attempts: 0, sentParts: 0, totalParts: 0 };
    recordWorkflowDeliveryState(run.id, summary);
    assert.throws(() => completeWorkflowRun(run.id), /workflow_delivery_not_confirmed/);
    assert.throws(() => completeWorkflowRetry(run.id), /workflow_delivery_not_confirmed/);
    assert.throws(() => recordWorkflowDeliveryState(run.id, { ...summary, status: 'succeeded' }), /invalid_workflow_delivery_summary/);
    const file = path.join(tempHome, 'runtime', 'workflow-runs.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8')); state.runs[0].delivery = null;
    const broken = JSON.stringify(state); fs.writeFileSync(file, broken);
    assert.throws(() => requestWorkflowRetry(run.id), /workflow_state_unreadable/);
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
  });

  it('never replays interrupted execution or retries with an observation gap', () => {
    for (const status of ['running', 'retrying'] as const) {
      const run = startWorkflowRun({ sessionId: `interrupted-${status}`, prompt: 'create' });
      recordWorkflowRecoveryInfo(run.id, { prompt: 'create', maxAutoAttempts: 3 });
      if (status === 'retrying') {
        failWorkflowRun(run.id, 'transient');
        requestWorkflowRetry(run.id, 'manual');
        claimNextWorkflowRetry('worker');
      } else {
        appendWorkflowEvent(run.id, 'executing', 'executor.executing', 'started');
      }
      const recovered = markInterruptedWorkflowRuns('next').find((item) => item.id === run.id);
      assert.equal(recovered?.status, 'failed');
      assert.equal(claimNextWorkflowRetry('other'), null);
    }
  });

  it('blocks manual retry after restart even when an interim summary said replay was safe', () => {
    for (const replaySafety of ['safe_read_only', 'safe_no_tools', 'unsafe_side_effects'] as const) {
      const run = startWorkflowRun({ sessionId: replaySafety, prompt: 'task' });
      recordWorkflowRecoveryInfo(run.id, { prompt: 'task' });
      appendWorkflowEvent(run.id, 'executing', 'executor.executing', 'started');
      appendWorkflowEvent(run.id, 'finalizing', 'execution.evidence', 'interim evidence', { replaySafety });

      const recovered = markInterruptedWorkflowRuns('restart').find((item) => item.id === run.id);
      assert.equal(recovered?.status, 'failed');
      assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.status, 'unavailable');
      assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
      assert.equal(recovered?.execution?.replaySafety, replaySafety === 'unsafe_side_effects' ? replaySafety : 'unsafe_unknown');
      assert.equal(claimNextWorkflowRetry('worker'), null);
    }
  });

  it('rejects already queued retries from legacy restart recovery without blocking observed read-only failures', () => {
    const run = startWorkflowRun({ sessionId: 'legacy-interruption', prompt: 'read' });
    recordWorkflowRecoveryInfo(run.id, { prompt: 'read' });
    appendWorkflowEvent(run.id, 'executing', 'executor.executing', 'started');
    markInterruptedWorkflowRuns('old-runtime');
    const file = path.join(tempHome, 'runtime', 'workflow-runs.json');
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    persisted.runs[0].execution = { replaySafety: 'safe_read_only' };
    delete persisted.runs[0].events.at(-1).data.executionStarted;
    persisted.runs[0].status = 'retry_pending';
    persisted.runs[0].retry.status = 'manual_pending';
    fs.writeFileSync(file, JSON.stringify(persisted), 'utf8');
    assert.equal(claimNextWorkflowRetry('worker'), null);
    assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.status, 'unavailable');

    const observed = startWorkflowRun({ sessionId: 'observed-failure', prompt: 'read' });
    recordWorkflowRecoveryInfo(observed.id, { prompt: 'read' });
    appendWorkflowEvent(observed.id, 'executing', 'executor.executing', 'started');
    appendWorkflowEvent(observed.id, 'finalizing', 'execution.evidence', 'observed evidence', { replaySafety: 'safe_read_only' });
    failWorkflowRun(observed.id, 'observed failure');
    assert.equal(requestWorkflowRetry(observed.id, 'manual')?.retry?.status, 'manual_pending');
    assert.equal(claimNextWorkflowRetry('worker')?.id, observed.id);
  });

  it('rejects unsafe retry requests and tampered legacy pending queues at claim time', () => {
    const run = startWorkflowRun({ sessionId: 'unsafe', prompt: 'create document' });
    recordWorkflowRecoveryInfo(run.id, { prompt: 'create document' });
    appendWorkflowEvent(run.id, 'executing', 'execution.tool.started', 'write', { replaySafety: 'unsafe_side_effects' });
    failWorkflowRun(run.id, 'network failure');
    assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
    assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.status, 'unavailable');
    const file = path.join(tempHome, 'runtime', 'workflow-runs.json');
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    persisted.runs[0].status = 'retry_pending';
    persisted.runs[0].retry.status = 'manual_pending';
    fs.writeFileSync(file, JSON.stringify(persisted), 'utf8');
    assert.equal(claimNextWorkflowRetry('worker'), null);
    assert.equal(readWorkflowStatus().runs[0].status, 'failed');
    assert.equal(readWorkflowStatus().runs[0].retry?.status, 'unavailable');
  });

  it('respects a zero automatic retry budget while allowing one explicit manual request', () => {
    const run = startWorkflowRun({ sessionId: 'zero-budget', prompt: 'read' });
    recordWorkflowRecoveryInfo(run.id, { prompt: 'read', maxAutoAttempts: 0 });
    failWorkflowRun(run.id, 'temporary');
    assert.equal(requestWorkflowRetry(run.id, 'auto')?.status, 'failed');
    assert.equal(claimNextWorkflowRetry('worker'), null);
    assert.equal(requestWorkflowRetry(run.id, 'manual')?.status, 'retry_pending');
    assert.equal(claimNextWorkflowRetry('worker')?.id, run.id);
  });

  it('records prompt completeness and refuses truncated recovery inputs', () => {
    for (const length of [12_000, 12_001]) {
      const run = startWorkflowRun({ sessionId: `bounded-${length}`, prompt: 'read' });
      recordWorkflowRecoveryInfo(run.id, { prompt: 'x'.repeat(length) });
      failWorkflowRun(run.id, 'temporary');
      const updated = requestWorkflowRetry(run.id, 'manual');
      assert.equal(updated?.recovery?.input?.inputComplete, length === 12_000);
      assert.equal(updated?.status, length === 12_000 ? 'retry_pending' : 'failed');
    }
  });

  it('keeps cancellation terminal after late completion, failure, events or retry', () => {
    const run = startWorkflowRun({ sessionId: 'cancelled', prompt: 'task' });
    recordWorkflowRecoveryInfo(run.id, { prompt: 'task', turnId: 'turn-a' });
    cancelWorkflowRun(run.id);
    assert.equal(completeWorkflowRun(run.id)?.status, 'cancelled');
    assert.equal(failWorkflowRun(run.id, 'late')?.status, 'cancelled');
    assert.equal(completeWorkflowRetry(run.id)?.status, 'cancelled');
    assert.equal(failWorkflowRetry(run.id, 'late')?.status, 'cancelled');
    assert.equal(appendWorkflowEvent(run.id, 'executing', 'late', 'late')?.status, 'cancelled');
    assert.equal(requestWorkflowRetry(run.id, 'auto')?.status, 'cancelled');
    assert.equal(readWorkflowStatus().runs[0].recovery?.input?.turnId, 'turn-a');
  });

  it('records ordered workflow stages and completion', () => {
    const run = startWorkflowRun({
      sessionId: 'session-1',
      prompt: '帮我看看 git 状态',
      channelType: 'feishu',
      chatId: 'chat-1',
    });
    setWorkflowExecutor(run.id, 'codex', '测试选择 Codex');
    appendWorkflowEvent(run.id, 'executing', 'executor.started', '开始执行');
    const completed = completeWorkflowRun(run.id);
    assert.equal(completed?.status, 'succeeded');
    assert.equal(completed?.stage, 'delivered');
    assert.equal(completed?.executorId, 'codex');
    assert.deepEqual(
      completed?.events.map((event) => event.stage),
      ['received', 'routed', 'executing', 'delivered'],
    );
  });

  it('promotes execution summary and token usage into top-level workflow fields', () => {
    const run = startWorkflowRun({
      sessionId: 'session-telemetry-success',
      prompt: '截一张 Unity 视图',
      channelType: 'feishu',
      chatId: 'chat-telemetry-success',
    });
    setWorkflowExecutor(run.id, 'codex', 'telemetry success');
    appendWorkflowEvent(run.id, 'finalizing', 'execution.evidence', '执行证据已记录', {
      provider: 'codex',
      codexProfile: 'local_primary',
      modelSource: 'local_api',
      attemptedSources: ['local_api', 'external_api'],
      selectedSource: 'local_api',
      model: 'qwen2.5-coder:7b',
      baseUrl: 'http://127.0.0.1:11434',
      requiredEvidenceKind: 'local_read_required',
      evidenceSatisfied: true,
      noEvidenceRetryAttempted: false,
      requiredToolFamilies: ['shell', 'read', 'search'],
      toolUseCount: 1,
      toolResultCount: 1,
      successfulToolResultCount: 1,
      failedToolResultCount: 0,
      toolNames: ['JsonTool:list_dir'],
      evidenceProtocol: 'json_tool_request',
      requestedTool: 'list_dir',
      executedTool: 'list_dir',
      jsonToolRetryAttempted: true,
      jsonToolFallbackUsed: true,
      shellExitCode: 0,
      shellDurationMs: 1234,
      promptProfile: 'light_chat',
      tokenUsage: {
        input_tokens: 90,
        output_tokens: 34,
      },
    });

    const completed = completeWorkflowRun(run.id);

    assert.equal(completed?.execution?.provider, 'codex');
    assert.equal(completed?.execution?.codexProfile, 'local_primary');
    assert.equal(completed?.execution?.modelSource, 'local_api');
    assert.deepEqual(completed?.execution?.attemptedSources, ['local_api', 'external_api']);
    assert.equal(completed?.execution?.selectedSource, 'local_api');
    assert.equal(completed?.execution?.model, 'qwen2.5-coder:7b');
    assert.equal(completed?.execution?.requiredEvidenceKind, 'local_read_required');
    assert.equal(completed?.execution?.evidenceSatisfied, true);
    assert.equal(completed?.execution?.noEvidenceRetryAttempted, false);
    assert.deepEqual(completed?.execution?.requiredToolFamilies, ['shell', 'read', 'search']);
    assert.equal(completed?.execution?.toolUseCount, 1);
    assert.equal(completed?.execution?.toolResultCount, 1);
    assert.equal(completed?.execution?.successfulToolResultCount, 1);
    assert.equal(completed?.execution?.failedToolResultCount, 0);
    assert.deepEqual(completed?.execution?.toolNames, ['JsonTool:list_dir']);
    assert.equal(completed?.execution?.evidenceProtocol, 'json_tool_request');
    assert.equal(completed?.execution?.requestedTool, 'list_dir');
    assert.equal(completed?.execution?.executedTool, 'list_dir');
    assert.equal(completed?.execution?.jsonToolRetryAttempted, true);
    assert.equal(completed?.execution?.jsonToolFallbackUsed, true);
    assert.equal(completed?.execution?.shellExitCode, 0);
    assert.equal(completed?.execution?.shellDurationMs, 1234);
    assert.equal(completed?.execution?.promptProfile, 'light_chat');
    assert.equal(completed?.tokenUsage?.input_tokens, 90);
    assert.equal(completed?.tokenUsage?.output_tokens, 34);
    assert.equal(completed?.tokenUsage?.total_tokens, 124);
  });

  it('persists Codex SDK parameter evidence from workflow events', () => {
    const run = startWorkflowRun({
      sessionId: 'codex-profile',
      prompt: 'hello',
    });
    appendWorkflowEvent(run.id, 'finalizing', 'execution.evidence', '执行证据已记录', {
      requestedModel: 'gpt-5.4',
      submittedModel: 'gpt-5.4',
      modelMode: 'explicit',
      requestedReasoningEffort: 'xhigh',
      submittedReasoningEffort: 'xhigh',
      threadMode: 'fresh_profile_changed',
      parameterEvidence: 'sdk_thread_options',
    });

    const stored = readWorkflowStatus().runs.find((item) => item.id === run.id);

    assert.equal(stored?.execution?.requestedModel, 'gpt-5.4');
    assert.equal(stored?.execution?.submittedModel, 'gpt-5.4');
    assert.equal(stored?.execution?.submittedReasoningEffort, 'xhigh');
    assert.equal(stored?.execution?.threadMode, 'fresh_profile_changed');
    assert.equal(stored?.execution?.parameterEvidence, 'sdk_thread_options');
  });

  it('preserves structured input evidence receipts in workflow summaries', () => {
    const run = startWorkflowRun({
      sessionId: 'session-input-evidence',
      prompt: '分析一下图片里的关键信息',
      channelType: 'feishu',
      chatId: 'chat-input-evidence',
    });
    appendWorkflowEvent(run.id, 'finalizing', 'execution.evidence', '输入证据已记录', {
      provider: 'codex',
      requiredEvidenceKind: 'input_evidence_required',
      evidenceSatisfied: true,
      requiredInputEvidenceKinds: ['image'],
      requiredInputEvidenceIds: ['image-1'],
      acceptedInputEvidenceKinds: ['image'],
      acceptedInputEvidenceIds: ['image-1'],
      inputEvidenceProvider: 'codex',
      toolUseCount: 0,
      toolResultCount: 0,
      successfulToolResultCount: 0,
      failedToolResultCount: 0,
      toolNames: [],
    });

    const completed = completeWorkflowRun(run.id);
    assert.equal(completed?.execution?.requiredEvidenceKind, 'input_evidence_required');
    assert.equal(completed?.execution?.evidenceSatisfied, true);
    assert.deepEqual(completed?.execution?.requiredInputEvidenceKinds, ['image']);
    assert.deepEqual(completed?.execution?.requiredInputEvidenceIds, ['image-1']);
    assert.deepEqual(completed?.execution?.acceptedInputEvidenceKinds, ['image']);
    assert.deepEqual(completed?.execution?.acceptedInputEvidenceIds, ['image-1']);
    assert.equal(completed?.execution?.inputEvidenceProvider, 'codex');
  });

  it('records failed runs with error message', () => {
    const run = startWorkflowRun({
      sessionId: 'session-2',
      prompt: '触发失败',
    });
    const failed = failWorkflowRun(run.id, new Error('boom'));
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.stage, 'failed');
    assert.equal(failed?.error, 'boom');
    assert.ok(readWorkflowStatus().runs.some((item) => item.id === run.id));
  });

  it('retries transient Windows file locks while writing workflow status', () => {
    const originalRenameSync = fs.renameSync;
    let attempts = 0;
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return originalRenameSync(oldPath, newPath);
    }) as typeof fs.renameSync;
    try {
      const run = startWorkflowRun({
        sessionId: 'session-ebusy',
        prompt: 'write status while another reader is active',
      });

      assert.ok(readWorkflowStatus().runs.some((item) => item.id === run.id));
      assert.equal(attempts, 2);
    } finally {
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRenameSync;
    }
  });

  it('keeps execution summary on failed runs when no token usage was reported', () => {
    const run = startWorkflowRun({
      sessionId: 'session-telemetry-failed',
      prompt: '触发本地模型失败',
      channelType: 'feishu',
      chatId: 'chat-telemetry-failed',
    });
    appendWorkflowEvent(run.id, 'finalizing', 'execution.evidence', '执行证据已记录', {
      provider: 'codex',
      modelSource: 'official',
      model: 'gpt-5',
    });

    const failed = failWorkflowRun(run.id, new Error('timeout'));

    assert.equal(failed?.execution?.provider, 'codex');
    assert.equal(failed?.execution?.modelSource, 'official');
    assert.equal(failed?.execution?.model, 'gpt-5');
    assert.equal(failed?.tokenUsage, undefined);
  });

  it('marks interrupted running runs as recoverable when retry input was persisted', () => {
    const run = startWorkflowRun({
      sessionId: 'session-recoverable',
      prompt: '继续处理这条消息',
      channelType: 'feishu',
      chatId: 'chat-recoverable',
    });
    recordWorkflowRecoveryInfo(run.id, {
      prompt: '继续处理这条消息',
      workingDirectory: 'C:\\workspace',
      model: 'gpt-test',
      permissionMode: 'default',
      maxAutoAttempts: 2,
    });

    const marked = markInterruptedWorkflowRuns('runtime-next');
    const recovered = marked.find((item) => item.id === run.id);

    assert.equal(recovered?.status, 'retry_pending');
    assert.equal(recovered?.stage, 'failed');
    assert.equal(recovered?.recovery?.kind, 'recoverable');
    assert.equal(recovered?.retry?.status, 'auto_pending');
    assert.equal(recovered?.retry?.attempts, 0);
    assert.equal(recovered?.recovery?.input?.prompt, '继续处理这条消息');
    assert.equal(claimNextWorkflowRetry('worker')?.id, run.id);
  });

  it('keeps a proved pre-dispatch interruption manually retryable when the automatic budget is zero', () => {
    const run = startWorkflowRun({ sessionId: 'before-dispatch-zero-budget', prompt: 'read' });
    recordWorkflowRecoveryInfo(run.id, { prompt: 'read', maxAutoAttempts: 0 });
    assert.equal(markInterruptedWorkflowRuns('restart')[0].status, 'failed');
    assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
    assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.status, 'manual_pending');
    assert.equal(claimNextWorkflowRetry('worker')?.id, run.id);
  });

  it('persists Feishu sender metadata for cloud document retry prechecks', () => {
    const run = startWorkflowRun({
      sessionId: 'session-feishu-cloud-retry',
      prompt: '总结 https://example.feishu.cn/sheets/sht_abc',
      channelType: 'feishu',
      chatId: 'oc_retry',
    });
    recordWorkflowRecoveryInfo(run.id, {
      prompt: '总结 https://example.feishu.cn/sheets/sht_abc',
      workingDirectory: 'C:\\workspace',
      channelType: 'feishu',
      chatId: 'oc_retry',
      userId: 'ou_liudan',
      userDisplayName: '刘丹',
      messageId: 'm_retry',
      maxAutoAttempts: 1,
    });

    const status = readWorkflowStatus();
    const recovered = status.runs.find((item) => item.id === run.id);

    assert.equal(recovered?.recovery?.input?.userId, 'ou_liudan');
    assert.equal(recovered?.recovery?.input?.userDisplayName, '刘丹');
    assert.equal(recovered?.recovery?.input?.messageId, 'm_retry');
  });

  it('marks interrupted running runs without retry input as not recoverable', () => {
    const run = startWorkflowRun({
      sessionId: 'session-not-recoverable',
      prompt: '缺少恢复信息',
    });

    const marked = markInterruptedWorkflowRuns('runtime-next');
    const recovered = marked.find((item) => item.id === run.id);

    assert.equal(recovered?.status, 'failed');
    assert.equal(recovered?.stage, 'failed');
    assert.equal(recovered?.recovery?.kind, 'not_recoverable');
    assert.equal(recovered?.retry?.status, 'unavailable');
  });

  it('lets the control panel request and claim a manual retry for a failed run', () => {
    const run = startWorkflowRun({
      sessionId: 'session-manual',
      prompt: '手动重试这条消息',
      channelType: 'feishu',
      chatId: 'chat-manual',
    });
    recordWorkflowRecoveryInfo(run.id, {
      prompt: '手动重试这条消息',
      workingDirectory: 'C:\\workspace',
      maxAutoAttempts: 1,
    });
    failWorkflowRun(run.id, new Error('temporary failure'));

    const pending = requestWorkflowRetry(run.id, 'manual');
    assert.equal(pending?.status, 'retry_pending');
    assert.equal(pending?.retry?.status, 'manual_pending');

    const claimed = claimNextWorkflowRetry('worker-1');
    assert.equal(claimed?.id, run.id);
    assert.equal(claimed?.status, 'retrying');
    assert.equal(claimed?.retry?.status, 'retrying');
    assert.equal(claimed?.retry?.claimedBy, 'worker-1');
  });

  it('does not auto-claim stale interrupted runs after the auto-retry age window has passed', () => {
    const oldMaxAge = process.env.CTI_WORKFLOW_AUTO_RETRY_MAX_AGE_MS;
    process.env.CTI_WORKFLOW_AUTO_RETRY_MAX_AGE_MS = '1';
    try {
      const run = startWorkflowRun({
        sessionId: 'session-stale-auto-retry',
        prompt: '桥接断开后继续旧任务',
        channelType: 'feishu',
        chatId: 'chat-stale-auto-retry',
      });
      recordWorkflowRecoveryInfo(run.id, {
        prompt: '桥接断开后继续旧任务',
        workingDirectory: 'C:\\workspace',
        maxAutoAttempts: 1,
      });

      const marked = markInterruptedWorkflowRuns('runtime-stale-window');
      const recovered = marked.find((item) => item.id === run.id);
      assert.equal(recovered?.status, 'retry_pending');
      assert.equal(recovered?.retry?.status, 'auto_pending');

      const until = Date.now() + 10;
      while (Date.now() < until) {
        // wait for the retry window to expire without relying on file mutation
      }

      const claimed = claimNextWorkflowRetry('worker-stale');
      assert.equal(claimed, null);
    } finally {
      if (oldMaxAge === undefined) delete process.env.CTI_WORKFLOW_AUTO_RETRY_MAX_AGE_MS;
      else process.env.CTI_WORKFLOW_AUTO_RETRY_MAX_AGE_MS = oldMaxAge;
    }
  });
});
