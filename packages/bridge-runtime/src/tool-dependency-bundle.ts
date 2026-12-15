import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMcpBundleRelativePath } from '@codex-im-suite/contracts/mcp-isolation';
import { WINDOWS_ISOLATION_TOOL_MAX_FILES, WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES, isWorkspaceProtectedBasename,
  type WindowsProjectionToolFile, type WindowsProjectionToolDirectory } from '@codex-im-suite/contracts/windows-isolation';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { inventoryToolDirectory } from './tool-directory-inventory.js';

/** Complete declared dependency inventory, shared by MCP and trusted CLI runtimes. */
export async function prepareToolDependencyBundle(namespace: string, roots: ReadonlyArray<{ sourceDirectory: string; targetDirectory: string }>,
  signal?: AbortSignal, maxBytes = 512 * 1024 ** 2) {
  signal?.throwIfAborted();
  if (!isMcpBundleRelativePath(namespace) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 6 * 1024 ** 3) throw new Error('dependency_bundle_invalid');
  const toolFiles: WindowsProjectionToolFile[] = [], toolDirectories: WindowsProjectionToolDirectory[] = [];
  const names = new Set<string>(), directoryNames = new Set<string>(); let total = 0;
  const denied = new Set(['.git', '.ssh', '.aws', '.codex', '.npmrc', '.pypirc', '.netrc', '.git-credentials']);
  for (const root of roots) {
    if (!path.isAbsolute(root.sourceDirectory) || /\$\{/u.test(root.sourceDirectory)) throw new Error('dependency_bundle_root_invalid');
    assertUnredirectedPath(root.sourceDirectory);
    const rootStat = await fs.promises.lstat(root.sourceDirectory);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('dependency_bundle_root_invalid');
    const queue = [{ source: root.sourceDirectory, relative: root.targetDirectory, depth: 0 }]; let visited = 0;
    for (let cursor = 0; cursor < queue.length; cursor++) {
      signal?.throwIfAborted();
      const item = queue[cursor];
      if (++visited > 100000 || item.depth > 64) throw new Error('dependency_bundle_limit');
      assertUnredirectedPath(item.source);
      const stat = await fs.promises.lstat(item.source);
      if (stat.isSymbolicLink() || denied.has(path.basename(item.source).toLowerCase())
        || item.source.split(/[\\/]+/).some(isWorkspaceProtectedBasename)) throw new Error('dependency_bundle_protected_or_redirected');
      if (stat.isDirectory()) {
        const relativePath = namespace + '/' + item.relative;
        if (relativePath.length > 512 || directoryNames.has(relativePath.toLowerCase()) || names.has(relativePath.toLowerCase())) throw new Error('dependency_bundle_path_invalid');
        if (toolDirectories.length >= WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES) throw new Error('dependency_bundle_limit');
        const { entries, expectedEntriesSha256 } = await inventoryToolDirectory(item.source, signal);
        directoryNames.add(relativePath.toLowerCase()); toolDirectories.push({ sourcePath: item.source, relativePath, expectedEntriesSha256 });
        for (const { name } of entries) queue.push({ source: path.join(item.source, name), relative: item.relative + '/' + name, depth: item.depth + 1 });
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 ** 2) throw new Error('dependency_bundle_file_invalid');
      const relativePath = namespace + '/' + item.relative;
      if (relativePath.length > 512 || names.has(relativePath.toLowerCase()) || directoryNames.has(relativePath.toLowerCase())) throw new Error('dependency_bundle_path_invalid');
      if (toolFiles.length >= WINDOWS_ISOLATION_TOOL_MAX_FILES || total + stat.size > maxBytes) throw new Error('dependency_bundle_limit');
      const digest = crypto.createHash('sha256'); let bytes = 0;
      for await (const chunk of fs.createReadStream(item.source, { signal })) { bytes += chunk.length; if (bytes > stat.size) throw new Error('dependency_bundle_changed'); digest.update(chunk); }
      const after = await fs.promises.lstat(item.source);
      if (bytes !== stat.size || after.nlink !== 1 || after.isSymbolicLink() || after.size !== stat.size || after.dev !== stat.dev || after.ino !== stat.ino
        || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('dependency_bundle_changed');
      names.add(relativePath.toLowerCase()); total += bytes;
      toolFiles.push({ sourcePath: item.source, relativePath, expectedSha256: digest.digest('hex') });
    }
  }
  return { toolFiles, toolDirectories, totalBytes: total };
}
