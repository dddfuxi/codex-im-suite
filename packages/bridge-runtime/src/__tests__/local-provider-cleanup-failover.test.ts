import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';
import type { IsolatedLocalToolTurn } from '../isolated-turn-tools.js';
import { CodexApiFailoverProvider } from '../codex-api-failover-provider.js';
import { sseEvent } from '../sse-utils.js';

const previousHome = process.env.CTI_HOME;
let root: string;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-provider-cleanup-'));
  process.env.CTI_HOME = root;
});
after(() => {
  if (previousHome === undefined) delete process.env.CTI_HOME;
  else process.env.CTI_HOME = previousHome;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

async function discoveryFixture(closeError?: Error, kind: 'openai-compatible' | 'ollama' = 'openai-compatible') {
  const { CodexLocalCliProvider } = await import('../codex-local-cli-provider.js');
  const local = new CodexLocalCliProvider({
    runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root, allowedWorkspaceRoots: [root],
    localAiKind: kind, localAiBaseUrl: 'http://127.0.0.1:1', localAiModel: 'fixture', toolIsolationMode: 'windows_appcontainer',
  });
  const calls: string[] = [];
  let started!: () => void;
  const discovering = new Promise<void>(resolve => { started = resolve; });
  // Discovery can acquire the isolated owner before the first progress or
  // tool frame. Keep the real provider's finally, cancellation and CLI/API routes.
  const fixture = local as unknown as {
    mcpBridge: { listManifests(): unknown[] };
    buildMcpToolCatalog(params: StreamChatParams, owner: IsolatedLocalToolTurn): Promise<never>;
    runCodexExecText(): Promise<never>;
  };
  fixture.mcpBridge.listManifests = () => [];
  fixture.runCodexExecText = async () => { calls.push('unexpected-model'); throw new Error('unexpected inference'); };
  fixture.buildMcpToolCatalog = async (params, owner) => {
    calls.push('discovery');
    const close = owner.close.bind(owner);
    owner.close = async () => {
      await close();
      calls.push('close');
      if (closeError) throw closeError;
    };
    const signal = params.abortController!.signal;
    started();
    return new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      if (signal.aborted) reject(signal.reason);
    });
  };
  const backup: LLMProvider = { streamChat: () => new ReadableStream<string>({ start(controller) {
    calls.push('backup');
    controller.enqueue(sseEvent('text', 'backup-answer'));
    controller.close();
  } }) };
  const params: StreamChatParams = {
    sessionId: 'local-cleanup', prompt: 'inspect the fixture', workingDirectory: root, abortController: new AbortController(),
    executionRequirement: { kind: 'tool_required', reason: 'fixture', requiredToolFamilies: ['mcp'] },
  };
  return { params, local, backup, calls, discovering };
}

for (const mode of ['clean', 'cancelled-clean', 'cancelled-unknown', 'disk-failed', 'untrusted'] as const) {
  test('local discovery timeout honors the owner close result: ' + mode, { timeout: 5000 }, async () => {
    const { WindowsIsolationClientError } = await import('../windows-isolation-client.js');
    const failure = mode === 'clean' ? undefined
      : mode === 'untrusted' ? Object.assign(new Error('private-cleanup-detail'), { code: 'cancelled', cleanupConfirmed: true })
      : mode === 'disk-failed' ? new WindowsIsolationClientError('cleanup_failed', true)
      : new WindowsIsolationClientError('cancelled', mode === 'cancelled-clean');
    const f = await discoveryFixture(failure);
    const provider = new CodexApiFailoverProvider([
      { source: 'local_api', provider: f.local }, { source: 'official', provider: f.backup },
    ], { candidateTimeoutMs: 250 });
    let output = '';
    for await (const chunk of provider.streamChat(f.params)) output += chunk;
    if (mode === 'clean' || mode === 'cancelled-clean') {
      assert.deepEqual(f.calls, ['discovery', 'close', 'backup']);
      assert.match(output, /backup-answer/u);
      assert.doesNotMatch(output, /"type":"error"/u);
    } else {
      assert.deepEqual(f.calls, ['discovery', 'close']);
      assert.match(output, /"type":"error"/u);
      assert.match(output, /cleanupConfirmed/u);
      assert.doesNotMatch(output, /private-cleanup-detail|backup-answer|"type":"(?:text|result)"/u);
    }
  });
}

test('OSS reader cancellation rejects only after an unconfirmed close and hides its details', { timeout: 5000 }, async () => {
  const f = await discoveryFixture(new Error('private-cleanup-detail'), 'ollama');
  const reader = f.local.streamChat(f.params).getReader();
  try {
    await f.discovering;
    await assert.rejects(reader.cancel(), { message: 'provider_cleanup_unconfirmed' });
    assert.deepEqual(f.calls, ['discovery', 'close']);
  } finally { reader.releaseLock(); }
});
