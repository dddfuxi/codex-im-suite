import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';

import type { Config } from '../config.js';
import { DeterministicEvidenceRecoveryProvider } from '../deterministic-evidence-recovery-provider.js';

const config: Config = { runtime: 'codex', enabledChannels: [], defaultWorkDir: process.cwd(), defaultMode: 'code', allowedWorkspaceRoots: [] };

function delegateProvider(onCall: (params: StreamChatParams) => void): LLMProvider {
  return {
    streamChat(params) {
      onCall(params);
      return new ReadableStream<string>({
        start(controller) {
          controller.enqueue('delegate');
          controller.close();
        },
      });
    },
  };
}

function makeWorkspacePlan(root: string): NonNullable<StreamChatParams['workspacePlan']> {
  return {
    version: 'cti-turn-workspace/v1',
    primaryWorkspace: {
      path: root,
      accessMode: 'read_only',
      evidenceIds: ['current_message'],
      reason: 'test workspace',
      expiresAfterTurn: true,
    },
    temporaryMounts: [],
    deniedRoots: [],
    resolvedFrom: 'session_binding',
    createdAt: '2026-07-24T00:00:00.000Z',
    expiresAfterTurn: true,
  };
}

async function collect(stream: ReadableStream<string>): Promise<string[]> {
  const chunks: string[] = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    chunks.push(value);
  }
}

function parseEvents(chunks: string[]): Array<{ type: string; data: unknown }> {
  return chunks.flatMap((chunk) => chunk.split(/\r?\n/u))
    .filter((line) => line.startsWith('data: '))
    .map((line) => {
      const outer = JSON.parse(line.slice(6)) as { type: string; data: string };
      let data: unknown = outer.data;
      try {
        data = JSON.parse(outer.data);
      } catch {
        // text 事件允许是普通字符串。
      }
      return { type: outer.type, data };
    });
}

function baseParams(root: string): StreamChatParams {
  return {
    prompt: '列出当前工作目录',
    sessionId: 'evidence-recovery-test',
    interactionMode: 'agent',
    workingDirectory: root,
    workspacePlan: makeWorkspacePlan(root),
    executionRequirement: {
      kind: 'local_read_required',
      reason: '需要读取当前工作目录',
      requiredToolFamilies: ['read'],
    },
  };
}

describe('DeterministicEvidenceRecoveryProvider', () => {
  it('uses an admitted hybrid read before inference and rejects compound, cancelled and unbound requests', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-hybrid-read-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'inside.txt'), 'fixture');
    const { HubLlmProvider } = await import('../main.js');
    const { JsonFileStore } = await import('../store.js');
    const delegate = delegateProvider(() => assert.fail('unexpected inference'));
    const hub = new HubLlmProvider({ ...config, localLlmEnabled: true, localLlmRouterMode: 'hybrid' },
      new JsonFileStore(new Map()), {} as never, {} as never, delegate, null, 'codex');
    const events = parseEvents(await collect(hub.streamChat(baseParams(root))));
    assert.match(String(events.find(event => event.type === 'text')?.data), /inside.txt/u);
    const provider = new DeterministicEvidenceRecoveryProvider(delegate, config);
    const stopped = new AbortController();
    stopped.abort();
    for (const patch of [
      { prompt: '列出当前目录，然后上传到飞书' }, { prompt: '当前工作目录在哪？' },
      { sourceChannelType: 'feishu', sourceUserId: '' }, { abortController: stopped },
      { workspacePlan: { ...makeWorkspacePlan(root), deniedRoots: [{ path: root, reason: 'fixture' }] } },
    ]) assert.equal(provider.tryRead({ ...baseParams(root), ...patch } as StreamChatParams, true), undefined);
  });

  it('hybrid routes standalone text only to configured loopback with no history, path or system prompt', async () => {
    const { HubLlmProvider } = await import('../main.js');
    const { JsonFileStore } = await import('../store.js');
    const { localTextTask } = await import('../local-llm-router.js');
    const settings: Config = { ...config, localLlmEnabled: true, localLlmRouterMode: 'hybrid',
      localAiBaseUrl: 'http://127.0.0.1:20000', localAiModel: 'fixture' };
    const params: StreamChatParams = { ...baseParams('secret-path'), prompt: '分类：桃子和苹果',
      executionRequirement: { kind: 'none', requiredToolFamilies: [], reason: 'fixture' },
      conversationHistory: [{ role: 'user', content: 'secret-history' }], systemPrompt: 'secret-prompt' };
    let input = '';
    const hub = new HubLlmProvider(settings, new JsonFileStore(new Map()),
      { complete: async (messages: unknown) => { input = JSON.stringify(messages); return { text: '水果' }; } } as never,
      { canHandleMcpBridgeFastPathV2: () => false } as never, delegateProvider(() => assert.fail('unexpected fallback')), null, 'codex');
    const output = await collect(hub.streamChat(params));
    assert.match(output.join(''), /水果/u);
    assert.match(input, /桃子/u);
    assert.doesNotMatch(input, /secret-/u);
    assert.equal(localTextTask(params, { ...settings, localAiBaseUrl: 'https://outside.invalid' }), undefined);
    assert.equal(localTextTask({ ...params, prompt: '分类：这篇文章，然后发送到飞书' }, settings), undefined);
  });

  it('keeps the first attempt under the original provider', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-recovery-first-'));
    let delegated = 0;
    try {
      const provider = new DeterministicEvidenceRecoveryProvider(delegateProvider(() => { delegated += 1; }), config);
      const chunks = await collect(provider.streamChat({ ...baseParams(root), noEvidenceRetryAttempted: false }));

      assert.equal(delegated, 1);
      assert.deepEqual(chunks, ['delegate']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('recovers a clear directory request with real read-only tool evidence on the retry', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-recovery-list-'));
    fs.mkdirSync(path.join(root, 'docs'));
    fs.mkdirSync(path.join(root, 'packages'));
    let delegated = 0;
    try {
      const provider = new DeterministicEvidenceRecoveryProvider(delegateProvider(() => { delegated += 1; }), config);
      const events = parseEvents(await collect(provider.streamChat({
        ...baseParams(root),
        noEvidenceRetryAttempted: true,
      })));

      assert.equal(delegated, 0);
      assert.deepEqual(events.map((event) => event.type), ['tool_use', 'tool_result', 'status', 'text', 'result']);
      assert.equal((events[0].data as { name: string }).name, 'JsonTool:list_dir');
      const toolResult = events[1].data as { is_error: boolean; content: string };
      assert.equal(toolResult.is_error, false);
      assert.match(toolResult.content, /docs/);
      assert.match(toolResult.content, /packages/);
      assert.equal((events[2].data as { evidenceSatisfied: boolean }).evidenceSatisfied, true);
      assert.match(String(events[3].data), /```cti-final/);
      assert.match(String(events[3].data), /docs/);
      assert.match(String(events[3].data), /packages/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not downgrade tool or artifact requirements to local reads', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-recovery-strong-'));
    let delegated = 0;
    try {
      const provider = new DeterministicEvidenceRecoveryProvider(delegateProvider(() => { delegated += 1; }), config);
      for (const kind of ['tool_required', 'artifact_required'] as const) {
        const chunks = await collect(provider.streamChat({
          ...baseParams(root),
          noEvidenceRetryAttempted: true,
          executionRequirement: {
            kind,
            reason: 'strong evidence required',
            requiredToolFamilies: ['mcp'],
          },
        }));
        assert.deepEqual(chunks, ['delegate']);
      }
      assert.equal(delegated, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('delegates ambiguous requests and never expands beyond the workspace plan', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-recovery-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-recovery-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside', 'utf8');
    let delegated = 0;
    try {
      const provider = new DeterministicEvidenceRecoveryProvider(delegateProvider(() => { delegated += 1; }), config);
      assert.deepEqual(await collect(provider.streamChat({
        ...baseParams(root),
        prompt: '帮我看看',
        noEvidenceRetryAttempted: true,
      })), ['delegate']);

      assert.deepEqual(await collect(provider.streamChat({
        ...baseParams(root),
        prompt: `读取 "${path.join(outside, 'secret.txt')}"`,
        workingDirectory: outside,
        noEvidenceRetryAttempted: true,
      })), ['delegate']);
      assert.equal(delegated, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
