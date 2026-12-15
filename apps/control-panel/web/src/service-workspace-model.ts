import type { RuntimeUnitContract } from '@codex-im-suite/contracts/control-api';
import type { PanelState } from './main.js';
import type { ServiceTabId } from './panel-navigation.js';
import { executorLabel } from './bot-fleet-view-model.js';
import { inferCodexSourceStrategy } from './codex-model-settings.js';
import { executorChoices, executorSelection, isExecutor, type ExecutorId } from './executor-settings.js';
import { connectionStatus } from './workbench-model.js';

export type ServiceUnit = RuntimeUnitContract<PanelState['services'][number]['status']>;

export function serviceTarget(target = ''): { tab: ServiceTabId; unitId: string } {
  if (target === 'nodes' || target === 'executors') return { tab: target, unitId: '' };
  return { tab: 'services', unitId: target === 'services' ? '' : target };
}

type Settings = PanelState['settings'];
type Report = PanelState['executors'];
type Executor = Report['executors'][number];
type ServiceState = Pick<PanelState, 'settings' | 'services' | 'executors'>;

/** Only use a single, well-formed observation. Runtime reports can outlive a restart. */
function reportRows(report?: Report) {
  if (report?.protocol !== 'executor-runtime/v1' || !Number.isFinite(Date.parse(report.updatedAt))
      || !Array.isArray(report.executors)) return [];
  const unique = new Map<string, Executor | null>();
  for (const item of report.executors) {
    if (typeof item?.id !== 'string' || !item.id) continue;
    unique.set(item.id, unique.has(item.id) || typeof item.enabled !== 'boolean' ? null : item);
  }
  return [...unique.values()].filter((item): item is Executor => item !== null);
}

export function executorDirectory({ settings, executors }: Pick<ServiceState, 'settings' | 'executors'>) {
  const { legacy, invalid, enabled, selected } = executorSelection(settings);
  const reports = reportRows(executors);
  const primary = settings.defaultExecutorId || '';
  const implicit = legacy && !selected && !settings.defaultExecutorId;
  const rows = executorChoices.map(choice => {
    const report = reports.find(item => item.id === choice.id);
    const saved = invalid || (implicit && settings.runtimeBackend === 'auto') ? undefined : enabled.includes(choice.id);
    const relevant = saved === true || report?.enabled === true || primary === choice.id;
    return { ...choice, saved, relevant, report, primary: primary === choice.id };
  });
  return {
    rows, legacy, invalid, primary, primaryLabel: invalid ? '配置待核对' : primary ? executorLabel(primary) :
      implicit && settings.runtimeBackend !== 'auto' && enabled.length === 1 ? executorLabel(enabled[0]) + '（沿用）' : '自动选择',
    compatibility: reports.filter(item => !isExecutor(item.id)),
    reports, implicit,
  };
}

export function localModelSelected(settings: Settings) {
  const strategy = inferCodexSourceStrategy(settings);
  if (strategy !== 'auto_failover') return strategy === 'local_api';
  const chain = (settings.codexApiFallbackChain ?? '').split(',').map(s => s.trim())
    .filter(s => ['local_api', 'external_api', 'official'].includes(s));
  return !chain.length || chain.includes('local_api');
}

export function executorModel(id: ExecutorId, settings: Settings, report?: Executor) {
  if (id === 'deepseek-harness')
    return settings.dshModel === 'deepseek-v4-pro' ? 'DeepSeek V4 Pro' : settings.dshModel && settings.dshModel !== 'deepseek-flash'
      ? '模型待核对' : 'DeepSeek Flash';
  if (id === 'claude-cli') return '跟随 Claude CLI';
  if (id === 'mavis-agent') return report?.configSchema?.protocol === 'mcode-exec/v1' ? '跟随客户端 · 仅文字问答' : '跟随 MiniMax 客户端';
  const source = inferCodexSourceStrategy(settings);
  if (source === 'auto_failover') return '按配置切换模型来源';
  if (source === 'local_api') return '本地 API · ' + (settings.localAiModel || '默认模型');
  return (source === 'external_api' ? '外部 API' : '官方 Codex') + (settings.codexModel ? ' · ' + settings.codexModel : '');
}

function codexInUse(state: ServiceState) {
  const { rows, implicit, invalid } = executorDirectory(state);
  if (invalid) return false;
  const row = rows.find(item => item.id === 'codex');
  return row?.saved === true || (implicit && state.settings.runtimeBackend === 'auto' && row?.report?.enabled === true);
}

/** An unused local API, an inactive CLI or the Git tree cannot block another harness. */
export function serviceAttention(state: ServiceState) {
  const connection = connectionStatus(state.services);
  const codex = codexInUse(state);
  return state.services.filter(service => {
    if (service.id === 'bridge') return service.status === 'error' || service.status === 'warning' || connection.ws === '已断开';
    if (service.id === 'codex') return codex && service.status === 'error';
    if (service.id === 'localLlm') return codex && localModelSelected(state.settings) && service.status === 'error';
    return service.id !== 'version' && service.status === 'error';
  });
}

export function serviceInventory(state: ServiceState, units: ServiceUnit[]) {
  const codex = codexInUse(state);
  const current: ServiceUnit[] = [], optional: ServiceUnit[] = [], legacy: ServiceUnit[] = [];
  const bridge = units.find(u => u.unitId === 'service.bridge' && u.kind === 'service');
  for (const u of units) {
    if (u.unitId === 'service.bridge' || !['tool', 'service'].includes(u.kind)) continue;
    if (u.unitId === 'service.feishuCli') legacy.push(u);
    else if (!u.enabled || (u.unitId === 'service.codex' && !codex)
      || (u.unitId === 'service.localLlm' && !(codex && localModelSelected(state.settings)))
      || (u.unitId === 'tool.aibridge' && !u.actions.some(action => action.enabled))) optional.push(u);
    else current.push(u);
  }
  return { bridge, current, optional, legacy };
}

export function scheduleSummary(tasks: PanelState['scheduledTasks']) {
  if (!tasks?.available) return { label: '未读到状态', detail: tasks?.error || '请刷新后重试。', tone: 'warn' };
  const counts = tasks.status?.counts;
  const detail = counts && Number.isInteger(counts.total) && Number.isInteger(counts.enabled)
    ? '已启用 ' + counts.enabled + ' / ' + counts.total + (Number.isInteger(counts.running) ? ' · 运行中 ' + counts.running : '')
    : '任务数量未上报';
  const ready = tasks.status?.capabilities?.runNow;
  return { detail, label: ready === true ? '控制已连接' : ready === false ? '仅可查询和管理' : '控制未确认',
    tone: ready === true ? 'ok' : ready === false && counts?.enabled ? 'warn' : 'idle' };
}

export function visibleNodes(snapshot: PanelState['nodes']) {
  return (snapshot?.nodes ?? []).filter(node => node.kind === 'local' || node.kind === 'remote');
}
