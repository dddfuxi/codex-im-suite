import { ModelApiStreamError, readModelApiSseRecords, type ModelApiStreamOptions } from './model-api-event-stream.js';
import type { ModelApiMessage } from './model-api-transport.js';

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Stateless input; preserve roles and translate only bytes already admitted by Runtime. */
export function buildResponsesInput(messages: ModelApiMessage[]) {
  return messages.map(message => ({ role: message.role, content: typeof message.content === 'string' ? message.content
    : message.content.map(part => part.type === 'text' ? { type: 'input_text', text: part.text }
      : part.type === 'image_url' ? { type: 'input_image', image_url: part.image_url.url }
        : { type: 'input_file', filename: part.file.filename, file_data: part.file.file_data }),
  }));
}

export function readCompletedResponsesOutput(json: unknown) {
  const response = record(json);
  if (response?.object !== 'response' || typeof response.id !== 'string' || !response.id
    || response.status !== 'completed' || response.error != null || response.incomplete_details != null || !Array.isArray(response.output)) {
    throw new ModelApiStreamError('incomplete');
  }
  const output = response.output.map(item => {
    const parsed = record(item);
    if (!parsed) throw new ModelApiStreamError('invalid');
    return parsed;
  });
  return { id: response.id, output, usage: record(response.usage) };
}

type Phase = 'commentary' | 'final_answer';
type WireItem = { type: 'message'; id?: string; phase?: Phase; parts: string[] } | { type: 'reasoning'; id?: string };

function parseOutputItem(value: unknown, finished: boolean): WireItem {
  const item = record(value);
  const id = typeof item?.id === 'string' && item.id ? item.id : undefined;
  if (!item || (item.id !== undefined && !id)) throw new ModelApiStreamError('invalid');
  if (item.type === 'reasoning') return { type: 'reasoning', id };
  if (item.type !== 'message' || item.role !== 'assistant' || (finished && item.status !== undefined && item.status !== 'completed')
    || (item.phase != null && item.phase !== 'commentary' && item.phase !== 'final_answer')) throw new ModelApiStreamError('non_text');
  if (!Array.isArray(item.content)) throw new ModelApiStreamError('non_text');
  const parts = item.content.map(part => readTextPart(part));
  return { type: 'message', id, phase: item.phase ?? undefined, parts };
}

/** Tool probes may see a preamble, but it is never proof of a tool call. */
export function isResponsesCommentary(item: Record<string, unknown>): boolean {
  if (item.phase !== 'commentary' || item.type !== 'message') return false;
  const parsed = parseOutputItem(item, true);
  return parsed.type === 'message' && parsed.phase === 'commentary';
}

function readTextPart(part: unknown): string {
  const row = record(part);
  if (row?.type !== 'output_text' || typeof row.text !== 'string') throw new ModelApiStreamError('non_text');
  return row.text;
}

function readTextSnapshot(json: unknown) {
  const { output: rawOutput, usage } = readCompletedResponsesOutput(json);
  const output = rawOutput.map(item => parseOutputItem(item, true));
  const ids = new Set();
  let outputIndex = -1;
  let commentary = false;
  for (const [index, item] of output.entries()) {
    if (item.id && ids.has(item.id)) throw new ModelApiStreamError('invalid');
    if (item.id) ids.add(item.id);
    if (item.type === 'reasoning') continue;
    if (outputIndex !== -1) throw new ModelApiStreamError('non_text');
    if (item.phase === 'commentary') { commentary = true; continue; }
    if (commentary && item.phase !== 'final_answer') throw new ModelApiStreamError('non_text');
    outputIndex = index;
  }
  const message = output[outputIndex];
  if (message?.type !== 'message') throw new ModelApiStreamError('non_text');
  const text = message.parts.join('').replace(/\r\n/gu, '\n').trim();
  if (!text) throw new ModelApiStreamError('non_text');
  return { text, usage, output, outputIndex };
}

export function parseModelApiResponsesText(json: unknown): { text: string; usage?: Record<string, unknown> } {
  const { text, usage } = readTextSnapshot(json);
  return { text, usage };
}

/** A typed response.completed snapshot, bound to this SSE response, is the only terminal. */
export async function readModelApiResponsesStream(response: Response, options: ModelApiStreamOptions): Promise<{ text: string; usage?: Record<string, unknown> }> {
  let id: string | undefined;
  let final: ReturnType<typeof readTextSnapshot> | undefined;
  type ObservedPart = { deltas: string[]; added?: string; textDone?: string; partDone?: string };
  type ObservedItem = { id: string; type: WireItem['type']; phase?: Phase; added?: boolean; finished?: boolean;
    parts: Map<number, ObservedPart>; doneParts?: string[] };
  const items = new Map<number, ObservedItem>();
  const indexes = new Map<string, number>();
  let previewItem: ObservedItem | undefined;
  let previewLength = 0;

  function observe(index: unknown, itemId: unknown, type: WireItem['type']): ObservedItem {
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || typeof itemId !== 'string' || !itemId)
      throw new ModelApiStreamError('invalid');
    const current = items.get(index);
    const previousIndex = indexes.get(itemId);
    if ((current && (current.id !== itemId || current.type !== type)) || (previousIndex !== undefined && previousIndex !== index))
      throw new ModelApiStreamError('invalid');
    if (current) return current;
    const item = { id: itemId, type, parts: new Map<number, ObservedPart>() };
    items.set(index, item);
    indexes.set(itemId, index);
    return item;
  }

  function bindItem(index: unknown, wire: WireItem): ObservedItem {
    const item = observe(index, wire.id, wire.type);
    if (wire.type === 'message') {
      if (item.phase && wire.phase && item.phase !== wire.phase) throw new ModelApiStreamError('invalid');
      item.phase ??= wire.phase;
    }
    return item;
  }

  function inspectProgress(envelope: Record<string, unknown>) {
    if (envelope.output === undefined) return;
    if (!Array.isArray(envelope.output)) throw new ModelApiStreamError('invalid');
    for (const [index, item] of envelope.output.entries()) bindItem(index, parseOutputItem(item, false));
  }

  function matchParts(item: ObservedItem, parts: readonly string[]) {
    if (item.doneParts && (item.doneParts.length !== parts.length || item.doneParts.some((text, index) => text !== parts[index])))
      throw new ModelApiStreamError('invalid');
    for (const [index, part] of item.parts) {
      const actual = parts[index];
      if (actual === undefined || (part.added !== undefined && !actual.startsWith(part.added))
        || (part.deltas.length && (part.added ?? '') + part.deltas.join('') !== actual)
        || (part.textDone !== undefined && part.textDone !== actual) || (part.partDone !== undefined && part.partDone !== actual))
        throw new ModelApiStreamError('invalid');
    }
  }

  function preview(item: ObservedItem, index: number, text: string) {
    // Later parts may arrive interleaved. Only the first part is safe to
    // display incrementally; the terminal snapshot supplies the rest in order.
    if (text && index === 0 && previewItem === item && options.onTextDelta) {
      options.onTextDelta(text);
      previewLength += text.length;
    }
  }

  await readModelApiSseRecords(response, options, (event, envelopeType) => {
    if (event === null) throw new ModelApiStreamError('incomplete');
    if (typeof event.type !== 'string' || (envelopeType && envelopeType !== event.type)) throw new ModelApiStreamError('invalid');
    if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') throw new ModelApiStreamError('incomplete');
    if (event.type === 'response.created') {
      const envelope = record(event.response);
      const createdId = envelope?.id;
      if (!envelope || id || typeof createdId !== 'string' || !createdId) throw new ModelApiStreamError('invalid');
      id = createdId;
      inspectProgress(envelope);
      return;
    }
    if (!id) throw new ModelApiStreamError('invalid');
    switch (event.type) {
      case 'response.in_progress': {
        const envelope = record(event.response);
        if (!envelope || envelope.id !== id) throw new ModelApiStreamError('invalid');
        inspectProgress(envelope);
        return;
      }
      case 'response.output_item.added':
      case 'response.output_item.done': {
        const finished = event.type === 'response.output_item.done';
        const wire = parseOutputItem(event.item, finished);
        const item = bindItem(event.output_index, wire);
        if (item.finished || (!finished && item.added)) throw new ModelApiStreamError('invalid');
        if (wire.type === 'message') {
          if (finished) {
            matchParts(item, wire.parts);
            item.doneParts = wire.parts;
          } else if (!previewItem && item.phase === 'final_answer' && !item.parts.size) {
            previewItem = item;
          }
        }
        if (finished) item.finished = true;
        else item.added = true;
        return;
      }
      case 'response.content_part.added':
      case 'response.content_part.done':
      case 'response.output_text.delta':
      case 'response.output_text.done':
      case 'response.output_text.annotation.added': {
        const { content_index: index } = event;
        const item = observe(event.output_index, event.item_id, 'message');
        if (item.finished || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)
          throw new ModelApiStreamError('invalid');
        let part = item.parts.get(index);
        if (!part) { part = { deltas: [] }; item.parts.set(index, part); }
        if (event.type === 'response.output_text.delta') {
          if (typeof event.delta !== 'string' || part.textDone !== undefined || part.partDone !== undefined) throw new ModelApiStreamError('invalid');
          part.deltas.push(event.delta);
          preview(item, index, event.delta);
        } else if (event.type !== 'response.output_text.annotation.added') {
          const key = event.type === 'response.content_part.added' ? 'added'
            : event.type === 'response.content_part.done' ? 'partDone' : 'textDone';
          const value = key === 'textDone' ? event.text : readTextPart(event.part);
          if (typeof value !== 'string' || part[key] !== undefined
            || (key === 'added' && (part.deltas.length || part.textDone !== undefined || part.partDone !== undefined))) throw new ModelApiStreamError('invalid');
          part[key] = value;
          if (key === 'added') preview(item, index, value);
        }
        return;
      }
      case 'response.reasoning_summary_part.added':
      case 'response.reasoning_summary_part.done':
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_text.delta':
      case 'response.reasoning_text.done':
        return; // Never commit a preview, individual content part or reasoning summary.
      case 'response.completed':
        if (record(event.response)?.id !== id) throw new ModelApiStreamError('invalid');
        final = readTextSnapshot(event.response);
        for (const [index, item] of items) {
          const snapshot = final.output[index];
          if (!snapshot || snapshot.id !== item.id || snapshot.type !== item.type
            || (item.phase && (snapshot.type !== 'message' || snapshot.phase !== item.phase))) throw new ModelApiStreamError('invalid');
          if (snapshot.type === 'message') matchParts(item, snapshot.parts);
        }
        // Unlabelled deltas cannot be previewed until the selected answer is
        // known. A validated snapshot also fills any suffix omitted by SSE.
        const answer = final.output[final.outputIndex];
        if (answer.type === 'message' && options.onTextDelta) {
          const remainder = answer.parts.join('').slice(previewLength);
          if (remainder) options.onTextDelta(remainder);
        }
        return false;
      default:
        throw new ModelApiStreamError('non_text');
    }
  });
  if (!final) throw new ModelApiStreamError('incomplete');
  return { text: final.text, usage: final.usage };
}
