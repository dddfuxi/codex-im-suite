import type { Config } from './config.js';
import { beginModelCall } from './turn-model-usage.js';
import { resolveModelApiInferenceTarget } from './model-api-endpoints.js';
import { HttpResponseBodyError, HttpResponseReadError, readBoundedUtf8Response, resolveHttpResponseBudget } from './http-response-body.js';
import { ModelApiStreamError, readModelApiEventStream } from './model-api-event-stream.js';
import { buildResponsesInput, parseModelApiResponsesText, readModelApiResponsesStream } from './model-api-responses.js';
import { parseModelApiJsonObject } from './model-api-json.js';
import { DEEPSEEK_ENDPOINT, deepSeekHttpMessage, type DeepSeekGrant } from './deepseek.js';

export class LocalModelRequestError extends Error {
  constructor(readonly code: 'cancelled' | 'timeout', readonly timeoutMs?: number) {
    super(code === 'cancelled' ? '本地模型请求已取消' : `本地模型超时(${timeoutMs}ms)`);
    this.name = code === 'cancelled' ? 'AbortError' : 'TimeoutError';
  }
}

export class ModelApiResponseError extends Error {
  constructor(readonly code: 'response_limit' | 'invalid_utf8' | 'invalid_json' | 'invalid_envelope') {
    super(code === 'response_limit' ? '模型服务响应超过大小限制，已停止读取'
      : code === 'invalid_utf8' ? '模型服务返回无效 UTF-8'
        : code === 'invalid_envelope' ? '模型服务返回不完整或不符合协议的响应' : '模型服务返回无效 JSON');
    this.name = 'ModelApiResponseError';
  }
}

export class ModelApiHttpError extends Error {
  constructor(readonly status: number) { super(`模型服务请求失败：HTTP ${status}`); this.name = 'ModelApiHttpError'; }
}

export class ModelApiConnectionError extends Error {
  constructor(readonly stage: 'request' | 'response_body') {
    super(stage === 'request' ? '模型服务请求未收到 HTTP 响应' : '模型服务响应传输中断');
    this.name = 'ModelApiConnectionError';
  }
}

async function readModelResponse(response: Response, limit: number, signal?: AbortSignal): Promise<unknown> {
  try {
    const { text } = await readBoundedUtf8Response(response, { maxBytes: limit, signal });
    try { return parseModelApiJsonObject(text); }
    catch { throw new ModelApiResponseError('invalid_json'); }
  } catch (error) {
    if (error instanceof HttpResponseBodyError) throw new ModelApiResponseError(error.code);
    throw error;
  }
}

export type ModelApiImagePart = { type: 'image_url'; image_url: { url: string } };
export type ModelApiPdfPart = { type: 'file'; file: { filename: string; file_data: string } };
export type ModelApiMessage =
  | { role: 'system' | 'assistant'; content: string }
  | { role: 'user'; content: string | [{ type: 'text'; text: string }, ...(ModelApiImagePart | ModelApiPdfPart)[]] };

export interface ModelApiRequestOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Internal per-request budget; defaults to 4 MiB and cannot exceed 16 MiB. */
  maxResponseBytes?: number;
  stream?: boolean;
  /** Preview only. No completion is established until the entire stream validates. */
  onTextDelta?: (delta: string) => void;
}

interface ModelApiHttpOptions {
  method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown;
  signal?: AbortSignal; timeoutMs?: number; maxResponseBytes?: number;
}

/** Shared HTTP boundary for inference, catalog and probes; never returns error bodies. */
async function requestModelApiResponse<T>(endpoint: string, options: ModelApiHttpOptions,
  consume: (response: Response, limit: number, signal: AbortSignal) => Promise<T>): Promise<T> {
  if (options.signal?.aborted) throw new LocalModelRequestError('cancelled');
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, Math.min(900_000, Math.floor(options.timeoutMs!))) : 45_000;
  const limit = resolveHttpResponseBudget(options.maxResponseBytes);
  const controller = new AbortController();
  let timedOut = false;
  const relayAbort = () => controller.abort();
  options.signal?.addEventListener('abort', relayAbort, { once: true });
  if (options.signal?.aborted) relayAbort();
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const request: RequestInit = {
      method: options.method || (options.body === undefined ? 'GET' : 'POST'), redirect: 'error',
      headers: { accept: 'application/json', ...(options.body === undefined ? {} : { 'content-type': 'application/json' }), ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }), signal: controller.signal,
    };
    const response = await fetch(endpoint, request).catch(() => { throw new ModelApiConnectionError('request'); });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ModelApiHttpError(response.status);
    }
    const payload = await consume(response, limit, controller.signal);
    if (controller.signal.aborted) throw new LocalModelRequestError(timedOut ? 'timeout' : 'cancelled', timeoutMs);
    return payload;
  } catch (error) {
    controller.abort();
    if (options.signal?.aborted) throw new LocalModelRequestError('cancelled');
    if (timedOut) throw new LocalModelRequestError('timeout', timeoutMs);
    if (error instanceof HttpResponseBodyError) throw new ModelApiResponseError(error.code);
    if (error instanceof HttpResponseReadError) throw new ModelApiConnectionError('response_body');
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', relayAbort);
  }
}

export function requestModelApiJson(endpoint: string, options: ModelApiHttpOptions = {}): Promise<unknown> {
  return requestModelApiResponse(endpoint, options, readModelResponse);
}

/** Compatible text inference. Tool execution and input admission belong to its caller. */
export class ModelApiTransport {
  constructor(private readonly config: Config, private readonly deepseek?: DeepSeekGrant) {}

  async complete(messages: ModelApiMessage[], options: ModelApiRequestOptions = {}): Promise<{
    text: string;
    usage?: Record<string, unknown>;
    responseMode: 'json' | 'sse';
  }> {
    if (options.signal?.aborted) throw new LocalModelRequestError('cancelled');
    const { endpoint, protocol } = resolveModelApiInferenceTarget(this.deepseek ? DEEPSEEK_ENDPOINT
      : this.config.localAiBaseUrl || this.config.ollamaBaseUrl || this.config.localLlmBaseUrl || 'http://127.0.0.1:11434');
    const timeoutMs = options.timeoutMs !== undefined
      ? Math.max(250, Math.floor(options.timeoutMs))
      : Math.max(5000, this.config.localAiTimeoutMs || this.config.ollamaTimeoutMs || this.config.localLlmTimeoutMs || 45000);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.deepseek) {
      if (messages.some(message => typeof message.content !== 'string' || this.deepseek!.containsKey(message.content))) {
        throw new ModelApiResponseError('invalid_envelope');
      }
      headers.Authorization = this.deepseek.authorize(endpoint);
    } else if (this.config.localAiApiKey) headers.Authorization = `Bearer ${this.config.localAiApiKey}`;
    const stream = !this.deepseek && options.stream === true;
    const model = this.deepseek?.model || options.model || this.config.localAiModel || this.config.ollamaModel || this.config.localLlmModel || 'qwen2.5-coder:7b';
    const maxTokens = Math.max(128, options.maxTokens || this.config.localLlmMaxOutputTokens || 768);
    const finishCall = beginModelCall(this.deepseek ? 'deepseek' : 'compatible_api', model);
    return requestModelApiResponse(endpoint, {
      headers: { ...headers, ...(stream ? { accept: 'text/event-stream, application/json' } : {}) },
      timeoutMs, signal: options.signal, maxResponseBytes: options.maxResponseBytes,
      body: protocol === 'responses'
        ? { model, stream, input: buildResponsesInput(messages), store: false, max_output_tokens: maxTokens }
        : { model, stream, messages, temperature: options.temperature ?? 0.1, max_tokens: maxTokens,
          ...(this.deepseek ? { thinking: { type: 'disabled' } } : {}) },
    }, async (response, maxBytes, signal) => {
      if (stream) {
        const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (contentType === 'text/event-stream') {
          const read = protocol === 'responses' ? readModelApiResponsesStream : readModelApiEventStream;
          return { ...await read(response, { maxBytes, signal, onTextDelta: options.onTextDelta }), responseMode: 'sse' as const };
        }
        // A gateway may ignore stream:true and send a complete JSON response to
        // the same request. Never repeat inference to negotiate its protocol.
        if (contentType !== 'application/json' && !contentType?.endsWith('+json')) throw new ModelApiStreamError('invalid');
      }
      const json = await readModelResponse(response, maxBytes, signal);
      if (this.deepseek) {
        const { choice, message } = readSingleModelApiJsonChoice(json);
        if (choice.finish_reason !== 'stop' || message.server_tool_calls != null || typeof message.content !== 'string'
            || this.deepseek.containsKey(message.content)) throw new ModelApiResponseError('invalid_envelope');
      }
      return { ...(protocol === 'responses' ? parseModelApiResponsesText(json) : parseCompletion(json)), responseMode: 'json' as const };
    }).then(result => {
      if (this.deepseek && result.usage?.prompt_cache_hit_tokens !== undefined) {
        result.usage = { ...result.usage, cache_read_input_tokens: result.usage.prompt_cache_hit_tokens };
      }
      finishCall('succeeded', result.usage);
      return result;
    }, error => {
      finishCall(options.signal?.aborted ? 'cancelled'
        : error instanceof LocalModelRequestError && error.code === 'timeout' ? 'timeout' : 'failed');
      if (this.deepseek && error instanceof ModelApiHttpError) error.message = deepSeekHttpMessage(error.status);
      throw error;
    });
  }
}

function responseObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Direct JSON chat and tool probes both require a single valid choice envelope. */
export function readSingleModelApiJsonChoice(json: unknown) {
  const payload = responseObject(json);
  if (!payload || payload.error != null || !Array.isArray(payload.choices) || payload.choices.length !== 1)
    throw new ModelApiResponseError('invalid_envelope');
  const choice = responseObject(payload.choices[0]);
  const message = responseObject(choice?.message);
  if (!choice || !message || (choice.index !== undefined && choice.index !== 0))
    throw new ModelApiResponseError('invalid_envelope');
  return { choice, message, usage: responseObject(payload.usage) };
}

/** A 200 response, and even syntactically valid plan text, do not establish completion. */
function parseCompletion(json: unknown): { text: string; usage?: Record<string, unknown> } {
  const { choice, message, usage } = readSingleModelApiJsonChoice(json);
  // Some compatible gateways omit finish_reason. An explicit unfinished,
  // filtered or tool-call response cannot become text, evidence or a plan.
  if ((choice.finish_reason !== undefined && choice.finish_reason !== 'stop')
    || (message.role != null && message.role !== 'assistant')
    || message.tool_calls != null || message.function_call != null || message.refusal != null)
    throw new ModelApiStreamError('non_text');
  const content = message.content;
  const parts = Array.isArray(content) ? content.map(item => {
    const part = responseObject(item);
    if (!part || (part.type !== undefined && part.type !== 'text') || typeof part.text !== 'string')
      throw new ModelApiStreamError('non_text');
    return part.text;
  }) : undefined;
  const text = (typeof content === 'string' ? content : parts?.join('') ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new ModelApiStreamError('non_text');
  return { text, usage };
}
