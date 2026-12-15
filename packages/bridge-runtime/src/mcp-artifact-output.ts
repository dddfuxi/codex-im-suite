import fs from 'node:fs';
import path from 'node:path';
import { isAdmittedArtifactSource } from './artifacts/artifact-store.js';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { parseStrictJsonRecord } from './strict-json-record.js';

const OUTPUT_FIELDS = ['artifacts', 'artifactPaths', 'images', 'files', 'localFiles'] as const;
const MAX_OUTPUTS = 12;
const MAX_CANDIDATES = 48;
const MAX_FILE_BYTES = 128 * 1024 ** 2;
const MAX_CALL_BYTES = 512 * 1024 ** 2;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Recognize a structured output claim even when its paths are not admissible. */
export function hasManagedMcpOutputClaim(value: unknown): boolean {
  const payload = record(value);
  return [payload, record(payload?.data)].some(scope => !!scope
    && (Object.hasOwn(scope, 'filePath') || OUTPUT_FIELDS.some(field => Object.hasOwn(scope, field))));
}

/** Only explicit structured output claims may select a file from this turn.
 * A raw path or prose in an MCP response never implies permission to probe disk. */
export function collectManagedMcpOutputPaths(input: {
  content: string;
  structuredContent?: unknown;
  artifactDirectory?: string;
}): string[] {
  if (!input.artifactDirectory || !path.isAbsolute(input.artifactDirectory)) return [];
  let payload = record(input.structuredContent);
  if (input.structuredContent === undefined) {
    try { payload = parseStrictJsonRecord(Buffer.from(input.content, 'utf8')); }
    catch { return []; }
  }
  if (!payload || payload.success === false || payload.ok === false) return [];
  const candidates = new Set<string>();
  let remaining = MAX_CANDIDATES;
  const collect = (value: unknown, depth: number) => {
    if (value === undefined || depth > 3 || remaining <= 0) return;
    remaining--;
    if (typeof value === 'string') {
      if (path.isAbsolute(value) && !value.split(/[\\/]/u).includes('..')) candidates.add(path.resolve(value));
    } else if (Array.isArray(value)) {
      for (const child of value) {
        if (!remaining) break;
        collect(child, depth + 1);
      }
    } else {
      const descriptor = record(value);
      if (!descriptor) return;
      const filename = descriptor.filePath ?? descriptor.fullPath ?? descriptor.path;
      if (typeof filename === 'string') collect(filename, depth + 1);
      for (const field of OUTPUT_FIELDS) collect(descriptor[field], depth + 1);
    }
  };
  for (const scope of [payload, record(payload.data)]) {
    if (!scope) continue;
    for (const field of OUTPUT_FIELDS) collect(scope[field], 0);
    collect(scope.filePath, 0);
  }
  const access = { allowedRoots: [input.artifactDirectory] };
  const admitted: string[] = [];
  const seen = new Set<string>();
  for (const file of candidates) {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (seen.has(key) || !isAdmittedArtifactSource(file, access)) continue;
    seen.add(key);
    admitted.push(file);
    if (admitted.length === MAX_OUTPUTS) break;
  }
  return admitted;
}

const sameObject = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) => sameObject(a, b) && b.isFile() && b.nlink === 1n
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

async function copyStableOutput(file: string, target: string, before: fs.BigIntStats, signal?: AbortSignal): Promise<void> {
  const source = await fs.promises.open(file, 'r');
  let created: fs.BigIntStats | undefined;
  try {
    if (!sameFile(before, await source.stat({ bigint: true }))) throw new Error('mcp_artifact_changed');
    const out = await fs.promises.open(target, 'wx');
    try {
      created = await out.stat({ bigint: true });
      const buffer = Buffer.alloc(Math.min(Number(before.size), 64 * 1024));
      for (let left = Number(before.size); left > 0;) {
        signal?.throwIfAborted();
        const { bytesRead } = await source.read(buffer, 0, Math.min(left, buffer.length), null);
        if (bytesRead <= 0) throw new Error('mcp_artifact_changed');
        for (let offset = 0; offset < bytesRead;) {
          const { bytesWritten } = await out.write(buffer, offset, bytesRead - offset);
          if (bytesWritten <= 0) throw new Error('mcp_artifact_write_failed');
          offset += bytesWritten;
        }
        left -= bytesRead;
      }
      await out.sync();
      assertUnredirectedPath(file);
      assertUnredirectedPath(target);
      if (!sameFile(before, await source.stat({ bigint: true })) || !sameFile(before, await fs.promises.lstat(file, { bigint: true }))
        || !sameFile(await out.stat({ bigint: true }), await fs.promises.lstat(target, { bigint: true }))) throw new Error('mcp_artifact_changed');
    } finally { await out.close(); }
  } catch (error) {
    if (created) {
      try {
        assertUnredirectedPath(target);
        const current = await fs.promises.lstat(target, { bigint: true });
        if (current.isFile() && current.nlink === 1n && sameObject(created, current)) await fs.promises.unlink(target);
      } catch { /* Never issue an output receipt. */ }
    }
    throw error;
  } finally { await source.close(); }
}

/** Each HTTP call gets a fresh destination. Published bytes never alias the service's output. */
export function createMcpCallArtifactCheckpoint(turnDirectory: string) {
  if (!path.isAbsolute(turnDirectory)) throw new Error('mcp_artifact_directory_invalid');
  assertUnredirectedPath(turnDirectory);
  const turn = fs.lstatSync(turnDirectory, { bigint: true });
  if (!turn.isDirectory()) throw new Error('mcp_artifact_directory_invalid');
  const input = fs.mkdtempSync(path.join(turnDirectory, 'mcp-output-'));
  const inputIdentity = fs.lstatSync(input, { bigint: true });
  const checkDirectory = (directory: string, original: fs.BigIntStats) => {
    assertUnredirectedPath(directory);
    const current = fs.lstatSync(directory, { bigint: true });
    if (!current.isDirectory() || !sameObject(original, current)) throw new Error('mcp_artifact_directory_changed');
  };
  const checkInput = () => { checkDirectory(turnDirectory, turn); checkDirectory(input, inputIdentity); };
  return {
    input,
    checkInput,
    async collect(content: string, structuredContent: unknown, signal?: AbortSignal): Promise<string[]> {
      checkInput();
      const files = collectManagedMcpOutputPaths({ content, structuredContent, artifactDirectory: input });
      const outputs: string[] = [];
      let target: { root: string; identity: fs.BigIntStats } | undefined;
      let remaining = MAX_CALL_BYTES;
      for (const file of files) {
        signal?.throwIfAborted();
        checkInput();
        try {
          const before = await fs.promises.lstat(file, { bigint: true });
          if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(Math.min(MAX_FILE_BYTES, remaining))) continue;
          assertUnredirectedPath(file);
          if (!target) {
            const root = fs.mkdtempSync(path.join(turnDirectory, 'mcp-result-'));
            target = { root, identity: fs.lstatSync(root, { bigint: true }) };
          }
          checkDirectory(target.root, target.identity);
          const output = path.join(target.root, path.relative(input, file));
          await fs.promises.mkdir(path.dirname(output), { recursive: true });
          assertUnredirectedPath(path.dirname(output));
          await copyStableOutput(file, output, before, signal);
          checkInput();
          checkDirectory(target.root, target.identity);
          outputs.push(output);
          remaining -= Number(before.size);
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }
      signal?.throwIfAborted();
      return outputs;
    },
    discardIfEmpty() {
      try { checkInput(); fs.rmdirSync(input); } catch { /* Retain bytes and unconfirmed output. */ }
    },
  };
}
