import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StreamChatParams } from 'claude-to-im/host';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-managed-bot-'));
const id = 'a'.repeat(32);
const parent = path.join(temp, 'main');
const home = path.join(parent, 'bot-instances', id);
const work = path.join(temp, 'work');
const cli = path.join(home, 'runtime', 'lark-cli');
const configFile = path.join(home, 'config.env');
fs.mkdirSync(cli, { recursive: true });
fs.mkdirSync(work);
process.env.CTI_HOME = home;
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
const { loadConfig, hydrateProcessEnvironmentFromConfigFile, saveConfig } = await import('../config.js');
const { feishuAuthEnvironment } = await import('../feishu-cli-user-auth.js');
const { __internals } = await import('../mavis-cli-client.js');
const { resolveRequestedExecutorId } = await import('../executor-registry.js');
const initial = {
  CTI_MANAGED_BOT: 'true', CTI_BOT_ID: id, CTI_BOT_NAME: '项目助手', CTI_ENABLED_CHANNELS: 'feishu',
  CTI_RUNTIME: 'codex', CTI_DEFAULT_EXECUTOR_ID: 'mavis-agent', CTI_MAVIS_ENABLED: 'true',
  CTI_MAVIS_CLI_PATH: 'mavis', CTI_DEFAULT_WORKDIR: work, CTI_MEMORY_REPO_DIR: path.join(home, 'memory-repo'),
  LARKSUITE_CLI_CONFIG_DIR: cli, CTI_FEISHU_APP_ID: 'cli_fixture', CTI_FEISHU_APP_SECRET: 'fixture',
  CTI_FEISHU_OWNER_USERS: 'owner', CTI_FEISHU_ALLOWED_USERS: 'owner',
};
function write(extra: Record<string, string> = {}) {
  fs.writeFileSync(configFile, Object.entries({ ...initial, ...extra }).map(([key, value]) => key + '=' + value).join('\n'));
}

test('child identity, CLI, uploads and memory are fixed before projecting inherited settings', () => {
  process.env.CTI_CODEX_OFFICIAL_HOME = parent;
  process.env.CTI_FEISHU_APP_SECRET = 'sibling';
  const invalid: Record<string, string>[] = [
    { CTI_BOT_ID: 'b'.repeat(32) }, { CTI_MANAGED_BOT: 'false' }, { CTI_MEMORY_REPO_DIR: parent },
    { CTI_UPLOAD_CACHE_DIR: parent }, { CTI_PROJECT_REGISTRY_PATH: path.join(parent, 'registry.json') },
    { CTI_CODEX_HOME: parent }, { CTI_DEFAULT_WORKDIR: temp }, { CTI_RUNTIME: 'claude' },
    { LARKSUITE_CLI_CONFIG_DIR: parent }, { cti_memory_repo_dir: parent },
  ];
  for (const mutation of invalid) {
    write(mutation);
    assert.throws(() => hydrateProcessEnvironmentFromConfigFile(configFile, new Set(), true), /managed_bot_/);
    assert.equal(process.env.CTI_FEISHU_APP_SECRET, 'sibling');
  }
  write({ CTI_FEISHU_APP_SECRET: '' });
  assert.equal(loadConfig().managedBotId, id);
  assert.throws(() => hydrateProcessEnvironmentFromConfigFile(configFile, new Set(), true), /not_configured/);
  write();
  hydrateProcessEnvironmentFromConfigFile(configFile, new Set(), true);
  assert.equal(process.env.CTI_CODEX_OFFICIAL_HOME, undefined);
  assert.equal(process.env.CTI_FEISHU_APP_SECRET, 'fixture');
  const config = loadConfig();
  assert.ok(config.projectDeniedRoots?.includes(parent));
  assert.equal(config.memoryRepoDir, path.join(home, 'memory-repo'));
  assert.equal(config.uploadCacheDir, path.join(home, 'runtime', 'uploads'));
  assert.equal(feishuAuthEnvironment().LARKSUITE_CLI_CONFIG_DIR, cli);
  const mavis = __internals.mavisProcessEnvironment({ ELECTRON_RUN_AS_NODE: '1', CTI_FEISHU_APP_SECRET: 'injected' });
  assert.equal(mavis.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(mavis.CTI_FEISHU_APP_SECRET, undefined);
  assert.equal(mavis.CTI_HOME, undefined);
  assert.equal(mavis.LARKSUITE_CLI_CONFIG_DIR, undefined);
  process.env.LARKSUITE_CLI_CONFIG_DIR = parent;
  assert.throws(() => feishuAuthEnvironment(), /managed_bot_cli_invalid/);
  process.env.LARKSUITE_CLI_CONFIG_DIR = cli;
  saveConfig(config);
  assert.equal(loadConfig().managedBotId, id);
  assert.match(fs.readFileSync(configFile, 'utf8'), /CTI_BOT_NAME=项目助手/);
  write({ CTI_RUNTIME: 'claude', CTI_DEFAULT_EXECUTOR_ID: 'claude-cli' });
  assert.equal(loadConfig().runtime, 'claude');
});

test('rejects redirected state and unexpected Windows command shims', () => {
  write();
  const link = path.join(home, 'memory-repo');
  fs.symlinkSync(work, link, 'junction');
  try { assert.throws(() => loadConfig(), /managed_bot_path_redirected/); }
  finally { fs.unlinkSync(link); }
  assert.throws(() => __internals.buildMavisSpawnSpec(path.join(temp, 'missing.cmd'), ['untrusted'], 'win32'), /shim_unsupported/);
});

test('DeepSeek is pinned, keeps only its sealed per-bot setting and does not project it to subprocesses', async () => {
  const { configToSettings } = await import('../config.js');
  const { selectExecutor } = await import('../executor-registry.js');
  const encrypted = Buffer.from('synthetic-encrypted-fixture').toString('base64');
  const settings = { CTI_DEFAULT_EXECUTOR_ID: 'deepseek', CTI_DEEPSEEK_API_KEY_DPAPI: encrypted };
  write(settings);
  process.env.CTI_DEEPSEEK_API_KEY_DPAPI = 'stale-ciphertext';
  process.env.DEEPSEEK_API_KEY = 'must-not-be-inherited';
  hydrateProcessEnvironmentFromConfigFile(configFile, new Set(), true);
  assert.equal(process.env.CTI_DEEPSEEK_API_KEY_DPAPI, undefined);
  assert.equal(process.env.DEEPSEEK_API_KEY, undefined);
  const config = loadConfig();
  assert.equal(config.deepseekModel, 'deepseek-flash');
  assert.equal(config.deepseekApiKeyDpapi, encrypted);
  const params = { prompt: '@codex', sessionId: 'same-session' };
  const selection = selectExecutor(config, { ...params, params, preferredExecutorId: 'codex', requestedExecutorId: 'mavis-agent' }, 'claude-cli');
  assert.equal(selection.executor.id, 'deepseek');
  assert.deepEqual(selection.fallbackExecutorIds, []);
  assert.ok(!JSON.stringify([selection, ...configToSettings(config)]).includes(encrypted));
  saveConfig({ ...config, deepseekApiKeyDpapi: 'different-bot' });
  assert.equal(loadConfig().deepseekApiKeyDpapi, encrypted);
  write({ ...settings, CTI_DEEPSEEK_MODEL: 'deepseek-v4-pro' });
  assert.equal(loadConfig().deepseekModel, 'deepseek-v4-pro');
  const rejected: Record<string, string>[] = [{ CTI_DEEPSEEK_MODEL: 'arbitrary' }, { CTI_RUNTIME: 'claude' },
    { CTI_DEEPSEEK_API_KEY: 'plaintext' }, { CTI_DEEPSEEK_API_KEY_DPAPI: 'not-a-sealed-record' }];
  for (const bad of rejected) {
    write({ ...settings, ...bad });
    assert.throws(() => hydrateProcessEnvironmentFromConfigFile(configFile, new Set(), true));
  }
  write();
});

test('fixed backend rejects conflicting hints and missing MiniMax without starting the primary provider', async () => {
  write();
  const config = loadConfig();
  assert.equal(resolveRequestedExecutorId(config, '请看看 codex 目录', 'codex'), 'mavis-agent');
  const { HubLlmProvider } = await import('../main.js');
  const { ExecutorProviderRegistry } = await import('../executor-provider-registry.js');
  const registry = new ExecutorProviderRegistry();
  let primaryCalls = 0;
  const primary = { streamChat() { primaryCalls++; throw new Error('should not be called'); } };
  const hub = new HubLlmProvider(config, { listChannelBindings: () => [] } as never, {} as never, {} as never,
    primary, null, 'codex', primary, registry);
  const result = async (overrides: Partial<StreamChatParams>) => {
    const stream = hub.streamChat({ sessionId: 'fixture', prompt: '开发', ...overrides });
    let text = '';
    for await (const event of stream) text += event;
    return text;
  };
  assert.match(await result({ prompt: '@codex 开发' }), /绑定不符/);
  assert.match(await result({}), /无法使用 MiniMax Code/);
  assert.match(await result({ interactionMode: 'response_only' }), /无工具/);
  registry.register('mavis-agent', { preDispatch: async () => { throw new Error('offline'); } } as never);
  assert.match(await result({}), /请求未转发/);
  assert.equal(primaryCalls, 0);
});

test('MiniMax checks Owner, workspace and reachability before submitting and never resumes a different scope', async () => {
  write();
  const config = loadConfig();
  const { MavisExecutorProvider } = await import('../mavis-executor-provider.js');
  const { resolveTurnWorkspacePlan } = await import('claude-to-im/workspace');
  let online = false, submitted = 0, created = 0;
  const client = {
    status: async () => ({ status: online ? 'running' : 'stopped' }),
    createSession: async () => ({ session: { sessionId: 'mvs_scoped_' + (++created), agentName: 'mavis' } }),
    info: async () => { throw new Error('unexpected resume'); },
  };
  const provider = new MavisExecutorProvider({ config, client: client as never, agentName: 'mavis',
    validateManagedOwner: params => params.sourceUserId === 'owner',
    pollIntervalMs: 20, hardTimeoutMs: 1000, quietTimeoutMs: 1000, maxDiffBytes: 1000 });
  const plan = (requiresWrite: boolean) => resolveTurnWorkspacePlan({
    prompt: 'task', currentWorkingDirectory: work, registeredRoots: [work], requiresWrite,
  });
  const act = (extra: Partial<StreamChatParams>) => provider.preDispatch({
    prompt: 'task', sessionId: 'scope', sourceChannelType: 'feishu', sourceUserId: 'owner',
    sourceChatId: 'private-a', workspacePlan: plan(true), ...extra,
  }, () => { submitted++; });
  await assert.rejects(act({ sourceUserId: 'viewer' }), /workspace_denied/);
  await assert.rejects(act({ workspacePlan: plan(false) }), /workspace_denied/);
  await assert.rejects(act({}), /unavailable/);
  assert.equal(submitted, 0);
  online = true;
  const a = await act({});
  const b = await act({ sourceChatId: 'private-b' });
  assert.equal(submitted, 2);
  assert.notEqual(a.managedScope, b.managedScope);
  assert.notEqual(a.mvsSessionId, b.mvsSessionId);
});
