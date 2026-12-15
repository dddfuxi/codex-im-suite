import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BotFleetItem, BotFleetSnapshot } from '@codex-im-suite/contracts/control-api';
import { botPreferenceChanges, botStatus, buildBotEdit, canOpenBot, checkBotReceipt, executorHint, executorLabel, harnessLabels, harnessReadOnly, modelSettingsView, readFleet } from './bot-fleet-view-model.js';

const primary: BotFleetItem = { id: 'default', name: '研发', revision: 'a', harness: 'codex',
  pinned: false, running: true, configured: true, connected: true, detail: '飞书已连接' };
const secondary: BotFleetItem = { ...primary, id: 'a'.repeat(32), name: 'MiniMax', harness: 'minimax',
  pinned: true, running: false, configured: false, connected: false, detail: '请选择本机 MiniMax Code' };
const fleet: BotFleetSnapshot = { currentId: primary.id, canManage: true, bots: [primary, secondary] };
const child: BotFleetSnapshot = { currentId: secondary.id, canManage: false, bots: [secondary] };

describe('local bot fleet', () => {
  it('saves only edited non-model preferences in the DeepSeek settings view even with stale fields', () => {
    const draft = { defaultWorkDir: 'old-workspace', allowedRoots: 'project', memoryRepo: 'memory', safetyPolicyProfile: 'strict',
      replyStyleHint: '简短', defaultExecutorId: 'codex', runtimeBackend: 'codex', codexApiKeyAction: 'clear' };
    const changes = botPreferenceChanges(draft, new Set(['replyStyleHint', 'runtimeBackend', 'codexApiKeyAction']));
    assert.deepEqual(changes, { replyStyleHint: '简短' });
  });
  it('creates a DeepSeek Harness bot without credentials, model selection or endpoint fields on the web command', () => {
    const request = buildBotEdit(fleet, undefined, '问答助手', 'deepseek-harness');
    assert.deepEqual(request, { command: 'botFleet.create', payload: { name: '问答助手', harness: 'deepseek-harness' } });
    const newBot = { ...secondary, id: 'b'.repeat(32), name: '问答助手', harness: 'deepseek-harness', detail: '请配置模型接入' } as const;
    const receipt = checkBotReceipt(fleet, request, { ...fleet, bots: [...fleet.bots, newBot] });
    assert.equal(botStatus(receipt.snapshot.bots.at(-1)!).feishu, '待接入');
    assert.deepEqual(buildBotEdit(fleet, secondary, secondary.name, 'deepseek-harness'), {
      command: 'botFleet.edit', payload: { id: secondary.id, revision: secondary.revision, name: secondary.name, harness: 'deepseek-harness' },
    });
    assert.throws(() => buildBotEdit(fleet, primary, primary.name, 'deepseek-harness'), /停止 Bridge/u);
    assert.equal(executorLabel('deepseek-harness', 'Codex'), 'DeepSeek Harness');
    assert.equal(modelSettingsView(true, true, newBot, false).kind, 'standard');
    assert.match(executorHint('deepseek-harness'), /本机 DeepSeek Harness.*执行器与模型/u);
  });

  it('keeps an existing legacy route until explicitly switched, never offering it to another bot', () => {
    assert.throws(() => buildBotEdit(fleet, undefined, '新机器人', 'deepseek'), /模型来源/u);
    assert.throws(() => buildBotEdit(fleet, secondary, '新名称', 'deepseek'), /模型来源/u);
    const legacy = { ...secondary, harness: 'deepseek' } as const;
    const snapshot = { ...fleet, bots: [primary, legacy] };
    const rename = buildBotEdit(snapshot, legacy, '兼容机器人', 'deepseek');
    assert.equal(checkBotReceipt(snapshot, rename, { ...snapshot, bots: [primary, { ...legacy, name: '兼容机器人' }] })
      .snapshot.bots[1].harness, 'deepseek');
    const migrate = buildBotEdit(snapshot, legacy, legacy.name, 'deepseek-harness');
    assert.throws(() => checkBotReceipt(snapshot, migrate, snapshot));
    assert.match(executorLabel('deepseek'), /旧版/u);
    assert.match(executorHint('deepseek'), /不会自动迁移/u);
  });

  it('keeps DeepSeek separate from Codex discovery while awaiting a host snapshot and in child/remote views', () => {
    const saved = { ...secondary, harness: 'deepseek', configured: true, detail: '已停止 · DeepSeek Flash' } as const;
    assert.equal(modelSettingsView(true, false, undefined, false).kind, 'pending');
    assert.equal(modelSettingsView(true, true, undefined, false).kind, 'pending');
    assert.equal(modelSettingsView(true, true, primary, true).kind, 'unavailable');
    assert.equal(modelSettingsView(true, true, primary, false).kind, 'standard');
    assert.equal(modelSettingsView(false, true, undefined, false, 'codex').kind, 'standard');
    assert.deepEqual(modelSettingsView(true, true, saved, false, 'codex'), {
      kind: 'deepseek', status: '已配置', detail: saved.detail,
    });
    assert.equal(modelSettingsView(true, true, { ...saved, configured: false }, false).status, '待接入');
    assert.equal(modelSettingsView(false, true, undefined, false, 'deepseek').status, '待核对');
    const stale = modelSettingsView(true, true, saved, true);
    assert.equal(stale.status, '待核对');
    assert.notEqual(stale.detail, saved.detail);
  });
  it('does not present an old development-only snapshot as the capabilities of MCode CLI', () => {
    const old = 'Mavis 开发任务';
    const hint = executorHint('mavis-agent', old);
    assert.match(hint, /MCode CLI 0\.8\.x 支持纯文字问答/u);
    assert.match(hint, /Mavis 仅支持 Owner 在单个可写工作区的开发任务/u);
    assert.match(hint, /不会自动改发 Codex/u);
    assert.equal(executorHint('custom-id', old), old);
  });
  it('keeps old and new MiniMax executor snapshots on one display name without relabelling other executors', () => {
    assert.equal(executorLabel('mavis-agent'), 'MiniMax Code');
    assert.equal(executorLabel('mavis-agent', 'Mavis'), harnessLabels.minimax);
    assert.equal(executorLabel('mavis-agent', 'MCode'), harnessLabels.minimax);
    assert.equal(executorLabel('custom-id', 'Mavis'), 'Mavis');
  });
  it('locks alternate settings entry points after a harness change, but not for an ordinary rename', () => {
    assert.equal(harnessReadOnly(false, fleet, false), true);
    assert.equal(harnessReadOnly(true, fleet, false), false);
    assert.equal(harnessReadOnly(true, child, false), true);
    assert.equal(harnessReadOnly(true, undefined, false), true);
    assert.equal(harnessReadOnly(true, fleet, true), true);
    const stopped = { ...primary, connected: false, running: false };
    const before = { ...fleet, bots: [stopped] };
    const edit = buildBotEdit(before, stopped, stopped.name, 'minimax');
    const switched = { ...stopped, harness: 'minimax' } as const;
    assert.throws(() => checkBotReceipt(before, edit, { ...before, bots: [switched] }));
    const after = checkBotReceipt(before, edit, { ...before, bots: [{ ...switched, pinned: true }] });
    assert.equal(harnessReadOnly(true, after.snapshot, false), true);
    const rename = buildBotEdit(before, stopped, '新名称', stopped.harness);
    const renamed = checkBotReceipt(before, rename, { ...before, bots: [{ ...stopped, name: '新名称' }] });
    assert.equal(harnessReadOnly(true, renamed.snapshot, false), false);
  });
  it('accepts a single-profile child and rejects ambiguous, cross-window and mixed snapshots', () => {
    assert.equal(readFleet(child), child);
    assert.throws(() => readFleet(fleet, child));
    const hosted = { ...child, bots: fleet.bots };
    assert.equal(readFleet(hosted), hosted);
    assert.throws(() => readFleet(hosted, fleet));
    assert.throws(() => buildBotEdit(hosted, primary, '改名', 'codex'));
    assert.throws(() => readFleet({ ...child, bots: [secondary, { ...secondary, id: 'b'.repeat(32) }] }));
    assert.throws(() => readFleet({ ...child, canManage: true }));
    assert.throws(() => readFleet({ ...fleet, bots: [primary, primary] }));
    assert.throws(() => readFleet({ ...fleet, bots: [{ ...primary, harness: 'constructor' }] }));
    assert.throws(() => buildBotEdit(child, secondary, '新名字', 'minimax'), /主机器人/u);
  });

  it('only sends the selected profile and revision; separates a rename from a harness change', () => {
    assert.deepEqual(buildBotEdit(fleet, primary, ' 改名 ', 'codex'), {
      command: 'botFleet.edit', payload: { id: 'default', revision: 'a', name: '改名', harness: 'codex' },
    });
    assert.throws(() => buildBotEdit(fleet, primary, '改名', 'minimax'), /停止 Bridge/u);
    assert.throws(() => buildBotEdit(fleet, { ...secondary, revision: 'old' }, '开发', 'codex'), /配置已变化/u);
    assert.throws(() => buildBotEdit(fleet, undefined, '未授权', 'custom'));
    const custom = { ...primary, harness: 'custom' } as const;
    assert.equal(buildBotEdit({ ...fleet, bots: [custom] }, custom, '自定义', 'custom').command, 'botFleet.edit');
    assert.deepEqual(buildBotEdit(fleet, undefined, '  Cafe\u0301 ', 'minimax'), {
      command: 'botFleet.create', payload: { name: 'Café', harness: 'minimax' },
    });
    for (const name of ['', '  ', 'minimax', '研发', '过长'.repeat(17), 'a=b', 'a#b', '<a>', 'a\u202eb', 'a\r\nb']) {
      assert.throws(() => buildBotEdit(fleet, undefined, name, 'codex'));
    }
    const full = { ...fleet, bots: Array.from({ length: 16 }, (_, n) => ({ ...primary, id: n.toString(16).padStart(32, '0') })) };
    assert.throws(() => buildBotEdit(full, undefined, '其他', 'claude'), /16/u);
  });

  it('never treats unchanged, unrelated or wrong-harness replies as confirmations', () => {
    const create = buildBotEdit(fleet, undefined, '第三个', 'claude');
    assert.throws(() => checkBotReceipt(fleet, create, fleet));
    const third = { ...secondary, name: '第三个', id: 'c'.repeat(32) };
    assert.throws(() => checkBotReceipt(fleet, create, { ...fleet, bots: [...fleet.bots, third] }));
    const edited = buildBotEdit(fleet, secondary, '新名称', 'claude');
    assert.throws(() => checkBotReceipt(fleet, edited, fleet));
    const cancel = checkBotReceipt(fleet, { command: 'botFleet.configure', payload: { id: primary.id, revision: primary.revision } }, fleet);
    assert.match(cancel.message, /没有变化/u);
    const setup = { command: 'botFleet.configure', payload: { id: secondary.id, revision: secondary.revision } } as const;
    const incomplete = checkBotReceipt(fleet, setup, { ...fleet, bots: [primary, { ...secondary, revision: 'new' }] });
    assert.match(incomplete.message, /尚未齐全/u);
    assert.throws(() => checkBotReceipt(fleet, setup, { ...fleet, bots: [primary, { ...secondary, revision: 'unavailable' }] }));
    assert.throws(() => checkBotReceipt(fleet, { command: 'botFleet.open', payload: { id: secondary.id } }, 'ok'));
    const added = checkBotReceipt(fleet, create, { ...fleet, bots: [...fleet.bots, { ...third, harness: 'claude' }] });
    assert.match(added.message, /配置接入.*切换机器人/u);
  });

  it('keeps process, connection and damaged configuration distinct', () => {
    assert.equal(botStatus(secondary).feishu, '待接入');
    assert.deepEqual(botStatus({ ...primary, connected: false }), { bridge: '运行中', feishu: '未确认' });
    const damaged = { ...secondary, revision: 'unavailable' };
    assert.equal(canOpenBot(damaged), false);
    assert.deepEqual(botStatus(damaged), { bridge: '未确认', feishu: '未确认' });
  });
});
