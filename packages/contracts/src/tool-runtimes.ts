import { isIsolatedToolRuntimeId, isMcpBundleRelativePath } from './mcp-isolation.js';

/** Trusted host configuration, never a model action or permission grant. */
export const TOOL_RUNTIME_SCHEMA = 'cti-isolated-tool-runtimes/v1' as const;
export interface ToolRuntimeDefinition {
  id: string; kind: 'git' | 'python' | 'executable'; sourceDirectory: string; entryPoint: string; pathDirectories: string[];
}
export interface ToolRuntimeManifest {
  schema: typeof TOOL_RUNTIME_SCHEMA; preparationTimeoutMs: number; workspaceMaxBytes: number; maxToolBytes: number; runtimes: ToolRuntimeDefinition[];
}
export function parseToolRuntimeManifest(value: unknown): ToolRuntimeManifest {
  const fail = (): never => { throw new Error('invalid_tool_runtime_manifest'); };
  const object = (input: unknown, allowed: string[]): Record<string, unknown> => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) return fail();
    return input as Record<string, unknown>;
  };
  const number = (input: unknown, fallback: number, min: number, max: number) => {
    if (input === undefined) return fallback;
    if (!Number.isSafeInteger(input) || Number(input) < min || Number(input) > max) return fail();
    return Number(input);
  };
  const input = object(value, ['schema', 'preparationTimeoutMs', 'workspaceMaxBytes', 'maxToolBytes', 'runtimes']);
  if (input.schema !== TOOL_RUNTIME_SCHEMA || !Array.isArray(input.runtimes) || input.runtimes.length > 16) return fail();
  const ids = new Set<string>(), exclusive = new Set<string>();
  const runtimes = input.runtimes.map(raw => {
    const runtime = object(raw, ['id', 'kind', 'sourceDirectory', 'entryPoint', 'pathDirectories']);
    if (!isIsolatedToolRuntimeId(runtime.id) || ids.has(runtime.id)
        || !['git', 'python', 'executable'].includes(String(runtime.kind))
        || typeof runtime.sourceDirectory !== 'string' || !/^[A-Za-z]:[\\/]/u.test(runtime.sourceDirectory)
        || runtime.sourceDirectory.length > 32767 || /[\0\r\n\ud800-\udfff]/u.test(runtime.sourceDirectory)
        || !isMcpBundleRelativePath(runtime.entryPoint) || !Array.isArray(runtime.pathDirectories)
        || runtime.pathDirectories.length < 1 || runtime.pathDirectories.length > 16
        || runtime.pathDirectories.some(item => item !== '.' && !isMcpBundleRelativePath(item))) return fail();
    const paths = runtime.pathDirectories as string[];
    const entryDirectory = runtime.entryPoint.split('/').slice(0, -1).join('/') || '.';
    if (new Set(paths.map(item => item.toLowerCase())).size !== paths.length
        || !paths.some(item => item.toLowerCase() === entryDirectory.toLowerCase())) return fail();
    if (runtime.kind !== 'executable' && exclusive.has(String(runtime.kind))) return fail();
    ids.add(runtime.id); exclusive.add(String(runtime.kind));
    return { id: runtime.id, kind: runtime.kind as ToolRuntimeDefinition['kind'], sourceDirectory: runtime.sourceDirectory,
      entryPoint: runtime.entryPoint, pathDirectories: [...paths] };
  });
  return { schema: TOOL_RUNTIME_SCHEMA,
    preparationTimeoutMs: number(input.preparationTimeoutMs, 180000, 1000, 900000),
    workspaceMaxBytes: number(input.workspaceMaxBytes, 512 * 1024 ** 2, 1, 2 * 1024 ** 3),
    maxToolBytes: number(input.maxToolBytes, 2 * 1024 ** 3, 1, 6 * 1024 ** 3), runtimes };
}
