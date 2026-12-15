import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createRestrictedSdkHome } from '../codex-restricted-home.js';
import { pinnedSdkCli } from '../codex-sdk-cli.js';
import { buildRestrictedCodexRuntimeProfile } from '../codex-provider.js';
import type { StreamChatParams } from 'claude-to-im/host';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-restricted-sdk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'runtime', 'codex-restricted');
  const global = path.join(dir, 'global');
  fs.mkdirSync(global);
  const file = path.join(global, 'config.toml');
  const catalog = path.join(global, 'models.json');
  fs.writeFileSync(catalog,'{}');
  const config = [
    'model = "selected-model"', 'model_provider = "selected"', "model_catalog_json = '" + catalog + "'",
    'notify = ["not-allowed"]', '[model_providers.other]', 'name = "other"', 'experimental_bearer_token = "not-allowed"',
    '[model_providers."selected"]', 'name = "service"', 'base_url = "http://127.0.0.1:1234/v1"', 'wire_api = "responses"',
    'http_headers = { X-Probe = "one,#two=three", "X-Other" = \'fixture\' } # inline',
    'requires_openai_auth = false', 'experimental_bearer_token = "fixture-private"',
    '[mcp_servers.forbidden]', 'command = "not-allowed"', '[features]', 'shell_tool = true',
  ].join('\n');
  fs.writeFileSync(file, config);
  return { dir, root, global, file, catalog, config };
}

test('each restricted SDK call owns a different clean Home, including after CLI creates internal skills', t => {
  const f = fixture(t);
  const old = path.join(f.root, 'official', 'skills', '.system');
  fs.mkdirSync(old, { recursive: true });
  const a = createRestrictedSdkHome(f.root, 'official', f.global);
  fs.mkdirSync(path.join(a.home, 'skills', '.system'), { recursive: true });
  fs.writeFileSync(path.join(a.home, 'config.toml'), 'temporary');
  const b = createRestrictedSdkHome(f.root, 'official', f.global);
  assert.notEqual(a.home, b.home);
  assert.deepEqual(fs.readdirSync(b.home), []);
  assert.match(a.providerConfig!, /model_provider = "selected"/u);
  assert.match(a.providerConfig!, /one,#two=three/u);
  assert.match(a.providerConfig!, /experimental_bearer_token = "fixture-private"/u);
  assert.ok(a.providerConfig!.includes(JSON.stringify(f.catalog)));
  assert.doesNotMatch(a.providerConfig!, /mcp_servers|forbidden|shell_tool|features|notify|not-allowed|selected-model/u);
  assert.doesNotMatch(JSON.stringify(a), /fixture-private|http_headers/u);
  a.cleanup(); a.cleanup();
  assert.equal(fs.existsSync(a.home), false);
  assert.equal(fs.existsSync(b.home), true);
  b.cleanup();
  assert.equal(fs.existsSync(old), true);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.config);
});

test('only a fresh isolated tutorial uses a fixed instruction file, without user text, credentials or workspace data', t => {
  const f = fixture(t);
  const advice: StreamChatParams = {
    sessionId: 'session', prompt: 'fixture-question', systemPrompt: 'fixture-policy', sourceChannelType: 'feishu',
    sourceMessageId: 'message-123', sourceChatId: 'chat-123', sourceUserId: 'user-123',
    replyPresentation: { replyStyleHint: 'fixture-style' }, workingDirectory: 'fixture-private-cwd',
    standaloneAdvice: true, interactionMode: 'response_only', forceFreshThread: true, permissionMode: 'plan',
    executionRequirement: { kind: 'none', reason: 'fixture', requiredToolFamilies: [] },
  };
  const create = () => createRestrictedSdkHome(f.root, 'official', f.global);
  const a = create();
  const client = buildRestrictedCodexRuntimeProfile('official', a.home, a, advice);
  const file = client.config.model_instructions_file;
  assert.equal(typeof file, 'string');
  assert.equal(path.dirname(String(file)), a.home);
  const instructions = fs.readFileSync(String(file), 'utf8');
  assert.match(instructions, /text-only cti-final.*Never use tools/u);
  assert.doesNotMatch(instructions, /fixture|message-123|user-123|chat-123/u);
  assert.match(fs.readFileSync(path.join(a.home, 'config.toml'), 'utf8'), /model_provider = "selected"/u);
  assert.equal(client.config.sandbox_mode, 'read-only');
  assert.equal(client.config.web_search, 'disabled');
  assert.equal(client.config.approval_policy, 'never');
  assert.deepEqual(client.config.skills, { bundled: { enabled: false } });
  const features = client.config.features as Record<string, boolean>;
  for (const key of ['shell_tool', 'plugins', 'goals', 'sleep_tool', 'view_image']) assert.equal(features[key], false);
  a.cleanup();
  assert.equal(fs.existsSync(String(file)), false);
  const other: Array<Partial<StreamChatParams> | undefined> = [
    undefined, { standaloneAdvice: undefined }, { interactionMode: 'classifier' }, { interactionMode: 'agent' },
    { forceFreshThread: false }, { sdkSessionId: 'old' }, { sourceMessageId: undefined }, { sourceChannelType: 'other' },
    { permissionMode: 'acceptEdits' }, { cloudDocumentEvidence: true }, { priorityTurnContext: 'reply' },
    { conversationHistory: [{ role: 'user', content: 'history' }] }, { additionalDirectories: ['extra'] },
    { artifactDirectory: 'outputs' }, { responseSchema: {} }, { noEvidenceRetryAttempted: true },
    { files: [{ id: '1', name: 'a', size: 1, type: 'text/plain', data: 'YQ==' }] },
    { executionRequirement: { ...advice.executionRequirement!, kind: 'tool_required' } },
  ];
  for (const patch of other) {
    const b = create();
    const original = buildRestrictedCodexRuntimeProfile('official', b.home, b, patch && { ...advice, ...patch });
    assert.equal(original.config.model_instructions_file, undefined);
    assert.equal(original.config.skills, undefined);
    assert.ok(!Object.hasOwn(original.config.features as object, 'sleep_tool'));
    assert.deepEqual(fs.readdirSync(b.home), ['config.toml']);
    b.cleanup();
  }
  const occupied = create();
  const collision = path.join(occupied.home, path.basename(String(file)));
  fs.writeFileSync(collision, 'pre-existing');
  assert.throws(() => buildRestrictedCodexRuntimeProfile('official', occupied.home, occupied, advice), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(collision, 'utf8'), 'pre-existing');
  occupied.cleanup();
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.config);
});

test('custom communication settings never fall through to a default on malformed or unsupported TOML', t => {
  const f = fixture(t);
  for (const invalid of [
    f.config.replace('wire_api = "responses"', 'wire_api = "chat"'),
    f.config.replace('base_url =', 'env_key = "different"\nbase_url ='),
    f.config.replace('model_provider = "selected"', 'model_provider = "missing"'),
    f.config.replace('model_provider = "selected"', 'model_provider = "a"\n"model_provider" = "selected"'),
    f.config.replace('127.0.0.1', 'user:password@127.0.0.1'),
    f.config.replace('"X-Other"', '"x-probe"'),
    f.config.replace('one,#two=three', 'invalid\\nrepeated'),
    f.config.replace('model = "selected-model"', 'profile = "another"'),
    f.config.replace('[features]', '[model_providers.selected]'),
    f.config.replace('wire_api = "responses"', 'wire_api = """responses"""'),
    f.config.replace(f.catalog, 'unverified-relative.json'),
  ]) {
    fs.writeFileSync(f.file, invalid);
    assert.throws(() => createRestrictedSdkHome(f.root, 'official', f.global), /^Error: restricted_codex_home_invalid$/);
  }
  assert.equal(fs.existsSync(f.root), false);
  for (const profile of ['external', 'local_primary', 'primary']) {
    const lease = createRestrictedSdkHome(f.root, profile, f.global);
    assert.equal(lease.providerConfig, undefined);
    lease.cleanup();
  }
  fs.writeFileSync(f.file, '[mcp_servers.private]\ncommand = "ignored"');
  const ordinary = createRestrictedSdkHome(f.root, 'official', f.global);
  assert.equal(ordinary.providerConfig, undefined);
  ordinary.cleanup();
});

test('redirected roots, hardlinked config and replaced Homes cannot redirect reads or cleanup', t => {
  const f = fixture(t);
  const link = path.join(f.dir, 'alias');
  const junction = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(f.global, link, junction);
  assert.throws(() => createRestrictedSdkHome(path.join(link, 'unsafe'), 'official', f.global));
  assert.throws(() => createRestrictedSdkHome(f.root, 'official', link));
  assert.equal(fs.existsSync(path.join(f.global, 'unsafe')), false);
  const other = path.join(f.dir, 'duplicate');
  fs.linkSync(f.file, other);
  assert.throws(() => createRestrictedSdkHome(f.root, 'official', f.global));
  fs.unlinkSync(other);
  const a = createRestrictedSdkHome(f.root, 'official', f.global);
  const moved = path.join(f.root,'moved');
  fs.renameSync(a.home, moved);
  fs.mkdirSync(a.home);
  assert.throws(() => a.cleanup(), /restricted_codex_home_cleanup_failed/);
  assert.equal(fs.existsSync(a.home), true);
  const b = createRestrictedSdkHome(f.root, 'official', f.global);
  fs.symlinkSync(f.global, path.join(b.home,'nested'), junction);
  assert.throws(() => b.cleanup(), /restricted_codex_home_cleanup_failed/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.config);
});

test('SDK compatibility selection never requires a separate install or replaces an upgraded SDK', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, t => {
  const f = fixture(t);
  t.mock.method(os, 'homedir', () => f.dir);
  const pkg = path.join(f.dir, 'pkg');
  const url = pathToFileURL(path.join(pkg, 'dist', 'daemon.mjs')).href;
  const manifest = path.join(pkg, 'node_modules', '@openai', 'codex-sdk', 'package.json');
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  const install = (version: string) => fs.writeFileSync(manifest, JSON.stringify({ name: '@openai/codex-sdk', version }));
  install('0.132.0');
  assert.equal(pinnedSdkCli(url), undefined);
  const override = path.join(pkg, 'desktop-cli', '0.177.4');
  fs.mkdirSync(override, { recursive: true });
  assert.throws(() => pinnedSdkCli(url), /codex_sdk_cli_unverified/);
  const file = path.join(override, 'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'unverified');
  assert.throws(() => pinnedSdkCli(url), /codex_sdk_cli_unverified/);
  install('0.177.4');
  assert.equal(pinnedSdkCli(url), undefined);
});

test('a pinned Windows SDK launch verifies the entire reviewed CLI bundle on first use and after helper replacement', {
  skip: process.platform !== 'win32' || process.arch !== 'x64' || !process.env.CTI_TEST_CLI_BUNDLE,
}, t => {
  const f = fixture(t);
  t.mock.method(os, 'homedir', () => f.dir);
  const url = pathToFileURL(path.join(f.dir, 'dist', 'daemon.mjs')).href;
  const vendor = 'desktop-cli/0.177.4/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc';
  const copy = (relative: string) => {
    const file = path.join(f.dir, vendor, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(process.env.CTI_TEST_CLI_BUNDLE!, vendor, relative), file);
    return file;
  };
  const exe = copy('bin/codex.exe');
  assert.throws(() => pinnedSdkCli(url), /codex_sdk_cli_unverified/);
  for (const helper of ['codex-package.json', 'codex-path/rg.exe', 'codex-resources/codex-command-runner.exe',
    'codex-resources/codex-windows-sandbox-setup.exe']) copy(helper);
  assert.throws(() => pinnedSdkCli(url), /codex_sdk_cli_unverified/);
  const host = copy('bin/codex-code-mode-host.exe');
  assert.equal(pinnedSdkCli(url), exe);
  assert.equal(pinnedSdkCli(url), exe);
  const fd = fs.openSync(host, 'r+');
  try { fs.writeSync(fd, Buffer.from([0, 0]), 0, 2, 0); } finally { fs.closeSync(fd); }
  assert.throws(() => pinnedSdkCli(url), /codex_sdk_cli_unverified/);
  copy('bin/codex-code-mode-host.exe');
  assert.equal(pinnedSdkCli(url), exe);
  fs.unlinkSync(path.join(f.dir, vendor, 'codex-resources/codex-command-runner.exe'));
  assert.throws(() => pinnedSdkCli(url), /codex_sdk_cli_unverified/);
});
