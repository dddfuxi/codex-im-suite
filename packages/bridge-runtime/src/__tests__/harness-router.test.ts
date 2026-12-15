import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import type { BridgeStore, LLMProvider, StreamChatParams } from 'claude-to-im/host';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-harness-router-'));
process.env.CTI_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
for (const sub of ['runtime', 'data']) fs.mkdirSync(path.join(home, sub));
const { createHarnessRouter, bindRetryExecutor } = await import('../harness-router.js');
const { resolveProvider } = await import('../main.js');
const { loadConfig, saveConfig, hydrateProcessEnvironmentFromConfigFile } = await import('../config.js');
const { buildExecutorManifests } = await import('../executor-registry.js');
const defaults = path.join(home, 'runtime/executor-session-defaults-v2.json');
const config = { runtime: 'codex', defaultExecutorId: 'codex', localLlmRouterMode: 'hybrid',
  enabledChannels: ['feishu'], defaultMode: 'code', defaultWorkDir: home, enabledExecutorIds: ['codex', 'deepseek-harness', 'mavis-agent'] } as Config;
const owner = { channelType: 'feishu', chatId: 'oc_one', userId: 'ou_owner', messageId: 'om_one', privateOwner: true, text: '@dsh task' };
const store = { getChannelBinding(channelType: string, chatId: string) {
  return { active: true, channelType, chatId, chatType: chatId === 'oc_group' ? 'group' : 'p2p', codepilotSessionId: chatId.slice(3) };
}, listChannelBindings: () => [] } as unknown as BridgeStore;
fs.writeFileSync(path.join(home, 'data/permissions.json'), JSON.stringify({ protocol: 'cti-permissions/v1',
  subjects: [{ channelType: 'feishu', userId: 'ou_owner', role: 'owner' }] }));
const message = (text: string) => new ReadableStream<string>({ start(c) { c.enqueue(text); c.close(); } });
const calls: string[] = [];
const providers = new Map(['codex', 'deepseek-harness'].map(id => [id, { streamChat(p: StreamChatParams) {
  calls.push(id);
  assert.equal(p.sdkSessionId, undefined);
  assert.equal(p.forceFreshThread, true);
  if (id !== 'codex') assert.equal(p.model, undefined);
  return message(id + '/' + p.prompt);
} }]));
const router = createHarnessRouter(config, store, providers, message);
async function chat(provider: LLMProvider, sessionId: string, prompt: string, more: Partial<StreamChatParams> = {}) {
  const stream = provider.streamChat({ sessionId, prompt, sdkSessionId: 'old-thread', model: 'stale', ...more });
  let answer = '';
  for await (const text of stream) answer += text;
  return answer;
}

test('concurrent ingress pins each selection across derived calls, config changes and cancellation', async () => {
  fs.writeFileSync(defaults, JSON.stringify({ one: 'codex', two: 'deepseek-harness' }));
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const first = router.withInboundTurn!(owner, async () => {
    assert.equal(await chat(router, 'one:memory-intent', 'classify'), 'deepseek-harness/classify');
    await gate;
    assert.equal(await chat(router, 'one', owner.text), 'deepseek-harness/task');
  });
  const second = router.withInboundTurn!({ ...owner, chatId: 'oc_two', text: '@codex answer' }, async () => {
    assert.equal(await chat(router, 'two', '@codex answer'), 'codex/answer');
    fs.writeFileSync(defaults, JSON.stringify({ one: 'mavis-agent', two: 'deepseek-harness' }));
    const abortController = new AbortController();
    abortController.abort();
    assert.match(await chat(router, 'two', 'cancel', { abortController }), /取消/);
    resume();
  });
  await Promise.all([first, second]);
  assert.equal(await chat(router, 'two', '@codex from history'), 'deepseek-harness/@codex from history');
  assert.equal(await chat(router, 'other', '@dsh generated'), 'codex/@dsh generated');
  assert.match(await chat(router, 'one', 'no fallback'), /未就绪/);
  assert.equal(await chat(router, 'two', 'retry', bindRetryExecutor({} as StreamChatParams, 'codex')), 'codex/retry');
  assert.match(await chat(router, 'two', 'retry', bindRetryExecutor({} as StreamChatParams, 'claude-cli')), /未启用/);
});

test('untrusted override, stale binding, bad state and local-only all fail without another dispatch', async () => {
  const before = calls.length;
  for (const source of [{ ...owner, privateOwner: false }, { ...owner, userId: 'ou_other' }, { ...owner, chatId: 'oc_group' }]) {
    await router.withInboundTurn!(source, async () => {
      assert.match(await chat(router, source.chatId.slice(3), source.text), /Owner/);
    });
  }
  await router.withInboundTurn!(owner, async () => {
    assert.match(await chat(router, 'other', owner.text), /会话归属/);
    assert.match(await chat(router, 'one', owner.text, { sourceMessageId: 'om_other' }), /绑定/);
  });
  for (const invalid of ['{"one":"codex","one":"deepseek-harness"}', '[]', '{"one":1}', '{']) {
    fs.writeFileSync(defaults, invalid);
    assert.match(await chat(router, 'one', 'private'), /无法核验/);
  }
  fs.writeFileSync(defaults, '{"one":"claude-cli","two":"deepseek-harness"}');
  assert.match(await chat(router, 'one', 'private'), /未启用/);
  const local = createHarnessRouter({ ...config, localLlmRouterMode: 'local_only' }, store, providers, message);
  assert.match(await chat(local, 'two', 'private'), /仅本地/);
  assert.equal(calls.length, before);
});

test('runtime settings reject APIs and duplicates, preserve the sealed key and do not export it', () => {
  const file = path.join(home, 'config.env');
  const write = (ids: string) => fs.writeFileSync(file, [
    'CTI_RUNTIME=codex', 'CTI_DEFAULT_EXECUTOR_ID=codex', 'CTI_ENABLED_EXECUTOR_IDS=' + ids,
    'CTI_DSH_MODEL=deepseek-v4-pro', 'CTI_DSH_API_KEY_DPAPI=YWJj', 'CTI_DEFAULT_WORKDIR=' + home,
  ].join('\n'));
  for (const invalid of ['codex,deepseek', 'codex,local_api', 'codex,codex', 'deepseek-harness']) {
    write(invalid);
    assert.throws(() => loadConfig(), /executor_set_invalid/);
  }
  write('codex,deepseek-harness');
  process.env.DSH_API_KEY = 'forbidden';
  hydrateProcessEnvironmentFromConfigFile(file);
  assert.equal(process.env.DSH_API_KEY, undefined);
  assert.equal(process.env.CTI_DSH_API_KEY_DPAPI, undefined);
  const cfg = loadConfig();
  assert.deepEqual(buildExecutorManifests(cfg).map(m => m.id), ['codex', 'deepseek-harness']);
  saveConfig({ ...cfg, dshApiKeyDpapi: 'ZWZn' });
  assert.equal(loadConfig().dshApiKeyDpapi, 'YWJj');
  assert.equal(loadConfig().dshModel, 'deepseek-v4-pro');
});

test('real provider resolver isolates an unconfigured DSH and reports the selected workflow', async () => {
  const legacy = await resolveProvider({ ...config, enabledExecutorIds: undefined }, {} as never, store, undefined as never);
  await legacy.withInboundTurn!(owner, async () => {
    assert.match(await chat(legacy, 'one:memory-intent', 'classifier copy'), /启用 DeepSeek Harness/);
  });
  fs.writeFileSync(defaults, '{}');
  const llm = await resolveProvider(config, {} as never, store, undefined as never);
  await llm.withInboundTurn!(owner, async () => {
    const output = await chat(llm, 'one', owner.text, { onDeliveryLifecycle() {} });
    assert.match(output, /模型授权|未找到本机 DeepSeek Harness/);
    assert.doesNotMatch(output, /stale|old-thread/);
  });
  const status = JSON.parse(fs.readFileSync(path.join(home, 'runtime/executor-status.json'), 'utf8'));
  assert.equal(status.lastSelection.executorId, 'deepseek-harness');
  assert.deepEqual(status.lastSelection.fallbackExecutorIds, []);
  assert.equal(status.defaultExecutorId, 'codex');
  assert.equal(status.executors.length, 3);
});
