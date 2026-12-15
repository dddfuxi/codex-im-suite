import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Running this test file directly skips the package runner's isolated environment.
// Select a private ledger before the first dynamic Runtime import in both cases.
process.env.CTI_HOME = mkdtempSync(join(tmpdir(), 'cti-provider-failover-'));

import type { CompatibleApiFailure, LLMProvider, ProviderTerminalFailure } from 'claude-to-im/host';

function collect(stream: ReadableStream<string>): Promise<string> {
  return (async () => {
    const reader = stream.getReader();
    let output = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      output += value;
    }
    return output;
  })();
}

describe('CodexApiFailoverProvider', () => {
  it('deduplicates model sources and respects the remaining cross-layer recovery budget', async () => {
    const { CodexApiFailoverProvider } = await import('../main.js');
    const starts: string[] = [];
    const provider = (name: string): LLMProvider => ({ streamChat() { starts.push(name); throw new Error('fetch failed'); } });
    const chain = new CodexApiFailoverProvider([
      { source: 'official', provider: provider('first') },
      { source: 'official', provider: provider('duplicate') },
      { source: 'local_api', provider: provider('second') },
      { source: 'external_api', provider: provider('too many') },
    ]);
    const routes: string[] = [];
    await assert.rejects(collect(chain.streamChat({ sessionId: 'fixture-budget', prompt: 'hello',
      reserveRecoveryRoute: route => routes.push(route) < 2 })), /fetch failed/u);
    assert.deepEqual(starts, ['first', 'second']);
    assert.deepEqual(routes, ['model:local_api', 'model:external_api']);
  });

  for (const status of [{ replayBlocked: true }, { cleanupConfirmed: false }, { toolExecutionStarted: true }]) {
    it('prevents Hub replay on an untyped transport error after ' + Object.keys(status)[0], async () => {
      const { HubLlmProvider } = await import('../main.js');
      const { JsonFileStore } = await import('../store.js');
      const { sseEvent } = await import('../sse-utils.js');
      let started = 0, fallbacks = 0;
      const primary: LLMProvider = { streamChat: () => new ReadableStream<string>({ pull(controller) {
        if (++started === 1) controller.enqueue(sseEvent('status', status));
        else controller.error(new Error('fetch failed'));
      } }) };
      const fallback: LLMProvider = { streamChat() { fallbacks++; throw new Error('unexpected fallback'); } };
      const hub = new HubLlmProvider({ runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: process.cwd(),
        allowedWorkspaceRoots: [process.cwd()], localLlmEnabled: true, localLlmRouterMode: 'hybrid', codexRoutingMode: 'auto_failover' },
      new JsonFileStore(new Map()), {} as never, { canHandleMcpBridgeFastPathV2: () => false } as never, primary, fallback, 'codex');
      const output = await collect(hub.streamChat({ sessionId: 'fixture-unknown-' + Object.keys(status)[0], prompt: 'fixture' }));
      assert.match(output, /未重放原任务/u);
      assert.equal(fallbacks, 0);
    });
  }

  for (const scenario of ['uncommitted', 'with-attachment', 'body-interrupted', 'tool-started'] as const) {
    it(`keeps typed compatible API failures scoped to the selected candidate (${scenario})`, async () => {
      const { CodexApiFailoverProvider } = await import('../main.js');
      const { sseEvent } = await import('../sse-utils.js');
      const failure: CompatibleApiFailure = { kind: 'compatible_api', reason: 'connection',
        phase: scenario === 'tool-started' ? 'planning' : 'answering', stage: scenario === 'body-interrupted' ? 'response_body' : 'request' };
      const forwarded: ProviderTerminalFailure[] = [];
      let switched = 0;
      const chain = new CodexApiFailoverProvider([
        { source: 'local_api', provider: { streamChat: (params) => new ReadableStream<string>({ start(controller) {
          if (scenario === 'tool-started') controller.enqueue(sseEvent('status', { toolExecutionStarted: true }));
          params.onProviderTerminalFailure?.(failure);
          controller.enqueue(sseEvent('error', '模型服务连接失败'));
          controller.close();
        } }) } },
        { source: 'official', provider: { streamChat: () => new ReadableStream<string>({ start(controller) {
          switched++;
          controller.enqueue(sseEvent('text', 'fallback fixture answer'));
          controller.close();
        } }) } },
      ]);
      const output = await collect(chain.streamChat({ sessionId: `compatible-${scenario}`, prompt: 'fixture',
        ...(scenario === 'with-attachment' ? { files: [{ id: 'fixture', name: 'image.png', type: 'image/png', size: 1, data: 'AA==' }] } : {}),
        onProviderTerminalFailure: value => { forwarded.push(value); },
      }));
      const canSwitch = scenario === 'uncommitted';
      assert.equal(switched, Number(canSwitch));
      assert.deepEqual(forwarded, canSwitch ? [] : [failure]);
      if (canSwitch) assert.match(output, /fallback fixture answer/u);
      else assert.match(output, /模型服务连接失败/u);
    });
  }

  for (const failure of [
    { kind: 'compatible_api', phase: 'finalizing', reason: 'connection', stage: 'response_body' },
    { kind: 'codex_oss', phase: 'finalizing', reason: 'incomplete_stream' },
    { kind: 'runtime_tool_plan', phase: 'planning', reason: 'plan_rejected' },
    { kind: 'runtime_mcp', phase: 'execution', reason: 'outcome_unconfirmed' },
    { kind: 'runtime_isolation', phase: 'execution', reason: 'invalid_output_encoding' },
  ] as const) it(`does not enter a second executor fallback after a terminal ${failure.kind} failure reaches the hybrid Hub`, async () => {
    const { CodexApiFailoverProvider, HubLlmProvider } = await import('../main.js');
    const { JsonFileStore } = await import('../store.js');
    const { readWorkflowStatus } = await import('../workflow-status.js');
    const { sseEvent } = await import('../sse-utils.js');
    let starts = 0;
    let fallbacks = 0;
    const primary: LLMProvider = { streamChat: params => new ReadableStream<string>({
      pull(controller) {
        if (++starts === 1) {
          controller.enqueue(failure.kind === 'runtime_tool_plan' ? sseEvent('progress', '正在规划工具')
            : sseEvent('status', { toolExecutionStarted: true }));
          return;
        }
        params.onProviderTerminalFailure?.(failure);
        controller.enqueue(sseEvent('error', '模型服务响应传输中断'));
        controller.close();
      },
    }) };
    const fallback: LLMProvider = { streamChat() { fallbacks++; throw new Error('fixture fallback should not run'); } };
    const chain = new CodexApiFailoverProvider([{ source: 'local_api', provider: primary }, { source: 'official', provider: fallback }]);
    const hub = new HubLlmProvider({ runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: process.cwd(),
      allowedWorkspaceRoots: [process.cwd()], localLlmEnabled: true, localLlmRouterMode: 'hybrid', codexRoutingMode: 'auto_failover' },
    new JsonFileStore(new Map()), {} as never, { canHandleMcpBridgeFastPathV2: () => false } as never, chain, fallback, 'codex');
    const observed: ProviderTerminalFailure[] = [];
    const sessionId = `hybrid-committed-${failure.kind}-failure`;
    const output = await collect(hub.streamChat({ sessionId, prompt: 'fixture',
      onProviderTerminalFailure: value => { observed.push(value); } }));
    assert.equal(fallbacks, 0);
    assert.deepEqual(observed, [failure]);
    assert.match(output, /模型服务响应传输中断/u);
    assert.doesNotMatch(output, /"type":"result"/u);
    assert.equal(readWorkflowStatus().runs.find(run => run.sessionId === sessionId)?.status, 'failed');
  });

  it('keeps SDK EOF failed and replay blocked through the hybrid Hub, even without tool events', async () => {
    const { CodexApiFailoverProvider, HubLlmProvider, ObservedLLMProvider } = await import('../main.js');
    const { CodexProvider } = await import('../codex-provider.js');
    const { PendingPermissions } = await import('../permission-gateway.js');
    const { JsonFileStore } = await import('../store.js');
    const { readWorkflowStatus, requestWorkflowRetry } = await import('../workflow-status.js');
    const primary = new CodexProvider(new PendingPermissions());
    let starts = 0, fallbacks = 0;
    (primary as any).sdk = {};
    (primary as any).codex = { startThread() {
      starts++;
      return { runStreamed: () => ({ events: (async function* () {
        yield { type: 'turn.started' };
        yield { type: 'item.completed', item: { id: 'progress', type: 'agent_message', text: 'fixture partial progress' } };
      })() }) };
    } };
    const fallback: LLMProvider = { streamChat() { fallbacks++; throw new Error('unexpected fallback'); } };
    const chain = new CodexApiFailoverProvider([{ source: 'official', provider: primary }, { source: 'local_api', provider: fallback }]);
    const config = { runtime: 'codex' as const, enabledChannels: [], defaultMode: 'code' as const, defaultWorkDir: process.cwd(),
      allowedWorkspaceRoots: [process.cwd()], localLlmEnabled: true, localLlmRouterMode: 'hybrid' as const, codexRoutingMode: 'auto_failover' as const };
    const store = new JsonFileStore(new Map());
    const hub = new HubLlmProvider(config, store, {} as never, { canHandleMcpBridgeFastPathV2: () => false } as never, chain, fallback, 'codex');
    const observed = new ObservedLLMProvider(config, store, hub, 'codex');
    const failures: ProviderTerminalFailure[] = [];
    const sessionId = 'hybrid-sdk-eof';
    const output = await collect(observed.streamChat({ sessionId, prompt: 'fixture',
      executionRequirement: { kind: 'none', reason: 'fixture', requiredToolFamilies: [] },
      onProviderTerminalFailure: failure => failures.push(failure) }));
    assert.equal(starts, 1);
    assert.equal(fallbacks, 0);
    assert.deepEqual(failures, [{ kind: 'codex_sdk', reason: 'incomplete_stream' }]);
    assert.match(output, /未收到回合完成事件/u);
    assert.doesNotMatch(output, /"type":"result"/u);
    const run = readWorkflowStatus().runs.find(item => item.sessionId === sessionId)!;
    assert.equal(run.status, 'failed');
    assert.equal(run.execution?.replaySafety, 'unsafe_unknown');
    assert.notEqual(requestWorkflowRetry(run.id, 'manual')?.retry?.status, 'manual_pending');
  });

  for (const eventType of ['text', 'preview_delta', 'tool_use', 'tool_result', 'result']) {
    it(`does not repeat the turn after ${eventType} followed by a transport failure`, async () => {
      const { CodexApiFailoverProvider } = await import('../main.js');
      let fallbackCalls = 0;
      let pulls = 0;
      const primary: LLMProvider = {
        streamChat: () => new ReadableStream<string>({
          pull(controller) {
            if (pulls++ === 0) {
              controller.enqueue(`data: ${JSON.stringify({ type: eventType, data: 'already-started' })}\n\n`);
            } else {
              controller.error(new Error('fetch failed: socket hang up'));
            }
          },
        }),
      };
      const fallback: LLMProvider = {
        streamChat: () => {
          fallbackCalls++;
          return new ReadableStream<string>({ start(controller) { controller.close(); } });
        },
      };
      const provider = new CodexApiFailoverProvider([
        { source: 'external_api', provider: primary },
        { source: 'official', provider: fallback },
      ]);
      await assert.rejects(collect(provider.streamChat({
        sessionId: `committed-${eventType}`, prompt: 'execute once', permissionMode: 'default',
      })), /fetch failed/);
      assert.equal(fallbackCalls, 0);
    });
  }

  it('still switches after a transport failure before any output', async () => {
    const { CodexApiFailoverProvider } = await import('../main.js');
    let fallbackCalls = 0;
    const provider = new CodexApiFailoverProvider([
      { source: 'external_api', provider: { streamChat() { throw new Error('fetch failed'); } } },
      { source: 'official', provider: {
        streamChat() {
          fallbackCalls++;
          return new ReadableStream<string>({ start(controller) {
            controller.enqueue(`data: ${JSON.stringify({ type: 'text', data: 'recovered' })}\n\n`);
            controller.close();
          } });
        },
      } },
    ]);
    const output = await collect(provider.streamChat({
      sessionId: 'uncommitted', prompt: 'hello', permissionMode: 'default',
    }));
    assert.match(output, /recovered/);
    assert.equal(fallbackCalls, 1);
  });

  it('does not switch after the SDK starts a tool that never returns a completion event', async () => {
    const { CodexApiFailoverProvider } = await import('../main.js');
    const { CodexProvider } = await import('../codex-provider.js');
    const { PendingPermissions } = await import('../permission-gateway.js');
    const primary = new CodexProvider(new PendingPermissions());
    (primary as any).sdk = {};
    (primary as any).codex = { startThread: () => ({ runStreamed: () => ({
      events: (async function* () {
        yield { type: 'item.started', item: { type: 'command_execution', id: 'cmd-1' } };
        yield { type: 'turn.failed', message: 'fetch failed: socket hang up' };
      })(),
    }) }) };
    let fallbackCalls = 0;
    const provider = new CodexApiFailoverProvider([
      { source: 'external_api', provider: primary },
      { source: 'official', provider: { streamChat() { fallbackCalls++; throw new Error('unexpected'); } } },
    ]);
    const failures: ProviderTerminalFailure[] = [];
    const output = await collect(provider.streamChat({ sessionId: 'tool-start-commit', prompt: 'execute once',
      onProviderTerminalFailure: failure => failures.push(failure) }));
    assert.match(output, /Codex SDK 在回合执行后中断/u);
    assert.doesNotMatch(output, /fetch failed/);
    assert.deepEqual(failures, [{ kind: 'codex_sdk', reason: 'interrupted_after_output' }]);
    assert.match(output, /toolExecutionStarted/);
    assert.doesNotMatch(output, /tool_result/);
    assert.equal(fallbackCalls, 0);
  });

  it('does not dispatch a cancelled turn', async () => {
    const { CodexApiFailoverProvider } = await import('../main.js');
    let calls = 0;
    const abortController = new AbortController();
    abortController.abort(new Error('user cancelled'));
    const provider = new CodexApiFailoverProvider([
      { source: 'official', provider: { streamChat() { calls++; throw new Error('fetch failed'); } } },
    ]);
    await assert.rejects(collect(provider.streamChat({
      sessionId: 'cancelled', prompt: 'hello', permissionMode: 'default', abortController,
    })), /user cancelled/);
    assert.equal(calls, 0);
  });

  it('does not switch when a cancellation arrives during a failed candidate', async () => {
    const { CodexApiFailoverProvider } = await import('../main.js');
    let fallbackCalls = 0;
    const abortController = new AbortController();
    const provider = new CodexApiFailoverProvider([
      { source: 'external_api', provider: { streamChat() {
        abortController.abort(new Error('user cancelled'));
        throw new Error('fetch failed');
      } } },
      { source: 'official', provider: { streamChat() { fallbackCalls++; throw new Error('unexpected'); } } },
    ]);
    await assert.rejects(collect(provider.streamChat({
      sessionId: 'cancel-during-dispatch', prompt: 'hello', permissionMode: 'default', abortController,
    })), /user cancelled/);
    assert.equal(fallbackCalls, 0);
  });

  it('switches candidates when the current source produces no meaningful event before its deadline', async () => {
    const { CodexApiFailoverProvider } = await import('../main.js');
    let fallbackCalls = 0;
    const hangingProvider: LLMProvider = {
      streamChat: () => new ReadableStream<string>({ start() {} }),
    };
    const fallbackProvider: LLMProvider = {
      streamChat: () => {
        fallbackCalls += 1;
        return new ReadableStream<string>({
          start(controller) {
            controller.enqueue(`data: ${JSON.stringify({ type: 'text', data: 'fallback-ok' })}\n\n`);
            controller.close();
          },
        });
      },
    };
    const provider = new CodexApiFailoverProvider([
      { source: 'local_api', provider: hangingProvider },
      { source: 'official', provider: fallbackProvider },
    ], { candidateTimeoutMs: 25 });

    const output = await collect(provider.streamChat({
      sessionId: 'failover-deadline',
      prompt: 'hello',
      workingDirectory: process.cwd(),
      permissionMode: 'default',
    }));

    assert.equal(fallbackCalls, 1);
    assert.match(output, /fallback-ok/);
  });
});
