import fs from 'node:fs';
import path from 'node:path';
import { parseToolRuntimeManifest, TOOL_RUNTIME_SCHEMA, type ToolRuntimeManifest } from '@codex-im-suite/contracts/tool-runtimes';
import { WINDOWS_ISOLATION_TOOL_MAX_FILES, WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES } from '@codex-im-suite/contracts/windows-isolation';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { parseIsolationWireRecord } from './windows-isolation-client.js';
import { prepareToolDependencyBundle } from './tool-dependency-bundle.js';
import type { WindowsProjectedRuntime } from './windows-isolation-projection.js';

/** Scope is chosen by trusted dispatch, never inferred from shell text. */
export function selectToolRuntimeManifest(manifest: ToolRuntimeManifest, needsShell: boolean,
  mcpRuntimeIds: ReadonlyArray<readonly string[] | undefined>): ToolRuntimeManifest {
  const ids = new Set(mcpRuntimeIds.flatMap(list => list ?? []));
  if ([...ids].some(id => !manifest.runtimes.some(runtime => runtime.id === id))) {
    throw new Error('isolated_mcp_tool_runtime_unknown');
  }
  if (needsShell || mcpRuntimeIds.includes(undefined)) return manifest;
  return { ...manifest, runtimes: manifest.runtimes.filter(runtime => ids.has(runtime.id)) };
}

export function loadToolRuntimeManifest(filePath?: string): ToolRuntimeManifest {
  if (!filePath) return parseToolRuntimeManifest({ schema: TOOL_RUNTIME_SCHEMA, runtimes: [] });
  try {
    if (!path.isAbsolute(filePath)) throw new Error();
    assertUnredirectedPath(filePath);
    const before = fs.lstatSync(filePath);
    if (!before.isFile() || before.nlink !== 1 || before.size > 65536) throw new Error();
    const bytes = fs.readFileSync(filePath), after = fs.lstatSync(filePath);
    if (bytes.length !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs
        || before.ctimeMs !== after.ctimeMs || after.nlink !== 1 || after.isSymbolicLink()) throw new Error();
    return parseToolRuntimeManifest(parseIsolationWireRecord(bytes));
  } catch { throw new Error('tool_runtime_manifest_unavailable_or_invalid'); }
}

export async function prepareToolRuntimes(manifest: ToolRuntimeManifest, signal?: AbortSignal) {
  const toolFiles = [], toolDirectories = [], runtimes: WindowsProjectedRuntime[] = [];
  let totalBytes = 0;
  for (const definition of manifest.runtimes) {
    signal?.throwIfAborted();
    if (totalBytes >= manifest.maxToolBytes) throw new Error('tool_runtime_budget_exceeded');
    const namespace = `runtimes/${definition.id}`, relativeRoot = namespace + '/root';
    const bundle = await prepareToolDependencyBundle(namespace, [{ sourceDirectory: definition.sourceDirectory, targetDirectory: 'root' }], signal, manifest.maxToolBytes - totalBytes);
    const key = (value: string) => value.replaceAll('\\', '/').toLowerCase();
    if (!bundle.toolFiles.some(file => key(file.relativePath) === key(relativeRoot + '/' + definition.entryPoint))
        || definition.pathDirectories.some(directory => !bundle.toolDirectories.some(item => key(item.relativePath) === key(relativeRoot + (directory === '.' ? '' : '/' + directory))))) {
      throw new Error('tool_runtime_entry_or_path_missing');
    }
    totalBytes += bundle.totalBytes; toolFiles.push(...bundle.toolFiles); toolDirectories.push(...bundle.toolDirectories);
    if (toolFiles.length > WINDOWS_ISOLATION_TOOL_MAX_FILES || toolDirectories.length > WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES) throw new Error('tool_runtime_budget_exceeded');
    runtimes.push({ kind: definition.kind, relativeRoot, entryPoint: definition.entryPoint, pathDirectories: [...definition.pathDirectories] });
  }
  return { toolFiles, toolDirectories, runtimes, totalBytes };
}
