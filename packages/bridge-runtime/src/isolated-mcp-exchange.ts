import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { buildRuntimeProcessEnvironment } from './runtime-process.js';
import { McpStdioTransportError } from './mcp-stdio-transport.js';
import type { WindowsIsolationTurn } from './windows-isolation-turn.js';

export const ISOLATED_MCP_EXCHANGE_PROTOCOL = 'cti-isolated-mcp-exchange/v1';
const MAX_INPUT_BYTES = 1024 * 1024;
const relative = (value: string) => value.length > 0 && !path.isAbsolute(value) && !value.includes(':') && !value.includes('\0')
  && !value.split(/[\\/]/u).some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part));

/** Private owner-to-worker configuration. Never accepted from a model or remote MCP. */
export interface IsolatedMcpExchangeInput {
  executableRelativePath: string;
  arguments: string[];
  workingMount?: number;
  workingRelativeDirectory?: string;
  environment?: Record<string, string>;
  method: 'tools/list' | 'tools/call';
  params: Record<string, unknown>;
  timeoutMs: number;
  maxOutputBytes?: number;
}

/** The caller keeps ownership of the turn and must await its final close.
 * turn.run already confirms the command Job is empty before this returns. */
export async function exchangeIsolatedMcp<T>(turn: WindowsIsolationTurn, input: IsolatedMcpExchangeInput, onToolDispatch?: () => void): Promise<T> {
  const snapshot = turn.snapshot;
  const mount = snapshot.mounts[input.workingMount ?? 0];
  if (!relative(input.executableRelativePath) || !mount || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 600000
      || !['tools/list', 'tools/call'].includes(input.method) || !Array.isArray(input.arguments) || input.arguments.length > 128
      || input.arguments.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      || !input.params || typeof input.params !== 'object' || Array.isArray(input.params)
      || input.maxOutputBytes !== undefined && (!Number.isSafeInteger(input.maxOutputBytes) || input.maxOutputBytes < 1 || input.maxOutputBytes > 16 * 1024 ** 2)
      || input.workingRelativeDirectory !== undefined && !relative(input.workingRelativeDirectory)) throw new Error('isolated_mcp_invalid_options');
  const findTool = (relativePath: string) => snapshot.files.some(file => file.relativePath.replaceAll('\\', '/').toLowerCase() === ('bin/' + relativePath.replaceAll('\\', '/')).toLowerCase());
  if (!['node.exe', 'isolated-mcp-worker.cjs', input.executableRelativePath].every(findTool)) throw new Error('isolated_mcp_dependency_missing');
  const environment = buildRuntimeProcessEnvironment({}, input.environment);
  const request = { protocol: ISOLATED_MCP_EXCHANGE_PROTOCOL,
    executableRelativePath: input.executableRelativePath, arguments: input.arguments,
    workingDirectory: path.join(mount.projectionDirectory, input.workingRelativeDirectory || ''), environment,
    method: input.method, params: input.params, timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes ?? 4 * 1024 ** 2 };
  const bytes = Buffer.from(JSON.stringify(request), 'utf8');
  if (bytes.length > MAX_INPUT_BYTES) throw new Error('isolated_mcp_input_limit');
  const home = path.join(snapshot.projectionDirectory, 'home'); assertUnredirectedPath(home);
  const inputPath = path.join(home, `mcp-${crypto.randomUUID()}.json`);
  fs.writeFileSync(inputPath, bytes, { flag: 'wx', mode: 0o600 });
  let quiescent = false;
  try {
    // The native worker may act before returning a receipt. Mark submission
    // only after validating and staging its request, before launching the Job.
    if (input.method === 'tools/call') onToolDispatch?.();
    const result = await turn.run({ executableRelativePath: 'node.exe',
      arguments: ['--preserve-symlinks', '--preserve-symlinks-main', path.join(snapshot.projectionDirectory, 'bin', 'isolated-mcp-worker.cjs'),
        inputPath, crypto.createHash('sha256').update(bytes).digest('hex')], timeoutMs: input.timeoutMs + 5000 });
    quiescent = result.cleanupConfirmed;
    if (result.exitCode !== 0 || !quiescent) throw new Error('isolated_mcp_worker_failed');
    let value: unknown;
    try { value = JSON.parse(result.stdout); } catch { throw new Error('isolated_mcp_worker_protocol'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('isolated_mcp_worker_protocol');
    const response = value as Record<string, unknown>;
    if (response.protocol !== ISOLATED_MCP_EXCHANGE_PROTOCOL || typeof response.ok !== 'boolean'
        || Object.keys(response).length !== 3) throw new Error('isolated_mcp_worker_protocol');
    if (response.ok === true && Object.hasOwn(response, 'result')) return response.result as T;
    const failures = ['output_limit', 'input_limit', 'invalid_utf8', 'protocol_error', 'rpc_error', 'environment_invalid',
      'spawn_failed', 'transport_closed', 'cleanup_failed', 'timeout'];
    if (response.ok !== false || typeof response.error !== 'string' || !failures.includes(response.error)) throw new Error('isolated_mcp_worker_protocol');
    throw new McpStdioTransportError(response.error as McpStdioTransportError['code']);
  } finally {
    // The command has already quiesced. Never delete a replaced/repointed file.
    let removed = false;
    try {
      if (quiescent) {
        assertUnredirectedPath(home);
        const stat = fs.lstatSync(inputPath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !fs.readFileSync(inputPath).equals(bytes)) throw new Error('isolated_mcp_input_conflict');
        fs.unlinkSync(inputPath);
        removed = true;
      }
    } finally {
      if (!removed) turn.retainProjectionEvidence();
    }
  }
}
