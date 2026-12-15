import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifyToolResultQuality } from 'claude-to-im/evidence';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { decodeCanonicalImageBase64, imageExtension } from './codex-native-image-artifacts.js';
import { collectManagedMcpOutputPaths, hasManagedMcpOutputClaim } from './mcp-artifact-output.js';

const MAX_OUTPUTS = 12;
const MAX_FILE_BYTES = 16 * 1024 ** 2;
const MAX_TURN_BYTES = 64 * 1024 ** 2;
const MAX_BLOCKS = 32;
const MAX_CAPTURE_CALLS = 128;
const SAFE_ID = /^[a-zA-Z0-9_-]{1,160}$/u;
const extensions: Readonly<Record<string, string>> = Object.freeze({
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
});
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export interface CodexMcpArtifactResult {
  images: string[];
  files: string[];
  content: string;
  isError: boolean;
}

/** Admit successful SDK MCP image bytes or explicit files already owned by this turn.
 * Text, resource links and paths outside the managed turn directory are not outputs. */
export class CodexMcpArtifacts {
  private readonly calls = new Set<string>();
  private readonly paths = new Set<string>();
  private threadId?: string;
  private invalidThread = false;
  private bytes = 0;

  constructor(private readonly directory?: string) {}

  bindThread(value: unknown): void {
    if (typeof value !== 'string' || !SAFE_ID.test(value) || (this.threadId && this.threadId !== value)) this.invalidThread = true;
    else this.threadId = value;
  }

  acceptCompleted(item: Record<string, unknown>): CodexMcpArtifactResult | undefined {
    if (item.type !== 'mcp_tool_call') return undefined;
    const result = record(item.result);
    const content = Array.isArray(result?.content) ? result.content : [];
    const structured = result?.structured_content;
    const hasInline = content.some(raw => record(raw)?.type === 'image');
    const hasFiles = hasManagedMcpOutputClaim(structured);
    if (!hasInline && !hasFiles) return undefined;
    const failed = item.status !== 'completed' || !!item.error || result?.isError === true || result?.is_error === true
      || !classifyToolResultQuality(structured).ok
      || content.length <= MAX_BLOCKS && content.some(raw => {
        const block = record(raw);
        return block?.type === 'text' && typeof block.text === 'string'
          && block.text.length <= 8192 && !classifyToolResultQuality(block.text).ok;
      });
    const images: string[] = [];
    const files: string[] = [];
    const id = item.id;
    if (!failed && this.directory && this.threadId && !this.invalidThread
      && typeof id === 'string' && SAFE_ID.test(id) && this.calls.size < MAX_CAPTURE_CALLS && !this.calls.has(id) && content.length <= MAX_BLOCKS
      && this.paths.size < MAX_OUTPUTS && this.bytes < MAX_TURN_BYTES) {
      this.calls.add(id);
      for (const [index, raw] of content.entries()) {
        if (this.paths.size >= MAX_OUTPUTS || this.bytes >= MAX_TURN_BYTES) break;
        const block = record(raw);
        if (block?.type !== 'image' || typeof block.mimeType !== 'string' || typeof block.data !== 'string'
          || !Object.hasOwn(extensions, block.mimeType)) continue;
        const extension = extensions[block.mimeType];
        const bytes = decodeCanonicalImageBase64(block.data, Math.min(MAX_FILE_BYTES, MAX_TURN_BYTES - this.bytes));
        if (!bytes || imageExtension(bytes) !== extension) continue;
        const output = this.writeImage(bytes, extension, id, index);
        if (!output) continue;
        images.push(output);
        this.paths.add(this.pathKey(output));
        this.bytes += bytes.length;
      }
      if (hasFiles && this.paths.size < MAX_OUTPUTS && this.bytes < MAX_TURN_BYTES) {
        for (const file of collectManagedMcpOutputPaths({ content: '', structuredContent: structured, artifactDirectory: this.directory })) {
          const key = this.pathKey(file);
          if (this.paths.has(key)) continue;
          let stat: fs.Stats | undefined;
          try { stat = fs.lstatSync(file, { throwIfNoEntry: false }); }
          catch { continue; }
          if (!stat?.isFile() || stat.nlink !== 1 || !stat.size || stat.size > Math.min(MAX_FILE_BYTES, MAX_TURN_BYTES - this.bytes)) continue;
          files.push(file);
          this.paths.add(key);
          this.bytes += stat.size;
          if (this.paths.size >= MAX_OUTPUTS || this.bytes >= MAX_TURN_BYTES) break;
        }
      }
    }
    return { images, files, isError: failed, content: JSON.stringify({
      ok: !failed,
      message: failed ? 'MCP 未成功返回产物。' : images.length || files.length ? '已核验 MCP 返回的产物。' : '本次未登记 MCP 返回的产物。',
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
    }) };
  }

  private pathKey(value: string): string {
    return process.platform === 'win32' ? value.toLowerCase() : value;
  }

  private writeImage(bytes: Buffer, extension: string, id: string, index: number): string | undefined {
    const directory = this.directory!;
    const digest = crypto.createHash('sha256').update(JSON.stringify([this.threadId, id, index])).digest('hex');
    const filePath = path.join(directory, `codex-mcp-image-${digest.slice(0, 24)}${extension}`);
    let created = false;
    try {
      assertUnredirectedPath(directory);
      if (!fs.lstatSync(directory).isDirectory()) return undefined;
      const fd = fs.openSync(filePath, 'wx');
      created = true;
      try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
      return filePath;
    } catch {
      if (created) {
        try { fs.unlinkSync(filePath); } catch { /* Failed output never becomes a receipt. */ }
      }
      return undefined;
    }
  }
}
