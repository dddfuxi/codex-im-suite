import { readBoundedRegularFile } from './verified-file.js';
import { writeUtf8TextAtomic } from './atomic-text-file.js';

const MAX_BYTES = 1024 * 1024;
const REASONS = {
  invalid_text: '不是完整的 UTF-8 文本，或含有损坏字符',
  empty: '文件为空',
  unsafe_file: '文件不可读、不是独立普通文件或大小超过 1 MiB',
  invalid_block: '受控区块标记不完整或有冲突',
  conflict: '文件已被其他操作修改',
  write_failed: '文件未能安全写入',
  rollback_failed: '自动恢复未完成，请保留原件核对',
};

/** Only fixed diagnostics may leave the document boundary. */
export class AgentHomeDocumentError extends Error {
  constructor(readonly code: keyof typeof REASONS) {
    super(`记忆文档：${REASONS[code]}`);
    this.name = 'AgentHomeDocumentError';
  }
}

/** Keep one leading BOM in the returned string so unchanged bytes survive a projection update. */
export function decodeMemoryMarkdown(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AgentHomeDocumentError('invalid_text');
  }
  if (/[\u0000\uFFFD]/u.test(text) || text.includes('\uFEFF', 1)) {
    throw new AgentHomeDocumentError('invalid_text');
  }
  return text;
}

/** A missing file is the only safe initial value. Never treat unreadable bytes as a blank template. */
export function readAgentHomeDocument(filePath: string): string | null {
  const invalid = () => new AgentHomeDocumentError('unsafe_file');
  try {
    const bytes = readBoundedRegularFile(filePath, MAX_BYTES, invalid, true);
    if (bytes === null) return null;
    const text = decodeMemoryMarkdown(bytes);
    if (!text.trim()) throw new AgentHomeDocumentError('empty');
    return text;
  } catch (error) {
    if (error instanceof AgentHomeDocumentError) throw error;
    throw new AgentHomeDocumentError('unsafe_file');
  }
}

export function validateAgentHomeContent(after: string): void {
  if (Buffer.byteLength(after, 'utf8') > MAX_BYTES) throw new AgentHomeDocumentError('unsafe_file');
  if (!after.trim()) throw new AgentHomeDocumentError('empty');
  if (decodeMemoryMarkdown(Buffer.from(after, 'utf8')) !== after) throw new AgentHomeDocumentError('invalid_text');
}

export function writeAgentHomeDocument(filePath: string, before: string | null, after: string): void {
  validateAgentHomeContent(after);
  if (readAgentHomeDocument(filePath) !== before) throw new AgentHomeDocumentError('conflict');
  if (before === after) return;
  try {
    writeUtf8TextAtomic(filePath, after);
  } catch {
    throw new AgentHomeDocumentError('write_failed');
  }
}
