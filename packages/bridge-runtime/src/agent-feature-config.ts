import { loadSpeechRuntimeConfig, speechConfigToEnvEntries } from './speech/runtime-config.js';
import type { SpeechRuntimeConfig } from './speech/runtime-types.js';

export interface AgentFeatureConfig {
  agentCollaborationMode?: 'off' | 'shadow' | 'assist';
  agentTurnBudgetMs?: number;
  agentMaxSpecialists?: number;
  agentWorkerPoolSize?: number;
  agentTaskTimeoutMs?: number;
  agentPerformanceIntervalMs?: number;
  agentPerformanceBatchSize?: number;
  decisionProvider?: 'off' | 'jev';
  decisionMode?: 'off' | 'shadow' | 'assist';
  decisionResponseMode?: 'off' | 'explicit' | 'auto';
  decisionBaseUrl?: string;
  decisionModel?: string;
  decisionTimeoutMs?: number;
  decisionApiKey?: string;
  lightChatRouterProvider?: 'coordinator' | 'jev';
  lightChatRouterMode?: 'off' | 'shadow' | 'assist';
  lightChatRouterTimeoutMs?: number;
  speech?: SpeechRuntimeConfig;
}

const enumSettings = [
  ['agentCollaborationMode', 'CTI_AGENT_COLLABORATION_MODE', ['off', 'shadow', 'assist']],
  ['decisionProvider', 'CTI_DECISION_PROVIDER', ['off', 'jev']],
  ['decisionMode', 'CTI_DECISION_MODE', ['off', 'shadow', 'assist']],
  ['decisionResponseMode', 'CTI_DECISION_RESPONSE_MODE', ['off', 'explicit', 'auto']],
  ['lightChatRouterProvider', 'CTI_LIGHT_CHAT_ROUTER_PROVIDER', ['coordinator', 'jev']],
  ['lightChatRouterMode', 'CTI_LIGHT_CHAT_ROUTER_MODE', ['off', 'shadow', 'assist']],
] as const;
const numberSettings = [
  ['agentTurnBudgetMs', 'CTI_AGENT_TURN_BUDGET_MS', 3000, 100, 120000],
  ['agentMaxSpecialists', 'CTI_AGENT_MAX_SPECIALISTS', 2, 0, 4],
  ['agentWorkerPoolSize', 'CTI_AGENT_WORKER_POOL_SIZE', 2, 1, 4],
  ['agentTaskTimeoutMs', 'CTI_AGENT_TASK_TIMEOUT_MS', 2000, 100, 120000],
  ['agentPerformanceIntervalMs', 'CTI_AGENT_PERFORMANCE_INTERVAL_MS', 300000, 1000, 86400000],
  ['agentPerformanceBatchSize', 'CTI_AGENT_PERFORMANCE_BATCH_SIZE', 20, 1, 1000],
  ['decisionTimeoutMs', 'CTI_DECISION_TIMEOUT_MS', 8000, 500, 60000],
  ['lightChatRouterTimeoutMs', 'CTI_LIGHT_CHAT_ROUTER_TIMEOUT_MS', 1500, 500, 5000],
] as const;
const textSettings = [
  ['decisionBaseUrl', 'CTI_DECISION_BASE_URL'],
  ['decisionModel', 'CTI_DECISION_MODEL'],
  ['decisionApiKey', 'CTI_DECISION_API_KEY'],
] as const;

export function loadAgentFeatureConfig(env: ReadonlyMap<string, string>): AgentFeatureConfig {
  const result: AgentFeatureConfig = { speech: loadSpeechRuntimeConfig(env) };
  for (const [key, envKey, allowed] of enumSettings) {
    const value = env.get(envKey)?.trim().toLowerCase();
    Object.assign(result, { [key]: value && (allowed as readonly string[]).includes(value) ? value : allowed[0] });
  }
  for (const [key, envKey, fallback, min, max] of numberSettings) {
    const raw = env.get(envKey)?.trim();
    const value = raw ? Number(raw) : Number.NaN;
    result[key] = Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
  }
  for (const [key, envKey] of textSettings) result[key] = env.get(envKey)?.trim() || undefined;
  return result;
}

export function agentFeatureConfigToEnvEntries(config: AgentFeatureConfig): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, envKey] of [...enumSettings, ...numberSettings, ...textSettings]) {
    if (config[key] !== undefined) entries.push([envKey, String(config[key])]);
  }
  if (config.speech) entries.push(...speechConfigToEnvEntries(config.speech));
  return entries;
}
