/** Trusted manifest metadata. Never accepted from model tool arguments. */
export const MCP_ISOLATION_SCHEMA = 'cti-mcp-isolation/v1' as const;
export type McpIsolationArgument = string | { bundlePath: string } | { workspacePath: string };
export interface McpIsolationSpec {
  schema: typeof MCP_ISOLATION_SCHEMA;
  runtime: 'node' | 'powershell' | 'executable';
  entryPoint: string;
  roots: Array<{ sourceDirectory: string; targetDirectory: string }>;
  /** Execute at the primary workspace projection root instead of the manifest cwd. */
  cwdMode?: 'turn_primary';
  arguments?: McpIsolationArgument[];
  /** Optional complete list of supplemental host tool-runtime IDs. Omitted means legacy PATH. */
  toolRuntimeIds?: string[];
  /** Exact tools allowed on a fully read-only AppContainer workspace. */
  readOnlyTools?: string[];
}

export const isIsolatedToolRuntimeId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(value);
export const isMcpToolName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_.-]{2,80}$/u.test(value);

const text = (value: unknown, max = 32767): value is string => typeof value === 'string' && value.length > 0
  && value.length <= max && !/[\0\r\n\ud800-\udfff]/u.test(value);
export const isMcpBundleRelativePath = (value: unknown): value is string => text(value, 512)
  && !/[:\\]/u.test(value) && !value.startsWith('/')
  && !value.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part));

export function parseMcpIsolationSpec(value: unknown): McpIsolationSpec | undefined {
  if (value === undefined) return undefined;
  const fail = (): never => { throw new Error('invalid_mcp_isolation_manifest'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['schema', 'runtime', 'entryPoint', 'roots', 'cwdMode', 'arguments', 'toolRuntimeIds', 'readOnlyTools'].includes(key))
    || input.schema !== MCP_ISOLATION_SCHEMA || !['node', 'powershell', 'executable'].includes(String(input.runtime))
    || (input.cwdMode !== undefined && input.cwdMode !== 'turn_primary')
    || !isMcpBundleRelativePath(input.entryPoint) || !Array.isArray(input.roots) || !input.roots.length || input.roots.length > 16) return fail();
  const targets: string[] = [];
  const roots = input.roots.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 2
      || !text(raw.sourceDirectory) || !isMcpBundleRelativePath(raw.targetDirectory)) return fail();
    const target = raw.targetDirectory.toLowerCase();
    if (targets.some(existing => target === existing || target.startsWith(existing + '/') || existing.startsWith(target + '/'))) return fail();
    targets.push(target);
    return { sourceDirectory: raw.sourceDirectory, targetDirectory: raw.targetDirectory };
  });
  if (!targets.some(target => (input.entryPoint as string).toLowerCase().startsWith(target + '/'))) return fail();
  let args: McpIsolationArgument[] | undefined;
  if (input.arguments !== undefined) {
    if (!Array.isArray(input.arguments) || input.arguments.length > 128) return fail();
    args = input.arguments.map(raw => {
      if (typeof raw === 'string') {
        if (raw.length > 32767 || /[\0\ud800-\udfff]/u.test(raw)) return fail();
        return raw;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1) return fail();
      if (Object.hasOwn(raw, 'bundlePath') && isMcpBundleRelativePath(raw.bundlePath)) return { bundlePath: raw.bundlePath };
      if (Object.hasOwn(raw, 'workspacePath') && isMcpBundleRelativePath(raw.workspacePath)) return { workspacePath: raw.workspacePath };
      return fail();
    });
  }
  const ids = input.toolRuntimeIds;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 16 || !ids.every(isIsolatedToolRuntimeId) || new Set(ids).size !== ids.length)) return fail();
  const readOnlyTools = input.readOnlyTools;
  if (readOnlyTools !== undefined && (!Array.isArray(readOnlyTools) || readOnlyTools.length > 64
    || ![...readOnlyTools].every(isMcpToolName) || new Set(readOnlyTools).size !== readOnlyTools.length)) return fail();
  return { schema: MCP_ISOLATION_SCHEMA, runtime: input.runtime as McpIsolationSpec['runtime'], entryPoint: input.entryPoint,
    ...(input.cwdMode === 'turn_primary' ? { cwdMode: input.cwdMode } : {}),
    roots, ...(args ? { arguments: args } : {}), ...(ids !== undefined ? { toolRuntimeIds: [...ids as string[]] } : {}),
    ...(readOnlyTools !== undefined ? { readOnlyTools: [...readOnlyTools as string[]] } : {}) };
}
