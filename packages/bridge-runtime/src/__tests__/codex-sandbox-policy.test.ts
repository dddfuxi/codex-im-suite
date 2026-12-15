import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CodexProvider, getSandboxMode, getCodexNetworkAccessEnabled, buildRestrictedCodexRuntimeProfile } from '../codex-provider.js';
import { PendingPermissions } from '../permission-gateway.js';
import { loadConfig, saveConfig } from '../config.js';

function savedEnv(keys: string[]): () => void {
  const before = new Map(keys.map((key) => [key, process.env[key]]));
  return () => { for (const [key, value] of before) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}

test('ordinary SDK turns retain sandbox and network boundaries in acceptEdits mode', async () => {
  const restore = savedEnv(['CTI_CODEX_SANDBOX_MODE', 'CTI_CODEX_NETWORK_ACCESS_ENABLED']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-sandbox-sdk-'));
  delete process.env.CTI_CODEX_SANDBOX_MODE;
  delete process.env.CTI_CODEX_NETWORK_ACCESS_ENABLED;
  let received: Record<string, unknown> | undefined;
  const provider = new CodexProvider(new PendingPermissions());
  const internals = provider as unknown as { sdk: unknown; codex: unknown };
  internals.sdk = {};
  internals.codex = { startThread(options: Record<string, unknown>) {
    received = options;
    return { runStreamed: () => ({ events: (async function* () {
      yield { type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } };
    })() }) };
  } };
  try {
    const reader = provider.streamChat({ prompt: 'work', sessionId: 'sandbox-turn', workingDirectory: root, permissionMode: 'acceptEdits' }).getReader();
    while (!(await reader.read()).done) { /* exercise production thread construction */ }
    assert.equal(received?.sandboxMode, 'workspace-write');
    assert.equal(received?.networkAccessEnabled, false);
    assert.equal(received?.approvalPolicy, 'never');
    process.env.CTI_CODEX_SANDBOX_MODE = 'invalid';
    assert.throws(() => getSandboxMode(), /invalid_codex_sandbox_mode/);
    process.env.CTI_CODEX_SANDBOX_MODE = 'read-only';
    process.env.CTI_CODEX_NETWORK_ACCESS_ENABLED = 'true';
    assert.equal(getSandboxMode(), 'read-only');
    assert.equal(getCodexNetworkAccessEnabled(), true);
  } finally { restore(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('sandbox configuration survives the real config load and save path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-sandbox-config-'));
  const target = path.join(root, 'config.env');
  try {
    fs.writeFileSync(target, `CTI_DEFAULT_WORKDIR=${root}\n`, 'utf8');
    const config = loadConfig(target);
    assert.equal(config.codexSandboxMode, 'workspace-write');
    assert.equal(config.codexNetworkAccessEnabled, false);
    saveConfig({ ...config, codexSandboxMode: 'read-only', codexNetworkAccessEnabled: true }, target);
    assert.equal(loadConfig(target).codexSandboxMode, 'read-only');
    assert.equal(loadConfig(target).codexNetworkAccessEnabled, true);
    fs.writeFileSync(target, 'CTI_CODEX_SANDBOX_MODE=invalid\n', 'utf8');
    assert.throws(() => loadConfig(target), /invalid_codex_sandbox_mode/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('restricted runtime has its own Home without global integrations or unrelated credentials', () => {
  const restore = savedEnv(['CTI_CODEX_GLOBAL_HOME', 'CTI_CODEX_MODEL_SOURCE', 'CTI_CODEX_BASE_URL', 'CTI_CODEX_API_KEY', 'CTI_FEISHU_APP_SECRET']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-restricted-home-'));
  const global = path.join(root, 'global');
  const restricted = path.join(root, 'restricted');
  fs.mkdirSync(global);
  fs.writeFileSync(path.join(global, 'config.toml'), '[mcp_servers.untrusted]\ncommand="untrusted"\n', 'utf8');
  fs.writeFileSync(path.join(global, 'auth.json'), '{"testAuth":true}', 'utf8');
  process.env.CTI_CODEX_GLOBAL_HOME = global;
  process.env.CTI_CODEX_MODEL_SOURCE = 'external_api';
  process.env.CTI_CODEX_BASE_URL = 'https://example.invalid/v1';
  process.env.CTI_CODEX_API_KEY = 'selected-key';
  process.env.CTI_FEISHU_APP_SECRET = 'must-not-inherit';
  try {
    const profile = buildRestrictedCodexRuntimeProfile('external', restricted);
    assert.equal(profile.env.CODEX_HOME, restricted);
    assert.equal(profile.env.CTI_FEISHU_APP_SECRET, undefined);
    assert.equal(profile.apiKey, 'selected-key');
    assert.equal(profile.config.project_doc_max_bytes, 0);
    assert.deepEqual(fs.readdirSync(restricted), ['config.toml']);
    assert.doesNotMatch(fs.readFileSync(path.join(restricted, 'config.toml'), 'utf8'), /untrusted|mcp_servers/);
    fs.writeFileSync(path.join(restricted, 'auth.json'), '{"staleOfficialAuth":true}', 'utf8');
    buildRestrictedCodexRuntimeProfile('external', restricted);
    assert.equal(fs.existsSync(path.join(restricted, 'auth.json')), false);
    fs.mkdirSync(path.join(restricted, 'skills'));
    assert.throws(() => buildRestrictedCodexRuntimeProfile('external', restricted), /restricted_codex_home_invalid/);
    fs.rmdirSync(path.join(restricted, 'skills'));
    fs.mkdirSync(path.join(root, 'escape'));
    fs.symlinkSync(path.join(root, 'escape'), path.join(root, 'linked'), 'junction');
    assert.throws(() => buildRestrictedCodexRuntimeProfile('external', path.join(root, 'linked', 'nested')), /restricted_codex_home_invalid/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'escape')), []);
  } finally { restore(); fs.rmSync(root, { recursive: true, force: true }); }
});
