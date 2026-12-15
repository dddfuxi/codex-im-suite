/**
 * Unit tests for bridge channel-router.
 *
 * Tests the routing logic with a mock BridgeStore, verifying:
 * - resolve() creates new binding when none exists
 * - resolve() returns existing binding when session exists
 * - resolve() recreates binding when session was deleted
 * - createBinding() uses default settings
 * - bindToSession() validates session existence
 * - listBindings() delegates to store
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getBridgeContext, initBridgeContext } from '../../lib/bridge/context';
import * as router from '../../lib/bridge/channel-router';
import type { BridgeStore, LLMProvider, PermissionGateway, LifecycleHooks } from '../../lib/bridge/host';
import type { ChannelBinding } from '../../lib/bridge/types';

// ── Mock Store ──────────────────────────────────────────────

function createMockStore(): BridgeStore & {
  bindings: Map<string, ChannelBinding>;
  sessions: Map<string, { id: string; working_directory: string; model: string }>;
  settings: Map<string, string>;
} {
  const bindings = new Map<string, ChannelBinding>();
  const sessions = new Map<string, { id: string; working_directory: string; model: string }>();
  const settings = new Map<string, string>([
    ['bridge_default_work_dir', '/tmp/test'],
    ['bridge_allowed_workspace_roots', '/tmp/test'],
    ['bridge_default_model', 'claude-3'],
    ['bridge_default_provider_id', ''],
    ['bridge_runtime_fingerprint', 'profile-old'],
    ['bridge_tooling_fingerprint', 'tooling-stable'],
  ]);
  let nextId = 1;

  return {
    bindings,
    sessions,
    settings,
    getSetting(key: string) {
      return settings.get(key) ?? null;
    },
    getChannelBinding(channelType: string, chatId: string) {
      return bindings.get(`${channelType}:${chatId}`) ?? null;
    },
    upsertChannelBinding(data) {
      const binding: ChannelBinding = {
        id: `binding-${nextId++}`,
        channelType: data.channelType,
        chatType: data.chatType,
        chatId: data.chatId,
        codepilotSessionId: data.codepilotSessionId,
        sdkSessionId: '',
        workingDirectory: data.workingDirectory,
        model: data.model,
        mode: data.mode === 'plan' || data.mode === 'ask' ? data.mode : 'code',
        active: true,
        bridgeFingerprint: data.bridgeFingerprint,
        toolingFingerprint: data.toolingFingerprint,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      bindings.set(`${data.channelType}:${data.chatId}`, binding);
      return binding;
    },
    updateChannelBinding(id: string, updates: Partial<ChannelBinding>) {
      for (const [key, b] of bindings) {
        if (b.id === id) {
          bindings.set(key, { ...b, ...updates });
          break;
        }
      }
    },
    listChannelBindings(channelType?: string) {
      const all = Array.from(bindings.values());
      return channelType ? all.filter(b => b.channelType === channelType) : all;
    },
    getSession(id: string) {
      return sessions.get(id) ?? null;
    },
    createSession(name: string, model: string, _systemPrompt?: string, cwd?: string) {
      const session = { id: `session-${nextId++}`, working_directory: cwd || '', model };
      sessions.set(session.id, session);
      return session;
    },
    updateSessionProviderId() {},
    addMessage() {},
    getMessages() { return { messages: [] }; },
    retrieveRelevantMemory() { return null; },
    acquireSessionLock() { return true; },
    renewSessionLock() {},
    releaseSessionLock() {},
    setSessionRuntimeStatus() {},
    updateSdkSessionId() {},
    updateSessionModel() {},
    syncSdkTasks() {},
    getProvider() { return undefined; },
    getDefaultProviderId() { return null; },
    insertAuditLog() {},
    checkDedup() { return false; },
    insertDedup() {},
    cleanupExpiredDedup() {},
    insertOutboundRef() {},
    insertPermissionLink() {},
    getPermissionLink() { return null; },
    markPermissionLinkResolved() { return false; },
    listPendingPermissionLinksByChat() { return []; },
    getChannelOffset() { return '0'; },
    setChannelOffset() {},
  };
}

const noopLLM: LLMProvider = { streamChat: () => new ReadableStream() };
const noopPerms: PermissionGateway = { resolvePendingPermission: () => false };
const noopLifecycle: LifecycleHooks = {};

function setupContext(store: BridgeStore) {
  // Force re-initialization by clearing the global
  delete (globalThis as Record<string, unknown>)['__bridge_context__'];
  initBridgeContext({
    store,
    llm: noopLLM,
    permissions: noopPerms,
    lifecycle: noopLifecycle,
  });
}

// ── Tests ───────────────────────────────────────────────────

describe('channel-router', () => {
  let store: ReturnType<typeof createMockStore>;

  beforeEach(() => {
    store = createMockStore();
    setupContext(store);
  });

  it('resolve() creates new binding when none exists', () => {
    const binding = router.resolve({
      channelType: 'telegram',
      chatId: '123',
      displayName: 'Test User',
    });

    assert.ok(binding.id);
    assert.equal(binding.channelType, 'telegram');
    assert.equal(binding.chatId, '123');
    assert.equal(binding.workingDirectory, '/tmp/test');
    assert.equal(binding.model, 'claude-3');
    assert.equal(store.bindings.size, 1);
    assert.equal(store.sessions.size, 1);
  });

  it('resolve() returns existing binding when session exists', () => {
    // Create initial binding
    const first = router.resolve({ channelType: 'telegram', chatId: '123' });
    const second = router.resolve({ channelType: 'telegram', chatId: '123' });

    assert.equal(first.id, second.id);
    assert.equal(store.bindings.size, 1);
  });

  it('recovers a missing Feishu session in its original project and mode, even if only the default is available', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-bound-project-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'chosen');
    store.settings.set('bridge_default_work_dir', root);
    store.settings.set('bridge_allowed_workspace_roots', root);
    store.settings.set('bridge_project_registry_json', JSON.stringify({ schema: 'codex-im-suite/project-registry/v1',
      projects: [{ id: 'chosen', displayName: 'Chosen', type: 'generic', workspaceRoot: project, enabled: true, accessMode: 'read_write' }] }));
    getBridgeContext().ownerDevelopment = {
      inspect: () => assert.fail(), pull: async () => assert.fail(), classifyPull: async () => assert.fail(),
    };
    const address = { channelType: 'feishu', chatType: 'p2p', chatId: 'owner-private' } as const;
    const first = router.createBinding(address, project);
    store.updateChannelBinding(first.id, { mode: 'plan' });
    store.sessions.clear();
    const missing = router.resolve(address);
    assert.notEqual(missing.codepilotSessionId, first.codepilotSessionId);
    assert.equal(missing.workingDirectory, project);
    assert.equal(missing.mode, 'plan');
    assert.equal(router.canResumeBinding(missing), false);
    assert.equal(router.hasCurrentBindingSession(missing), true);
    assert.equal(fs.existsSync(project), false);
    fs.mkdirSync(project);
    store.sessions.clear();
    const restored = router.resolve(address);
    assert.equal(restored.workingDirectory, project);
    assert.equal(store.getSession(restored.codepilotSessionId)?.working_directory, project);
    assert.equal(restored.mode, 'plan');
    assert.equal(router.canResumeBinding(restored), true);
  });

  it('clears only sdkSessionId when bridge fingerprint changes', () => {
    const first = router.resolve({ channelType: 'telegram', chatId: 'profile-chat' });
    store.bindings.set('telegram:profile-chat', {
      ...first,
      sdkSessionId: 'old-codex-thread',
      bridgeFingerprint: 'profile-old',
      toolingFingerprint: 'tooling-stable',
    });
    store.settings.set('bridge_runtime_fingerprint', 'profile-new');

    const refreshed = router.resolve({ channelType: 'telegram', chatId: 'profile-chat' });

    assert.equal(refreshed.sdkSessionId, '');
    assert.equal(refreshed.codepilotSessionId, first.codepilotSessionId);
    assert.equal(refreshed.workingDirectory, first.workingDirectory);
    assert.equal(refreshed.bridgeFingerprint, 'profile-new');
  });

  it('resolve() recreates binding when session was deleted', () => {
    const first = router.resolve({ channelType: 'telegram', chatId: '123' });
    // Delete the session
    store.sessions.delete(first.codepilotSessionId);

    const second = router.resolve({ channelType: 'telegram', chatId: '123' });
    assert.notEqual(first.codepilotSessionId, second.codepilotSessionId);
  });

  it('resolve() refreshes bindings whose cwd is outside the allowed workspace roots', () => {
    const first = router.resolve({ channelType: 'telegram', chatId: '123' });
    const session = store.sessions.get(first.codepilotSessionId);
    assert.ok(session);
    if (session) {
      session.working_directory = '/legacy/outside';
    }
    store.bindings.set('telegram:123', {
      ...first,
      workingDirectory: '/legacy/outside',
    });

    const second = router.resolve({ channelType: 'telegram', chatId: '123' });
    assert.notEqual(first.codepilotSessionId, second.codepilotSessionId);
    assert.equal(second.workingDirectory, '/tmp/test');
  });

  it('retains an enabled structured project outside legacy roots without admitting its siblings or disabled roots', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-router-registry-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'registered');
    const sibling = path.join(root, 'sibling');
    fs.mkdirSync(project);
    fs.mkdirSync(sibling);
    const address = { channelType: 'feishu', chatId: 'structured' };
    const registration = { id: 'registered', displayName: 'Registered', type: 'generic', workspaceRoot: project,
      accessMode: 'read_only', enabled: true };
    const setEnabled = (enabled: boolean) => store.settings.set('bridge_project_registry_json', JSON.stringify({
      schema: 'codex-im-suite/project-registry/v1', projects: [{ ...registration, enabled }],
    }));
    setEnabled(true);
    const first = router.createBinding(address, project);
    assert.equal(router.canResumeBinding(first), true);
    assert.equal(router.resolve(address).codepilotSessionId, first.codepilotSessionId);
    assert.equal(router.canResumeBinding({ ...first, workingDirectory: sibling }), false);
    setEnabled(false);
    assert.equal(router.canResumeBinding(first), false);
    assert.equal(router.resolve(address).workingDirectory, '/tmp/test');
    setEnabled(true);
    store.settings.set('bridge_project_denied_roots', root);
    assert.equal(router.canResumeBinding(first), false);
    store.settings.delete('bridge_project_denied_roots');
    store.settings.set('bridge_project_registry_json', '{invalid');
    assert.equal(router.canResumeBinding(first), false);
  });

  it('resolve() rebinds to a fresh session after the binding has been idle too long', () => {
    const oldIdleMs = process.env.CTI_SESSION_IDLE_FRESH_MS;
    process.env.CTI_SESSION_IDLE_FRESH_MS = '3600000';
    try {
      const first = router.resolve({ channelType: 'telegram', chatId: 'idle-chat' });
      store.bindings.set('telegram:idle-chat', {
        ...first,
        sdkSessionId: 'old-sdk-session',
        updatedAt: new Date(Date.now() - 2 * 3600000).toISOString(),
      });

      const second = router.resolve({ channelType: 'telegram', chatId: 'idle-chat' });
      assert.notEqual(first.codepilotSessionId, second.codepilotSessionId);
      assert.equal(second.sdkSessionId, '');
    } finally {
      if (oldIdleMs === undefined) delete process.env.CTI_SESSION_IDLE_FRESH_MS;
      else process.env.CTI_SESSION_IDLE_FRESH_MS = oldIdleMs;
    }
  });

  it('createBinding() uses custom working directory', () => {
    const binding = router.createBinding(
      { channelType: 'telegram', chatId: '456' },
      '/custom/path',
    );
    assert.equal(binding.workingDirectory, '/custom/path');
  });

  it('bindToSession() returns null for non-existent session', () => {
    const result = router.bindToSession(
      { channelType: 'telegram', chatId: '789' },
      'non-existent',
    );
    assert.equal(result, null);
  });

  it('bindToSession() binds to existing session', () => {
    const session = store.createSession('Test', 'claude-3', undefined, '/test');
    const binding = router.bindToSession(
      { channelType: 'telegram', chatId: '789' },
      session.id,
    );
    assert.ok(binding);
    assert.equal(binding!.codepilotSessionId, session.id);
  });

  it('listBindings() filters by channel type', () => {
    router.createBinding({ channelType: 'telegram', chatId: '1' });
    router.createBinding({ channelType: 'discord', chatId: '2' });
    router.createBinding({ channelType: 'telegram', chatId: '3' });

    const telegramBindings = router.listBindings('telegram');
    assert.equal(telegramBindings.length, 2);

    const allBindings = router.listBindings();
    assert.equal(allBindings.length, 3);
  });

  it('updateBinding() updates binding properties', () => {
    const binding = router.createBinding({ channelType: 'telegram', chatId: '1' });
    router.updateBinding(binding.id, { mode: 'plan' });

    const updated = store.bindings.get('telegram:1');
    assert.equal(updated?.mode, 'plan');
  });
});
