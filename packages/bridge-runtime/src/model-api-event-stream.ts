import { consumeBoundedUtf8Response } from './http-response-body.js';
import { parseModelApiJsonObject } from './model-api-json.js';

const MAX_RECORD_CHARS = 128 * 1024;
const MAX_EVENTS = 32768;

export class ModelApiStreamError extends Error {
  constructor(readonly code: 'invalid' | 'incomplete' | 'non_text') {
    super(code === 'incomplete' ? '模型流未正常结束，未采用不完整结果'
      : code === 'non_text' ? '模型流包含不支持的内容或未完成的回答'
        : '模型服务返回无效的流式响应');
    this.name = 'ModelApiStreamError';
  }
}

function record(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

export interface ModelApiStreamOptions {
  maxBytes: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

/** Shared byte, JSON record and UTF-8 boundary for both wire protocols. Null denotes [DONE]. */
export async function readModelApiSseRecords(response: Response, options: ModelApiStreamOptions,
  accept: (body: Record<string, unknown> | null, eventType?: string) => boolean | void): Promise<void> {
  let done = false;
  let events = 0;
  let lineParts: string[] = [];
  let data: string[] = [];
  let eventType: string | undefined;
  let recordChars = 0;
  let afterCr = false;

  function processLine(line: string) {
    if (line) {
      if (line === 'data') data.push('');
      else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      else if (line.startsWith('event:')) {
        eventType = line.slice(line[6] === ' ' ? 7 : 6);
        if (eventType === 'error') throw new ModelApiStreamError('invalid');
      }
      return;
    }
    recordChars = 0;
    if (data.length) {
      if (++events > MAX_EVENTS) throw new ModelApiStreamError('invalid');
      const body = data.join('\n');
      let parsed: Record<string, unknown> | null = null;
      if (body.trim() !== '[DONE]') {
        try { parsed = parseModelApiJsonObject(body); } catch { throw new ModelApiStreamError('invalid'); }
      }
      done = accept(parsed, eventType) === false;
      data = [];
    }
    eventType = undefined;
  }

  function addLinePart(text: string) {
    recordChars += text.length;
    if (recordChars > MAX_RECORD_CHARS) throw new ModelApiStreamError('invalid');
    if (text) lineParts.push(text);
  }

  await consumeBoundedUtf8Response(response, options, chunk => {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);
      if (afterCr) {
        afterCr = false;
        if (code === 10) { start = i + 1; continue; }
      }
      if (code !== 13 && code !== 10) continue;
      addLinePart(chunk.slice(start, i));
      processLine(lineParts.join(''));
      lineParts = [];
      if (done) return false;
      afterCr = code === 13;
      start = i + 1;
    }
    addLinePart(chunk.slice(start));
  });
  if (!done) throw new ModelApiStreamError('incomplete');
}

/** One UTF-8 Chat Completions choice with a normal choice stop and [DONE]. */
export async function readModelApiEventStream(response: Response, options: ModelApiStreamOptions): Promise<{ text: string; usage?: Record<string, unknown> }> {
  const deltas: string[] = [];
  let usage: Record<string, unknown> | undefined;
  let choiceFinished = false;
  await readModelApiSseRecords(response, options, payload => {
    if (payload === null) {
      if (!choiceFinished) throw new ModelApiStreamError('incomplete');
      return false;
    }
    if (payload.error != null || !Array.isArray(payload.choices) || payload.choices.length > 1) throw new ModelApiStreamError('invalid');
    const metrics = record(payload.usage);
    if (metrics) usage = metrics;
    if (!payload.choices.length) return;
    const choice = record(payload.choices[0]);
    const delta = record(choice?.delta);
    if (!choice || !delta || (choice.index !== undefined && choice.index !== 0) || choiceFinished) throw new ModelApiStreamError('invalid');
    if (delta.tool_calls != null || delta.function_call != null || delta.refusal != null
      || (delta.role != null && delta.role !== 'assistant')
      || (delta.content != null && typeof delta.content !== 'string')) throw new ModelApiStreamError('non_text');
    if (choice.finish_reason != null) {
      if (choice.finish_reason !== 'stop') throw new ModelApiStreamError('non_text');
      choiceFinished = true;
    }
    if (typeof delta.content === 'string' && delta.content) {
      deltas.push(delta.content);
      options.onTextDelta?.(delta.content);
    }
  });
  const text = deltas.join('').replace(/\r\n/g, '\n').trim();
  if (!text) throw new ModelApiStreamError('non_text');
  return { text, usage };
}
