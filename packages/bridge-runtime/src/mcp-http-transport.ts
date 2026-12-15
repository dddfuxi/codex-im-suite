import { HttpResponseBodyError, readBoundedUtf8Response, resolveHttpResponseBudget } from './http-response-body.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';

export class McpHttpTransportError extends Error {
  constructor(readonly code: 'response_limit' | 'invalid_utf8' | 'http_error' | 'protocol_error' | 'rpc_error' | 'session_error', readonly status?: number) {
    super(`MCP HTTP ${code}${status === undefined ? '' : ` (${status})`}; tool outcome may be unknown`);
    this.name = 'McpHttpTransportError';
  }
}

export interface McpHttpResponseBudget { remaining: number }
export function createMcpHttpResponseBudget(requested?: number): McpHttpResponseBudget {
  return { remaining: resolveHttpResponseBudget(requested) };
}

/** The same budget follows initialize, notification and request, including discovery refresh. */
export async function readMcpHttpResponse(response: Response, budget: McpHttpResponseBudget, signal?: AbortSignal): Promise<string> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new McpHttpTransportError('http_error', response.status);
  }
  try {
    const result = await readBoundedUtf8Response(response, { maxBytes: budget.remaining, signal });
    budget.remaining -= result.bytes;
    return result.text;
  } catch (error) {
    if (error instanceof HttpResponseBodyError) throw new McpHttpTransportError(error.code);
    throw error;
  }
}

type RpcReply<T> = { result: T } | { errorCode: number };

const protocolError = () => new McpHttpTransportError('protocol_error');

function readRpcMessage<T>(text: string, requestId: string, allowNotifications: boolean): RpcReply<T> | undefined {
  const message = parseStrictJsonObjectText(text, 64);
  if (message.jsonrpc !== '2.0') throw protocolError();
  const hasResult = Object.hasOwn(message, 'result'), hasError = Object.hasOwn(message, 'error');
  if (allowNotifications && typeof message.method === 'string' && message.method.startsWith('notifications/')
    && !Object.hasOwn(message, 'id') && !hasResult && !hasError) return undefined;
  if (Object.hasOwn(message, 'method') || message.id !== requestId || hasResult === hasError) throw protocolError();
  if (hasResult && message.result && typeof message.result === 'object' && !Array.isArray(message.result)) return { result: message.result as T };
  const error = message.error;
  if (hasError && error && typeof error === 'object' && !Array.isArray(error)) {
    const { code, message: description } = error as Record<string, unknown>;
    if (typeof code === 'number' && Number.isSafeInteger(code) && typeof description === 'string') return { errorCode: code };
  }
  throw protocolError();
}

function readRpcEventStream<T>(raw: string, requestId: string): RpcReply<T> {
  let reply: RpcReply<T> | undefined;
  let data: string[] = [];
  let cursor = 0;
  // Only an empty line dispatches the event, including at EOF. Multiple data
  // lines belong to one event; empty priming frames and comments are inert.
  // Anchor each match at the cursor so a long unterminated line is scanned once.
  const lines = /([^\r\n]*)(?:\r\n|\r|\n)/yu;
  for (let match = lines.exec(raw); match; match = lines.exec(raw)) {
    cursor = lines.lastIndex;
    const line = match[1];
    if (line === '') {
      const text = data.join('\n');
      data = [];
      if (text.trim() === '') continue;
      const candidate = readRpcMessage<T>(text, requestId, true);
      if (!candidate) continue;
      if (reply) throw protocolError();
      reply = candidate;
    } else if (line === 'data' || line.startsWith('data:')) {
      if (data.length >= 65_536) throw protocolError();
      const value = line.slice(5);
      data.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }
  if (!reply || data.length || cursor !== raw.length) throw protocolError();
  return reply;
}

/** Read one bounded POST response and bind its unique terminal result to this request. */
export async function readMcpHttpRpcReply<T>(response: Response, requestId: string, budget: McpHttpResponseBudget,
  signal?: AbortSignal): Promise<RpcReply<T>> {
  const raw = await readMcpHttpResponse(response, budget, signal);
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  try {
    if (type === 'text/event-stream') return readRpcEventStream<T>(raw, requestId);
    if (type === 'application/json') return readRpcMessage<T>(raw, requestId, false)!;
  } catch { throw protocolError(); }
  throw protocolError();
}
