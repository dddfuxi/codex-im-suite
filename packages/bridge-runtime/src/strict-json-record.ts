/** Parse a bounded UTF-8 buffer without silently replacing malformed bytes or duplicate keys. */
export function parseStrictJsonRecord(bytes: Uint8Array): Record<string, unknown> {
  return parseStrictJsonObjectText(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

/** Use only after applying the caller's byte budget and strict UTF-8 decoding. */
export function parseStrictJsonObjectText(text: string, maxDepth = Infinity): Record<string, unknown> {
  const objects: Array<Set<string> | null> = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{' || text[i] === '[') {
      if (objects.length >= maxDepth) throw new Error('strict_json_depth_limit');
      objects.push(text[i] === '{' ? new Set() : null);
    } else if (text[i] === '}' || text[i] === ']') objects.pop();
    else if (text[i] === '"') {
      const begin = i++;
      for (; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      let next = i + 1; while (/\s/u.test(text[next] ?? '') && next < text.length) next++;
      const keys = objects.at(-1);
      if (keys && text[next] === ':') {
        const key: string = JSON.parse(text.slice(begin, i + 1));
        if (keys.has(key)) throw new Error('strict_json_duplicate_key');
        keys.add(key);
      }
    }
  }
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('strict_json_object_required');
  return data as Record<string, unknown>;
}
