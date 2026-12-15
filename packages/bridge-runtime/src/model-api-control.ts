import { isModelApiProbeAction, MODEL_API_PROBE_PROTOCOL, type ModelApiProbeAction, type ModelApiProbeRequest, type ModelApiProbeResult } from '@codex-im-suite/contracts/model-api';
import type { Config } from './config.js';
import { getLocalCodexProviderAdapter } from './local-codex-provider-registry.js';
import { getLocalModelName, probeLocalModelCapabilities, writeLocalModelCapabilityProfile } from './local-model-capability.js';
import { resolveModelApiEndpoint, resolveModelApiInferenceTarget } from './model-api-endpoints.js';
import { LocalModelRequestError, ModelApiHttpError, ModelApiResponseError, ModelApiTransport } from './model-api-transport.js';

export function parseModelApiProbeRequest(value: unknown): ModelApiProbeRequest {
  const invalid = () => { throw new Error('model_api_probe_invalid_request'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== 'apiKey,apiKeyAction,baseUrl,kind,model,timeoutMs') return invalid();
  if (typeof record.kind !== 'string' || !['ollama', 'lmstudio', 'custom', 'openai-compatible', 'vllm'].includes(record.kind)) return invalid();
  if (record.apiKeyAction !== 'keep' && record.apiKeyAction !== 'set' && record.apiKeyAction !== 'clear') return invalid();
  for (const [field, max] of [['baseUrl', 4096], ['model', 256], ['apiKey', 8192]] as const) {
    if (typeof record[field] !== 'string' || record[field].length > max) return invalid();
  }
  const apiKey = record.apiKey as string;
  if (record.apiKeyAction === 'set' ? !apiKey.trim() || /[\x00-\x1f\x7f]/u.test(apiKey) : apiKey !== '') return invalid();
  if (!Number.isSafeInteger(record.timeoutMs) || Number(record.timeoutMs) < 1000 || Number(record.timeoutMs) > 120_000) return invalid();
  // URL validation shares the actual request resolver and does not echo input.
  resolveModelApiEndpoint(record.baseUrl as string, 'models');
  return record as unknown as ModelApiProbeRequest;
}

function isSavedService(config: Config, request: ModelApiProbeRequest): boolean {
  if ((config.localAiKind || 'ollama') !== request.kind) return false;
  try {
    const savedEndpoint = resolveModelApiInferenceTarget(config.localAiBaseUrl || config.ollamaBaseUrl || config.localLlmBaseUrl || 'http://127.0.0.1:11434').endpoint;
    return savedEndpoint === resolveModelApiInferenceTarget(request.baseUrl).endpoint;
  } catch { return false; }
}

export async function runModelApiProbe(action: ModelApiProbeAction, input: ModelApiProbeRequest, signal?: AbortSignal,
  readConfigured?: () => Config | undefined): Promise<ModelApiProbeResult> {
  const request = parseModelApiProbeRequest(input);
  if (!isModelApiProbeAction(action)) throw new Error('model_api_probe_invalid_action');
  if (signal?.aborted) throw new LocalModelRequestError('cancelled');
  const publicOrigin = new URL(resolveModelApiEndpoint(request.baseUrl, 'models')).origin;
  const result: ModelApiProbeResult = {
    protocol: MODEL_API_PROBE_PROTOCOL, action, ok: false, state: 'failed', recommendedMode: 'text_only',
    message: '', kind: request.kind, baseUrl: publicOrigin, model: request.model,
    toolCallCount: 0, toolNames: [], persisted: false,
  };
  let apiKey = request.apiKey;
  if (request.apiKeyAction === 'keep') {
    const saved = readConfigured?.();
    if (saved?.localAiApiKey && !isSavedService(saved, request)) {
      return { ...result, message: '模型服务已变更。请填写新服务的密钥，或选择清除密钥后再测试。' };
    }
    apiKey = saved?.localAiApiKey || '';
  }
  if (signal?.aborted) throw new LocalModelRequestError('cancelled');
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'ask', defaultWorkDir: '',
    localAiKind: request.kind, localAiBaseUrl: request.baseUrl, localAiModel: request.model,
    localAiApiKey: apiKey, localAiTimeoutMs: request.timeoutMs };
  const adapter = getLocalCodexProviderAdapter(request.kind);
  if (action === 'health') {
    const status = await adapter.healthCheck(config, { signal });
    return { ...result, ok: status.ok, state: status.ok ? 'ready' : 'failed', message: status.message };
  }
  if (action === 'inference' || action === 'inference-stream') {
    if (adapter.inferenceTransport !== 'chat_completions') {
      return { ...result, message: '当前来源使用 Codex CLI OSS。此测试仅验证直接兼容 HTTP API，不代表 CLI 可用。' };
    }
    if (!request.model.trim()) return { ...result, message: '请先填写要测试的模型名。' };
    const stream = action === 'inference-stream';
    try {
      const completion = await new ModelApiTransport(config).complete(
        [{ role: 'user', content: 'Reply with one short word.' }],
        { signal, timeoutMs: request.timeoutMs, temperature: 0, maxTokens: 128, stream },
      );
      return { ...result, ok: true, state: 'ready', message: completion.responseMode === 'sse'
        ? '文本推理通过：已收到完整的流式回复。'
        : stream ? '文本推理通过：服务返回了普通 JSON，本次没有验证流式回复。'
          : '文本推理通过：已收到模型的文本回复。' };
    } catch (error) {
      if (signal?.aborted || (error instanceof LocalModelRequestError && error.code === 'cancelled')) throw new LocalModelRequestError('cancelled');
      const reason = error instanceof ModelApiHttpError ? `HTTP ${error.status}`
        : error instanceof LocalModelRequestError ? `超过 ${request.timeoutMs} ms`
          : error instanceof ModelApiResponseError ? error.message : '请检查地址、凭据、模型和回复格式';
      return { ...result, message: `文本推理未通过：${reason}。` };
    }
  }
  // Unsaved settings remain observational. Only the trusted CLI's fresh config
  // read may authorize updating the current model's capability record.
  if (!request.model.trim()) return { ...result, message: '请先填写要测试的模型名。' };
  const profile = await probeLocalModelCapabilities(config, { signal, persist: false });
  const configured = readConfigured?.();
  let persisted = false;
  if (configured && isSavedService(configured, request)
    && getLocalModelName(configured) === request.model
    && (configured.localAiApiKey || '') === apiKey) {
    if (signal?.aborted) throw new LocalModelRequestError('cancelled');
    writeLocalModelCapabilityProfile(configured, profile);
    persisted = true;
  }
  return { ...result, persisted, ok: profile.toolCallingState === 'passed',
    state: profile.toolCallingState === 'untested' ? 'failed' : profile.toolCallingState,
    recommendedMode: profile.recommendedMode, message: profile.message,
    toolCallCount: profile.evidence?.toolCallCount || 0, toolNames: profile.evidence?.toolNames || [] };
}
