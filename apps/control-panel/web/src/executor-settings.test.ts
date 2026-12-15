import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PanelSettingsStateContract as Settings } from '@codex-im-suite/contracts/panel-settings';
import { codexChanges, dshCredentialStatus, editExecutor, executorChoices, executorSelection, routeChanges, savedSessionExecutor,
  sessionExecutorReceipt } from './executor-settings.js';

const codex = { defaultExecutorId: 'codex', enabledExecutorIds: '', runtimeBackend: 'codex', dshModel: '' } as const;
const many = { ...codex, enabledExecutorIds: 'codex,deepseek-harness' };
const touched = new Set(['enabledExecutorIds']);

describe('DeepSeek Harness credential display', () => {
  const saved = { ...codex, defaultExecutorId: 'deepseek-harness', dshApiKeySet: true };
  const empty = { ...saved, dshApiKeySet: false };
  const report = (overrides: Record<string, unknown> = {}) => ({
    protocol: 'executor-runtime/v1', updatedAt: '2026-12-15T11:36:36.241Z',
    executors: [{ id: 'deepseek-harness', enabled: true, configSchema: {
      protocol: 'dsh_headless', configured: true, installed: true, model: 'deepseek-flash',
      credentialReadable: true, credentialRestartRequired: false, ...overrides,
    } }],
  });

  it('explains a credential saved after startup even when the executor is enabled', () => {
    const before = dshCredentialStatus(saved, report({ configured: false, credentialRestartRequired: true }), 'ok');
    assert.match(before.summary, /未加载凭证.*待重启/u);
    assert.match(before.detail, /无需重复填写.*保存并重启 Bridge/u);
    const after = dshCredentialStatus(saved, report(), 'ok');
    assert.equal(after.warning, false);
    assert.match(after.detail, /自动使用本机凭证.*实际任务回执/u);
    assert.match(dshCredentialStatus(saved, report({ credentialRestartRequired: true }), 'ok').summary, /配置有变化/u);
  });

  it('distinguishes removal without restart, an unreadable key, missing credentials and a missing CLI', () => {
    assert.match(dshCredentialStatus(empty, report(), 'ok').detail, /仍可能使用旧凭证/u);
    assert.match(dshCredentialStatus(empty, report({ configured: false }), 'ok').summary, /待配置/u);
    assert.match(dshCredentialStatus(saved, report({ credentialReadable: false }), 'ok').summary, /无法读取/u);
    assert.match(dshCredentialStatus(saved, report({ installed: false }), 'ok').summary, /未检测到执行器/u);
    assert.match(dshCredentialStatus({ ...saved, dshModel: 'deepseek-v4-pro' }, report(), 'ok').detail, /Flash.*重启/u);
    assert.match(dshCredentialStatus({ ...codex, dshApiKeySet: true }, report(), 'ok').summary, /待停用/u);
  });

  it('does not trust a past process, another protocol or an incomplete or ambiguous report', () => {
    assert.match(dshCredentialStatus(saved, report({ credentialLocalOnly: true }), 'ok').summary, /仅限本地/u);
    const codexOnly = { ...report(), executors: [{ id: 'codex', enabled: true }] };
    assert.match(dshCredentialStatus(saved, codexOnly, 'ok').detail, /保存并重启/u);
    const stale = report({ credentialRestartRequired: undefined, configured: false });
    assert.match(dshCredentialStatus(saved, report(), 'warning').summary, /未运行/u);
    assert.match(dshCredentialStatus(saved, report(), 'idle').summary, /待核实/u);
    for (const input of [undefined, stale, { ...report(), protocol: 'other' }, { ...report(), updatedAt: '' },
      { ...report(), executors: [...report().executors, ...report().executors] },
      report({ protocol: 'other' }), report({ credentialReadable: undefined }), report({ model: ['deepseek-flash'] })]) {
      assert.match(dshCredentialStatus(saved, input, 'ok').summary, /待核实/u);
    }
  });
});

describe('independent executor configuration', () => {
  it('keeps the primary when enabling another executor and refuses to disable it', () => {
    assert.deepEqual(executorChoices.map(item => item.id), ['codex', 'deepseek-harness', 'mavis-agent', 'claude-cli']);
    const add = editExecutor(codex, 'deepseek-harness', 'enable');
    assert.deepEqual({ ...codex, ...add }, many);
    assert.throws(() => editExecutor(many, 'codex', 'disable'));
    const switched = { ...many, ...editExecutor(many, 'deepseek-harness', 'default') };
    assert.equal(switched.enabledExecutorIds, many.enabledExecutorIds);
    assert.deepEqual(editExecutor(switched, 'codex', 'disable'),
      { enabledExecutorIds: 'deepseek-harness', defaultExecutorId: 'deepseek-harness' });
  });

  it('requires explicit opt-in to migrate automatic routing and a matching default', () => {
    const auto = { ...codex, defaultExecutorId: '', runtimeBackend: 'auto' } as const;
    assert.deepEqual(routeChanges(auto, new Set(['replyStyleHint']), true, false, ''), {});
    const draft = { ...auto, ...editExecutor(auto, 'claude-cli', 'enable') };
    assert.throws(() => routeChanges(draft, touched, true, false, ''), /默认/u);
    const chosen = { ...draft, ...editExecutor(draft, 'claude-cli', 'default') };
    assert.deepEqual(routeChanges(chosen, touched, true, false, ''),
      { defaultExecutorId: 'claude-cli', enabledExecutorIds: 'claude-cli', runtimeBackend: 'claude' });
    assert.equal(routeChanges(many, touched, true, false, '').runtimeBackend, 'codex');
    for (const enabledExecutorIds of ['codex,codex', 'codex,other', 'codex,deepseek', 'deepseek-harness', 'codex,']) {
      assert.equal(executorSelection({ ...many, enabledExecutorIds }).invalid, true);
      assert.throws(() => routeChanges({ ...many, enabledExecutorIds }, touched, true, false, 'codex'));
    }
  });

  it('allows independent lists on a pinned bot without switching its default; rejects remote mutation', () => {
    assert.deepEqual(routeChanges(many, touched, true, true, 'codex'),
      { defaultExecutorId: 'codex', enabledExecutorIds: 'codex,deepseek-harness' });
    assert.throws(() => routeChanges(many, touched, true, true, 'deepseek-harness'), /主面板/u);
    assert.throws(() => routeChanges(many, touched, false, false, 'codex'), /本机/u);
    assert.throws(() => routeChanges(many, touched, true, false, 'deepseek'), /本机/u);
  });

  it('scopes model changes to explicitly edited fields and excludes untouched secrets', () => {
    const draft = { ...many, dshApiKeySet: true, dshModel: 'deepseek-v4-pro', codexModel: 'abc',
      codexApiKeyAction: 'set', codexApiKeyValue: 'synthetic', localAiApiKeyValue: 'unrelated',
      codexApiKeyMasked: 'masked', codexApiKeySet: true } as Settings;
    const dshEdit = new Set(['dshModel', 'dshApiKeySet']);
    assert.deepEqual(routeChanges(draft, dshEdit, true, true, 'codex'), { dshModel: 'deepseek-v4-pro' });
    assert.throws(() => routeChanges(draft, dshEdit, false, false, 'codex'));
    assert.throws(() => routeChanges({ ...draft, dshModel: 'arbitrary' }, dshEdit, true, false, 'codex'));
    assert.deepEqual(codexChanges(draft, dshEdit), {});
    const modelEdit = new Set(['codexModel', 'codexApiKeyValue', 'codexApiKeyMasked', 'codexApiKeySet']);
    assert.deepEqual(codexChanges(draft, modelEdit), { codexModel: 'abc' });
    assert.deepEqual(codexChanges(draft, new Set(['codexApiKeyAction'])),
      { codexApiKeyAction: 'set', codexApiKeyValue: 'synthetic' });
    assert.deepEqual(codexChanges({ ...draft, codexApiKeyAction: 'clear' }, new Set(['codexApiKeyAction'])),
      { codexApiKeyAction: 'clear' });
  });

  it('distinguishes an unavailable snapshot, a disabled binding, and an explicit clear for just one session', () => {
    const saved = { first: 'deepseek-harness', other: 'codex' };
    assert.equal(savedSessionExecutor(null, 'first'), null);
    assert.equal(savedSessionExecutor(saved, 'first'), 'deepseek-harness');
    assert.equal(savedSessionExecutor(saved, 'missing'), '');
    const receipt = { ok: true, sessionId: 'first', executorId: 'deepseek-harness', sessionDefaults: saved };
    sessionExecutorReceipt(receipt, 'first', 'deepseek-harness');
    assert.throws(() => sessionExecutorReceipt(receipt, 'other', 'codex'));
    assert.throws(() => sessionExecutorReceipt({ ...receipt, ok: false }, 'first', 'deepseek-harness'));
    const clear = { ...receipt, executorId: '' };
    for (const sessionDefaults of [saved, null, [], { first: 'unknown' }, { first: '' }]) {
      assert.throws(() => sessionExecutorReceipt({ ...clear, sessionDefaults }, 'first', ''));
    }
    sessionExecutorReceipt({ ...clear, sessionDefaults: { other: 'codex' } }, 'first', '');
  });
});
