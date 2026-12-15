import { asTextAttachmentMediaType } from '../../../input-evidence.js';

export function readFeishuSdkResourceHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const matches = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  return matches.length === 1 && typeof matches[0][1] === 'string' ? matches[0][1] : undefined;
}

export function classifyFeishuResourceContent(resourceType: string, contentType?: string, disposition?: string) {
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  const text = resourceType === 'file' && mediaType ? asTextAttachmentMediaType(mediaType) : undefined;
  // Feishu also sends API status envelopes as application/json. Only an explicit
  // attachment disposition from the bound file response disambiguates them.
  const json = mediaType === 'application/json' || mediaType?.endsWith('+json') === true;
  const jsonAttachment = text === 'application/json' && /^attachment(?:\s*;|\s*$)/iu.test(disposition?.trim() ?? '');
  return { mediaType, json, jsonAttachment, text };
}

export function textResourceExtension(mediaType: string): string | undefined {
  switch (asTextAttachmentMediaType(mediaType)) {
    case 'text/plain': return 'txt';
    case 'text/markdown': return 'md';
    case 'text/csv': return 'csv';
    case 'text/tab-separated-values': return 'tsv';
    case 'application/json': return 'json';
    default: return undefined;
  }
}
