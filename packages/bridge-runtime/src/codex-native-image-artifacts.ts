import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { sseEvent } from './sse-utils.js';

// Deployment marker: codex-native-image-artifacts/v1
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_ROLLOUT_TAIL_BYTES = 64 * 1024 * 1024;
const SAFE_ID = /^[a-zA-Z0-9_-]{1,160}$/u;

export interface NativeImageArtifact {
  callId: string;
  filePath: string;
}

interface RecoveryOptions {
  codexHome: string;
  artifactDirectory: string;
  attemptStartedAt: number;
}

export function imageExtension(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return '.png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return '.jpg';
  if (/^GIF8[79]a$/u.test(bytes.subarray(0, 6).toString('ascii'))) return '.gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  return null;
}

export function decodeCanonicalImageBase64(encoded: string, maxBytes: number): Buffer | null {
  if (!encoded || maxBytes < 1 || encoded.length > Math.ceil(maxBytes / 3) * 4
    || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length > 0 && bytes.length <= maxBytes && bytes.toString('base64') === encoded ? bytes : null;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

/** Only this SDK attempt's verified native output may cross into its turn directory. */
export class CodexNativeImageArtifacts {
  private threadId = '';
  private rolloutPath = '';
  private cursor = 0;
  private remainder = '';
  private readonly decoder = new StringDecoder('utf8');
  private lines: Array<Record<string, unknown>> = [];
  private invalid = false;
  private readonly artifacts = new Map<string, NativeImageArtifact>();

  constructor(private readonly options: RecoveryOptions) {}

  bindThread(threadId: string): void {
    if (!SAFE_ID.test(threadId) || (this.threadId && this.threadId !== threadId)) {
      this.invalid = true;
      return;
    }
    this.threadId = threadId;
  }

  acceptItem(item: Record<string, unknown>): NativeImageArtifact | null {
    if (!['imageGeneration', 'image_generation_call', 'image_generation'].includes(String(item.type))) return null;
    return this.acceptImage(item, true);
  }

  private acceptImage(item: Record<string, unknown>, allowInline: boolean): NativeImageArtifact | null {
    const callId = String(item.call_id || item.id || '');
    if (this.invalid || !this.threadId || !SAFE_ID.test(callId) || item.status !== 'completed') return null;
    if (this.artifacts.has(callId)) return null;
    try {
      let bytes: Buffer;
      const savedPath = item.saved_path || item.savedPath;
      if (typeof savedPath === 'string' && savedPath) {
        const expectedRoot = path.join(fs.realpathSync(this.options.codexHome), 'generated_images', this.threadId);
        const root = fs.realpathSync(expectedRoot);
        const compare = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
        if (compare(root) !== compare(expectedRoot)) return null;
        const source = fs.realpathSync(savedPath);
        if (!inside(root, source) || path.parse(source).name !== callId) return null;
        const stat = fs.statSync(source);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) return null;
        bytes = fs.readFileSync(source);
      } else {
        if (!allowInline || typeof item.result !== 'string') return null;
        const decoded = decodeCanonicalImageBase64(item.result.trim(), MAX_IMAGE_BYTES);
        if (!decoded) return null;
        bytes = decoded;
      }
      if (bytes.length <= 0 || bytes.length > MAX_IMAGE_BYTES) return null;
      const extension = imageExtension(bytes);
      if (!extension) return null;
      fs.mkdirSync(this.options.artifactDirectory, { recursive: true });
      const output = path.join(this.options.artifactDirectory, `codex-image-${callId}${extension}`);
      // Do not overwrite a previous turn's file, even if a provider reused an ID.
      fs.writeFileSync(output, bytes, { flag: 'wx' });
      const artifact = { callId, filePath: output };
      this.artifacts.set(callId, artifact);
      return artifact;
    } catch {
      return null;
    }
  }

  private locateRollout(): boolean {
    if (this.rolloutPath) return true;
    if (this.invalid || !this.threadId) return false;
    const root = path.join(this.options.codexHome, 'sessions');
    try {
      // Names only; never inspect unrelated session bodies or generated-image folders.
      const matches = fs.readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${this.threadId}.jsonl`))
        .map((entry) => path.join(entry.parentPath, entry.name));
      if (matches.length !== 1) return false;
      const file = matches[0];
      const fd = fs.openSync(file, 'r');
      try {
        const header = Buffer.alloc(1024 * 1024);
        const count = fs.readSync(fd, header, 0, header.length, 0);
        const firstLine = header.subarray(0, count).toString('utf8').split('\n')[0];
        const meta = JSON.parse(firstLine);
        if (meta.type !== 'session_meta' || meta.payload?.id !== this.threadId) return false;
        const size = fs.fstatSync(fd).size;
        this.cursor = Math.max(0, size - MAX_ROLLOUT_TAIL_BYTES);
        // A bounded tail may begin midway through JSON. Drop only that fragment.
        if (this.cursor > 0) this.remainder = '__partial__';
      } finally {
        fs.closeSync(fd);
      }
      this.rolloutPath = file;
      return true;
    } catch {
      return false;
    }
  }

  private readAppend(): void {
    if (!this.locateRollout()) return;
    const fd = fs.openSync(this.rolloutPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size < this.cursor || size - this.cursor > MAX_ROLLOUT_TAIL_BYTES) {
        this.invalid = true;
        return;
      }
      const buffer = Buffer.alloc(size - this.cursor);
      const count = fs.readSync(fd, buffer, 0, buffer.length, this.cursor);
      this.cursor += count;
      const partial = this.remainder === '__partial__';
      const source = (partial ? '' : this.remainder) + this.decoder.write(buffer.subarray(0, count));
      const parts = source.split('\n');
      this.remainder = parts.pop() || '';
      if (partial) parts.shift();
      for (const line of parts) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === 'event_msg') this.lines.push(parsed);
        } catch { this.invalid = true; }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  async recover(attemptEndedAt: number, waitMs = 1800, signal?: AbortSignal): Promise<NativeImageArtifact[]> {
    const deadline = Date.now() + Math.min(1800, Math.max(0, waitMs));
    do {
      signal?.throwIfAborted();
      try { this.readAppend(); } catch { return []; }
      if (this.invalid) return [];
      const starts = this.lines.filter((line) => {
        const payload = line.payload as Record<string, unknown> | undefined;
        const time = Date.parse(String(line.timestamp || ''));
        return line.type === 'event_msg' && payload?.type === 'task_started'
          && time >= this.options.attemptStartedAt && time <= attemptEndedAt;
      });
      if (starts.length > 1) return [];
      if (starts.length === 1) {
        const start = starts[0];
        const turnId = (start.payload as Record<string, unknown>).turn_id;
        const startIndex = this.lines.indexOf(start);
        const completeIndex = this.lines.findIndex((line, index) => {
          const payload = line.payload as Record<string, unknown> | undefined;
          return index > startIndex && line.type === 'event_msg' && payload?.type === 'task_complete'
            && payload.turn_id === turnId && Date.parse(String(line.timestamp)) >= this.options.attemptStartedAt
            && Date.parse(String(line.timestamp)) <= attemptEndedAt + 2000;
        });
        if (completeIndex >= 0 && typeof turnId === 'string' && turnId) {
          const scope = this.lines.slice(startIndex + 1, completeIndex);
          if (scope.some((line) => line.type === 'event_msg'
            && ['task_started', 'turn_aborted'].includes(String((line.payload as Record<string, unknown>)?.type)))) return [];
          const recovered: NativeImageArtifact[] = [];
          for (const line of scope) {
            const payload = line.payload as Record<string, unknown> | undefined;
            const time = Date.parse(String(line.timestamp));
            if (line.type !== 'event_msg' || payload?.type !== 'image_generation_end'
              || time < this.options.attemptStartedAt || time > attemptEndedAt
              || (payload.turn_id && payload.turn_id !== turnId)) continue;
            const artifact = this.acceptImage(payload, false);
            if (artifact) recovered.push(artifact);
          }
          return recovered;
        }
      }
      if (Date.now() >= deadline) return [];
      await delay(Math.min(100, Math.max(0, deadline - Date.now())), undefined, { signal });
    } while (Date.now() <= deadline);
    return [];
  }
}

/** Merge the last final envelope; an empty model images array cannot hide a real native output. */
export function appendNativeImagesToFinal(text: string, images: string[]): string {
  return appendVerifiedArtifactsToFinal(text, images, []);
}

export function appendVerifiedArtifactsToFinal(text: string, images: string[], verifiedFiles: string[]): string {
  let envelope: Record<string, unknown> | undefined;
  for (const match of text.matchAll(/```cti-final\b([\s\S]*?)```/giu)) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.text === 'string') envelope = parsed;
    } catch { /* Preserve only a complete final envelope. */ }
  }
  if (!envelope) {
    // Some official turns return the same protocol object without a fence.
    // Scan balanced JSON objects so nested mentions/choices/speech survive.
    for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
      const candidate = extractBalancedObject(text, start);
      if (!candidate) continue;
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && typeof parsed.text === 'string'
          && (typeof parsed.kind === 'string' || typeof parsed.reply_mode === 'string'
            || Array.isArray(parsed.images) || Array.isArray(parsed.files))) {
          envelope = parsed;
        }
      } catch { /* Continue scanning later objects. */ }
    }
  }
  const mergePaths = (declared: unknown, verified: string[]) => [...new Map([
    ...(Array.isArray(declared) ? declared.filter((value): value is string => typeof value === 'string') : []), ...verified,
  ].map(value => [process.platform === 'win32' && path.isAbsolute(value) ? path.normalize(value).toLowerCase() : value, value])).values()];
  const files = mergePaths(envelope?.files, verifiedFiles);
  const combined = mergePaths(envelope?.images, images);
  return `\n\`\`\`cti-final\n${JSON.stringify({
    ...(envelope || {}),
    kind: files.length ? combined.length ? 'mixed' : 'file' : 'image',
    text: typeof envelope?.text === 'string' ? envelope.text : text.trim() || (files.length ? '附件已生成。' : '图片已生成。'),
    images: combined,
    files,
    reply_mode: envelope?.reply_mode || 'plain',
  })}\n\`\`\``;
}

function extractBalancedObject(text: string, start: number): string | null {
  if (text[start] !== '{') return null;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
      if (depth < 0) return null;
    }
  }
  return null;
}

export interface CodexNativeImageStreamParams {
  /** Restricted classifier/response-only turns must never recover native images. */
  interactionMode?: string;
  artifactDirectory?: string;
  abortController?: AbortController;
}

export interface CodexNativeImageStreamOptions {
  codexHome: string;
  /** The timestamp immediately before the wrapped SDK attempt starts. */
  attemptStartedAt?: number;
  /** Kept explicit for callers that need a hard deployment kill switch. */
  enabled?: boolean;
}

function parseOuterSse(line: string): { type: string; data?: unknown } | null {
  const trimmed = line.replace(/\r?\n$/u, '');
  if (!trimmed.startsWith('data: ')) return null;
  try {
    const outer = JSON.parse(trimmed.slice(6)) as { type?: unknown; data?: unknown };
    return typeof outer.type === 'string' ? { type: outer.type, data: outer.data } : null;
  } catch {
    return null;
  }
}

function parseInnerData(data: unknown): Record<string, unknown> | null {
  if (typeof data !== 'string') return null;
  try {
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * Add native Codex image recovery around an existing provider stream.
 *
 * The wrapped stream remains the source of truth for text, errors, usage and
 * completion. We hold only its terminal `result` event long enough to verify
 * the exact completed rollout, so a failed or aborted turn cannot claim an
 * image merely because an old generated file happens to exist.
 */
export function wrapCodexNativeImageStream(
  source: ReadableStream<string>,
  params: CodexNativeImageStreamParams,
  options: CodexNativeImageStreamOptions,
): ReadableStream<string> {
  if (options.enabled === false
    || params.interactionMode === 'classifier'
    || params.interactionMode === 'response_only'
    || !params.artifactDirectory) {
    return source;
  }

  const nativeImages = new CodexNativeImageArtifacts({
    codexHome: options.codexHome,
    artifactDirectory: params.artifactDirectory,
    attemptStartedAt: options.attemptStartedAt ?? Date.now(),
  });
  let canceled = false;
  let sourceReader: ReadableStreamDefaultReader<string> | undefined;

  return new ReadableStream<string>({
    async start(controller) {
      const reader = source.getReader();
      sourceReader = reader;
      let heldResult: string | null = null;
      let sawResult = false;
      let resultAt = 0;
      let ambiguousResults = false;
      let observedError = false;
      let capturedText = '';
      let pending = '';
      let failed = false;

      const inspect = (segment: string): void => {
        const parsed = parseOuterSse(segment);
        if (!parsed) return;
        if (parsed.type === 'status') {
          const inner = parseInnerData(parsed.data);
          const threadId = inner?.session_id;
          if (typeof threadId === 'string') nativeImages.bindThread(threadId);
        } else if (parsed.type === 'text' && typeof parsed.data === 'string') {
          capturedText += parsed.data;
        } else if (parsed.type === 'error') {
          observedError = true;
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += value;
          const parts = pending.split('\n');
          pending = parts.pop() || '';
          let pass = '';
          for (const line of parts) {
            const part = `${line}\n`;
            const parsed = parseOuterSse(part);
            if (parsed?.type === 'result') {
              const resultData = parseInnerData(parsed.data);
              if (resultData?.is_error === true) observedError = true;
              if (!sawResult) {
                sawResult = true;
                resultAt = Date.now();
                heldResult = part;
              } else {
                ambiguousResults = true;
                pass += part;
              }
            } else {
              inspect(part);
              pass += part;
            }
          }
          if (pass) controller.enqueue(pass);
        }
        if (pending) {
          const parsed = parseOuterSse(pending);
          if (parsed?.type === 'result' && !sawResult) {
            const resultData = parseInnerData(parsed.data);
            if (resultData?.is_error === true) observedError = true;
            sawResult = true;
            resultAt = Date.now();
            heldResult = pending;
          } else {
            inspect(pending);
            controller.enqueue(pending);
          }
        }
      } catch (error) {
        failed = true;
        try { await reader.cancel(error); } catch { /* source already closed */ }
        if (!canceled) controller.error(error);
      }

      if (failed || canceled || !sawResult || !heldResult) {
        if (!failed && !canceled) controller.close();
        return;
      }

      try {
        const artifacts = observedError || ambiguousResults || params.abortController?.signal.aborted
          ? [] : await nativeImages.recover(resultAt);
        if (canceled) return;
        if (!params.abortController?.signal.aborted && artifacts.length > 0) {
          for (const artifact of artifacts) {
            controller.enqueue(sseEvent('tool_use', {
              id: artifact.callId,
              name: 'ImageGeneration',
              input: { source: 'codex_native_image_generation' },
            }));
            controller.enqueue(sseEvent('tool_result', {
              tool_use_id: artifact.callId,
              content: JSON.stringify({
                ok: true,
                images: [artifact.filePath],
                artifacts: { images: [artifact.filePath] },
              }),
              is_error: false,
            }));
          }
          controller.enqueue(sseEvent('text', appendNativeImagesToFinal(
            capturedText,
            artifacts.map((artifact) => artifact.filePath),
          )));
        }
        controller.enqueue(heldResult);
        controller.close();
      } catch (error) {
        if (!canceled) controller.error(error);
      }
    },
    async cancel(reason) {
      canceled = true;
      await sourceReader?.cancel(reason);
    },
  });
}
