export const INPUT_EVIDENCE_PROTOCOL = 'cti-input-evidence/v1' as const;
export const PDF_MEDIA_TYPE = 'application/pdf';

export type TextAttachmentMediaType = 'text/plain' | 'text/markdown' | 'text/csv' | 'text/tab-separated-values' | 'application/json';

export function asTextAttachmentMediaType(value: string): TextAttachmentMediaType | undefined {
  switch (value) {
    case 'text/plain': case 'text/markdown': case 'text/csv': case 'text/tab-separated-values': case 'application/json':
      return value;
    default: return undefined;
  }
}

/** Bounded format sniff, not a PDF parser or a claim that every page is valid. */
export function hasPdfFileMarkers(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder();
  return /^%PDF-(?:1\.[0-7]|2\.0)(?:\r|\n)/u.test(decoder.decode(bytes.subarray(0, 10)))
    && /%%EOF[\x00\x09\x0a\x0c\x0d\x20]*$/u.test(decoder.decode(bytes.subarray(Math.max(0, bytes.length - 1024))));
}

export type InputEvidenceKind = 'image' | 'audio' | 'video' | 'file';

export interface InputEvidenceFileLike {
  id: string;
  type: string;
}

export interface InputEvidenceDescriptor {
  id: string;
  kind: InputEvidenceKind;
  mediaType: string;
}

export interface ProviderInputEvidenceReceipt {
  protocol: typeof INPUT_EVIDENCE_PROTOCOL;
  provider: string;
  accepted: InputEvidenceDescriptor[];
}

export function classifyInputEvidenceKind(mediaType: string): InputEvidenceKind {
  const normalized = mediaType.trim().toLowerCase();
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('video/')) return 'video';
  return 'file';
}

export function describeInputEvidence(files?: InputEvidenceFileLike[]): InputEvidenceDescriptor[] {
  return (files || [])
    .filter((file) => !!file.id?.trim() && !!file.type?.trim())
    .map((file) => ({
      id: file.id.trim(),
      kind: classifyInputEvidenceKind(file.type),
      mediaType: file.type.trim().toLowerCase(),
    }));
}

export function buildProviderInputEvidenceReceipt(
  files: InputEvidenceFileLike[] | undefined,
  provider: string,
  acceptedKinds?: InputEvidenceKind[],
): ProviderInputEvidenceReceipt | null {
  const allowedKinds = acceptedKinds?.length ? new Set(acceptedKinds) : null;
  const accepted = describeInputEvidence(files)
    .filter((item) => !allowedKinds || allowedKinds.has(item.kind));
  if (accepted.length === 0) return null;
  return {
    protocol: INPUT_EVIDENCE_PROTOCOL,
    provider: provider.trim() || 'unknown',
    accepted,
  };
}

export function parseProviderInputEvidenceReceipt(value: unknown): ProviderInputEvidenceReceipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.protocol !== INPUT_EVIDENCE_PROTOCOL || typeof record.provider !== 'string') return null;
  if (!Array.isArray(record.accepted)) return null;

  const accepted = record.accepted.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const descriptor = item as Record<string, unknown>;
    const id = typeof descriptor.id === 'string' ? descriptor.id.trim() : '';
    const kind = descriptor.kind;
    const mediaType = typeof descriptor.mediaType === 'string' ? descriptor.mediaType.trim().toLowerCase() : '';
    if (!id || !mediaType || (kind !== 'image' && kind !== 'audio' && kind !== 'video' && kind !== 'file')) return [];
    return [{ id, kind, mediaType } as InputEvidenceDescriptor];
  });
  if (accepted.length === 0) return null;
  return {
    protocol: INPUT_EVIDENCE_PROTOCOL,
    provider: record.provider.trim() || 'unknown',
    accepted,
  };
}
