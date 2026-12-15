import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { buildRuntimeProcessEnvironment, terminateRuntimeProcess } from './runtime-process.js';

type FailureCode = 'output_limit' | 'input_limit' | 'invalid_utf8' | 'protocol_error' | 'rpc_error'
  | 'environment_invalid' | 'spawn_failed' | 'transport_closed' | 'cleanup_failed' | 'timeout';

export class McpStdioTransportError extends Error {
  constructor(readonly code: FailureCode, readonly primaryCode?: FailureCode) {
    super(`MCP stdio ${code}${primaryCode ? ` (primary: ${primaryCode})` : ''}; tool outcome may be unknown, do not replay automatically`);
    this.name = 'McpStdioTransportError';
  }
}

/** Manifest variables are explicit service grants, never a copy of the daemon environment. */
export function buildMcpStdioEnvironment(overrides: Record<string, string> = {}, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  try { return buildRuntimeProcessEnvironment(source, overrides); }
  catch { throw new McpStdioTransportError('environment_invalid'); }
}

const MAX_INPUT_BYTES = 1024 * 1024;
const DEFAULT_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Private transport seam for the native-Job worker's AppContainer-local pipes. */
export interface McpStdioChild {
  process: ChildProcess;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
}

export interface McpStdioChildOptions {
  executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
}

/** One MCP initialize/initialized/request exchange. No protocol or tool replay.
 * This process boundary is bounded IPC; it does not grant OS sandbox guarantees. */
export async function exchangeMcpStdio<T>(input: {
  executable: string; args: string[]; cwd: string; env?: Record<string, string>;
  method: string; params: Record<string, unknown>; signal: AbortSignal; maxOutputBytes?: number;
  onToolDispatch?: () => void;
  /** Private trusted-owner hook. Only a surrounding native Job may own the
   * complete process tree instead; its cleanup receipt remains mandatory. */
  terminateChild?: (child: ChildProcess) => Promise<void>;
  createChild?: (options: McpStdioChildOptions) => Promise<McpStdioChild>;
}): Promise<T> {
  input.signal.throwIfAborted();
  const environment = buildMcpStdioEnvironment(input.env);
  const limit = Number.isFinite(input.maxOutputBytes)
    ? Math.max(1, Math.min(16 * 1024 * 1024, Math.floor(input.maxOutputBytes!))) : DEFAULT_OUTPUT_BYTES;
  const encode = (value: unknown): string => {
    try {
      const text = JSON.stringify(value) + '\n';
      if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) throw new Error();
      return text;
    } catch { throw new McpStdioTransportError('input_limit'); }
  };
  // Validate and bound all outbound data before creating a process.
  const initialize = encode({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex-im-suite-local-agent', version: '0.1.0' },
  } });
  const initialized = encode({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  const request = encode({ jsonrpc: '2.0', id: 2, method: input.method, params: input.params });
  let transport: McpStdioChild;
  try {
    if (input.createChild) transport = await input.createChild({ executable: input.executable, args: input.args,
      cwd: input.cwd, env: environment, signal: input.signal });
    else {
      const child = spawn(input.executable, input.args, {
        cwd: input.cwd, env: environment, windowsHide: true, shell: false, stdio: 'pipe', detached: process.platform !== 'win32',
      });
      transport = { process: child, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
    }
  } catch { throw new McpStdioTransportError('spawn_failed'); }
  const { process: child, stdin, stdout, stderr } = transport;

  let bytes = 0, buffer = '', closed = false, closing = false, completed = false;
  let failure: unknown;
  const stdoutDecoder = new TextDecoder('utf-8', { fatal: true });
  const stderrDecoder = new TextDecoder('utf-8', { fatal: true });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();
  let interrupt!: (error: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  // Own rejection observation even when a very early spawn/pipe error precedes await.
  void interrupted.catch(() => {});
  const fail = (error: unknown) => {
    if (failure !== undefined) return;
    failure = error;
    for (const target of pending.values()) target.reject(error);
    pending.clear(); interrupt(error);
  };
  const parse = () => {
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { fail(new McpStdioTransportError('protocol_error')); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { fail(new McpStdioTransportError('protocol_error')); return; }
      const message = parsed as Record<string, unknown>;
      if (message.jsonrpc !== '2.0') { fail(new McpStdioTransportError('protocol_error')); return; }
      if (!Object.hasOwn(message, 'id') && typeof message.method === 'string' && !Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error')) continue;
      const target = typeof message.id === 'number' ? pending.get(message.id) : undefined;
      if (!target || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error') || Object.hasOwn(message, 'method')) {
        fail(new McpStdioTransportError('protocol_error')); return;
      }
      if (Object.hasOwn(message, 'error')) { fail(new McpStdioTransportError('rpc_error')); return; }
      pending.delete(message.id as number); target.resolve(message.result);
    }
  };
  const consume = (chunk: Buffer, stderr: boolean) => {
    if (failure !== undefined) return;
    bytes += chunk.length;
    if (bytes > limit) { fail(new McpStdioTransportError('output_limit')); return; }
    try {
      const decoded = (stderr ? stderrDecoder : stdoutDecoder).decode(chunk, { stream: true });
      // Stderr is validated and charged to the budget, never copied into diagnostics.
      if (!stderr) { buffer += decoded; parse(); }
    } catch { fail(new McpStdioTransportError('invalid_utf8')); }
  };
  stdout.on('data', (chunk: Buffer) => consume(chunk, false));
  stderr.on('data', (chunk: Buffer) => consume(chunk, true));
  child.on('error', () => fail(new McpStdioTransportError('spawn_failed')));
  stdin.on('error', () => { if (!closing) fail(new McpStdioTransportError('transport_closed')); });
  stdout.on('error', () => fail(new McpStdioTransportError('transport_closed')));
  stderr.on('error', () => fail(new McpStdioTransportError('transport_closed')));
  const drained = (stream: Readable) => new Promise<void>(resolve => {
    if (stream.readableEnded || stream.destroyed) { resolve(); return; }
    const finish = () => { stream.off('end', finish); stream.off('close', finish); resolve(); };
    stream.once('end', finish); stream.once('close', finish);
  });
  const outputsDrained = Promise.all([drained(stdout), drained(stderr)]);
  const childClosed = new Promise<void>(resolve => {
    child.once('close', (code) => {
      // Explicit inherited pipes are not owned by ChildProcess. Its close event
      // alone does not prove their EOF or validate an incomplete UTF-8 tail.
      void outputsDrained.then(() => {
        closed = true;
        try { buffer += stdoutDecoder.decode(); stderrDecoder.decode(); parse(); }
        catch { fail(new McpStdioTransportError('invalid_utf8')); }
        if (buffer.trim()) fail(new McpStdioTransportError('protocol_error'));
        if (!closing && (!completed || code !== 0)) fail(new McpStdioTransportError('transport_closed'));
        resolve();
      });
    });
  });
  const abort = () => fail(input.signal.reason);
  input.signal.addEventListener('abort', abort, { once: true });
  if (input.signal.aborted) abort();
  const write = (frame: string, beforeWrite?: () => void): Promise<void> => new Promise((resolve, reject) => {
    if (failure !== undefined || closing) { reject(failure || new McpStdioTransportError('transport_closed')); return; }
    beforeWrite?.();
    stdin.write(frame, 'utf8', error => {
      if (error) { const fixed = new McpStdioTransportError('transport_closed'); fail(fixed); reject(fixed); }
      else resolve();
    });
  });
  const call = async (id: number, frame: string, beforeWrite?: () => void): Promise<unknown> => {
    const response = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
    void response.catch(() => {});
    await write(frame, beforeWrite);
    return response;
  };
  let result: T | undefined;
  try {
    result = await Promise.race([(async () => {
      await call(1, initialize);
      await write(initialized);
      const value = await call(2, request, input.method === 'tools/call' ? input.onToolDispatch : undefined) as T;
      completed = true;
      return value;
    })(), interrupted]);
  } catch (error) { if (failure === undefined) failure = error; }
  finally {
    closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // EOF/exit may be observed before ChildProcess.close. Let that bounded
      // drain finish instead of racing taskkill against an already exiting PID.
      if (!closed && (stdout.readableEnded || stderr.readableEnded || child.exitCode !== null || child.signalCode !== null)) {
        await Promise.race([childClosed, new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })]);
        clearTimeout(timer);
      }
      if (!closed && child.pid && child.exitCode === null && child.signalCode === null)
        await (input.terminateChild ?? (process => terminateRuntimeProcess(process as ChildProcessWithoutNullStreams)))(child);
      await Promise.race([childClosed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new McpStdioTransportError('cleanup_failed')), 3000);
      })]);
    } catch {
      // A server may exit while taskkill is enumerating it. A closed parent is
      // not evidence that detached descendants were reaped. Keep both phases.
      failure = new McpStdioTransportError('cleanup_failed', failure instanceof McpStdioTransportError ? failure.code : undefined);
    }
    finally {
      clearTimeout(timer); input.signal.removeEventListener('abort', abort);
      for (const target of pending.values()) target.reject(failure || new McpStdioTransportError('transport_closed'));
      pending.clear();
      stdin.destroy(); stdout.destroy(); stderr.destroy();
    }
  }
  if (failure !== undefined) throw failure;
  input.signal.throwIfAborted();
  return result as T;
}
