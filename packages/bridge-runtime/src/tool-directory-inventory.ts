import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';

export interface ToolDirectoryEntry { name: string; type: 'directory' | 'file' }

/** Mirrored by the native owner, using ordinal UTF-16 names and UTF-8/base64. */
export function toolDirectoryEntriesDigest(entries: readonly ToolDirectoryEntry[]): string {
  const ordered = [...entries].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const parts = ['cti-tool-directory/v1', String(ordered.length)];
  for (const entry of ordered) parts.push(Buffer.from(entry.name, 'utf8').toString('base64'), entry.type);
  return crypto.createHash('sha256').update(parts.join('\n'), 'ascii').digest('hex');
}

export async function inventoryToolDirectory(sourcePath: string, signal?: AbortSignal): Promise<{
  entries: ToolDirectoryEntry[]; expectedEntriesSha256: string;
}> {
  signal?.throwIfAborted(); assertUnredirectedPath(sourcePath);
  const before = await fs.promises.lstat(sourcePath);
  if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('tool_directory_invalid');
  const entries: ToolDirectoryEntry[] = [];
  const directory = await fs.promises.opendir(sourcePath);
  for await (const child of directory) {
    signal?.throwIfAborted();
    if (entries.length >= 100000) throw new Error('tool_directory_limit');
    const target = path.join(sourcePath, child.name); assertUnredirectedPath(target);
    const stat = await fs.promises.lstat(target);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error('tool_directory_redirected');
    entries.push({ name: child.name, type: stat.isDirectory() ? 'directory' : 'file' });
  }
  const after = await fs.promises.lstat(sourcePath);
  if (!after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('tool_directory_changed');
  return { entries: entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0), expectedEntriesSha256: toolDirectoryEntriesDigest(entries) };
}
