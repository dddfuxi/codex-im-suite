export const MODEL_API_PROBE_PROTOCOL = 'cti-model-api-probe/v2' as const;
export type ModelApiProbeAction = 'health' | 'inference' | 'inference-stream' | 'tools';
export function isModelApiProbeAction(value: unknown): value is ModelApiProbeAction {
  return value === 'health' || value === 'inference' || value === 'inference-stream' || value === 'tools';
}
export type ModelApiKind = 'ollama' | 'lmstudio' | 'custom' | 'openai-compatible' | 'vllm';
export type ModelApiKeyAction = 'keep' | 'set' | 'clear';

export const DEFAULT_MODEL_API_TOOL_STEP_LIMIT = 4;
export const MAX_MODEL_API_TOOL_STEP_LIMIT = 12;

export function resolveModelApiToolStepLimit(value: unknown): number {
  const steps = typeof value === 'string' && /^(?:[4-9]|1[0-2])$/u.test(value.trim())
    ? Number(value) : value;
  return typeof steps === 'number' && Number.isInteger(steps)
    && steps >= DEFAULT_MODEL_API_TOOL_STEP_LIMIT && steps <= MAX_MODEL_API_TOOL_STEP_LIMIT
    ? steps : DEFAULT_MODEL_API_TOOL_STEP_LIMIT;
}

/** Private CLI input. Never place the key in argv, output, audit or durable state. */
export interface ModelApiProbeRequest {
  kind: ModelApiKind;
  baseUrl: string;
  model: string;
  apiKeyAction: ModelApiKeyAction;
  /** Explicitly supplied only for set. Runtime resolves keep against the saved service. */
  apiKey: string;
  timeoutMs: number;
}

export interface ModelApiProbeResult {
  protocol: typeof MODEL_API_PROBE_PROTOCOL;
  action: ModelApiProbeAction;
  ok: boolean;
  state: 'ready' | 'passed' | 'text_only' | 'failed';
  recommendedMode: 'text_only' | 'agent_verified';
  message: string;
  kind: ModelApiKind;
  baseUrl: string;
  model: string;
  toolCallCount: number;
  toolNames: string[];
  persisted: boolean;
}

export const MODEL_API_REPLY_STYLE_PROTOCOL = 'cti-model-api-reply-style/v1' as const;
export const MODEL_API_REPLY_STYLE_INPUT_LIMIT = 2000;
export const MODEL_API_REPLY_STYLE_DRAFT_LIMIT = 120;

/** Private input; the destination and credentials come from saved Runtime settings. */
export interface ModelApiReplyStyleRequest {
  text: string;
}

export type ModelApiReplyStyleResult = { protocol: typeof MODEL_API_REPLY_STYLE_PROTOCOL } & (
  | { status: 'ready'; draft: string }
  | { status: 'timeout' | 'invalid_draft' | 'request_failed'; draft: '' }
);
