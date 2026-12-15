import type { Config } from './config.js';
import { resolveModelApiEndpoint, resolveModelApiInferenceTarget } from './model-api-endpoints.js';
import { LocalModelRequestError, ModelApiHttpError, requestModelApiJson } from './model-api-transport.js';

export type LocalCodexProviderId = 'ollama' | 'lmstudio' | 'openai-compatible' | 'vllm' | 'custom';

export interface LocalCodexProviderCommandInput {
  model: string;
  outputLastMessagePath?: string;
}

export interface LocalCodexProviderCommand {
  command: string;
  args: string[];
}

export interface LocalCodexProviderUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  total_tokens?: number;
}

export interface LocalCodexProviderAdapter {
  id: LocalCodexProviderId;
  displayName: string;
  /** Native Codex OSS CLI support, independent of Runtime JSON tool support. */
  supportsCodexAgent: boolean;
  /** Default transport; an explicit Responses resource selects that HTTP protocol instead. */
  inferenceTransport: 'codex_cli' | 'chat_completions';
  codexLocalProvider?: 'ollama' | 'lmstudio';
  unsupportedReason?: string;
  normalizeBaseUrl(baseUrl?: string): string;
  healthCheck(config: Pick<Config, 'localAiBaseUrl' | 'localAiModel' | 'localAiApiKey' | 'localAiTimeoutMs'>, options?: { signal?: AbortSignal }): Promise<{ ok: boolean; message: string }>;
  buildCommand(input: LocalCodexProviderCommandInput): LocalCodexProviderCommand;
  extractUsage(event: unknown): LocalCodexProviderUsage | undefined;
}

function trimSlash(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function extractCodexJsonlUsage(event: unknown): LocalCodexProviderUsage | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const usage = (event as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const source = usage as Record<string, unknown>;
  const inputTokens = readNumber(source.input_tokens);
  const outputTokens = readNumber(source.output_tokens);
  const cacheReadInputTokens = readNumber(source.cached_input_tokens ?? source.cache_read_input_tokens);
  const cacheCreationInputTokens = readNumber(source.cache_creation_input_tokens);
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cacheReadInputTokens === undefined
    && cacheCreationInputTokens === undefined
  ) {
    return undefined;
  }
  const result: LocalCodexProviderUsage = {};
  if (inputTokens !== undefined) result.input_tokens = inputTokens;
  if (outputTokens !== undefined) result.output_tokens = outputTokens;
  if (cacheReadInputTokens !== undefined) result.cache_read_input_tokens = cacheReadInputTokens;
  if (cacheCreationInputTokens !== undefined) result.cache_creation_input_tokens = cacheCreationInputTokens;
  if (inputTokens !== undefined || outputTokens !== undefined) {
    result.total_tokens = (inputTokens || 0) + (outputTokens || 0);
  }
  return result;
}

async function checkOpenAiCompatibleChatEndpoint(
  baseUrl: string,
  model: string | undefined,
  apiKey: string | undefined,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<{ ok: boolean; message: string }> {
  const normalized = trimSlash(baseUrl);
  if (!normalized) return { ok: false, message: '本地 API 地址为空。' };
  try {
    const endpoint = resolveModelApiEndpoint(normalized, 'models');
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const json = await requestModelApiJson(endpoint, { headers, signal, timeoutMs: Math.max(1000, timeoutMs || 10000) });
    const rows = json && typeof json === 'object' && !Array.isArray(json) ? (json as { data?: unknown }).data : undefined;
    if (!Array.isArray(rows)) return { ok: false, message: '本地 API 模型目录格式无效。' };
    if (model && !rows.some((row: unknown) => typeof row === 'string' ? row === model
      : !!row && typeof row === 'object' && (row as { id?: unknown }).id === model)) {
      return { ok: false, message: '本地 API 在线，但模型目录中没有当前配置的模型。' };
    }
    return { ok: true, message: `本地 API 可访问${model ? `，模型配置为 ${model}` : ''}。` };
  } catch (error) {
    if (error instanceof LocalModelRequestError && error.code === 'cancelled') throw error;
    const message = error instanceof LocalModelRequestError && error.code === 'timeout'
      ? `本地 API 探测超时：${timeoutMs || 10000}ms`
      : error instanceof ModelApiHttpError ? `本地 API 探测失败：HTTP ${error.status}` : '本地 API 探测失败，请检查地址、凭据和响应格式。';
    return { ok: false, message };
  }
}

function createCliAdapter(id: 'ollama' | 'lmstudio', displayName: string, defaultBaseUrl: string): LocalCodexProviderAdapter {
  return {
    id,
    displayName,
    supportsCodexAgent: true,
    inferenceTransport: 'codex_cli',
    codexLocalProvider: id,
    normalizeBaseUrl(baseUrl?: string): string {
      return trimSlash(baseUrl || defaultBaseUrl);
    },
    healthCheck(config, options) {
      return checkOpenAiCompatibleChatEndpoint(
        config.localAiBaseUrl?.trim() || this.normalizeBaseUrl(),
        config.localAiModel,
        config.localAiApiKey,
        config.localAiTimeoutMs,
        options?.signal,
      );
    },
    buildCommand(input) {
      const args = [
        'exec',
        '--oss',
        '--local-provider',
        id,
        '--model',
        input.model,
        '--json',
      ];
      if (input.outputLastMessagePath) {
        args.push('--output-last-message', input.outputLastMessagePath);
      }
      return { command: 'codex', args };
    },
    extractUsage: extractCodexJsonlUsage,
  };
}

function createCompatibleAdapter(id: LocalCodexProviderId, displayName: string, defaultBaseUrl: string): LocalCodexProviderAdapter {
  return {
    id,
    displayName,
    supportsCodexAgent: false,
    inferenceTransport: 'chat_completions',
    unsupportedReason: `${displayName} 使用兼容 HTTP API；Codex CLI OSS agent 不支持该 local-provider。`,
    normalizeBaseUrl(baseUrl?: string): string {
      // All HTTP resource resolution belongs to model-api-endpoints.ts.
      return trimSlash(baseUrl || defaultBaseUrl);
    },
    healthCheck(config, options) {
      return checkOpenAiCompatibleChatEndpoint(
        config.localAiBaseUrl?.trim() || this.normalizeBaseUrl(),
        config.localAiModel,
        config.localAiApiKey,
        config.localAiTimeoutMs,
        options?.signal,
      );
    },
    buildCommand() {
      throw new Error(this.unsupportedReason || `${displayName} 不支持 Codex agent。`);
    },
    extractUsage: extractCodexJsonlUsage,
  };
}

const ADAPTERS: Record<LocalCodexProviderId, LocalCodexProviderAdapter> = {
  ollama: createCliAdapter('ollama', 'Ollama', 'http://127.0.0.1:11434'),
  lmstudio: createCliAdapter('lmstudio', 'LM Studio', 'http://127.0.0.1:1234'),
  'openai-compatible': createCompatibleAdapter('openai-compatible', 'OpenAI-compatible', 'http://127.0.0.1:8000/v1'),
  vllm: createCompatibleAdapter('vllm', 'vLLM', 'http://127.0.0.1:8000/v1'),
  custom: createCompatibleAdapter('custom', '自定义本地 API', 'http://127.0.0.1:8000/v1'),
};

export function getLocalCodexProviderAdapter(kind: string | undefined): LocalCodexProviderAdapter {
  const normalized = (kind || 'ollama').trim().toLowerCase() as LocalCodexProviderId;
  return ADAPTERS[normalized] || ADAPTERS.ollama;
}

export function getLocalCodexProviderCapabilities(kind: string | undefined, baseUrl?: string): {
  provider: LocalCodexProviderId;
  displayName: string;
  supportsCodexAgent: boolean;
  supportsRuntimeAgent: boolean;
  inferenceTransport: LocalCodexProviderAdapter['inferenceTransport'] | 'responses';
  codexLocalProvider?: 'ollama' | 'lmstudio';
  unsupportedReason?: string;
} {
  const adapter = getLocalCodexProviderAdapter(kind);
  let inferenceTransport: ReturnType<typeof getLocalCodexProviderCapabilities>['inferenceTransport'] = adapter.inferenceTransport;
  if (inferenceTransport === 'chat_completions' && baseUrl) {
    try { inferenceTransport = resolveModelApiInferenceTarget(baseUrl).protocol; } catch { /* invalid draft is checked at request boundary */ }
  }
  return {
    provider: adapter.id,
    displayName: adapter.displayName,
    supportsCodexAgent: adapter.supportsCodexAgent,
    supportsRuntimeAgent: true,
    inferenceTransport,
    codexLocalProvider: adapter.codexLocalProvider,
    unsupportedReason: adapter.unsupportedReason,
  };
}
