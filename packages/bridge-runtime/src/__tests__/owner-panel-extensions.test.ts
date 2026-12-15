import assert from 'node:assert/strict';
import child from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { PanelContext } from '../owner-panel/types.js';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cti-ext-page-')));
const root = path.join(base, 'state'), home = path.join(base, 'codex'), suite = path.join(base, 'suite');
const runtime = path.join(root, 'runtime'), bridge = path.join(runtime, 'codex-home');
const stateFile = path.join(root, 'extensions', 'bridge-selection.json');
const env = {
  CTI_HOME: root, CODEX_HOME: home, CTI_CODEX_GLOBAL_HOME: home, CODEX_IM_SUITE_ROOT: suite,
  CTI_CODEX_HOME: bridge, CTI_CODEX_OFFICIAL_HOME: path.join(runtime, 'codex-home-official'),
  CTI_CODEX_EXTERNAL_HOME: path.join(runtime, 'codex-home-external'), CTI_CODEX_LOCAL_PRIMARY_HOME: path.join(runtime, 'codex-home-local-primary'),
  CTI_CODEX_BLOCKED_SKILLS: 'blocked', CTI_CODEX_RESET_STATE: 'false',
};
const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
Object.assign(process.env, env);
const write = (file: string, value: string | object) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
};
write(path.join(suite, 'suite.manifest.json'), {});
const { extensionsPage } = await import('../owner-panel/extensions.js');
const { ensureBridgeCodexHome } = await import('../codex-provider.js');
const { McpBridge } = await import('../mcp-bridge.js');
const noCall = () => assert.fail('unexpected command, network or credential access');
const context = (): PanelContext => ({
  root, valid: () => true, signal: new AbortController().signal, control: noCall,
  config: { runtime: 'codex', defaultWorkDir: suite, defaultMode: 'code', enabledChannels: ['feishu'], codexModelSource: 'official' },
  request: { root: suite, bindingId: 'binding', sessionId: 'session',
    actor: { channel: 'feishu', userId: 'ou_fixture', chatId: 'oc_fixture', messageId: 'om_request' } },
  store: {} as PanelContext['store'], registry: {} as PanelContext['registry'], lifecycle: {} as PanelContext['lifecycle'],
});
const apply = async (ctx: PanelContext, command: string) => {
  const page = await extensionsPage(ctx, command);
  assert.ok(page.commit, JSON.stringify(page));
  const result = await page.commit(ctx);
  assert.match(result.title, /已保存/u, JSON.stringify(result));
  return result;
};
const selection = () => fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '';
const skill = (id: string) => path.join(home, 'skills', id, 'SKILL.md');
const mcp = (file: string) => path.join(suite, 'config', 'mcp.d', file + '.json');
const plugin = (id: string) => path.join(home, 'plugins', 'cache', 'openai-curated', id, '1.0.0', '.codex-plugin', 'plugin.json');
const manifest = (id: string) => ({ id, type: 'http', enabled: true, cwd: suite, launcher: '$' + '{SUITE_ROOT}/scripts/launch-sample.ps1',
  stopLauncher: '$' + '{SUITE_ROOT}/scripts/stop-sample.ps1', healthCheck: { kind: 'http', url: 'http://127.0.0.1:1/' },
  description: 'private access_token=confidential' });

beforeEach(t => {
  assert.ok('mock' in t);
  write(path.join(suite, 'suite.manifest.json'), {});
  const spawn = t.mock.method(child, 'spawn', noCall);
  const fetch = t.mock.method(globalThis, 'fetch', noCall);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore(); syncBuiltinESMExports();
    assert.equal(spawn.mock.callCount() + fetch.mock.callCount(), 0);
    for (const folder of [root, home, suite]) {
      if (!fs.existsSync(folder)) continue;
      assert.equal(path.dirname(fs.realpathSync.native(folder)), base);
      assert.equal(path.dirname(base), fs.realpathSync.native(os.tmpdir()));
      assert.match(path.basename(base), /^cti-ext-page-[a-zA-Z0-9]{6}$/u);
      fs.rmSync(folder, { recursive: true, maxRetries: 2 });
    }
  });
});
after(() => {
  for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  assert.equal(path.dirname(fs.realpathSync.native(base)), fs.realpathSync.native(os.tmpdir()));
  assert.match(path.basename(base), /^cti-ext-page-[a-zA-Z0-9]{6}$/u);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 2 });
});

test('Skill pages are local, bounded, do not refresh the registry or dispatch commands', async () => {
  const ctx = context();
  for (let n = 1; n <= 15; n++) write(skill('fixture-' + n), 'private content');
  const before = selection();
  const first = await extensionsPage(ctx, 'skills');
  assert.match(first.title, /15 项.*1\/3/u);
  const second = await extensionsPage(ctx, first.actions!.find(a => a.label === '下一页')!.command);
  assert.equal(second.actions!.length, 8);
  assert.match(second.title, /2\/3/u);
  assert.doesNotMatch(JSON.stringify(second), /private content|cti-ext-page-/u);
  assert.equal((await extensionsPage(ctx, 'skills disable ../fixture-1')).commit, undefined);
  assert.equal((await extensionsPage(ctx, 'skills disable FIXTURE-1')).commit, undefined);
  assert.equal(selection(), before);
  assert.equal(fs.existsSync(path.join(root, 'data', 'skill-registry.json')), false);
});

test('Skill changes are Bridge-only; installed, disabled and shipped directories are preserved', async () => {
  const ctx = context();
  const id = 'active-skill', target = path.join(bridge, 'skills', id);
  write(skill(id), 'user original');
  ensureBridgeCodexHome('primary');
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'user original');
  await apply(ctx, 'skills disable ' + id);
  assert.ok(fs.existsSync(target), 'the confirmation does not mutate an already-open SDK home');
  ensureBridgeCodexHome('primary');
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(skill(id), 'utf8'), 'user original');
  await apply(ctx, 'skills enable ' + id);
  ensureBridgeCodexHome('primary');
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'user original');
  write(path.join(suite, 'config', 'skills.d', 'bundled.json'), { id: 'bundled', type: 'skill', installState: 'bundled',
    source: '$' + '{SUITE_ROOT}/extensions/skills/bundled' });
  write(path.join(suite, 'extensions', 'skills', 'bundled', 'SKILL.md'), 'from bundle');
  await apply(ctx, 'skills enable bundled');
  ensureBridgeCodexHome('primary');
  assert.equal(fs.readFileSync(path.join(bridge, 'skills', 'bundled', 'SKILL.md'), 'utf8'), 'from bundle');
  assert.equal(fs.existsSync(skill('bundled')), false);
  const old = path.join(root, 'extensions', 'disabled', 'skills', 'asleep', 'SKILL.md');
  write(old, 'old version');
  await apply(ctx, 'skills enable asleep');
  ensureBridgeCodexHome('primary');
  assert.equal(fs.readFileSync(old, 'utf8'), 'old version');
  assert.equal(fs.readFileSync(path.join(bridge, 'skills', 'asleep', 'SKILL.md'), 'utf8'), 'old version');
});

test('Stale, revoked, replayed or overlapping skill changes never delete an existing directory', async () => {
  const ctx = context();
  const id = 'safe-skill', cmd = 'skills disable ' + id;
  write(skill(id), 'a');
  const before = selection();
  const prepared = await extensionsPage(ctx, cmd);
  write(skill(id), 'b');
  assert.match((await prepared.commit!(ctx)).title, /失效/u);
  write(skill(id), 'a');
  assert.match((await prepared.commit!(ctx)).title, /失效/u);
  const denied = await extensionsPage(ctx, cmd);
  assert.match((await denied.commit!({ ...ctx, valid: () => false })).title, /失效/u);
  const other = await extensionsPage(ctx, cmd);
  assert.match((await other.commit!({ ...ctx, request: { ...ctx.request, sessionId: 'other' } })).title, /失效/u);
  const occupied = path.join(bridge, 'skills', id, 'kept.txt');
  write(occupied, 'retained');
  assert.equal((await extensionsPage(ctx, cmd)).commit, undefined);
  const old = path.join(root, 'extensions', 'disabled', 'skills', id, 'SKILL.md');
  write(old, 'backup');
  assert.equal((await extensionsPage(ctx, cmd)).commit, undefined);
  assert.equal(fs.readFileSync(old, 'utf8'), 'backup');
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'retained');
  assert.equal(selection(), before);
  for (const protectedId of ['blocked', 'github-memory-protocol', 'claude-to-im', 'claude-to-im-core']) {
    write(skill(protectedId), 'protected');
    assert.equal((await extensionsPage(ctx, 'skills disable ' + protectedId)).commit, undefined);
  }
});

test('MCP runtime refresh, stale confirmation, aliases, ambiguous case and credentials fail closed', async () => {
  const ctx = context();
  write(mcp('sample'), manifest('sample'));
  const bridge = new McpBridge(ctx.config);
  const enabled = () => bridge.listManifests().find(row => row.id === 'sample')!.enabled;
  const original = fs.readFileSync(mcp('sample'), 'utf8');
  const stale = await extensionsPage(ctx, 'mcp disable sample');
  await apply(ctx, 'mcp disable sample');
  assert.equal(enabled(), false);
  assert.match((await stale.commit!(ctx)).title, /失效/u);
  await apply(ctx, 'mcp enable sample');
  assert.equal(enabled(), true);
  assert.equal(fs.readFileSync(mcp('sample'), 'utf8'), original);
  write(mcp('case'), manifest('Sample'));
  assert.equal((await extensionsPage(ctx, 'mcp disable sample')).commit, undefined);
  fs.unlinkSync(mcp('case'));
  write(mcp('special'), { ...manifest('protectedService'), requiredEnvironment: ['MCP_PASSWORD'] });
  assert.equal((await extensionsPage(ctx, 'mcp disable protectedService')).commit, undefined);
  assert.equal((await extensionsPage(ctx, 'mcp start protectedService')).commit, undefined);
  write(path.join(root, 'extensions', 'manifests', 'mcp.d', 'overlay.json'), manifest('sample'));
  const overridden = await extensionsPage(ctx, 'mcp start sample');
  assert.equal(overridden.commit, undefined);
  assert.doesNotMatch(JSON.stringify(overridden), /confidential|MCP_PASSWORD|127\.0\.0\.1|cti-ext-page-/u);
  assert.equal(enabled(), false, 'a prior grant must not silently follow a replacement manifest');
});

test('MCP service control binds the reviewed scripts, uses only local health and never asserts tool execution', async t => {
  const ctx = context();
  const launch = path.join(suite, 'scripts', 'launch-sample.ps1');
  write(launch, 'fixture-no-execution');
  write(path.join(suite, 'scripts', 'stop-sample.ps1'), 'fixture-no-execution');
  write(mcp('local'), manifest('local'));
  write(mcp('special'), { ...manifest('protectedService'), requiredEnvironment: ['MCP_PASSWORD'] });
  write(mcp('remote'), { ...manifest('remote'), healthCheck: { kind: 'http', url: 'https://example.invalid/' } });
  write(mcp('resource'), { ...manifest('resource'), healthCheck: { kind: 'mcp-http-resource', url: 'http://127.0.0.1/' } });
  const trace: string[] = [];
  t.mock.method(McpBridge.prototype, 'checkHealth', async () => { trace.push('check'); return { ok: true, message: 'secret-health' }; });
  t.mock.method(McpBridge.prototype, 'startService', async () => { trace.push('start'); return { ok: true, message: 'secret-script' }; });
  t.mock.method(McpBridge.prototype, 'stopService', async () => { trace.push('stop'); return { ok: false, message: 'secret-script' }; });
  for (const id of ['remote', 'resource', 'protectedService']) {
    assert.equal((await extensionsPage(ctx, 'mcp start ' + id)).commit, undefined);
    await extensionsPage(ctx, 'mcp check ' + id);
  }
  const old = await extensionsPage(ctx, 'mcp start local');
  assert.deepEqual(trace, []);
  write(launch, 'updated');
  assert.match((await old.commit!(ctx)).title, /失效/u);
  assert.deepEqual(trace, []);
  const start = await extensionsPage(ctx, 'mcp start local');
  const receipt = await start.commit!(ctx);
  assert.match(receipt.text, /HTTP.*尚未验证/u);
  assert.doesNotMatch(JSON.stringify(receipt), /secret-|127\.0\.0\.1/u);
  assert.deepEqual(trace, ['start', 'check']);
  const stop = await extensionsPage(ctx, 'mcp stop local');
  assert.match((await stop.commit!(ctx)).text, /结果未确认/u);
  assert.deepEqual(trace, ['start', 'check', 'stop']);
  write(launch, 'npm install');
  write(path.join(suite, 'scripts', 'stop-sample.ps1'), 'Stop-Process -Id $pidValue -Force');
  assert.equal((await extensionsPage(ctx, 'mcp start local')).commit, undefined);
  assert.equal((await extensionsPage(ctx, 'mcp stop local')).commit, undefined);
  assert.match((await extensionsPage(ctx, 'mcp check local')).text, /HTTP.*尚未验证/u);
  assert.deepEqual(trace, ['start', 'check', 'stop', 'check']);
});

test('Plugin projection affects only a locally enabled, installed matching plugin in the Bridge home', async () => {
  const ctx = context();
  const contents = '[plugins."design@openai-curated"]\nenabled = true\n\n[plugins."other@openai-curated"]\nenabled = false\n';
  write(path.join(home, 'config.toml'), contents);
  write(plugin('design'), { name: 'design' });
  write(plugin('other'), { name: 'other' });
  write(path.join(suite, 'config', 'plugins.d', 'record.json'), { type: 'plugin', id: 'record' });
  assert.equal((await extensionsPage(ctx, 'plugins enable record')).commit, undefined);
  assert.equal((await extensionsPage(ctx, 'plugins enable other')).commit, undefined);
  assert.match((await extensionsPage({ ...ctx, config: { ...ctx.config, runtime: 'claude' } }, 'plugins')).text, /不适用/u);
  assert.match((await extensionsPage({ ...ctx, config: { ...ctx.config, codexModelSource: 'local_api' } }, 'plugins')).text, /不适用/u);
  await apply(ctx, 'plugins disable design');
  ensureBridgeCodexHome('primary');
  const result = () => fs.readFileSync(path.join(bridge, 'config.toml'), 'utf8');
  assert.doesNotMatch(result(), /enabled = true/u);
  assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), contents);
  await apply(ctx, 'plugins enable design');
  ensureBridgeCodexHome('primary');
  assert.match(result(), /design@openai-curated"\]\nenabled = true/u);
  assert.match(result(), /other@openai-curated"\]\nenabled = false/u);
  write(plugin('design'), { name: 'design', version: 'changed' });
  ensureBridgeCodexHome('primary');
  assert.doesNotMatch(result(), /enabled = true/u);
  assert.match((await extensionsPage(ctx, 'plugins show design')).text, /Bridge 已禁用/u);
  write(path.join(home, 'config.toml'), contents + '\n[plugins."design@second"]\nenabled = true\n');
  assert.equal((await extensionsPage(ctx, 'plugins disable design')).commit, undefined);
});

test('A damaged selection record, lock, cancellation and redirected manifests cannot be used to change state', async () => {
  const ctx = context();
  write(mcp('local'), manifest('local'));
  write(stateFile, { schema: 'cti-bridge-extensions/v1', items: [] });
  const old = selection();
  const cmd = 'mcp disable local';
  const cancelled = await extensionsPage(ctx, cmd);
  assert.match((await cancelled.commit!({ ...ctx, signal: AbortSignal.abort() })).title, /失效/u);
  const busy = await extensionsPage(ctx, cmd);
  write(stateFile + '.lock', 'do not remove');
  assert.match((await busy.commit!(ctx)).title, /未确认/u);
  assert.equal(fs.readFileSync(stateFile + '.lock', 'utf8'), 'do not remove');
  assert.equal(selection(), old);
  fs.unlinkSync(stateFile + '.lock');
  fs.linkSync(mcp('local'), mcp('local') + '.alias');
  assert.equal((await extensionsPage(ctx, cmd)).commit, undefined);
  fs.unlinkSync(mcp('local') + '.alias');
  write(stateFile, '{"schema":"cti-bridge-extensions/v1","items":[],"items":[]}');
  assert.equal((await extensionsPage(ctx, cmd)).commit, undefined);
  assert.throws(() => new McpBridge(ctx.config).listManifests(), /duplicate_key/u);
  assert.match(selection(), /"items":\[\],"items":\[\]/u);
});
