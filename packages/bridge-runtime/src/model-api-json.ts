import { parseStrictJsonObjectText } from './strict-json-record.js';

/** Each already bounded HTTP response or SSE record has one unambiguous object. */
export function parseModelApiJsonObject(text: string): Record<string, unknown> {
  return parseStrictJsonObjectText(text, 64);
}
