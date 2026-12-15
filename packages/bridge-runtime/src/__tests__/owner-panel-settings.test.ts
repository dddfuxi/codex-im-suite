import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { StreamChatParams } from 'claude-to-im/host';
import type { PanelContext } from '../owner-panel/types.js';
import { CTI_HOME, loadConfig } from '../config.js';
import { settingsPage } from '../owner-panel/settings.js';
import { withOwnerModelSelection } from '../owner-panel/model-selection.js';
import { parseCodexModelOption, type discoverCodexModelCatalog } from '../codex-model-catalog.js';
import { createPanelSettingsHost } from '../panel-settings-host.js';
import { CodexProvider } from '../codex-provider.js';
import { PendingPermissions } from '../permission-gateway.js';

function fixture(t: TestContext, extra: string[] = []) {
  assert.ok(process.env.CTI_TEST_ROOT && !path.relative(CTI_HOME, path.join(process.env.CTI_TEST_ROOT, 'cti-home')));
  assert.ok(!path.relative(os.tmpdir(), CTI_HOME).startsWith('..') && !path.isAbsolute(path.relative(os.tmpdir(), CTI_HOME)));
  const configPath = path.join(CTI_HOME, 'config.env');
  const project = path.join(CTI_HOME, 'fixture');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(CTI_HOME, 'data'), { recursive: true });
  fs.writeFileSync(configPath, [
    '# 保留注释', 'CTI_RUNTIME=codex', 'CTI_CODEX_MODEL_SOURCE=official', 'CTI_DEFAULT_WORKDIR=' + project,
    'CTI_CODEX_MODEL=first', 'CTI_CODEX_MODEL=before', 'CTI_CODEX_REASONING_EFFORT=high',
    'CTI_REPLY_STYLE_HINT=private-style', 'CTI_CODEX_API_KEY=do-not-echo', 'CTI_CODEX_BASE_URL=https://proxy.invalid/private?test=hidden',
    'CTI_BRIDGE_PROCESSING_TIMEOUT_MS=12345', 'CTI_CODEX_TURN_TIMEOUT_MS=123',
    'CTI_LOCAL_AI_TIMEOUT_MS=30000', 'CTI_LOCAL_AI_MODEL=local-old', 'CTI_LOCAL_AI_API_KEY=private-key',
    'CTI_LOCAL_AI_TEXT_FILE_INPUT=true', 'CTI_LOCAL_AI_PDF_INPUT=true', 'CTI_LOCAL_AI_IMAGE_INPUT=true', ...extra, '',
  ].join('\r\n'), 'utf8');
  const actor = { channel: 'feishu' as const, chatId: 'oc_private', userId: 'ou_test', messageId: 'om_a' };
  const permissions = path.join(CTI_HOME, 'data', 'permissions.json');
  const role = (role: string) => fs.writeFileSync(permissions, JSON.stringify({ protocol: 'cti-permissions/v1',
    subjects: [{ channelType: actor.channel, userId: actor.userId, role }] }));
  role('owner');
  const controller = new AbortController();
  const config = loadConfig(configPath);
  const binding = { id: 'bound', codepilotSessionId: 'original', sdkSessionId: 'old-sdk', workingDirectory: project,
    channelType: 'feishu', chatType: 'p2p', chatId: actor.chatId, active: true };
  const ctx: PanelContext = {
    root: CTI_HOME, config, signal: controller.signal, valid: () => true,
    request: { actor, root: project, sessionId: 'original', bindingId: 'bound' },
    store: {
      getChannelBinding: () => binding,
      getSession: () => ({ id: 'original', working_directory: project, model: '' }),
      updateChannelBinding: (id: string, patch: Record<string, unknown>) => {
        assert.equal(id, 'bound');
        assert.deepEqual(patch, { sdkSessionId: '' });
        Object.assign(binding, patch);
      },
    } as unknown as PanelContext['store'],
    control: async () => assert.fail('no control API'), lifecycle: {} as PanelContext['lifecycle'], registry: {} as PanelContext['registry'],
  };
  const requested: string[] = [];
  const discover: typeof discoverCodexModelCatalog = async (options, signal) => {
    assert.equal(options?.savedConfig?.codexApiKey, 'do-not-echo');
    assert.equal(signal, controller.signal);
    requested.push(options?.source || '');
    return { protocol: 'cti-codex-model-catalog/v1', generatedAt: '', status: 'ready', source: 'codex_app_server',
      configuredModel: 'before', error: '', models: [
        parseCodexModelOption({ id: 'before', supportedReasoningEfforts: ['low', 'high'] })!,
        parseCodexModelOption({ id: 'after', supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'medium' })!,
        ...['sk-live-secret', 'do-not-echo', '../escape', 'D:/work/model', 'text\nsecond'].map(id => parseCodexModelOption({ id })!),
      ] };
  };
  const open = (command: string) => settingsPage(ctx, command, discover);
  const text = () => fs.readFileSync(configPath, 'utf8');
  const saved = new Map(['CTI_CODEX_RESUME_THREADS', 'CTI_CODEX_MODEL', 'CTI_CODEX_REASONING_EFFORT'].map(k => [k, process.env[k]]));
  Object.assign(process.env, { CTI_CODEX_RESUME_THREADS: 'true', CTI_CODEX_MODEL: 'before', CTI_CODEX_REASONING_EFFORT: 'high' });
  t.after(() => { for (const [key, old] of saved) { if (old === undefined) delete process.env[key]; else process.env[key] = old; } });
  const sdk = new CodexProvider(new PendingPermissions(), { profile: 'official' });
  const submitted: Record<string, unknown>[] = [];
  const resume: string[] = [];
  const mock = {
    startThread(options: Record<string, unknown>) {
      submitted.push(options);
      return { runStreamed: () => ({ events: (async function* () {
        yield { type: 'thread.started', thread_id: 'fixture-sdk' };
        yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
      })() }) };
    },
    resumeThread(id: string, options: Record<string, unknown>) { resume.push(id); return this.startThread(options); },
  };
  Object.assign(sdk, { ensureSDK: async () => ({ codex: mock }), ensureClassifierSDK: async () => ({ codex: mock }) });
  const provider = withOwnerModelSelection(config, { streamChat: params => sdk.streamChat({ ...params }) });
  async function run(overrides: Partial<StreamChatParams> = {}) {
    const stream = provider.streamChat({ prompt: '测试', sourceChannelType: 'feishu', sessionId: 'original',
      sourceChatId: actor.chatId, sourceUserId: actor.userId, sourceMessageId: 'om_next', workingDirectory: project, ...overrides });
    const result = await new Response(stream.pipeThrough(new TextEncoderStream())).text();
    assert.doesNotMatch(result, /"type":"error"/u);
    return result;
  }
  return { open, ctx, text, controller, configPath, binding, requested, submitted, resume, run, role };
}

test('private confirmation reaches SDK options, keeps profile scope isolated and never resumes the old thread', async t => {
  const f = fixture(t);
  const before = f.text();
  await f.run();
  const page = await f.open('models list');
  assert.deepEqual(page.actions?.map(a => a.command), ['models use before', 'models use after', 'models']);
  const preview = await f.open('models use after');
  assert.match(preview.text, /after · 推理 medium/u);
  assert.equal(f.binding.sdkSessionId, 'old-sdk');
  assert.equal((await preview.commit!(f.ctx)).title, '当前私聊已切换');
  assert.equal(f.binding.sdkSessionId, '');
  assert.equal((await preview.commit!(f.ctx)).title, '未应用更改');
  const result = await f.run({ sdkSessionId: 'old-sdk' });
  assert.match(result, /submittedModel.*after/u);
  assert.doesNotMatch(result, /session_id/u);
  assert.deepEqual(f.resume, []);
  assert.equal(f.submitted.at(-1)?.model, 'after');
  assert.equal(f.submitted.at(-1)?.modelReasoningEffort, 'medium');
  assert.equal((await f.open('models effort high')).commit, undefined);
  await (await f.open('models effort low')).commit!(f.ctx);
  await f.run();
  assert.equal(f.submitted.at(-1)?.modelReasoningEffort, 'low');
  await f.run({ interactionMode: 'response_only', standaloneAdvice: true });
  assert.equal(f.submitted.at(-1)?.model, 'after');
  assert.equal(f.submitted.at(-1)?.modelReasoningEffort, 'low');
  for (const overrides of [{ sourceChatId: 'oc_group' }, { sourceUserId: 'ou_other' }, { sessionId: 'different' },
    { sourceMessageId: undefined }, { interactionMode: 'classifier' as const }, { model: 'after', sourceChannelType: 'telegram' }]) {
    await f.run(overrides);
    assert.equal(f.submitted.at(-1)?.model, 'before');
  }
  assert.equal(f.text(), before);
  assert.equal(process.env.CTI_CODEX_MODEL, 'before');
  await (await f.open('models reset')).commit!(f.ctx);
  await f.run();
  assert.equal(f.submitted.at(-1)?.model, 'before');
});

test('confirmation rejects role, binding, session, config and cancellation changes; subsequent turns recheck owner', async t => {
  const f = fixture(t);
  const before = f.text();
  const preview = await f.open('models use after');
  f.binding.chatType = 'group';
  assert.notEqual((await preview.commit!(f.ctx)).title, '当前私聊已切换');
  f.binding.chatType = 'p2p';
  const cross = await f.open('settings set memoryOptimizerIntervalDays 5');
  assert.equal((await cross.commit!({ ...f.ctx, request: { ...f.ctx.request, sessionId: 'another' } })).title, '未应用更改');
  const stale = await f.open('settings set memoryOptimizerIntervalDays 7');
  fs.appendFileSync(f.configPath, '# changed\n');
  assert.equal((await stale.commit!(f.ctx)).title, '未应用更改');
  assert.equal(f.text(), before + '# changed\n');
  const select = await f.open('models use after');
  await select.commit!(f.ctx);
  f.role('viewer');
  await f.run();
  assert.equal(f.submitted.at(-1)?.model, 'before');
  f.role('owner');
  const cancelled = await f.open('settings set localAiTimeoutMs 60000');
  f.controller.abort();
  assert.notEqual((await cancelled.commit!(f.ctx)).title, '全局设置已保存');
  assert.equal(f.text(), before + '# changed\n');
});

test('global defaults use one normalized assignment, preserve unrelated fields and do not hot-switch the running SDK', async t => {
  const f = fixture(t);
  const old = f.text();
  const page = await f.open('models default after');
  assert.equal(f.text(), old);
  const result = await page.commit!(f.ctx);
  assert.equal(result.title, '全局设置已保存');
  assert.match(result.text, /重启/u);
  assert.equal((f.text().match(/^CTI_CODEX_MODEL=/gmu) || []).length, 1);
  assert.match(f.text(), /^CTI_CODEX_PASS_MODEL=true$/mu);
  const config = loadConfig(f.configPath);
  assert.equal(config.codexModel, 'after');
  assert.equal(config.codexModelSource, 'official');
  assert.equal(config.codexReasoningEffort, 'medium');
  assert.equal(config.localAiImageInput, true);
  assert.equal(config.codexApiKey, 'do-not-echo');
  await f.run();
  assert.equal(f.submitted.at(-1)?.model, 'before');
  const change = await f.open('models source local_api after');
  assert.match(change.text, /关闭.*附件输入/u);
  assert.equal((await change.commit!(f.ctx)).title, '全局设置已保存');
  const local = loadConfig(f.configPath);
  assert.equal(local.codexModelSource, 'local_api');
  assert.equal(local.localAiModel, 'after');
  assert.deepEqual([local.localAiImageInput, local.localAiTextFileInput, local.localAiPdfInput], [false, false, false]);
});

test('settings show safe presets, keep whole-turn and single-call limits separate, and reject raw secrets, paths or rebinding', async t => {
  const f = fixture(t);
  const original = f.text();
  for (const command of ['settings', 'models', 'settings edit replyStyleHint', 'settings set localAiApiKey private-key',
    'settings set safetyPolicyProfile fluent', 'settings set localAiKind custom', 'settings set codexBaseUrl https://other.invalid',
    'settings set allowedRoots D:/', 'settings set localAiImageInput true', 'settings set replyStyleHint do-not-echo',
    'settings set bridgeProcessingTimeoutMs 1800001', 'models use sk-secret-value', 'models use missing']) {
    const page = await f.open(command);
    assert.doesNotMatch(JSON.stringify(page), /do-not-echo|private-key|other\.invalid|proxy\.invalid|private-style|hidden|sk-secret/u);
    assert.equal(page.commit, undefined);
    assert.ok(!page.actions || page.actions.length <= 8);
  }
  assert.equal(f.text(), original);
  const host = createPanelSettingsHost({ configPath: f.configPath });
  const actor = { ...f.ctx.request.actor, role: 'owner' as const, channelType: 'feishu' };
  for (const key of ['localAiBaseUrl', 'codexBaseUrl']) {
    await assert.rejects(host.update({ actor, changes: [{ key, value: 'https://other.invalid' }] }), /重新确认密钥/u);
  }
  assert.equal(f.text(), original);
  for (const change of ['bridgeProcessingTimeoutMs 120000', 'replyStyleHint brief', 'localAiToolStepLimit 8', 'memoryOptimizerEnabled true']) {
    const page = await f.open('settings set ' + change);
    assert.equal((await page.commit!(f.ctx)).title, '全局设置已保存');
  }
  const result = loadConfig(f.configPath);
  assert.equal(result.localAiTimeoutMs, 30000);
  assert.equal(result.bridgeProcessingTimeoutMs, 120000);
  assert.equal(result.localAiToolStepLimit, 8);
  assert.equal(result.replyStyleHint, '简洁、结果优先');
  assert.equal(result.memoryOptimizerEnabled, true);
  assert.match(f.text(), /^CTI_CODEX_TURN_TIMEOUT_MS=123$/mu);
});

test('local-only cannot discover or set cloud SDK options and failover cannot be silently replaced', async t => {
  const f = fixture(t, ['CTI_LOCAL_LLM_ROUTER_MODE=local_only', 'CTI_CODEX_ROUTING_MODE=auto_failover']);
  for (const command of ['models use after', 'models list official', 'models default after', 'models source external_api after']) {
    assert.equal((await f.open(command)).commit, undefined);
  }
  assert.deepEqual(f.requested, []);
});

test('a model-only update keeps the inferred official source; untrusted catalog options cannot rebind a saved key', async t => {
  const f = fixture(t);
  const host = createPanelSettingsHost({ configPath: f.configPath });
  const actor = { ...f.ctx.request.actor, role: 'owner' as const, channelType: 'feishu' };
  fs.writeFileSync(f.configPath, 'CTI_RUNTIME=codex\n', 'utf8');
  await host.update({ actor, changes: [{ key: 'codexModel', value: 'catalog-model' }] });
  assert.equal(loadConfig(f.configPath).codexModelSource, 'official');
  let endpoint = '', header = '';
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    endpoint = String(input);
    header = new Headers(init.headers).get('authorization') || '';
    return new Response(JSON.stringify({ data: [{ id: 'ready' }] }), { status: 200 });
  });
  const { discoverCodexModelCatalog: discover } = await import('../codex-model-catalog.js');
  const result = await discover({ source: 'external_api', savedConfig: f.ctx.config,
    baseUrl: 'https://other.invalid', apiKey: 'untrusted' });
  assert.equal(result.status, 'ready');
  assert.equal(new URL(endpoint).host, 'proxy.invalid');
  assert.equal(header, 'Bearer do-not-echo');
  assert.doesNotMatch(JSON.stringify(result), /do-not-echo|untrusted|test=hidden|proxy\.invalid/u);
});

test('routing previews name the outbound scope, require explicit ordering and a separate switch, then verify the saved chain', async t => {
  const f = fixture(t);
  const before = f.text();
  for (const group of ['routing', 'memory', 'judgment']) {
    const menu = await f.open('settings group ' + group);
    assert.ok(menu.actions && menu.actions.length > 1 && menu.actions.length <= 8);
  }
  assert.equal((await f.open('settings set codexRoutingMode auto_failover')).commit, undefined);
  for (const invalid of ['official,official', 'official', 'local_api,unknown', 'official,,external_api']) {
    assert.equal((await f.open('settings set codexApiFallbackChain ' + invalid)).commit, undefined);
  }
  const order = 'local_api,official,external_api';
  const first = await f.open('settings set codexApiFallbackChain ' + order);
  assert.match(first.text, /本地 API → 官方 Codex → 外部 API/u);
  assert.match(first.text, /仅保存顺序[\s\S]*群聊[\s\S]*外发/u);
  assert.equal(f.text(), before);
  assert.equal((await first.commit!(f.ctx)).title, '全局设置已保存');
  assert.equal(loadConfig(f.configPath).codexRoutingMode, 'manual');
  const auto = await f.open('settings set codexRoutingMode auto_failover');
  assert.match(auto.text, /私聊.*上下文.*外发/u);
  assert.equal((await auto.commit!(f.ctx)).title, '全局设置已保存');
  assert.deepEqual(loadConfig(f.configPath).codexApiFallbackChain, order.split(','));
  assert.equal(loadConfig(f.configPath).codexRoutingMode, 'auto_failover');
  await (await f.open('settings set codexRoutingMode manual')).commit!(f.ctx);
  assert.equal(loadConfig(f.configPath).codexRoutingMode, 'manual');
  assert.equal(f.requested.length, 0);
});

test('only a configured Jev can be selected; settings explain use of message context and memory and reject stale approvals', async t => {
  const f = fixture(t, ['CTI_DECISION_BASE_URL=https://judge.invalid/api?test=hidden', 'CTI_DECISION_API_KEY=fixture-key',
    'CTI_DECISION_MODEL=fixture-model']);
  for (const cmd of ['decisionProvider jev', 'decisionMode shadow', 'decisionResponseMode explicit',
    'lightChatRouterProvider jev', 'lightChatRouterMode assist']) {
    const page = await f.open('settings set ' + cmd);
    assert.match(page.text, /Jev.*外发.*上下文/u);
    assert.doesNotMatch(JSON.stringify(page), /fixture-key|judge\.invalid|test=hidden/u);
    assert.equal((await page.commit!(f.ctx)).title, '全局设置已保存');
  }
  const memory = await f.open('settings set memoryOptimizerModelSource external_api');
  assert.match(memory.text, /外部 API.*不外发记忆/u);
  fs.appendFileSync(f.configPath, 'CTI_DECISION_MODE=off\n');
  assert.equal((await memory.commit!(f.ctx)).title, '未应用更改');
  assert.equal(loadConfig(f.configPath).memoryOptimizerModelSource, 'codex_primary');
  assert.equal(f.requested.length, 0);
});

test('missing credentials, non-loopback local endpoints and local-only policy block service changes, while off stays available', async t => {
  const f = fixture(t, ['CTI_LOCAL_AI_BASE_URL=https://remote.invalid/api', 'CTI_CODEX_API_KEY=']);
  for (const cmd of ['decisionProvider jev', 'lightChatRouterProvider jev', 'memoryOptimizerModelSource external_api',
    'memoryOptimizerModelSource local_ai', 'codexApiFallbackChain official,local_api', 'codexApiFallbackChain official,external_api']) {
    assert.equal((await f.open('settings set ' + cmd)).commit, undefined, cmd);
  }
  fs.appendFileSync(f.configPath, ['CTI_LOCAL_LLM_ROUTER_MODE=local_only', 'CTI_CODEX_API_KEY=fixture',
    'CTI_DECISION_BASE_URL=https://judge.invalid/api', 'CTI_DECISION_API_KEY=fixture', 'CTI_DECISION_MODEL=fixture', ''].join('\n'));
  for (const cmd of ['decisionProvider jev', 'memoryOptimizerModelSource external_api', 'codexApiFallbackChain official,external_api']) {
    assert.equal((await f.open('settings set ' + cmd)).commit, undefined);
  }
  assert.ok((await f.open('settings set decisionProvider off')).commit);
  assert.equal(f.requested.length, 0);
});
