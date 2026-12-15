import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PanelState } from './main.js';
import { executorDirectory, executorModel, scheduleSummary, serviceAttention, serviceInventory, serviceTarget,
  visibleNodes, type ServiceUnit } from './service-workspace-model.js';

type State = Parameters<typeof serviceInventory>[0];
function bot(defaultExecutorId: string, enabledExecutorIds = defaultExecutorId): State {
  return {
    settings: { defaultExecutorId, enabledExecutorIds, runtimeBackend: 'codex',
      codexModelSource: 'official', codexRoutingMode: 'manual', dshModel: 'deepseek-flash' } as PanelState['settings'],
    services: [
      { id: 'bridge', title: 'Bridge', status: 'ok', connection: 'connected', detail: '' },
      ...['codex', 'localLlm', 'version'].map(id => ({ id, title: id, status: 'error' as const, detail: '未检测到' })),
    ],
    executors: { protocol: 'executor-runtime/v1', updatedAt: '2026-12-15T03:00:00Z', executors: [], sessionDefaults: {} },
  };
}
const unit = (unitId: string, kind = 'tool') => ({ unitId, kind, enabled: true, actions: [] } as unknown as ServiceUnit);

test('a DeepSeek bot does not inherit Codex problems, and a disconnected WS still requires attention', () => {
  const state = bot('deepseek-harness');
  state.settings.codexModelSource = 'local_api';
  assert.deepEqual(serviceAttention(state), []);
  state.services[0].connection = 'disconnected';
  assert.deepEqual(serviceAttention(state).map(item => item.id), ['bridge']);
  assert.equal(executorModel('deepseek-harness', state.settings), 'DeepSeek Flash');
  const units = [unit('service.bridge', 'service'), unit('service.codex'), unit('service.localLlm', 'service'),
    unit('tool.larkCli'), unit('service.feishuCli'), unit('mcp.test', 'mcp'), unit('tool.aibridge'), unit('future-service', 'service')];
  const inventory = serviceInventory(state, units);
  assert.equal(inventory.bridge, units[0]);
  assert.deepEqual(inventory.current.map(u => u.unitId), ['tool.larkCli', 'future-service']);
  assert.deepEqual(inventory.optional.map(u => u.unitId), ['service.codex','service.localLlm','tool.aibridge']);
  assert.deepEqual(inventory.legacy.map(u => u.unitId), ['service.feishuCli']);
});

test('local API is an optional model source even when Codex is a secondary executor', () => {
  const state = bot('deepseek-harness', 'codex,deepseek-harness');
  assert.deepEqual(serviceAttention(state).map(s => s.id), ['codex']);
  state.settings.codexRoutingMode = 'auto_failover';
  state.settings.codexApiFallbackChain = 'official, external_api';
  assert.deepEqual(serviceAttention(state).map(s => s.id), ['codex']);
  state.settings.codexApiFallbackChain = 'external_api, local_api';
  assert.deepEqual(serviceAttention(state).map(s => s.id), ['codex', 'localLlm']);
});

test('configuration, stale reports, duplicate entries and legacy model bindings stay separate', () => {
  const state = bot('mavis-agent');
  state.executors.defaultExecutorId = 'codex';
  const entry = { id: 'codex', enabled: true } as PanelState['executors']['executors'][number];
  state.executors.executors = [entry, { ...entry, id: 'codex-oss-ollama' }];
  const directory = executorDirectory(state);
  assert.equal(directory.primaryLabel, 'MiniMax Code');
  assert.equal(directory.rows.find(row => row.primary)?.report, undefined);
  assert.equal(directory.rows.find(row => row.id === 'codex')?.saved, false);
  assert.deepEqual(directory.compatibility.map(item => item.id), ['codex-oss-ollama']);
  state.executors.executors.push({ ...entry, enabled: false });
  assert.equal(executorDirectory(state).rows.find(row => row.id === 'codex')?.report, undefined);
  state.executors.updatedAt = '';
  assert.deepEqual(executorDirectory(state).reports, []);
  assert.equal(executorDirectory(bot('deepseek', '')).primaryLabel, 'DeepSeek API（旧版）');
});

test('node navigation cannot invent real remote targets and compatibility URLs select the right tab', () => {
  const nodes = [{ kind: 'fake', nodeId: 'fake-remote' }, { kind: 'local', nodeId: 'local' }, { kind: 'remote', nodeId: 'real' }];
  assert.deepEqual(visibleNodes({ nodes } as PanelState['nodes']).map(n => n.nodeId), ['local','real']);
  assert.deepEqual(serviceTarget('nodes'), { tab: 'nodes', unitId: '' });
  assert.deepEqual(serviceTarget('executors'), { tab: 'executors', unitId: '' });
  assert.deepEqual(serviceTarget('service.bridge'), { tab: 'services', unitId: 'service.bridge' });
});

test('reading the schedule store is different from a control connection, and an unknown count is not zero', () => {
  const tasks: PanelState['scheduledTasks'] = { available: true, error: '', status: {}, items: [] };
  assert.equal(scheduleSummary(tasks).label, '控制未确认');
  assert.equal(scheduleSummary(tasks).detail, '任务数量未上报');
  tasks.status.capabilities = { runNow: false };
  assert.equal(scheduleSummary(tasks).label, '仅可查询和管理');
  tasks.status.capabilities.runNow = true;
  assert.equal(scheduleSummary(tasks).label, '控制已连接');
  tasks.available = false;
  assert.equal(scheduleSummary(tasks).label, '未读到状态');
});
