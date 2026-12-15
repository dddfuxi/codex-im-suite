import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { CompatibleApiFailure, LLMProvider, ProviderTerminalFailure, StreamChatParams } from 'claude-to-im/host';
import type { Config } from '../config.js';
import { sseEvent } from '../sse-utils.js';

let runtime: typeof import('../main.js');
let store: import('../store.js').JsonFileStore;
let home: string;
const previousHome = process.env.CTI_HOME;

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-provider-attempts-'));
  process.env.CTI_HOME = home;
  runtime = await import('../main.js');
  const { JsonFileStore } = await import('../store.js');
  store = new JsonFileStore(new Map());
});
after(() => {
  if (previousHome === undefined) delete process.env.CTI_HOME;
  else process.env.CTI_HOME = previousHome;
  if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function config(overrides: Partial<Config> = {}): Config {
  return {
    runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: home,
    allowedWorkspaceRoots: [home], codexModelSource: 'official', codexRoutingMode: 'manual',
    localLlmEnabled: true, ollamaEnabled: true, localLlmRouterMode: 'hybrid',
    localLlmRouterEnabled: true, localLlmForceHub: true, lightChatFastPathEnabled: false,
    localAiKind: 'openai-compatible', localAiBaseUrl: 'http://127.0.0.1:1/v1', localAiModel: 'fixture',
    ...overrides,
  };
}

function request(id: string, overrides: Partial<StreamChatParams> = {}): StreamChatParams {
  return {
    sessionId: 'attempt-' + id, prompt: 'Describe the synthetic regression fixture.',
    interactionMode: 'agent', abortController: new AbortController(),
    executionRequirement: { kind: 'none', reason: 'fixture', requiredToolFamilies: [] },
    ...overrides,
  };
}

function stream(...chunks: string[]): ReadableStream<string> {
  return new ReadableStream<string>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } });
}

function answer(calls: string[], name: string): LLMProvider {
  return { streamChat(params) {
    calls.push(name);
    return stream(sseEvent('text', name), sseEvent('result', { is_error: false, session_id: params.sessionId }));
  } };
}

function hub(cfg: Config, primary: LLMProvider, local: LLMProvider | null): LLMProvider {
  const agent = { canHandleMcpBridgeFastPathV2: () => false, canHandleFastPath: () => false };
  return new runtime.HubLlmProvider(cfg, store, {} as never, agent as never, primary, local, 'codex');
}

function failover(primary: LLMProvider, backup: LLMProvider) {
  return new runtime.CodexApiFailoverProvider([
    { source: 'local_api', provider: primary }, { source: 'official', provider: backup },
  ]);
}

// A cancelled reader resolves pending reads immediately, even while its owner
// is still closing an isolated tool turn. Keep those two events distinct.
function gatedCleanup(calls: string[], failCleanup = false) {
  let begin!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const primary: LLMProvider = { streamChat() {
    calls.push('primary');
    return new ReadableStream<string>({
      start(controller) { controller.enqueue(sseEvent('status', { provider: 'pending' })); },
      async cancel() {
        calls.push('cleaning');
        begin();
        await gate;
        if (failCleanup) throw new Error('fixture cleanup failed');
        calls.push('cleaned');
      },
    });
  } };
  return { primary, started, release };
}

async function collect(source: ReadableStream<string>): Promise<string> {
  const reader = source.getReader();
  let result = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return result;
      result += chunk.value;
    }
  } finally {
    reader.releaseLock();
  }
}

// The selected source may surface transport failure via SSE or reject the stream.
// Neither outcome can be mistaken for an empty, apparently successful response.
async function expectFailure(source: ReadableStream<string>) {
  let output: string;
  try { output = await collect(source); }
  catch (error) {
    assert.match(String(error), /fetch failed|模型服务连接失败|prefix|前缀|缓冲|超限/iu);
    return;
  }
  assert.match(output, /"type":"error"/u);
  assert.doesNotMatch(output, /"type":"result"/u);
}

describe('provider source boundaries', () => {
  for (const enabled of [true, false]) {
    it('honors local_only text attachment admission without consulting the cloud (enabled: ' + enabled + ')', async t => {
      const { CodexLocalCliProvider } = await import('../codex-local-cli-provider.js');
      const { ModelApiTransport } = await import('../model-api-transport.js');
      const cfg = config({ localLlmRouterMode: 'local_only', localAiTextFileInput: enabled });
      const calls: string[] = [], submitted: string[] = [];
      t.mock.method(ModelApiTransport.prototype, 'complete', async (messages: unknown) => {
        submitted.push(JSON.stringify(messages));
        return { text: 'fixture-summary', responseMode: 'json' as const };
      });
      const local = new CodexLocalCliProvider(cfg);
      const source = hub(cfg, answer(calls, 'primary'), { streamChat(params) {
        calls.push('local');
        assert.equal(params.workingDirectory, undefined);
        assert.equal(params.workspacePlan, undefined);
        assert.equal(params.sdkSessionId, undefined);
        assert.deepEqual(params.additionalDirectories, []);
        return local.streamChat(params);
      } });
      const bytes = Buffer.from('fixture-content-only');
      const output = await collect(source.streamChat(request('local-input-' + enabled, {
        prompt: '请总结附件', workingDirectory: home, additionalDirectories: [home], sdkSessionId: 'old-thread',
        files: [{ id: 'current', name: 'private-file.txt', type: 'text/plain', size: bytes.length, data: bytes.toString('base64') }],
        executionRequirement: { kind: 'input_evidence_required', reason: 'fixture', requiredToolFamilies: [],
          requiredInputEvidenceIds: ['current'], requiredInputEvidenceKinds: ['file'] },
      })));
      assert.deepEqual(calls, ['local']);
      assert.doesNotMatch(output, /"type":"tool_(?:use|result)"/u);
      if (enabled) {
        assert.equal(submitted.length, 1);
        assert.match(submitted[0], /fixture-content-only/u);
        assert.doesNotMatch(submitted[0], /private-file|old-thread/u);
        const receipts = output.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))
          .filter(e => e.type === 'status').map(e => JSON.parse(e.data).inputEvidence).filter(Boolean);
        assert.equal(receipts.length, 1);
        assert.deepEqual(receipts[0].accepted, [{ id: 'current', kind: 'file', mediaType: 'text/plain' }]);
        assert.match(output, /"data":"fixture-summary"/u);
        assert.doesNotMatch(output, /"type":"error"/u);
      } else {
        assert.deepEqual(submitted, []);
        assert.match(output, /"type":"error"/u);
        assert.doesNotMatch(output, /inputEvidence|fixture-content-only|"type":"(?:text|result)"/u);
      }
    });
  }

  for (const interactionMode of ['classifier', 'response_only'] as const) {
    it('keeps local_only ' + interactionMode + ' on the configured local provider', async () => {
      const calls: string[] = [];
      const cfg = config({ localLlmRouterMode: 'local_only' });
      const local: LLMProvider = { streamChat(params) {
        assert.equal(params.interactionMode, interactionMode);
        return answer(calls, 'local-answer').streamChat(params);
      } };
      const provider = hub(cfg, answer(calls, 'primary'), local);
      const output = await collect(provider.streamChat(request(interactionMode, { interactionMode })));
      assert.deepEqual(calls, ['local-answer']);
      assert.match(output, /local-answer/u);
    });
  }

  for (const interactionMode of ['agent', 'classifier', 'response_only'] as const) {
    it('does not route local_only ' + interactionMode + ' to the primary when routing is disabled', async () => {
      const calls: string[] = [];
      const cfg = config({ localLlmRouterMode: 'local_only', localLlmRouterEnabled: false });
      const provider = hub(cfg, answer(calls, 'primary'), answer(calls, 'local-answer'));
      const output = await collect(provider.streamChat(request('disabled-' + interactionMode, { interactionMode })));
      assert.ok(!calls.includes('primary'));
      if (calls.length) assert.deepEqual(calls, ['local-answer']);
      else assert.match(output, /"type":"error"/u);
    });
  }

  it('honors the legacy no-fallback setting only when no explicit router mode is configured', async () => {
    const { loadConfig } = await import('../config.js');
    const { getLocalRouterMode } = await import('../local-llm-router.js');
    const configPath = path.join(home, 'legacy.env');
    const lines = [
      'CTI_RUNTIME=codex', 'CTI_CODEX_MODEL_SOURCE=official', 'CTI_LOCAL_LLM_FALLBACK_TO_CODEX=false',
      'CTI_LOCAL_LLM_ENABLED=true', 'CTI_OLLAMA_ENABLED=true', 'CTI_LOCAL_AI_KIND=openai-compatible',
      'CTI_LOCAL_AI_BASE_URL=http://127.0.0.1:1/v1', 'CTI_LOCAL_AI_MODEL=fixture',
      'CTI_DEFAULT_WORKDIR=' + home, 'CTI_MEMORY_REPO_DIR=' + path.join(home, 'memory'),
      'CTI_PROJECT_REGISTRY_PATH=' + path.join(home, 'registry.json'),
    ];
    fs.writeFileSync(configPath, lines.join('\n'), 'utf8');
    const cfg = loadConfig({ configPath, requireExisting: true });
    assert.equal(getLocalRouterMode(cfg), 'local_only');
    const calls: string[] = [];
    await collect(hub(cfg, answer(calls, 'primary'), answer(calls, 'local')).streamChat(
      request('legacy', { interactionMode: 'response_only' }),
    ));
    assert.deepEqual(calls, ['local']);
    fs.appendFileSync(configPath, '\nCTI_LOCAL_LLM_ROUTER_MODE=hybrid\n', 'utf8');
    assert.equal(getLocalRouterMode(loadConfig(configPath)), 'hybrid');
  });

  it('does not override the hybrid primary with a local CLI for web search', async t => {
    const { CodexLocalCliProvider } = await import('../codex-local-cli-provider.js');
    const calls: string[] = [];
    t.mock.method(CodexLocalCliProvider.prototype, 'streamChat', answer(calls, 'local-cli').streamChat);
    const provider = hub(config(), answer(calls, 'primary'), answer(calls, 'backup'));
    const result = await collect(provider.streamChat(request('web-search', {
      prompt: 'Search the web for a synthetic fixture.',
      executionRequirement: { kind: 'tool_required', reason: 'fixture', requiredToolFamilies: ['web-search'] },
    })));
    assert.deepEqual(calls, ['primary']);
    assert.match(result, /"data":"primary"/u);
  });
});

describe('provider attempt commitment', () => {
  for (const failure of ['dispatch', 'read', 'sse'] as const) {
    it('never forwards an attachment after an untyped ' + failure + ' failure', async () => {
      const calls: string[] = [];
      const primary: LLMProvider = { streamChat(params) {
        calls.push('primary');
        assert.equal(params.files?.[0]?.id, 'fixture');
        if (failure === 'dispatch') throw new Error('fetch failed');
        if (failure === 'read') return new ReadableStream<string>({ pull(c) { c.error(new Error('fetch failed')); } });
        return stream(sseEvent('error', 'fetch failed'));
      } };
      const chain = failover(primary, answer(calls, 'backup'));
      await expectFailure(chain.streamChat(request('attachment-' + failure, {
        files: [{ id: 'fixture', type: 'image/png', name: 'fixture.png', size: 1, data: 'AA==' }],
      })));
      assert.deepEqual(calls, ['primary']);
    });
  }

  it('preserves the selected typed failure exactly once when the shared retry budget denies switching', async () => {
    const failure: CompatibleApiFailure = { kind: 'compatible_api', reason: 'connection', phase: 'answering', stage: 'request' };
    const forwarded: ProviderTerminalFailure[] = [];
    const calls: string[] = [], routes: string[] = [];
    const primary: LLMProvider = { streamChat(params) {
      calls.push('primary');
      params.onProviderTerminalFailure?.(failure);
      return stream(sseEvent('error', '模型服务连接失败'));
    } };
    const chain = failover(primary, answer(calls, 'backup'));
    await expectFailure(chain.streamChat(request('budget', {
      reserveRecoveryRoute: route => { routes.push(route); return false; },
      onProviderTerminalFailure: value => forwarded.push(value),
    })));
    assert.deepEqual(calls, ['primary']);
    assert.deepEqual(routes, ['model:official']);
    assert.deepEqual(forwarded, [failure]);
  });

  for (const toolFirst of [true, false]) {
    it('commits the whole SSE chunk when ' + (toolFirst ? 'tool precedes error' : 'error precedes tool'), async () => {
      const calls: string[] = [];
      const tool = sseEvent('tool_use', { id: 'started-once', name: 'Edit', input: {} });
      const failure = sseEvent('error', 'fetch failed');
      const chain = failover({ streamChat: () => stream(toolFirst ? tool + failure : failure + tool) }, answer(calls, 'backup'));
      const output = await collect(chain.streamChat(request('same-chunk-' + toolFirst)));
      assert.deepEqual(calls, []);
      assert.match(output, /started-once/u);
      assert.match(output, /"type":"error"/u);
    });
  }

  for (const prefix of ['count', 'utf8-bytes'] as const) {
    it('does not replay after exceeding the uncommitted status prefix by ' + prefix, async () => {
      const calls: string[] = [];
      const chunks = prefix === 'count'
        ? Array.from({ length: 65 }, (_, index) => sseEvent('status', { index }))
        : [sseEvent('status', { progress: '中'.repeat(22_000) })];
      if (prefix === 'utf8-bytes') {
        assert.ok(chunks[0].length < 64 * 1024 && Buffer.byteLength(chunks[0]) > 64 * 1024);
      }
      const chain = failover({ streamChat: () => stream(...chunks, sseEvent('error', 'fetch failed')) }, answer(calls, 'backup'));
      await expectFailure(chain.streamChat(request('prefix-' + prefix)));
      assert.deepEqual(calls, []);
    });
  }

  it('still permits a transport fallback after a short, non-committing status prefix', async () => {
    const calls: string[] = [];
    const chain = failover({ streamChat: () => stream(sseEvent('status', { progress: 'pending' }),
      sseEvent('error', 'fetch failed')) }, answer(calls, 'backup'));
    const output = await collect(chain.streamChat(request('prefix-short')));
    assert.deepEqual(calls, ['backup']);
    assert.match(output, /"data":"backup"/u);
  });

  for (const failCleanup of [false, true]) {
    it('on candidate timeout ' + (failCleanup ? 'blocks failover if cancellation rejects' : 'waits for cleanup before switching'),
      { timeout: 5000 }, async () => {
        const calls: string[] = [];
        const owner = gatedCleanup(calls, failCleanup);
        const chain = new runtime.CodexApiFailoverProvider([
          { source: 'local_api', provider: owner.primary }, { source: 'official', provider: answer(calls, 'backup') },
        ], { candidateTimeoutMs: 250 });
        const result = collect(chain.streamChat(request('switch-cleanup-' + failCleanup)))
          .then(output => ({ output, failed: false }), () => ({ output: '', failed: true }));
        try {
          await owner.started;
          await new Promise<void>(resolve => setImmediate(resolve));
          assert.deepEqual(calls, ['primary', 'cleaning']);
        } finally { owner.release(); }
        const { output, failed } = await result;
        if (failCleanup) {
          assert.deepEqual(calls, ['primary', 'cleaning']);
          assert.ok(failed || /"type":"error"/u.test(output), 'cleanup failure must not close as success');
          assert.doesNotMatch(output, /"type":"result"/u);
        } else {
          assert.deepEqual(calls, ['primary', 'cleaning', 'cleaned', 'backup']);
          assert.match(output, /"data":"backup"/u);
        }
      });
  }
});

describe('consumer cancellation', () => {
  for (const layer of ['failover', 'hub', 'hub-failover'] as const) {
    it('waits for the innermost owner to finish cleanup through ' + layer, { timeout: 5000 }, async () => {
      const calls: string[] = [];
      const owner = gatedCleanup(calls);
      const backup = answer(calls, 'backup');
      const chain = failover(owner.primary, backup);
      const provider = layer === 'failover' ? chain : hub(config(), layer === 'hub' ? owner.primary : chain, backup);
      const reader = provider.streamChat(request('wait-cleanup-' + layer)).getReader();
      try {
        await reader.read();
        assert.deepEqual(calls, ['primary']);
        const cancelled = reader.cancel('consumer stopped').then(() => { calls.push('cancelled'); });
        try {
          await owner.started;
          await new Promise<void>(resolve => setImmediate(resolve));
          assert.deepEqual(calls, ['primary', 'cleaning']);
        } finally { owner.release(); }
        await cancelled;
        assert.deepEqual(calls, ['primary', 'cleaning', 'cleaned', 'cancelled']);
      } finally { reader.releaseLock(); }
    });
  }

  for (const layer of ['failover', 'hub', 'observed-chain'] as const) {
    it('cancels a pending source without opening another one through ' + layer, { timeout: 5000 }, async () => {
      const calls: string[] = [];
      const params = request('cancel-' + layer);
      let cancelled = false, aborted = false;
      let finish: (() => void) | undefined;
      const primary: LLMProvider = { streamChat(input) {
        calls.push('primary');
        input.abortController?.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        return new ReadableStream<string>({
          start(controller) {
            finish = () => { try { controller.close(); } catch { /* already cancelled */ } };
            if (layer !== 'hub') controller.enqueue(sseEvent('status', { provider: 'pending' }));
          },
          cancel() { cancelled = true; },
        });
      } };
      const backup = answer(calls, 'backup');
      const chain = failover(primary, backup);
      const cfg = config();
      const provider = layer === 'failover' ? chain : new runtime.ObservedLLMProvider(
        cfg, store, hub(cfg, layer === 'hub' ? primary : chain, backup), 'codex',
      );
      const reader = provider.streamChat(params).getReader();
      try {
        const first = await reader.read();
        assert.match(first.value ?? '', /"type":"status"/u);
        assert.deepEqual(calls, ['primary']);
        await reader.cancel('consumer stopped');
        assert.ok(aborted || cancelled, 'the active downstream stream did not receive cancellation');
        assert.deepEqual(calls, ['primary']);
        if (layer !== 'failover') {
          const { readWorkflowStatus } = await import('../workflow-status.js');
          const run = readWorkflowStatus().runs.find(item => item.sessionId === params.sessionId);
          assert.equal(run?.status, 'cancelled');
        }
      } finally {
        finish?.();
        reader.releaseLock();
      }
    });
  }
});

type MavisBinding = import('../mavis-session-store.js').MavisSessionBinding;
type PreDispatch = (params: StreamChatParams, onSubmitting?: () => void) => Promise<MavisBinding | undefined>;

function externalRequest(id: string, overrides: Partial<StreamChatParams> = {}) {
  return request('external-' + id, { prompt: '@mavis inspect the fixture', workingDirectory: home, ...overrides });
}

function bindingFor(params: StreamChatParams): MavisBinding {
  const timestamp = new Date().toISOString();
  return {
    bridgeSessionId: params.sessionId, mvsSessionId: 'mvs_' + params.sessionId.replaceAll('-', '_'),
    agentName: 'mavis', model: { provider_id: 'mavis', model_id: 'fixture' },
    createdAt: timestamp, lastTurnAt: timestamp, lastDispatchAt: timestamp,
  };
}

async function externalHub(preDispatch: PreDispatch) {
  const { ExecutorProviderRegistry } = await import('../executor-provider-registry.js');
  const registry = new ExecutorProviderRegistry();
  const calls: string[] = [], submitted: string[] = [], prepared: string[] = [];
  const polled: [string, string][] = [];
  const provider = {
    // Deliberately model the legacy shared slot. It must never override a
    // submitted turn's return value, even if another call updates it first.
    binding: undefined as MavisBinding | undefined,
    async preDispatch(params: StreamChatParams, onSubmitting?: () => void) {
      prepared.push(params.sessionId);
      return preDispatch(params, onSubmitting && (() => {
        onSubmitting();
        submitted.push(params.sessionId);
      }));
    },
    async streamUntilFinish(params: StreamChatParams, binding: MavisBinding, controller: ReadableStreamDefaultController<string>) {
      polled.push([params.sessionId, binding.mvsSessionId]);
      controller.enqueue(sseEvent('text', binding.mvsSessionId));
      return { terminal: 'finished' };
    },
    streamChat: answer(calls, 'legacy-resubmit').streamChat,
  };
  registry.register('mavis-agent', provider);
  const cfg = config({ mavisEnabled: true, mavisCliPath: 'fixture-mavis' });
  const primary = answer(calls, 'primary-fallback');
  const runner = new runtime.HubLlmProvider(cfg, store, {} as never, {} as never,
    primary, answer(calls, 'local-fallback'), 'codex', primary, registry);
  return { runner, provider, calls, submitted, prepared, polled };
}

describe('external executor submission boundary', () => {
  for (const failure of ['throws', 'missing-binding'] as const) {
    it('blocks replay when submission began and preDispatch ' + failure, async () => {
      const routes: string[] = [];
      const params = externalRequest(failure, { reserveRecoveryRoute: route => { routes.push(route); return true; } });
      const mock = await externalHub(async (_input, onSubmitting) => {
        onSubmitting?.();
        if (failure === 'throws') throw new Error('fetch failed');
        return undefined;
      });
      mock.provider.binding = bindingFor(externalRequest('stale'));
      const output = await collect(mock.runner.streamChat(params));
      assert.deepEqual(mock.prepared, [params.sessionId]);
      assert.deepEqual(mock.submitted, [params.sessionId]);
      assert.deepEqual(mock.calls, []);
      assert.deepEqual(mock.polled, []);
      assert.deepEqual(routes, []);
      const events = output.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
      assert.ok(events.some(e => e.type === 'status' && JSON.parse(e.data).replayBlocked === true));
      assert.deepEqual(events.filter(e => e.type !== 'status').map(e => e.type), ['error']);
      const { readWorkflowStatus } = await import('../workflow-status.js');
      const run = readWorkflowStatus().runs.find(item => item.sessionId === params.sessionId);
      assert.equal(run?.status, 'failed');
      assert.notEqual(run?.retry?.status, 'auto_pending');
    });
  }

  for (const budget of [true, false]) {
    it('checks the shared recovery budget before a pre-submission fallback (allowed: ' + budget + ')', async () => {
      const routes: string[] = [];
      const params = externalRequest('budget-' + budget, {
        reserveRecoveryRoute: route => { routes.push(route); return budget; },
      });
      const mock = await externalHub(async () => { throw new Error('fixture probe unavailable'); });
      const output = await collect(mock.runner.streamChat(params));
      assert.deepEqual(mock.prepared, [params.sessionId]);
      assert.deepEqual(mock.submitted, []);
      assert.deepEqual(mock.polled, []);
      assert.deepEqual(routes, ['configured_primary']);
      assert.deepEqual(mock.calls, budget ? ['primary-fallback'] : []);
      if (budget) {
        assert.match(output, /"data":"primary-fallback"/u);
        assert.doesNotMatch(output, /"type":"error"/u);
      } else {
        assert.match(output, /"type":"error"/u);
        assert.doesNotMatch(output, /"type":"(?:text|result)"/u);
      }
    });
  }

  it('cancels an in-flight submission without resubmitting or falling back', { timeout: 5000 }, async () => {
    let started!: () => void;
    const submitting = new Promise<void>(resolve => { started = resolve; });
    let cancelled = false;
    const routes: string[] = [];
    const params = externalRequest('cancel', { reserveRecoveryRoute: route => { routes.push(route); return true; } });
    const mock = await externalHub(async (input, onSubmitting) => {
      onSubmitting?.();
      const signal = input.abortController!.signal;
      const cancelledSubmission = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => { cancelled = true; reject(new Error('fetch failed')); }, { once: true });
      });
      started();
      return cancelledSubmission;
    });
    const reader = mock.runner.streamChat(params).getReader();
    await submitting;
    await reader.cancel('consumer stopped after submission');
    reader.releaseLock();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
    assert.deepEqual(mock.prepared, [params.sessionId]);
    assert.deepEqual(mock.submitted, [params.sessionId]);
    assert.deepEqual(mock.calls, []);
    assert.deepEqual(mock.polled, []);
    assert.deepEqual(routes, []);
    const { readWorkflowStatus } = await import('../workflow-status.js');
    const run = readWorkflowStatus().runs.find(item => item.sessionId === params.sessionId);
    assert.equal(run?.status, 'cancelled');
    assert.notEqual(run?.retry?.status, 'auto_pending');
  });

  it('polls each concurrent request with its own returned binding, never the shared latest binding', { timeout: 5000 }, async () => {
    const first = externalRequest('first'), second = externalRequest('second');
    let release!: () => void;
    const bothSubmitted = new Promise<void>(resolve => { release = resolve; });
    const mock = await externalHub(async (params, onSubmitting) => {
      onSubmitting?.();
      const own = bindingFor(params);
      mock.provider.binding = own;
      if (params.sessionId === first.sessionId) await bothSubmitted;
      else release();
      return own;
    });
    const [a, b] = await Promise.all([collect(mock.runner.streamChat(first)), collect(mock.runner.streamChat(second))]);
    assert.deepEqual(mock.calls, []);
    assert.deepEqual(mock.submitted, [first.sessionId, second.sessionId]);
    assert.equal(mock.polled.length, 2);
    for (const [params, output] of [[first, a], [second, b]] as const) {
      const expected = bindingFor(params).mvsSessionId;
      assert.equal(mock.polled.find(([id]) => id === params.sessionId)?.[1], expected);
      assert.ok(output.includes(expected));
      assert.doesNotMatch(output, /"type":"error"/u);
    }
  });
});
