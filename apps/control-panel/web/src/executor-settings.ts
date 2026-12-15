import type { PanelSettingsStateContract as Settings } from '@codex-im-suite/contracts/panel-settings';

export const executorChoices = [
  { id: 'codex', label: 'Codex', mention: '@codex' },
  { id: 'deepseek-harness', label: 'DeepSeek Harness', mention: '@dsh' },
  { id: 'mavis-agent', label: 'MiniMax Code', mention: '@minimax' },
  { id: 'claude-cli', label: 'Claude CLI', mention: '@claude' },
] as const;
export type ExecutorId = typeof executorChoices[number]['id'];
type Route = Pick<Settings, 'defaultExecutorId' | 'enabledExecutorIds' | 'runtimeBackend'>;
type RuntimeReport = {
  protocol: string;
  updatedAt: string;
  executors: { id: string; enabled: boolean; configSchema?: Record<string, unknown> }[];
};

// Only the native host can match a report to this Bridge generation and check
// local decryption. Neither fact proves that a model request has succeeded.
export function dshCredentialStatus(settings: Route & Pick<Settings, 'dshModel' | 'dshApiKeySet'>,
  report: RuntimeReport | undefined, bridgeStatus?: string) {
  const status = (summary: string, detail: string, warning = true) => ({ summary, detail, warning });
  const entries = report?.protocol === 'executor-runtime/v1' && Array.isArray(report.executors)
    ? report.executors.filter(item => item?.id === 'deepseek-harness') : [];
  const entry = entries.length === 1 ? entries[0] : undefined;
  const schema = entry?.configSchema?.protocol === 'dsh_headless' ? entry.configSchema : undefined;
  const current = bridgeStatus === 'ok' && Number.isFinite(Date.parse(report?.updatedAt ?? ''))
    && typeof schema?.credentialRestartRequired === 'boolean' ? schema : undefined;
  const { enabled, invalid } = executorSelection(settings);
  const restart = '核对修改后，点「保存并重启 Bridge」应用到当前机器人。';
  if (settings.dshApiKeySet === false && current?.configured === true)
    return status('凭证已清除 · 待重启', '当前进程仍可能使用旧凭证。' + restart);
  if (invalid || typeof settings.dshApiKeySet !== 'boolean')
    return status('凭证状态待核实', '请刷新本机面板，核对当前机器人的配置。');
  if (!enabled.includes('deepseek-harness'))
    return current && entry?.enabled === true
      ? status('待停用', '运行报告显示仍已启用。' + restart)
      : status('未选择', '勾选 DeepSeek Harness 后，保存并重启当前机器人的 Bridge。', false);
  if (current?.installed === false)
    return status('未检测到执行器', '请在本机安装带命令行入口的 DeepSeek Harness 桌面版，再重启当前机器人的 Bridge。');
  if (schema?.credentialLocalOnly === true)
    return status('仅限本地模型', '当前配置禁止访问 DeepSeek 云端模型。重新填写密钥无法解除此限制。');
  if (!settings.dshApiKeySet)
    return status('待配置本机凭证', '先绑定飞书应用，再点「配置模型接入」填写一次模型密钥。不会沿用桌面登录或其他机器人的凭证。');
  if (schema?.credentialReadable === false)
    return status('本机凭证无法读取', '请核对 Windows 账号和机器人绑定，必要时点「管理本机凭证」重新配置。');
  if (bridgeStatus === 'warning')
    return status('Bridge 未运行', '凭证已保存在本机。请先启动当前机器人的 Bridge，再核对运行报告。', false);
  if (bridgeStatus === 'ok' && entries.length === 0 && report?.protocol === 'executor-runtime/v1' && report.executors?.length)
    return status('尚无运行报告', '运行报告中没有 DeepSeek Harness。如果刚勾选了它，' + restart);
  if (current && (current.configured === false || entry?.enabled === false))
    return status('未加载凭证 · 待重启', '本机已保存凭证，当前 Bridge 尚未加载，无需重复填写。' + restart);
  const model = current?.model;
  const name = model === 'deepseek-flash' ? 'Flash' : model === 'deepseek-v4-pro' ? 'V4 Pro' : undefined;
  if (name && model !== (settings.dshModel || 'deepseek-flash'))
    return status('模型待应用', '当前 Bridge 报告的模型是 ' + name + '。' + restart);
  if (current?.credentialRestartRequired)
    return status('配置有变化 · 待重启', 'Bridge 启动后配置有更新，无法确认当前进程使用的是最新凭证。' + restart);
  if (!current || current.configured !== true || current.installed !== true || entry?.enabled !== true ||
      current.credentialReadable !== true || !name)
    return status('运行状态待核实', '凭证已保存在本机。请刷新面板，核对当前机器人的 Bridge 运行报告。');
  return status('本机凭证可读取', '本机器人自动使用本机凭证，无需重复填写。模型是否接受凭证，以实际任务回执为准。', false);
}

export function isExecutor(value: string): value is ExecutorId {
  return executorChoices.some(choice => choice.id === value);
}

/** Absence means legacy routing. Only explicit edits convert it to an allow-list. */
export function executorSelection(settings: Route) {
  const { enabledExecutorIds, defaultExecutorId, runtimeBackend } = settings;
  const legacy = !enabledExecutorIds;
  const selected = isExecutor(defaultExecutorId) ? defaultExecutorId : undefined;
  const preferred: ExecutorId = selected ?? (runtimeBackend === 'claude' ? 'claude-cli' : 'codex');
  const ids = legacy ? selected ? [selected] : runtimeBackend === 'auto' || defaultExecutorId ? [] : [preferred]
    : enabledExecutorIds.split(',');
  const invalid = !legacy && (!!defaultExecutorId && (!selected || !ids.includes(selected)) ||
    ids.some(id => !isExecutor(id)) || new Set(ids).size !== ids.length);
  return { selected, preferred, legacy, invalid, enabled: ids.filter(isExecutor) };
}

export function editExecutor(settings: Route, id: ExecutorId, operation: 'enable' | 'disable' | 'default') {
  const { selected, invalid, enabled } = executorSelection(settings);
  if (invalid || settings.defaultExecutorId === 'deepseek') throw new Error('请先核对当前机器人的执行器配置。');
  if (operation === 'disable' && (selected === id || enabled.length === 1)) {
    throw new Error('请先设置其他默认执行器。');
  }
  const next = new Set(enabled);
  if (operation === 'disable') next.delete(id);
  else next.add(id);
  return {
    enabledExecutorIds: executorChoices.map(e => e.id).filter(item => next.has(item)).join(','),
    defaultExecutorId: operation === 'default' ? id : selected ?? '',
  };
}

export function routeChanges(settings: Route & Pick<Settings, 'dshModel'>, touched: ReadonlySet<string>,
  local: boolean, locked: boolean, savedDefault: string) {
  const edited = touched.has('enabledExecutorIds') || touched.has('defaultExecutorId');
  const modelChanged = touched.has('dshModel');
  if (!edited && !modelChanged) return {};
  if (!local || savedDefault === 'deepseek') throw new Error('请在本机面板核对当前机器人的执行器。');
  if (modelChanged && !['', 'deepseek-flash', 'deepseek-v4-pro'].includes(settings.dshModel)) {
    throw new Error('请选择受支持的 DeepSeek Harness 模型。');
  }
  const { selected, invalid, legacy } = executorSelection(settings);
  if (edited && (invalid || !selected || legacy)) throw new Error('请先选择一个已启用的执行器作为默认。');
  if (edited && locked && selected !== savedDefault) throw new Error('请在主面板「机器人管理」中更换默认执行器。');
  return {
    ...(edited && { enabledExecutorIds: settings.enabledExecutorIds, defaultExecutorId: selected }),
    ...(edited && !locked && { runtimeBackend: selected === 'claude-cli' ? 'claude' : 'codex' }),
    ...(modelChanged && { dshModel: settings.dshModel }),
  };
}

// Neither another executor's settings nor an untouched password belongs in a model update.
export function codexChanges(settings: Settings, touched: ReadonlySet<string>) {
  const entries = Object.entries(settings).filter(([key]) =>
    touched.has(key) && /^(?:codex|localAi|ollama)/u.test(key) && !/ApiKey(?:Value|Set|Masked)$/u.test(key));
  return {
    ...Object.fromEntries(entries),
    ...(touched.has('codexApiKeyAction') && settings.codexApiKeyAction === 'set' && { codexApiKeyValue: settings.codexApiKeyValue }),
    ...(touched.has('localAiApiKeyAction') && settings.localAiApiKeyAction === 'set' && { localAiApiKeyValue: settings.localAiApiKeyValue }),
  };
}

export function savedSessionExecutor(defaults: unknown, sessionId: string) {
  if (!sessionId || !defaults || typeof defaults !== 'object' || Array.isArray(defaults)) return null;
  if (!Object.hasOwn(defaults, sessionId)) return '';
  const value = (defaults as Record<string, unknown>)[sessionId];
  return typeof value === 'string' && isExecutor(value) ? value : null;
}

export function sessionExecutorReceipt(value: unknown, sessionId: string, executorId: string) {
  const data = value as { ok?: boolean; sessionId?: string; executorId?: string; sessionDefaults?: Record<string,string> } | null;
  if (!sessionId || (executorId && !isExecutor(executorId)) || data?.ok !== true || data.sessionId !== sessionId ||
      data.executorId !== executorId || savedSessionExecutor(data.sessionDefaults, sessionId) !== executorId) {
    throw new Error('会话执行器回执不匹配，请刷新核对。');
  }
}
