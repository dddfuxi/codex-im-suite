import crypto from 'node:crypto';
import fs from 'node:fs';

/** This identifies an audio container; Runtime still owns decoder/codec validation. */
export function sniffAudioMimeType(bytes: Buffer): string | undefined {
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp'
    && /^M4[AB] $/.test(bytes.toString('ascii', 8, 12))
    && bytes.readUInt32BE(0) >= 12 && bytes.readUInt32BE(0) <= bytes.length) return 'audio/mp4';
  if (bytes.length >= 3 && bytes.toString('ascii', 0, 3) === 'ID3') return 'audio/mpeg';
  return undefined;
}

function hasOpusIdentificationPacket(bytes: Buffer): boolean {
  if (bytes.length < 28 || bytes.toString('ascii', 0, 4) !== 'OggS'
    || bytes[4] !== 0 || (bytes[5] & 3) !== 2) return false;
  const segments = bytes[26];
  const start = 27 + segments;
  if (!segments || bytes.length < start) return false;
  let packetLength = 0;
  let terminated = false;
  for (let i = 0; i < segments; i++) {
    packetLength += bytes[27 + i];
    if (bytes[27 + i] < 255) { terminated = true; break; }
  }
  return terminated && packetLength >= 19 && bytes.length >= start + packetLength
    && bytes.toString('ascii', start, start + 8) === 'OpusHead'
    && bytes[start + 8] === 1 && bytes[start + 9] > 0;
}

/** Upload the verified byte snapshot, never reopen the path after hashing it. */
export function readVerifiedOpusSnapshot(filePath: string, maxBytes: number, expectedSha256?: string): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('invalid_audio_size_limit');
  const before = fs.lstatSync(filePath);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('audio_regular_file_required');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) throw new Error('audio_source_changed');
    if (opened.size <= 0 || opened.size > maxBytes) throw new Error('audio_size_invalid');
    const bytes = Buffer.alloc(opened.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size !== opened.size) throw new Error('audio_source_changed');
    const snapshot = bytes.subarray(0, size);
    const sha256 = crypto.createHash('sha256').update(snapshot).digest('hex');
    if (expectedSha256 !== undefined && (!/^[a-f0-9]{64}$/i.test(expectedSha256)
      || sha256 !== expectedSha256.toLowerCase())) throw new Error('audio SHA-256 mismatch');
    if (!hasOpusIdentificationPacket(snapshot)) throw new Error('audio_ogg_opus_required');
    return snapshot;
  } finally {
    fs.closeSync(fd);
  }
}
