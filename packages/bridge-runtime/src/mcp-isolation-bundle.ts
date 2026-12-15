import crypto from 'node:crypto';
import { parseMcpIsolationSpec, type McpIsolationSpec } from '@codex-im-suite/contracts/mcp-isolation';
import type { WindowsProjectionToolFile, WindowsProjectionToolDirectory } from '@codex-im-suite/contracts/windows-isolation';
import { prepareToolDependencyBundle } from './tool-dependency-bundle.js';

export interface McpIsolationDefinition {
  id: string; spec: McpIsolationSpec; cwd: string; environment: Record<string, string>;
}
export interface PreparedMcpIsolationBundle extends McpIsolationDefinition {
  fingerprint: string; namespace: string; toolFiles: WindowsProjectionToolFile[]; toolDirectories: WindowsProjectionToolDirectory[]; totalBytes: number;
}
export const mcpIsolationFingerprint = (definition: McpIsolationDefinition) => crypto.createHash('sha256').update(JSON.stringify({
  id: definition.id, spec: definition.spec, cwd: definition.cwd,
  environment: Object.fromEntries(Object.entries(definition.environment).sort(([a], [b]) => a.localeCompare(b))),
})).digest('hex');

/** Inventory complete declared roots. Nothing is silently omitted or resolved
 * from host module paths; the native owner rechecks each file's identity/hash. */
export async function prepareMcpIsolationBundle(definition: McpIsolationDefinition, signal?: AbortSignal): Promise<PreparedMcpIsolationBundle> {
  signal?.throwIfAborted();
  const spec = parseMcpIsolationSpec(definition.spec)!;
  const namespace = `mcp/${crypto.createHash('sha256').update(definition.id).digest('hex').slice(0, 24)}`;
  let bundle: Awaited<ReturnType<typeof prepareToolDependencyBundle>>;
  try { bundle = await prepareToolDependencyBundle(namespace, spec.roots, signal); }
  catch (error) { if (error instanceof Error && error.message.startsWith('dependency_bundle_')) throw new Error(error.message.replace('dependency_bundle_', 'mcp_bundle_')); throw error; }
  const { toolFiles, toolDirectories, totalBytes } = bundle;
  const names = new Set(toolFiles.map(file => file.relativePath.toLowerCase()));
  const directoryNames = new Set(toolDirectories.map(directory => directory.relativePath.toLowerCase()));
  if (!names.has((namespace + '/' + spec.entryPoint).toLowerCase())) throw new Error('mcp_bundle_entry_missing');
  for (const arg of spec.arguments || []) if (typeof arg !== 'string' && 'bundlePath' in arg
    && !names.has((namespace + '/' + arg.bundlePath).toLowerCase()) && !directoryNames.has((namespace + '/' + arg.bundlePath).toLowerCase()))
    throw new Error('mcp_bundle_argument_missing');
  return { ...definition, spec, fingerprint: mcpIsolationFingerprint(definition), namespace, toolFiles, toolDirectories, totalBytes };
}
