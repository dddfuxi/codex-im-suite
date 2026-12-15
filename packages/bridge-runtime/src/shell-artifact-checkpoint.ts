import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ARTIFACT_DENIED_BASENAMES } from './artifacts/artifact-store.js';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { getWorkspacePathError, type WorkspacePathAccess } from './workspace-path-access.js';

export const MAX_SHELL_ARTIFACT_FILES = 12;
export const MAX_SHELL_ARTIFACT_FILE_BYTES = 128 * 1024 ** 2;
const MAX_BATCH_BYTES = 512 * 1024 ** 2;

type Output = { filePath: string; expected: { sha256: string; sizeBytes: number } };
const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.isFile() && b.nlink === 1n;

/** Observe only the declared output files before and after one admitted command. */
export async function checkpointShellArtifacts(paths: readonly string[], access: WorkspacePathAccess, signal?: AbortSignal) {
  if (!paths.length || paths.length > MAX_SHELL_ARTIFACT_FILES) throw new Error('shell_artifact_output_count');
  const seen = new Set<string>();
  const outputs = paths.filter(file => {
    const key = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  const scope = { ...access, deniedBasenames: new Set([...ARTIFACT_DENIED_BASENAMES, ...(access.deniedBasenames || [])]) };
  const buffer = Buffer.alloc(64 * 1024);
  async function inspect(allowMissing: boolean): Promise<Array<Output | null>> {
    let bytes = 0;
    const items: Array<Output | null> = [];
    for (const filePath of outputs) {
      signal?.throwIfAborted();
      if (!path.isAbsolute(filePath) || getWorkspacePathError(filePath, scope, allowMissing)) throw new Error('shell_artifact_output_invalid');
      assertUnredirectedPath(filePath, allowMissing);
      const before = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (!before && allowMissing) { items.push(null); continue; }
      if (!before?.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_SHELL_ARTIFACT_FILE_BYTES)) throw new Error('shell_artifact_output_invalid');
      const size = Number(before.size);
      bytes += size;
      if (bytes > MAX_BATCH_BYTES) throw new Error('shell_artifact_output_size');
      const handle = await fs.promises.open(filePath, 'r');
      try {
        if (!sameFile(before, await handle.stat({ bigint: true }))) throw new Error('shell_artifact_output_changed');
        const hash = crypto.createHash('sha256');
        for (let left = size; left > 0;) {
          signal?.throwIfAborted();
          const { bytesRead } = await handle.read(buffer, 0, Math.min(left, buffer.length), null);
          if (!bytesRead) throw new Error('shell_artifact_output_changed');
          left -= bytesRead; hash.update(buffer.subarray(0, bytesRead));
        }
        assertUnredirectedPath(filePath);
        if (!sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, fs.lstatSync(filePath, { bigint: true })))
          throw new Error('shell_artifact_output_changed');
        items.push({ filePath, expected: { sha256: hash.digest('hex'), sizeBytes: size } });
      } finally { await handle.close(); }
    }
    signal?.throwIfAborted();
    return items;
  }
  const before = await inspect(true);
  return async (): Promise<Output[]> => (await inspect(false)).map((item, index) => {
    if (!item || item.expected.sha256 === before[index]?.expected.sha256) throw new Error('shell_artifact_output_unchanged');
    return item;
  });
}
