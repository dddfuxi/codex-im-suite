import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type {
  PanelSettingChangeContract,
  PanelSettingDescriptorContract,
  PanelSettingsScalar,
  PanelSettingsSnapshotContract,
  PanelSettingsUpdateReceiptContract,
} from '@codex-im-suite/contracts/panel-settings';
import type { PanelSettingsHost } from 'claude-to-im/host';
import { DEFAULT_MODEL_API_TOOL_STEP_LIMIT, MAX_MODEL_API_TOOL_STEP_LIMIT } from '@codex-im-suite/contracts/model-api';

import { CONFIG_PATH, loadConfig, normalizeExecutorId, readEnvEntries, type Config } from './config.js';
import { writeUtf8TextAtomic } from './atomic-text-file.js';
import { readBoundedIsolationFile } from './artifacts/isolation-lease.js';

interface PanelSettingDefinition extends PanelSettingDescriptorContract {
  envKeys: string[];
  read: (config: Config, env: Map<string, string>) => PanelSettingsScalar;
  normalize?: (value: PanelSettingsScalar) => PanelSettingsScalar;
}

const enumValue = (values: readonly string[]) => (value: PanelSettingsScalar): string => {
  if (typeof value !== 'string') throw new Error('值必须是字符串');
  const normalized = value.trim().toLowerCase();
  if (!values.includes(normalized)) throw new Error(`允许值：${values.join('、')}`);
  return normalized;
};

const boundedInteger = (minimum: number, maximum: number) => (value: PanelSettingsScalar): number => {
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`必须是 ${minimum}–${maximum} 的整数`);
  }
  return number;
};

const booleanValue = (value: PanelSettingsScalar): boolean => {
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'on', 'yes', '开启', '启用', '是'].includes(normalized)) return true;
  if (['false', '0', 'off', 'no', '关闭', '禁用', '否'].includes(normalized)) return false;
  throw new Error('值必须是布尔值');
};

function normalizedText(value: PanelSettingsScalar): string {
  if (typeof value !== 'string') throw new Error('值必须是字符串');
  const text = value.trim();
  if (/\r|\n|\0/u.test(text)) throw new Error('值不能包含换行或空字符');
  return text;
}

function absolutePath(value: PanelSettingsScalar): string {
  const text = normalizedText(value);
  if (!text || !path.isAbsolute(text)) throw new Error('必须提供绝对路径');
  return path.normalize(text);
}

function absolutePathList(value: PanelSettingsScalar): string {
  const items = normalizedText(value).split(';').map((item) => item.trim()).filter(Boolean);
  if (items.length === 0 || items.some((item) => !path.isAbsolute(item))) {
    throw new Error('必须提供用分号分隔的绝对路径');
  }
  return [...new Set(items.map((item) => path.normalize(item)))].join(';');
}

function safeHttpUrl(value: PanelSettingsScalar): string {
  const text = normalizedText(value);
  if (!text) return '';
  let parsed: URL;
  try { parsed = new URL(text); } catch { throw new Error('必须是有效的 HTTP(S) 地址'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('只允许不含凭据的 HTTP(S) 地址');
  }
  return text.replace(/\/$/u, '');
}

const SETTINGS: readonly PanelSettingDefinition[] = [
  { key: 'defaultWorkDir', label: '默认工作目录', group: '路径', type: 'path', writable: true, restartRequired: true, envKeys: ['CTI_DEFAULT_WORKDIR'], read: (c) => c.defaultWorkDir, normalize: absolutePath },
  { key: 'allowedRoots', label: '允许的工作区根目录', group: '路径', type: 'path_list', writable: true, restartRequired: true, envKeys: ['CTI_ALLOWED_WORKSPACE_ROOTS'], read: (c) => (c.allowedWorkspaceRoots || []).join(';'), normalize: absolutePathList },
  { key: 'memoryRepo', label: '记忆仓库目录', group: '路径', type: 'path', writable: true, restartRequired: true, envKeys: ['CTI_MEMORY_REPO_DIR'], read: (c) => c.memoryRepoDir || '', normalize: absolutePath },
  { key: 'additionalDirs', label: 'Codex 附加目录', group: '路径', type: 'path_list', writable: false, restartRequired: true, envKeys: [], read: (c) => (c.codexAdditionalDirectories || []).join(';') },
  { key: 'ollamaModelsDir', label: 'Ollama 模型目录', group: '路径', type: 'path', writable: true, restartRequired: true, envKeys: ['CTI_OLLAMA_MODELS_DIR', 'OLLAMA_MODELS'], read: (_c, env) => env.get('CTI_OLLAMA_MODELS_DIR') || env.get('OLLAMA_MODELS') || '', normalize: absolutePath },

  { key: 'replyStyleHint', label: '回复风格', group: '回复与执行', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_REPLY_STYLE_HINT'], read: (c) => c.replyStyleHint || '', normalize: normalizedText },
  { key: 'bridgeProcessingTimeoutMs', label: '整轮任务限时（毫秒）', group: '回复与执行', type: 'number', writable: true, restartRequired: true, minimum: 1, maximum: 1_800_000, envKeys: ['CTI_BRIDGE_PROCESSING_TIMEOUT_MS'], read: (c) => c.bridgeProcessingTimeoutMs ?? '', normalize: boundedInteger(1, 1_800_000) },
  { key: 'defaultExecutorId', label: '默认执行器', group: '回复与执行', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_DEFAULT_EXECUTOR_ID'], read: (c) => c.defaultExecutorId || '', normalize: (value) => { const text = normalizedText(value); if (!text) return ''; const result = normalizeExecutorId(text); if (!result) throw new Error('执行器 ID 只能包含字母、数字、点、下划线和短横线'); return result; } },
  { key: 'runtimeBackend', label: 'Bridge 运行引擎', group: '回复与执行', type: 'enum', writable: false, restartRequired: true, envKeys: [], read: (c) => c.runtime },
  { key: 'safetyPolicyProfile', label: '安全策略档位', group: '回复与执行', type: 'enum', writable: true, restartRequired: true, enumValues: ['strict', 'balanced', 'fluent'], envKeys: ['CTI_SAFETY_POLICY_PROFILE'], read: (c) => c.safetyPolicyProfile || 'balanced', normalize: enumValue(['strict', 'balanced', 'fluent']) },

  { key: 'localAiKind', label: '本地 AI 类型', group: '本地 AI', type: 'enum', writable: true, restartRequired: true, enumValues: ['ollama', 'lmstudio', 'vllm', 'openai-compatible', 'custom'], envKeys: ['CTI_LOCAL_AI_KIND'], read: (c) => c.localAiKind || 'ollama', normalize: enumValue(['ollama', 'lmstudio', 'vllm', 'openai-compatible', 'custom']) },
  { key: 'localAiBaseUrl', label: '本地 AI 地址', group: '本地 AI', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_LOCAL_AI_BASE_URL', 'CTI_OLLAMA_BASE_URL'], read: (c) => c.localAiBaseUrl || c.ollamaBaseUrl || '', normalize: safeHttpUrl },
  { key: 'localAiModel', label: '本地 AI 模型', group: '本地 AI', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_LOCAL_AI_MODEL', 'CTI_OLLAMA_MODEL'], read: (c) => c.localAiModel || c.ollamaModel || '', normalize: normalizedText },
  { key: 'localAiTimeoutMs', label: '本地 AI 超时（毫秒）', group: '本地 AI', type: 'number', writable: true, restartRequired: true, minimum: 1000, maximum: 600000, envKeys: ['CTI_LOCAL_AI_TIMEOUT_MS', 'CTI_OLLAMA_TIMEOUT_MS'], read: (c) => c.localAiTimeoutMs || c.ollamaTimeoutMs || 45000, normalize: boundedInteger(1000, 600000) },
  { key: 'localAiApiKeySet', label: '本地 AI API Key', group: '本地 AI', type: 'secret_status', writable: false, restartRequired: true, envKeys: [], read: (c) => Boolean(c.localAiApiKey) },
  { key: 'localAiToolStepLimit', label: '本地模型工具步数上限', group: '本地 AI', type: 'number', writable: true, restartRequired: true, minimum: DEFAULT_MODEL_API_TOOL_STEP_LIMIT, maximum: MAX_MODEL_API_TOOL_STEP_LIMIT, envKeys: ['CTI_LOCAL_AI_TOOL_STEP_LIMIT'], read: (c) => c.localAiToolStepLimit ?? DEFAULT_MODEL_API_TOOL_STEP_LIMIT, normalize: boundedInteger(DEFAULT_MODEL_API_TOOL_STEP_LIMIT, MAX_MODEL_API_TOOL_STEP_LIMIT) },

  { key: 'codexModelSource', label: 'Codex 模型来源', group: 'Codex', type: 'enum', writable: true, restartRequired: true, enumValues: ['official', 'local_api', 'external_api'], envKeys: ['CTI_CODEX_MODEL_SOURCE'], read: (c) => c.codexModelSource || 'official', normalize: enumValue(['official', 'local_api', 'external_api']) },
  { key: 'codexRoutingMode', label: 'Codex 路由模式', group: 'Codex', type: 'enum', writable: true, restartRequired: true, enumValues: ['manual', 'auto_failover'], envKeys: ['CTI_CODEX_ROUTING_MODE'], read: (c) => c.codexRoutingMode || 'manual', normalize: enumValue(['manual', 'auto_failover']) },
  { key: 'codexApiFallbackChain', label: 'Codex 故障转移顺序', group: 'Codex', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_CODEX_API_FALLBACK_CHAIN'], read: (c) => (c.codexApiFallbackChain || []).join(','), normalize: (value) => { const values = normalizedText(value).split(',').map((v) => v.trim().toLowerCase()).filter(Boolean); const allowed = ['local_api', 'external_api', 'official']; if (!values.length || values.some((v) => !allowed.includes(v))) throw new Error(`只允许：${allowed.join('、')}`); return [...new Set(values)].join(','); } },
  { key: 'codexBaseUrl', label: 'Codex API 地址', group: 'Codex', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_CODEX_BASE_URL'], read: (c) => c.codexBaseUrl || '', normalize: safeHttpUrl },
  { key: 'codexModel', label: 'Codex 模型', group: 'Codex', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_CODEX_MODEL', 'CTI_CODEX_PASS_MODEL'], read: (c) => c.codexModel || '', normalize: normalizedText },
  { key: 'codexPassModel', label: '显式传递 Codex 模型', group: 'Codex', type: 'boolean', writable: false, restartRequired: true, envKeys: [], read: (c) => Boolean(c.codexPassModel) },
  { key: 'codexReasoningEffort', label: 'Codex 推理强度', group: 'Codex', type: 'enum', writable: true, restartRequired: true, enumValues: ['minimal', 'low', 'medium', 'high', 'xhigh'], envKeys: ['CTI_CODEX_REASONING_EFFORT'], read: (c) => c.codexReasoningEffort || 'low', normalize: enumValue(['minimal', 'low', 'medium', 'high', 'xhigh']) },
  { key: 'codexApiKeySet', label: 'Codex API Key', group: 'Codex', type: 'secret_status', writable: false, restartRequired: true, envKeys: [], read: (c) => Boolean(c.codexApiKey) },

  { key: 'memoryOptimizerEnabled', label: '启用记忆整理', group: '记忆整理', type: 'boolean', writable: true, restartRequired: true, envKeys: ['CTI_MEMORY_OPTIMIZER_ENABLED'], read: (c) => Boolean(c.memoryOptimizerEnabled), normalize: booleanValue },
  { key: 'memoryOptimizerIntervalDays', label: '记忆整理间隔（天）', group: '记忆整理', type: 'number', writable: true, restartRequired: true, minimum: 1, maximum: 365, envKeys: ['CTI_MEMORY_OPTIMIZER_INTERVAL_DAYS'], read: (c) => c.memoryOptimizerIntervalDays || 7, normalize: boundedInteger(1, 365) },
  { key: 'memoryOptimizerModelSource', label: '记忆整理模型来源', group: '记忆整理', type: 'enum', writable: true, restartRequired: true, enumValues: ['codex_primary', 'local_ai', 'external_api'], envKeys: ['CTI_MEMORY_OPTIMIZER_MODEL_SOURCE'], read: (c) => c.memoryOptimizerModelSource || 'codex_primary', normalize: enumValue(['codex_primary', 'local_ai', 'external_api']) },

  { key: 'decisionProvider', label: '结构化判断 Provider', group: 'Jev 判断', type: 'enum', writable: true, restartRequired: true, enumValues: ['off', 'jev'], envKeys: ['CTI_DECISION_PROVIDER'], read: (c) => c.decisionProvider || 'off', normalize: enumValue(['off', 'jev']) },
  { key: 'decisionMode', label: '判断接入模式', group: 'Jev 判断', type: 'enum', writable: true, restartRequired: true, enumValues: ['off', 'shadow', 'assist'], envKeys: ['CTI_DECISION_MODE'], read: (c) => c.decisionMode || 'off', normalize: enumValue(['off', 'shadow', 'assist']) },
  { key: 'decisionResponseMode', label: '判断触发模式', group: 'Jev 判断', type: 'enum', writable: true, restartRequired: true, enumValues: ['off', 'explicit', 'auto'], envKeys: ['CTI_DECISION_RESPONSE_MODE'], read: (c) => c.decisionResponseMode || 'off', normalize: enumValue(['off', 'explicit', 'auto']) },
  { key: 'decisionBaseUrl', label: 'Decisions API 地址', group: 'Jev 判断', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_DECISION_BASE_URL'], read: (c) => c.decisionBaseUrl || 'https://openrouter.ai/api/alpha/decisions', normalize: safeHttpUrl },
  { key: 'decisionModel', label: 'Jev 模型', group: 'Jev 判断', type: 'string', writable: true, restartRequired: true, envKeys: ['CTI_DECISION_MODEL'], read: (c) => c.decisionModel || 'typesafe/jev-1.13', normalize: normalizedText },
  { key: 'decisionTimeoutMs', label: 'Jev 超时（毫秒）', group: 'Jev 判断', type: 'number', writable: true, restartRequired: true, minimum: 500, maximum: 60000, envKeys: ['CTI_DECISION_TIMEOUT_MS'], read: (c) => c.decisionTimeoutMs || 8000, normalize: boundedInteger(500, 60000) },
  { key: 'decisionApiKeySet', label: 'Jev API Key', group: 'Jev 判断', type: 'secret_status', writable: false, restartRequired: true, envKeys: [], read: (c) => Boolean(c.decisionApiKey) },
  { key: 'lightChatRouterProvider', label: '轻聊分流 Provider', group: '轻聊分流', type: 'enum', writable: true, restartRequired: true, enumValues: ['coordinator', 'jev'], envKeys: ['CTI_LIGHT_CHAT_ROUTER_PROVIDER'], read: (c) => c.lightChatRouterProvider || 'coordinator', normalize: enumValue(['coordinator', 'jev']) },
  { key: 'lightChatRouterMode', label: '轻聊分流模式', group: '轻聊分流', type: 'enum', writable: true, restartRequired: true, enumValues: ['off', 'shadow', 'assist'], envKeys: ['CTI_LIGHT_CHAT_ROUTER_MODE'], read: (c) => c.lightChatRouterMode || 'off', normalize: enumValue(['off', 'shadow', 'assist']) },
  { key: 'lightChatRouterTimeoutMs', label: '轻聊分流超时（毫秒）', group: '轻聊分流', type: 'number', writable: true, restartRequired: true, minimum: 500, maximum: 5000, envKeys: ['CTI_LIGHT_CHAT_ROUTER_TIMEOUT_MS'], read: (c) => c.lightChatRouterTimeoutMs || 1500, normalize: boundedInteger(500, 5000) },
] as const;

function readConfigText(configPath: string): string {
  const bytes = readBoundedIsolationFile(configPath, 1024 ** 2);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function versionOf(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function serializeValue(value: PanelSettingsScalar): string {
  return typeof value === 'boolean' ? String(value) : String(value);
}

function patchEnvText(content: string, entries: Map<string, string>): string {
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = content.slice(bom.length).split(/\r?\n/u);
  const touched = new Set<string>();
  const updated = lines.flatMap((line) => {
    const index = line.indexOf('=');
    if (index <= 0 || line.trimStart().startsWith('#')) return line;
    const key = line.slice(0, index).trim().toUpperCase();
    if (!entries.has(key)) return line;
    if (touched.has(key)) return [];
    touched.add(key);
    return `${key}=${entries.get(key)}`;
  });
  for (const [key, value] of entries) {
    if (!touched.has(key)) updated.push(`${key}=${value}`);
  }
  while (updated.length > 0 && updated.at(-1) === '') updated.pop();
  return `${bom}${updated.join(newline)}${newline}`;
}

function buildSnapshot(configPath: string): PanelSettingsSnapshotContract {
  const content = readConfigText(configPath);
  const env = new Map(readEnvEntries(content));
  const config = loadConfig({ configPath, requireExisting: true });
  if (content !== readConfigText(configPath)) throw new Error('设置读取期间已变更，请重新读取');
  return {
    protocol: 'cti-panel-settings-snapshot/v1',
    version: versionOf(content),
    generatedAt: new Date().toISOString(),
    settings: SETTINGS.map(({ envKeys: _envKeys, normalize: _normalize, read, ...descriptor }) => ({
      ...descriptor,
      value: read(config, env),
    })),
  };
}

function acquireLock(lockPath: string): () => void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let handle: number;
  try {
    handle = fs.openSync(lockPath, 'wx');
  } catch {
    throw new Error('设置文件正在被其他进程更新，请稍后重试');
  }
  return () => {
    try { fs.closeSync(handle); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  };
}

export function createPanelSettingsHost(options: { configPath?: string } = {}): PanelSettingsHost {
  const configPath = options.configPath || CONFIG_PATH;
  return {
    async list(input) {
      if (input.actor.role !== 'owner' || !input.actor.userId.trim()) throw new Error('panel_settings_owner_required');
      return buildSnapshot(configPath);
    },
    async update(input): Promise<PanelSettingsUpdateReceiptContract> {
      if (input.actor.role !== 'owner' || !input.actor.userId.trim()) throw new Error('panel_settings_owner_required');
      if (!Array.isArray(input.changes) || input.changes.length < 1 || input.changes.length > 10) {
        throw new Error('每次必须修改 1–10 个设置');
      }
      const release = acquireLock(`${configPath}.panel-settings.lock`);
      try {
        const content = readConfigText(configPath);
        const currentVersion = versionOf(content);
        if (input.expectedVersion && input.expectedVersion !== currentVersion) {
          throw new Error('设置已被其他入口修改，请先重新读取当前设置');
        }
        const before = buildSnapshot(configPath);
        if (before.version !== currentVersion) throw new Error('设置已被其他入口修改，请先重新读取当前设置');
        const beforeByKey = new Map(before.settings.map((setting) => [setting.key, setting.value]));
        const entries = new Map<string, string>();
        const applied: PanelSettingsUpdateReceiptContract['applied'] = [];
        const seen = new Set<string>();
        for (const change of input.changes as PanelSettingChangeContract[]) {
          const definition = SETTINGS.find((item) => item.key === change.key);
          if (!definition) throw new Error(`未知设置：${change.key}`);
          if (!definition.writable || definition.envKeys.length === 0) throw new Error(`设置不可通过语音修改：${change.key}`);
          if (seen.has(change.key)) throw new Error(`设置重复：${change.key}`);
          seen.add(change.key);
          const value = definition.normalize ? definition.normalize(change.value) : change.value;
          if (value !== beforeByKey.get(change.key)) {
            if (change.key === 'defaultExecutorId') {
              const config = loadConfig({ configPath, requireExisting: true });
              if (config.pinnedHarness || config.enabledExecutorIds || value === 'deepseek' || value === 'deepseek-harness')
                throw new Error('请在本机执行器设置或机器人管理中更换默认执行器。');
            }
            const credential = change.key === 'codexBaseUrl' ? 'codexApiKeySet'
              : change.key === 'localAiBaseUrl' || change.key === 'localAiKind' ? 'localAiApiKeySet'
                : change.key === 'decisionBaseUrl' ? 'decisionApiKeySet' : undefined;
            if (credential && beforeByKey.get(credential)) throw new Error('更换服务须在本机重新确认密钥');
            if (['localAiModel', 'localAiBaseUrl', 'localAiKind'].includes(change.key)) {
              for (const key of ['CTI_LOCAL_AI_IMAGE_INPUT', 'CTI_LOCAL_AI_TEXT_FILE_INPUT', 'CTI_LOCAL_AI_PDF_INPUT']) {
                entries.set(key, 'false');
              }
            }
          }
          for (const envKey of definition.envKeys) entries.set(envKey, serializeValue(value));
          if (change.key === 'codexModel') entries.set('CTI_CODEX_PASS_MODEL', String(Boolean(String(value).trim())));
          applied.push({ key: change.key, previousValue: beforeByKey.get(change.key) ?? '', value });
        }
        // Legacy configuration infers external_api from a nonempty model.
        // Pin the previous source when changing only the model.
        if (seen.has('codexModel') && !seen.has('codexModelSource')) {
          entries.set('CTI_CODEX_MODEL_SOURCE', String(beforeByKey.get('codexModelSource')));
        }
        const nextContent = patchEnvText(content, entries);
        if (content !== readConfigText(configPath)) throw new Error('设置写入前已变更，请重新读取');
        writeUtf8TextAtomic(configPath, nextContent);
        const snapshot = buildSnapshot(configPath);
        if (snapshot.version !== versionOf(nextContent)) throw new Error('设置写入后的回读未通过，请在本机核对');
        return {
          protocol: 'cti-panel-settings-update-receipt/v1',
          ok: true,
          written: true,
          restartRequired: applied.some((change) => SETTINGS.find((item) => item.key === change.key)?.restartRequired),
          version: snapshot.version,
          applied,
          snapshot,
        };
      } finally {
        release();
      }
    },
  };
}

export const PANEL_SETTING_KEYS = SETTINGS.map((setting) => setting.key);
