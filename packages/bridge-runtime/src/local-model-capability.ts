import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CTI_HOME, type Config } from './config.js';
import { updateLocalLlmStatus, type LocalModelRecommendation } from './local-llm-status.js';
import { publicModelApiOrigin, resolveModelApiInferenceTarget } from './model-api-endpoints.js';
import { isResponsesCommentary, readCompletedResponsesOutput } from './model-api-responses.js';
import { LocalModelRequestError, ModelApiHttpError, ModelApiResponseError, readSingleModelApiJsonChoice, requestModelApiJson } from './model-api-transport.js';

export type ToolCallingState = 'untested' | 'passed' | 'failed' | 'text_only';
const CAPABILITY_SCHEMA = 'codex-im-suite/local-model-capabilities/v2';
const CAPABILITY_PROBE_RULE = 'compatible-api/single-tool-strict-envelope/v2';
const PROBE_TOOL = 'cti_probe_echo';
const SINGLE_STRING_PROPERTY = /^[ \t\r\n]*\{[ \t\r\n]*"(?:[^"\\]|\\.)*"[ \t\r\n]*:[ \t\r\n]*"(?:[^"\\]|\\.)*"[ \t\r\n]*\}[ \t\r\n]*$/u;

function matchesProbeArguments(value: unknown): boolean {
  if (typeof value !== 'string' || !SINGLE_STRING_PROPERTY.test(value)) return false;
  try { return JSON.parse(value).marker === 'cti-tool-probe'; }
  catch { return false; }
}

export interface LocalModelCapabilityProfile {
  schema: typeof CAPABILITY_SCHEMA;
  updatedAt: string;
  provider: string;
  baseUrl: string;
  model: string;
  toolCallingState: ToolCallingState;
  recommendedMode: 'text_only' | 'agent_verified';
  message: string;
  evidence?: {
    toolCallCount?: number;
    toolNames?: string[];
    finishReason?: string;
  };
  recommendations: LocalModelRecommendation[];
}

export const RECOMMENDED_LOCAL_MODELS: LocalModelRecommendation[] = [
  {
    model: 'qwen3-coder-next:latest',
    provider: 'ollama',
    label: 'Qwen3 Coder Next',
    role: 'strong_tool_candidate',
    minMemoryGb: 64,
    notes: 'Qwen 新一代 coding agent 候选，约 52GB；适合高配机器测试本地 Codex agent 主模型。',
  },
  {
    model: 'qwen3-coder-next:q4_K_M',
    provider: 'ollama',
    label: 'Qwen3 Coder Next Q4_K_M',
    role: 'strong_tool_candidate',
    minMemoryGb: 64,
    notes: '固定 Q4_K_M 标签，约 52GB；资源要求高于 30B A3B。',
  },
  {
    model: 'qwen3-coder:30b',
    provider: 'ollama',
    label: 'Qwen3 Coder 30B A3B',
    role: 'strong_tool_candidate',
    minMemoryGb: 24,
    notes: '当前优先推荐的 Qwen 本地代码 agent 候选；安装后仍需跑工具调用探测。',
  },
  {
    model: 'qwen3-coder:30b-a3b-q4_K_M',
    provider: 'ollama',
    label: 'Qwen3 Coder 30B A3B Q4_K_M',
    role: 'strong_tool_candidate',
    minMemoryGb: 24,
    notes: '固定量化标签，约 19GB；适合不想依赖 latest/30b 别名的本地安装。',
  },
  {
    model: 'qwen3-coder:30b-a3b-q8_0',
    provider: 'ollama',
    label: 'Qwen3 Coder 30B A3B Q8',
    role: 'strong_tool_candidate',
    minMemoryGb: 40,
    notes: '更高精度版本，资源占用更高；适合内存/显存更充足时测试。',
  },
  {
    model: 'qwen3:14b',
    provider: 'ollama',
    label: 'Qwen3 14B',
    role: 'tool_candidate',
    minMemoryGb: 16,
    notes: '优先测试的本地工具调用候选；通过探测后再允许执行类任务。',
  },
  {
    model: 'qwen3:30b',
    provider: 'ollama',
    label: 'Qwen3 30B A3B',
    role: 'strong_tool_candidate',
    minMemoryGb: 24,
    notes: '更强的本地 Agent 候选，适合高配机器或独立推理机。',
  },
  {
    model: 'qwen3:32b',
    provider: 'ollama',
    label: 'Qwen3 32B',
    role: 'strong_tool_candidate',
    minMemoryGb: 32,
    notes: '多步工具规划比 7B/8B 更稳，仍需先跑工具探测。',
  },
  {
    model: 'qwen2.5:32b',
    provider: 'ollama',
    label: 'Qwen2.5 32B',
    role: 'tool_candidate',
    minMemoryGb: 24,
    notes: '中文和结构化输出较稳，可作为 Qwen3 之外的工具候选。',
  },
  {
    model: 'llama3.3:70b',
    provider: 'vllm',
    label: 'Llama 3.3 70B',
    role: 'strong_tool_candidate',
    minMemoryGb: 48,
    notes: '适合 vLLM/独立推理机；需要服务端启用对应 tool parser。',
  },
  {
    model: 'qwen2.5-coder:7b',
    provider: 'ollama',
    label: 'Qwen2.5 Coder 7B',
    role: 'text',
    minMemoryGb: 8,
    notes: '适合总结、解释、草稿，不建议承担真实执行类任务。',
  },
];

const CAPABILITY_PATH = path.join(CTI_HOME, 'runtime', 'local-model-capabilities.json');

function nowIso(): string {
  return new Date().toISOString();
}

function currentProvider(config: Config): string {
  return (config.localAiKind || 'ollama').trim().toLowerCase();
}

function configuredBaseUrl(config: Config): string {
  return config.localAiBaseUrl || config.ollamaBaseUrl || config.localLlmBaseUrl || 'http://127.0.0.1:11434';
}

export function getLocalModelBaseUrl(config: Config): string {
  const endpoint = new URL(resolveModelApiInferenceTarget(configuredBaseUrl(config)).endpoint);
  endpoint.pathname = endpoint.pathname.replace(/\/(?:chat\/completions|responses)$/u, '');
  return endpoint.toString().replace(/\/$/u, '');
}

export function getLocalModelName(config: Config): string {
  return (config.localAiModel || config.ollamaModel || config.localLlmModel || 'qwen2.5-coder:7b').trim();
}

function capabilityBinding(config: Config): string {
  const { endpoint } = resolveModelApiInferenceTarget(configuredBaseUrl(config));
  return createHash('sha256').update(JSON.stringify([
    CAPABILITY_SCHEMA, CAPABILITY_PROBE_RULE, currentProvider(config), endpoint, getLocalModelName(config), config.localAiApiKey || '',
  ])).digest('hex');
}

function buildProfile(
  config: Config,
  patch: Partial<LocalModelCapabilityProfile>,
): LocalModelCapabilityProfile {
  const provider = currentProvider(config);
  return {
    schema: CAPABILITY_SCHEMA,
    updatedAt: nowIso(),
    provider,
    baseUrl: publicModelApiOrigin(configuredBaseUrl(config)) || '',
    model: getLocalModelName(config),
    toolCallingState: 'untested',
    recommendedMode: 'text_only',
    message: '尚未测试工具调用能力。',
    recommendations: RECOMMENDED_LOCAL_MODELS,
    ...patch,
  };
}

export function readLocalModelCapabilityProfile(config: Config): LocalModelCapabilityProfile {
  const fallback = buildProfile(config, {});
  try {
    const parsed = JSON.parse(fs.readFileSync(CAPABILITY_PATH, 'utf-8')) as LocalModelCapabilityProfile & { bindingSha256: string };
    if (parsed.schema !== CAPABILITY_SCHEMA || parsed.bindingSha256 !== capabilityBinding(config)
      || !['passed', 'failed', 'text_only'].includes(parsed.toolCallingState)
      || typeof parsed.updatedAt !== 'string' || typeof parsed.message !== 'string') return fallback;
    if (parsed.toolCallingState === 'passed' && (parsed.evidence?.toolCallCount !== 1
      || !Array.isArray(parsed.evidence.toolNames) || parsed.evidence.toolNames.length !== 1
      || parsed.evidence.toolNames[0] !== PROBE_TOOL
      || (parsed.evidence.finishReason !== undefined && parsed.evidence.finishReason !== 'tool_calls'))) return fallback;
    return { ...fallback, updatedAt: parsed.updatedAt, toolCallingState: parsed.toolCallingState, message: parsed.message,
      recommendedMode: parsed.toolCallingState === 'passed' ? 'agent_verified' : 'text_only', evidence: parsed.evidence };
  } catch {
    return fallback;
  }
}

export function writeLocalModelCapabilityProfile(config: Config, profile: LocalModelCapabilityProfile): LocalModelCapabilityProfile {
  const bindingSha256 = capabilityBinding(config);
  fs.mkdirSync(path.dirname(CAPABILITY_PATH), { recursive: true });
  fs.writeFileSync(CAPABILITY_PATH, JSON.stringify({ ...profile, bindingSha256 }, null, 2), 'utf-8');
  updateLocalLlmStatus(config, {
    toolCallingState: profile.toolCallingState,
    toolCallingCheckedAt: profile.updatedAt,
    toolCallingModel: profile.model,
    toolCallingBaseUrl: profile.baseUrl,
    toolCallingMessage: profile.message,
    toolCallingRecommendedMode: profile.recommendedMode,
    recommendedModels: profile.recommendations,
  });
  return profile;
}

export function isLocalToolCallingVerified(config: Config): boolean {
  return readLocalModelCapabilityProfile(config).toolCallingState === 'passed';
}

export function shouldTrustLocalApiForExecution(config: Config): boolean {
  return isLocalToolCallingVerified(config);
}

async function inspectLocalModelCapabilities(config: Config, options: { signal?: AbortSignal }): Promise<LocalModelCapabilityProfile> {
  if (options.signal?.aborted) throw new LocalModelRequestError('cancelled');
  const { endpoint, protocol } = resolveModelApiInferenceTarget(configuredBaseUrl(config));
  const model = getLocalModelName(config);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.localAiApiKey) headers.Authorization = `Bearer ${config.localAiApiKey}`;
  const finish = (patch: Partial<LocalModelCapabilityProfile>) => {
    if (options.signal?.aborted) throw new LocalModelRequestError('cancelled');
    return buildProfile(config, patch);
  };

  try {
    const messages = [
      { role: 'system', content: 'Return a structured tool call when a tool is needed. Do not answer in prose.' },
      { role: 'user', content: 'Use the probe tool with marker cti-tool-probe.' },
    ];
    const probe = {
      name: PROBE_TOOL, description: 'Echo a marker for local tool-call capability probing.',
      parameters: { type: 'object', required: ['marker'], properties: { marker: { type: 'string', description: 'The marker to echo.' } } },
    };
    const json = await requestModelApiJson(endpoint, {
      headers, signal: options.signal, timeoutMs: Math.max(1000, config.localAiTimeoutMs || 45000),
      body: protocol === 'responses'
        ? { model, stream: false, input: messages, store: false, max_output_tokens: 256, tool_choice: 'auto', parallel_tool_calls: false,
          tools: [{ type: 'function', ...probe, strict: true, parameters: { ...probe.parameters, additionalProperties: false } }] }
        : { model, stream: false, temperature: 0, max_tokens: 96, messages,
          tools: [{ type: 'function', function: probe }], tool_choice: 'auto' },
    });
    if (protocol === 'responses') {
      const { output } = readCompletedResponsesOutput(json);
      const items = output.filter(item => item.type !== 'reasoning' && !isResponsesCommentary(item));
      const call = items[0];
      if (items.length !== 1 || (call.type !== 'function_call' && (call.type !== 'message' || call.role !== 'assistant'))
        || (call.status !== undefined && call.status !== 'completed')) throw new ModelApiResponseError('invalid_envelope');
      const valid = call.type === 'function_call' && typeof call.call_id === 'string' && !!call.call_id.trim()
        && call.name === PROBE_TOOL && matchesProbeArguments(call.arguments);
      return finish({ toolCallingState: valid ? 'passed' : 'text_only', recommendedMode: valid ? 'agent_verified' : 'text_only',
        message: valid ? '模型已返回 Responses 函数调用格式；仍需独立验收 Runtime 工具执行。' : '模型已响应，但没有返回符合探测要求的函数调用。',
        evidence: { toolCallCount: call.type === 'function_call' ? 1 : 0, toolNames: valid ? [PROBE_TOOL] : [] } });
    }
    const { choice, message } = readSingleModelApiJsonChoice(json);
    const reason = choice.finish_reason;
    const calls = message.tool_calls == null ? [] : message.tool_calls;
    if ((reason !== undefined && reason !== 'stop' && reason !== 'tool_calls')
      || (message.role != null && message.role !== 'assistant') || message.refusal != null || message.function_call != null
      || (message.content != null && typeof message.content !== 'string') || !Array.isArray(calls) || calls.length > 1
      || (reason === 'tool_calls' && calls.length !== 1) || (reason === 'stop' && calls.length !== 0)) {
      throw new ModelApiResponseError('invalid_envelope');
    }
    const call = calls[0] as { type?: unknown; function?: { name?: unknown; arguments?: unknown } } | null | undefined;
    // Only the fixed inert marker can constitute evidence. Matching the whole
    // JSON object also disallows duplicate keys hidden by JSON.parse.
    const matched = call?.type === 'function' && call.function?.name === PROBE_TOOL
      && matchesProbeArguments(call.function.arguments);
    const finishReason = reason;
    if (!matched) {
      return finish({
        toolCallingState: 'text_only',
        recommendedMode: 'text_only',
        message: '本地 API 已响应，但没有返回符合探测要求的工具调用。',
        evidence: {
          toolCallCount: calls.length,
          toolNames: [],
          finishReason,
        },
      });
    }

    return finish({
      toolCallingState: 'passed',
      recommendedMode: 'agent_verified',
      message: '本地 API 已返回结构化 tool_calls；可作为受控工具模型候选，仍需运行时执行证据验收。',
      evidence: {
        toolCallCount: calls.length,
        toolNames: [PROBE_TOOL],
        finishReason,
      },
    });
  } catch (error) {
    if (error instanceof LocalModelRequestError && error.code === 'cancelled') throw error;
    const message = error instanceof ModelApiHttpError || error instanceof ModelApiResponseError || error instanceof LocalModelRequestError
      ? `工具探测失败：${error.message}` : '工具探测失败，请检查服务地址、凭据和响应格式。';
    return finish({
      toolCallingState: 'failed',
      recommendedMode: 'text_only',
      message,
    });
  }
}

export async function probeLocalModelCapabilities(config: Config, options: { signal?: AbortSignal; persist?: boolean } = {}): Promise<LocalModelCapabilityProfile> {
  const profile = await inspectLocalModelCapabilities(config, options);
  if (options.signal?.aborted) throw new LocalModelRequestError('cancelled');
  // Storage failures are not network failures and must not trigger a second write.
  return options.persist === false ? profile : writeLocalModelCapabilityProfile(config, profile);
}
