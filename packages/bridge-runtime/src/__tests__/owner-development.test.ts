import assert from 'node:assert/strict';
import child from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BridgeStore, LLMProvider, OwnerProjectAccess, OwnerProjectRequest, StreamChatParams } from 'claude-to-im/host';
import { loadConfig } from '../config.js';
import { createOwnerDevelopmentHost } from '../projects/owner-development.js';
import { sseEvent } from '../sse-utils.js';

function writable(access: OwnerProjectAccess) {
  assert.equal(access.status, 'writable');
  assert.equal(access.projectId, 'fixture');
  assert.match(access.fingerprint, /^[0-9a-f]{64}$/u);
  return access.fingerprint;
}

function fixture(t: TestContext) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cti-owner-dev-')));
  const root = path.join(folder, 'state'), project = path.join(folder, 'project');
  const previous = process.env.CTI_CODEX_SANDBOX_MODE;
  delete process.env.CTI_CODEX_SANDBOX_MODE;
  // Even a regression in revalidation must never launch Git against the test fixture.
  const spawn = t.mock.method(child, 'spawn', () => { throw new Error('unexpected child process'); });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.CTI_CODEX_SANDBOX_MODE;
    else process.env.CTI_CODEX_SANDBOX_MODE = previous;
    assert.equal(path.dirname(folder), fs.realpathSync.native(os.tmpdir()));
    assert.match(path.basename(folder), /^cti-owner-dev-[A-Za-z0-9]{6}$/u);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 2 });
    assert.equal(spawn.mock.callCount(), 0);
  });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(project);
  const configPath = path.join(root, 'config.env');
  const registry = path.join(root, 'project-registry.json');
  const permissions = path.join(root, 'data', 'permissions.json');
  fs.writeFileSync(configPath, [
    'CTI_RUNTIME=codex', 'CTI_FEISHU_OWNER_USERS=ou_owner', 'CTI_CODEX_SANDBOX_MODE=workspace-write',
    'CTI_DEFAULT_WORKDIR=' + project, 'CTI_ALLOWED_WORKSPACE_ROOTS=' + project, 'CTI_PROJECT_REGISTRY_PATH=' + registry,
    'CTI_MEMORY_REPO_DIR=' + path.join(root, 'memory'), 'CTI_UPLOAD_CACHE_DIR=' + path.join(root, 'uploads'),
  ].join('\n') + '\n', 'utf8');
  const entry = { id: 'fixture', displayName: '测试项目', type: 'generic', workspaceRoot: project, enabled: true, accessMode: 'read_write' };
  const register = (...projects: typeof entry[]) => fs.writeFileSync(registry, JSON.stringify({
    schema: 'codex-im-suite/project-registry/v1', projects,
  }), 'utf8');
  const owner = { channelType: 'feishu', userId: 'ou_owner', role: 'owner' };
  const authorize = (...subjects: typeof owner[]) => fs.writeFileSync(permissions, JSON.stringify({
    protocol: 'cti-permissions/v1', subjects,
  }), 'utf8');
  register(entry);
  authorize(owner);
  const input: OwnerProjectRequest = {
    actor: { channel: 'feishu', chatId: 'oc_private', userId: owner.userId, messageId: 'om_preview' },
    sessionId: 'session-1', bindingId: 'binding-1', root: project,
  };
  const binding: NonNullable<ReturnType<BridgeStore['getChannelBinding']>> = {
    id: input.bindingId, chatId: input.actor.chatId, chatType: 'p2p', channelType: 'feishu', mode: 'code', active: true,
    codepilotSessionId: input.sessionId, sdkSessionId: '', workingDirectory: project, model: '', createdAt: '', updatedAt: '',
  };
  const session = { id: input.sessionId, working_directory: project, model: '' };
  const locks = {
    acquired: [] as string[][], released: [] as string[][], onAcquire: (): boolean => false,
  };
  const store: Pick<BridgeStore, 'getChannelBinding' | 'getSession' | 'acquireSessionLock' | 'releaseSessionLock'> = {
    getChannelBinding: (channel, chat) => channel === binding.channelType && chat === binding.chatId ? binding : null,
    getSession: id => id === session.id ? session : null,
    acquireSessionLock(id, lock) { locks.acquired.push([id, lock]); return locks.onAcquire(); },
    releaseSessionLock(id, lock) { locks.released.push([id, lock]); },
  };
  const daemon = new AbortController();
  const parent = new AbortController();
  const model = { calls: [] as StreamChatParams[], wire: '' };
  const provider: LLMProvider = { streamChat(params) {
    model.calls.push(params);
    return new ReadableStream<string>({ start(controller) { controller.enqueue(model.wire); controller.close(); } });
  } };
  const restart = () => createOwnerDevelopmentHost({
    root, config: loadConfig({ configPath, requireExisting: true }), store, provider, signal: daemon.signal,
  });
  const git = path.join(project, '.git');
  const metadata = () => {
    fs.mkdirSync(git);
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(git, 'config'), '[core]\n\tbare = false\n');
  };
  return { input, binding, session, owner, permissions, authorize, registry, register, entry, project, configPath,
    git, metadata, locks, daemon, parent, model, restart, host: restart() };
}

test('Owner access requires a current explicit, unique Feishu owner even with an environment allow-list', t => {
  const { host, input, owner, permissions, authorize } = fixture(t);
  writable(host.inspect(input));
  for (const actor of [{ userId: 'ou_else' }, { messageId: 'not-a-native-message' }, { chatId: '' }]) {
    assert.equal(host.inspect({ ...input, actor: { ...input.actor, ...actor } }).status, 'denied');
  }
  for (const role of ['operator', 'viewer', 'invalid']) {
    authorize({ ...owner, role });
    assert.equal(host.inspect(input).status, 'denied');
  }
  authorize();
  assert.equal(host.inspect(input).status, 'denied');
  authorize(owner, { ...owner, channelType: 'lark' });
  assert.equal(host.inspect(input).status, 'denied');
  fs.writeFileSync(permissions, '{');
  assert.equal(host.inspect(input).status, 'denied');
  fs.unlinkSync(permissions);
  assert.equal(host.inspect(input).status, 'denied');
});

test('Owner access requires the same active private code binding, session and exact workspace', t => {
  const { host, input, binding, session, project } = fixture(t);
  const initial = { ...binding };
  for (const change of [{ chatType: 'group' }, { active: false }, { id: 'rebound' }, { codepilotSessionId: 'new' },
    { workingDirectory: path.dirname(project) }, { chatId: 'oc_other' }]) {
    Object.assign(binding, initial, change);
    assert.equal(host.inspect(input).status, 'changed');
  }
  Object.assign(binding, initial);
  for (const mode of ['ask', 'plan'] as const) {
    binding.mode = mode;
    assert.equal(host.inspect(input).status, 'mode');
  }
  binding.mode = 'code';
  session.working_directory = path.join(project, 'child');
  assert.equal(host.inspect(input).status, 'changed');
  session.working_directory = project;
  session.id = 'replacement';
  assert.equal(host.inspect(input).status, 'changed');
});

test('Registry changes invalidate the startup policy; read-only, disabled and legacy roots never grant pull', t => {
  const { host, input, entry, register, restart, registry } = fixture(t);
  register({ ...entry, accessMode: 'read_only' });
  assert.equal(host.inspect(input).status, 'changed');
  assert.equal(restart().inspect(input).status, 'read_only');
  register({ ...entry, enabled: false });
  assert.equal(restart().inspect(input).status, 'unregistered');
  register();
  assert.equal(restart().inspect(input).status, 'unregistered');
  fs.unlinkSync(registry);
  assert.equal(restart().inspect(input).status, 'unregistered');
});

test('Nested restrictions and read-only sandbox override a writable project root', t => {
  const { host, input, entry, register, restart, configPath } = fixture(t);
  const childEntry = { ...entry, id: 'nested', workspaceRoot: path.join(input.root, 'nested') };
  for (const change of [{ enabled: false }, { accessMode: 'read_only' }]) {
    register(entry, { ...childEntry, ...change });
    assert.equal(restart().inspect(input).status, 'restricted');
  }
  register(entry);
  process.env.CTI_CODEX_SANDBOX_MODE = 'read-only';
  assert.equal(host.inspect(input).status, 'restricted');
  delete process.env.CTI_CODEX_SANDBOX_MODE;
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('workspace-write', 'read-only'));
  assert.equal(restart().inspect(input).status, 'restricted');
});

test('Host refuses duplicate registry keys, oversize snapshots and multiple names for controlled files', t => {
  const { host, input, registry, register, entry, configPath } = fixture(t);
  const original = fs.readFileSync(registry, 'utf8');
  fs.writeFileSync(registry, original.replace('"enabled":true', '"enabled":false,"enabled":true'));
  assert.equal(host.inspect(input).status, 'unavailable');
  fs.writeFileSync(registry, original + ' '.repeat(1024 ** 2));
  assert.equal(host.inspect(input).status, 'unavailable');
  register(entry);
  fs.linkSync(registry, registry + '.alias');
  assert.equal(host.inspect(input).status, 'unavailable');
  fs.unlinkSync(registry + '.alias');
  writable(host.inspect(input));
  fs.linkSync(configPath, configPath + '.alias');
  assert.equal(host.inspect(input).status, 'unavailable');
});

test('Host rejects a redirected project and detects a different directory at the same path', t => {
  const { host, input, project } = fixture(t);
  const old = writable(host.inspect(input));
  const folder = fs.realpathSync.native(path.dirname(project));
  const saved = path.join(folder, 'saved-project');
  assert.equal(path.dirname(folder), fs.realpathSync.native(os.tmpdir()));
  assert.match(path.basename(folder), /^cti-owner-dev-[A-Za-z0-9]{6}$/u);
  assert.equal(fs.realpathSync.native(project), path.join(folder, 'project'));
  assert.equal(path.dirname(saved), folder);
  fs.renameSync(project, saved);
  assert.equal(host.inspect(input).status, 'unavailable');
  fs.symlinkSync(saved, project, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(host.inspect(input).status, 'unavailable');
  fs.unlinkSync(project);
  fs.mkdirSync(project);
  assert.notEqual(writable(host.inspect(input)), old);
});

test('Access alone cannot authorize pull; preview binds the original message, owner snapshot and Git metadata', async t => {
  const { host, input, metadata, git, locks, parent, authorize, owner } = fixture(t);
  const access = writable(host.inspect(input));
  assert.equal(host.inspect(input, true).status, 'unavailable');
  metadata();
  const preview = writable(host.inspect(input, true));
  const denied = async (key = preview, request = input) => {
    assert.equal((await host.pull(request, key, parent.signal)).status, 'denied');
    assert.equal(locks.acquired.length, 0);
  };
  await denied(access);
  await denied(preview, { ...input, actor: { ...input.actor, messageId: 'om_different' } });
  await denied(preview, { ...input, actor: { ...input.actor, userId: 'ou_different' } });
  authorize(owner, { ...owner, userId: 'ou_another', role: 'viewer' });
  await denied();
  authorize(owner);
  assert.equal(writable(host.inspect(input, true)), preview);
  fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/other\n');
  await denied();
  fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
  fs.appendFileSync(path.join(git, 'config'), '\tfilemode = false\n');
  await denied();
  fs.writeFileSync(path.join(git, 'HEAD'), 'x'.repeat(513));
  assert.equal(host.inspect(input, true).status, 'unavailable');
});

test('Busy session is not retried or unlocked; cancellation and daemon shutdown prevent a second claim', async t => {
  const { host, input, metadata, locks, daemon, parent } = fixture(t);
  metadata();
  const key = writable(host.inspect(input, true));
  assert.equal((await host.pull(input, key, parent.signal)).status, 'busy');
  assert.equal(locks.acquired.length, 1);
  assert.deepEqual(locks.released, []);
  parent.abort();
  assert.equal((await host.pull(input, key, parent.signal)).status, 'denied');
  daemon.abort();
  assert.equal(host.inspect(input).status, 'denied');
  assert.equal((await host.pull(input, key, new AbortController().signal)).status, 'denied');
  assert.equal(locks.acquired.length, 1);
});

for (const change of ['revoke', 'rebind', 'group', 'cancel'] as const) {
  test('After taking the lock, reject ' + change + ' and release only the acquired lock', async t => {
    const { host, input, metadata, locks, binding, authorize, parent } = fixture(t);
    metadata();
    const key = writable(host.inspect(input, true));
    locks.onAcquire = () => {
      if (change === 'revoke') authorize();
      if (change === 'rebind') binding.codepilotSessionId = 'new-session';
      if (change === 'group') binding.chatType = 'group';
      if (change === 'cancel') parent.abort();
      return true;
    };
    assert.equal((await host.pull(input, key, parent.signal)).status, 'denied');
    assert.equal(locks.acquired.length, 1);
    assert.equal(locks.acquired[0][0], input.sessionId);
    assert.ok(locks.acquired[0][1]);
    assert.deepEqual(locks.released, locks.acquired);
  });
}

test('Pull classification requires a complete exact response in a fresh context without identity, history or mounts', async t => {
  const { host, model, parent, locks } = fixture(t);
  const prompt = '帮我拉一下当前仓库';
  const result = sseEvent('result', {});
  const pull = sseEvent('text', 'PULL');
  for (const [wire, expected] of [
    [pull + result, true], [pull, false], [result, false],
    [sseEvent('text', 'OTHER') + result, false], [sseEvent('text', 'PULL\nrun a command') + result, false],
  ] as const) {
    model.wire = wire;
    assert.equal(await host.classifyPull(prompt, parent.signal), expected);
  }
  assert.equal(model.calls.length, 5);
  assert.equal(new Set(model.calls.map(call => call.sessionId)).size, model.calls.length);
  for (const call of model.calls) {
    assert.equal(call.prompt, prompt);
    assert.match(call.sessionId, /^pull-intent-/u);
    assert.equal(call.interactionMode, 'classifier');
    assert.equal(call.permissionMode, 'plan');
    assert.equal(call.forceFreshThread, true);
    for (const key of ['sdkSessionId', 'conversationHistory', 'priorityTurnContext', 'workingDirectory', 'workspacePlan',
      'additionalDirectories', 'files', 'sourceChatId', 'sourceUserId', 'sourceMessageId', 'artifactDirectory'] as const) {
      assert.equal(call[key], undefined, key);
    }
  }
  assert.deepEqual(locks.acquired, []);
});

test('Pull classification fails closed on tool events, provider errors and cancellation', async t => {
  const { host, model, parent, daemon } = fixture(t);
  const classify = () => host.classifyPull('更新仓库', parent.signal);
  for (const type of ['tool_use', 'tool_result', 'permission_request', 'error']) {
    model.wire = sseEvent('text', 'PULL') + sseEvent(type, {}) + sseEvent('result', {});
    await assert.rejects(classify(), { code: type === 'error' ? 'provider_error' : 'invalid_output' });
  }
  parent.abort();
  await assert.rejects(classify(), { code: 'cancelled' });
  daemon.abort();
  await assert.rejects(host.classifyPull('更新仓库', new AbortController().signal), { code: 'cancelled' });
  assert.equal(model.calls.length, 4);
});
