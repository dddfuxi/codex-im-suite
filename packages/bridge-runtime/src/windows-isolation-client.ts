import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  WINDOWS_ISOLATION_PROTOCOL, WINDOWS_ISOLATION_REQUEST_MAX_BYTES, WINDOWS_ISOLATION_OUTPUT_MAX_BYTES,
  WINDOWS_ISOLATION_PROJECTION_MAX_BYTES,
  type WindowsIsolationHostMessage, type WindowsIsolationReady, type WindowsIsolationResult, type WindowsIsolationRun,
} from '@codex-im-suite/contracts/windows-isolation';
import type { TurnWorkspacePlan } from 'claude-to-im/workspace';
import {
  assertUnredirectedPath, claimRuntimeIsolationLease, revalidateRuntimeIsolationLease, settleRuntimeIsolationLease, recordRuntimeIsolationProjection, readIsolationOwnerLedger,
  type RuntimeIsolationLease,
} from './artifacts/isolation-lease.js';
import { buildRuntimeProcessEnvironment } from './runtime-process.js';
import { buildProjectionRequest, bindProjectionCommand, validateProjectionSnapshot, type WindowsProjectedCommand } from './windows-isolation-projection.js';
import type { RuntimeIsolationFailure } from 'claude-to-im/host';
import { parseStrictJsonRecord } from './strict-json-record.js';
import { parseIsolationOwnerLedger } from './windows-isolation-owner-ledger.js';

type ClientCode = 'unsupported_platform' | 'invalid_options' | 'lease_unavailable' | 'spawn_failed' | 'protocol_failed'
  | 'host_output_limit' | 'host_stderr' | 'cancelled' | 'handshake_timeout' | 'execution_timeout' | 'command_failed'
  | 'preparation_failed' | 'preparation_timeout' | 'cleanup_failed' | 'change_review_failed' | 'lease_write_failed' | 'lease_expired';
export class WindowsIsolationClientError extends Error {
  constructor(readonly code: ClientCode, readonly cleanupConfirmed = false, readonly nativeFailureCode?: string | null) {
    super(`windows_isolation_client_${code}`); this.name = code === 'cancelled' ? 'AbortError' : 'WindowsIsolationClientError';
  }
}

export function makeRuntimeIsolationFailure(error: WindowsIsolationClientError): RuntimeIsolationFailure {
  let reason: RuntimeIsolationFailure['reason'] = 'execution_failed';
  if (!error.cleanupConfirmed || error.code === 'cleanup_failed') reason = 'cleanup_unconfirmed';
  else if (error.code === 'execution_timeout') reason = 'command_timeout';
  else if (error.code === 'command_failed' && error.nativeFailureCode === 'invalid_output_encoding') reason = 'invalid_output_encoding';
  else if (error.code === 'command_failed' && error.nativeFailureCode === 'output_limit') reason = 'output_limit';
  else if (error.code === 'change_review_failed') reason = 'review_failed';
  else if (error.code === 'lease_write_failed') reason = 'receipt_failed';
  return { kind: 'runtime_isolation', phase: 'execution', reason };
}
export interface WindowsIsolationCommand {
  executable: string; arguments: string[]; workingDirectory: string; environment: Record<string, string>;
}
function fail(code: ClientCode = 'protocol_failed'): never { throw new WindowsIsolationClientError(code); }
const integer = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** Reject duplicate keys at every object depth before JSON.parse loses them. */
export function parseIsolationWireRecord(bytes: Uint8Array): Record<string, unknown> {
  try { return parseStrictJsonRecord(bytes); } catch { return fail(); }
}
export function parseWindowsIsolationMessage(bytes: Uint8Array): WindowsIsolationHostMessage {
  try {
    const data = parseIsolationWireRecord(bytes);
    if (data.protocol !== WINDOWS_ISOLATION_PROTOCOL) fail();
    const fields = data.type === 'ready'
      ? ['protocol', 'type', 'requestId', 'packageSid', 'projectionDirectory', 'maxActiveProcesses', 'maxCommittedBytes']
      : data.type === 'projected' ? ['protocol', 'type', 'requestId', 'snapshot']
        : data.type === 'result' ? ['protocol', 'type', 'requestId', 'exitCode', 'stdout', 'stderr', 'failureCode', 'cleanupConfirmed', 'nativeErrorCode', 'profileCreated', 'profileDeleted'] : [];
    if (!fields.length || fields.length !== Object.keys(data).length || fields.some(field => !Object.hasOwn(data, field))) fail();
    if (data.requestId !== null && (typeof data.requestId !== 'string' || !/^[a-f0-9]{32}$/u.test(data.requestId))) fail();
    if (data.type === 'ready') {
      if (typeof data.requestId !== 'string' || typeof data.packageSid !== 'string'
          || !/^S-1-15-2-(?:\d+-){6}\d+$/u.test(data.packageSid)
          || data.packageSid.split('-').slice(4).some(value => !integer(Number(value), 0, 0xffffffff))
          || typeof data.projectionDirectory !== 'string' || !path.isAbsolute(data.projectionDirectory)
          || !integer(data.maxActiveProcesses, 1, 32) || !integer(data.maxCommittedBytes, 64 * 1024 * 1024, 4 * 1024 ** 3)) fail();
    } else if (data.type === 'projected') {
      if (typeof data.requestId !== 'string') fail();
      validateProjectionSnapshot(data.snapshot);
    } else {
      if ((data.exitCode !== null && !integer(data.exitCode, -0x80000000, 0x7fffffff))
          || (data.nativeErrorCode !== null && !integer(data.nativeErrorCode, -0x80000000, 0x7fffffff))
          || typeof data.stdout !== 'string' || typeof data.stderr !== 'string'
          || Buffer.from(data.stdout as string, 'utf8').toString('utf8') !== data.stdout || Buffer.from(data.stderr as string, 'utf8').toString('utf8') !== data.stderr
          || typeof data.cleanupConfirmed !== 'boolean' || typeof data.profileCreated !== 'boolean' || typeof data.profileDeleted !== 'boolean'
          || (data.failureCode !== null && (typeof data.failureCode !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/u.test(data.failureCode)))
          || (data.profileDeleted && !data.profileCreated)
          || (data.failureCode !== null && (data.stdout !== '' || data.stderr !== '' || data.exitCode !== null))
          || (data.failureCode === null && (!data.cleanupConfirmed || !data.profileCreated || !data.profileDeleted || data.exitCode === null))) fail();
    }
    return data as unknown as WindowsIsolationHostMessage;
  } catch { return fail(); }
}

export class IsolationWireConnection<T extends { type: string } = WindowsIsolationHostMessage> {
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private queue: T[] = [];
  private waiting?: { resolve: (value: T) => void; reject: (error: Error) => void };
  private error?: WindowsIsolationClientError;
  private ended = false;
  private chunks: Buffer[] = []; private bytes = 0; private messages = 0; private totalBytes = 0;
  private previousType?: string;
  constructor(readonly child: ChildProcessWithoutNullStreams, private maxFrameBytes: number, private onFailure: () => void, private nativeProjection = false,
    private session?: { parse: (bytes: Uint8Array) => T; validate: (message: T) => void; maxMessages: number; maxTotalBytes: number }) {
    this.closed = new Promise(resolve => {
      child.once('close', (code, signal) => {
        this.ended = true;
        if (this.bytes !== 0) this.reject('protocol_failed');
        this.waiting?.reject(this.error ?? new WindowsIsolationClientError('protocol_failed')); this.waiting = undefined;
        resolve({ code, signal });
      });
    });
    child.once('error', () => this.reject('spawn_failed'));
    child.stdin.on('error', () => this.reject('protocol_failed'));
    child.stdout.on('error', () => this.reject('protocol_failed'));
    child.stderr.on('error', () => this.reject('protocol_failed'));
    child.stderr.on('data', () => this.reject('host_stderr'));
    child.stdout.on('data', (data: Buffer) => {
      if (this.error) return;
      this.totalBytes += data.length;
      if (this.totalBytes > (this.session?.maxTotalBytes ?? this.maxFrameBytes + 8192 + (this.nativeProjection ? WINDOWS_ISOLATION_PROJECTION_MAX_BYTES : 0))) { this.reject('host_output_limit'); return; }
      let offset = 0;
      while (offset < data.length) {
        const newline = data.indexOf(10, offset), end = newline < 0 ? data.length : newline;
        this.bytes += end - offset;
        if (this.bytes > Math.max(this.maxFrameBytes, this.nativeProjection ? WINDOWS_ISOLATION_PROJECTION_MAX_BYTES : 0)) { this.reject('host_output_limit'); return; }
        this.chunks.push(data.subarray(offset, end)); offset = end + (newline < 0 ? 0 : 1);
        if (newline < 0) return;
        try {
          if (++this.messages > (this.session?.maxMessages ?? (this.nativeProjection ? 3 : 2))) fail();
          const message = this.session ? this.session.parse(Buffer.concat(this.chunks, this.bytes))
            : parseWindowsIsolationMessage(Buffer.concat(this.chunks, this.bytes)) as unknown as T;
          if (this.session) this.session.validate(message);
          else if ((!this.previousType && message.type === 'projected')
              || (this.previousType === 'ready' && message.type !== 'result' && !(this.nativeProjection && message.type === 'projected'))
              || (this.previousType === 'projected' && message.type !== 'result') || this.previousType === 'result') fail();
          this.previousType = message.type;
          this.chunks = []; this.bytes = 0;
          if (this.waiting) { const pending = this.waiting; this.waiting = undefined; pending.resolve(message); }
          else { if (this.queue.length >= 4) fail(); this.queue.push(message); }
        } catch { this.reject('protocol_failed'); return; }
      }
    });
  }
  reject(code: ClientCode): void {
    if (this.error) return;
    this.error = new WindowsIsolationClientError(code); this.queue = []; this.chunks = []; this.bytes = 0;
    this.waiting?.reject(this.error); this.waiting = undefined; this.onFailure();
  }
  get failure(): WindowsIsolationClientError | undefined { return this.error; }
  get hasExtraMessages(): boolean { return this.queue.length !== 0; }
  interrupt(code: ClientCode): void {
    this.waiting?.reject(new WindowsIsolationClientError(code)); this.waiting = undefined;
  }
  next(): Promise<T> {
    if (this.error) return Promise.reject(this.error);
    const message = this.queue.shift(); if (message) return Promise.resolve(message);
    if (this.ended || this.waiting) return Promise.reject(new WindowsIsolationClientError('protocol_failed'));
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; });
  }
  async send(message: object): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(message) + '\n', 'utf8');
    if (bytes.length - 1 > WINDOWS_ISOLATION_REQUEST_MAX_BYTES) fail('invalid_options');
    await new Promise<void>((resolve, reject) => this.child.stdin.write(bytes, error => error ? reject(new WindowsIsolationClientError('protocol_failed')) : resolve()));
  }
}

function checkFile(file: string): void {
  assertUnredirectedPath(file);
  if (!fs.statSync(file).isFile()) fail('invalid_options');
}
export function verifyIsolationOwnerLedger(directory: string, id: string, pid: number, phase: 'prepared' | 'projected' | 'terminal',
  result?: WindowsIsolationResult, review?: { sequence: number; reviewSha256: string }): string {
  try {
    const bytes = readIsolationOwnerLedger(directory);
    const record = parseIsolationOwnerLedger(bytes, id, phase);
    const interruptedRuntimePid = record.abandonedRuntimePid ?? record.interruption?.runtimePid;
    if (record.ownerPid !== pid || (result && (record.profileCreated !== result.profileCreated || record.profileDeleted !== result.profileDeleted))
        || (interruptedRuntimePid !== undefined && (interruptedRuntimePid !== process.pid || result?.failureCode !== 'parent_disconnected'))
        || (record.reviewCompletion && (record.reviewCompletion.runtimePid !== process.pid || result?.failureCode !== null
          || record.reviewCompletion.sequence !== review?.sequence || record.reviewCompletion.reviewSha256 !== review?.reviewSha256))) fail();
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch { return fail(); }
}
export function buildIsolationCommandFrame(command: WindowsIsolationCommand, projection: string, id: string, timeoutMs: number, maxOutputBytes: number): WindowsIsolationRun {
  if (!command || !Array.isArray(command.arguments) || command.arguments.length > 1024
      || command.arguments.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      || !command.environment || typeof command.environment !== 'object' || Array.isArray(command.environment)) fail('preparation_failed');
  for (const value of [command.executable, command.workingDirectory]) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || !path.resolve(value).toLowerCase().startsWith(path.resolve(projection).toLowerCase() + path.sep)) fail('preparation_failed');
    assertUnredirectedPath(value);
  }
  if (!fs.statSync(command.workingDirectory).isDirectory() || !fs.statSync(command.executable).isFile() || fs.statSync(command.executable).nlink !== 1) fail('preparation_failed');
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(command.environment)) {
    if (!key || /[=\0]/u.test(key) || typeof value !== 'string' || value.includes('\0') || seen.has(key.toLowerCase())) fail('preparation_failed');
    seen.add(key.toLowerCase());
  }
  return { protocol: WINDOWS_ISOLATION_PROTOCOL, type: 'run', requestId: id, executable: command.executable,
    arguments: [...command.arguments], workingDirectory: command.workingDirectory, environment: { ...command.environment }, timeoutMs, maxOutputBytes };
}

/** Private trusted-owner API. Native projection uses only this lease's turn plan; output promotion remains separate. */
export async function runWindowsIsolationHost(input: {
  lease: RuntimeIsolationLease; dotnetExecutable: string; hostDll: string; signal?: AbortSignal;
  timeoutMs: number; maxOutputBytes?: number; maxActiveProcesses?: number; maxCommittedBytes?: number;
  prepareProjection?: (input: WindowsIsolationReady & { workspacePlan: TurnWorkspacePlan; signal: AbortSignal }) => Promise<WindowsIsolationCommand>;
  projection?: WindowsProjectedCommand;
}): Promise<WindowsIsolationResult> {
  if (input.signal?.aborted) throw new WindowsIsolationClientError('cancelled', true);
  if (process.platform !== 'win32') throw new WindowsIsolationClientError('unsupported_platform', true);
  if (Boolean(input.prepareProjection) === Boolean(input.projection)) throw new WindowsIsolationClientError('invalid_options', true);
  const nativeCommand = input.projection ? structuredClone(input.projection) : undefined;
  const maxOutputBytes = input.maxOutputBytes ?? 1024 * 1024, maxActiveProcesses = input.maxActiveProcesses ?? 32;
  const maxCommittedBytes = input.maxCommittedBytes ?? 1024 ** 3;
  if (!integer(input.timeoutMs, 1, 900000) || !integer(maxOutputBytes, 1, WINDOWS_ISOLATION_OUTPUT_MAX_BYTES)
      || !integer(maxActiveProcesses, 1, 32) || !integer(maxCommittedBytes, 64 * 1024 ** 2, 4 * 1024 ** 3)) throw new WindowsIsolationClientError('invalid_options', true);
  let owned: ReturnType<typeof claimRuntimeIsolationLease>;
  try { checkFile(input.dotnetExecutable); checkFile(input.hostDll); owned = claimRuntimeIsolationLease(input.lease); }
  catch { throw new WindowsIsolationClientError('lease_unavailable', true); }
  let child: ChildProcessWithoutNullStreams | undefined, connection: IsolationWireConnection | undefined;
  let result: WindowsIsolationResult | undefined, failure: WindowsIsolationClientError | undefined;
  let trustedResult = false, readySeen = false, projectedSeen = false;
  let preparationTask: Promise<WindowsIsolationCommand> | undefined, ownerQuiescent = true;
  let stopping = false, timer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined;
  let leaseTimer: ReturnType<typeof setTimeout> | undefined;
  const preparation = new AbortController();
  const stop = () => {
    if (stopping || !child) return; stopping = true; preparation.abort();
    connection?.interrupt(failure?.code ?? 'protocol_failed');
    // EOF is also a native cancellation request. Never send application stdin.
    child.stdin.end();
    killTimer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* Cleanup remains unconfirmed without a receipt. */ } }, 7000);
  };
  const abort = () => { failure ??= new WindowsIsolationClientError('cancelled'); stop(); };
  const deadline = (ms: number, code: ClientCode) => {
    clearTimeout(timer); timer = setTimeout(() => { failure ??= new WindowsIsolationClientError(code); stop(); }, ms);
  };
  const waitClosed = async (ms: number) => {
    let guard: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([connection!.closed, new Promise<undefined>(resolve => { guard = setTimeout(() => resolve(undefined), ms); })]); }
    finally { clearTimeout(guard); }
  };
  const validateReady = (ready: WindowsIsolationReady) => {
    if (ready.requestId !== input.lease.requestId || !samePath(ready.projectionDirectory, path.join(owned.leaseDirectory, 'projection'))
        || ready.maxActiveProcesses !== maxActiveProcesses || ready.maxCommittedBytes !== maxCommittedBytes) fail();
  };
  const validateResult = (terminal: WindowsIsolationResult, exited: { code: number | null; signal: NodeJS.Signals | null }) => {
    if (terminal.requestId !== input.lease.requestId || Buffer.byteLength(terminal.stdout, 'utf8') + Buffer.byteLength(terminal.stderr, 'utf8') > maxOutputBytes) fail();
    verifyIsolationOwnerLedger(owned.leaseDirectory, input.lease.requestId, child!.pid!, 'terminal', terminal);
    if (connection!.failure || connection!.hasExtraMessages || exited.signal || exited.code !== (terminal.failureCode === null ? 0 : 1)) fail();
  };
  try {
    child = spawn(input.dotnetExecutable, [input.hostDll], { cwd: owned.leaseDirectory, shell: false, windowsHide: true,
      stdio: 'pipe', env: buildRuntimeProcessEnvironment() });
    connection = new IsolationWireConnection(child, maxOutputBytes * 6 + 8192, stop, !!nativeCommand);
    // A single deadline spans handshake, preparation and execution. Phase timers
    // must never renew a lease or let a running command outlive its grant.
    leaseTimer = setTimeout(() => { failure ??= new WindowsIsolationClientError('lease_expired'); stop(); },
      Math.max(1, Date.parse(owned.expiresAt) - Date.now()));
    input.signal?.addEventListener('abort', abort, { once: true }); if (input.signal?.aborted) abort();
    deadline(15000, 'handshake_timeout');
    await connection.send({ protocol: WINDOWS_ISOLATION_PROTOCOL, type: 'open', requestId: input.lease.requestId,
      leaseDirectory: owned.leaseDirectory, maxActiveProcesses, maxCommittedBytes });
    const ready = await connection.next();
    if (ready.requestId !== input.lease.requestId) fail();
    if (ready.type === 'result') result = ready;
    else if (ready.type === 'ready') {
      if (connection.failure) throw connection.failure;
      if (connection.hasExtraMessages) fail();
      validateReady(ready); readySeen = true;
      verifyIsolationOwnerLedger(owned.leaseDirectory, input.lease.requestId, child.pid!, 'prepared');
      revalidateRuntimeIsolationLease(input.lease);
      deadline(30000, 'preparation_failed');
      let command: WindowsIsolationCommand | undefined;
      if (nativeCommand) {
        let request;
        try { request = buildProjectionRequest(input.lease.requestId, owned.workspacePlan, nativeCommand); }
        catch { fail('preparation_failed'); }
        await connection.send(request);
        const projected = await connection.next();
        if (projected.type === 'result') {
          result = projected;
        } else {
          if (projected.type !== 'projected' || projected.requestId !== input.lease.requestId
              || !samePath(projected.snapshot.projectionDirectory, ready.projectionDirectory)) fail();
          projectedSeen = true;
          try { command = bindProjectionCommand(projected.snapshot, request, nativeCommand); }
          catch { fail(); }
          verifyIsolationOwnerLedger(owned.leaseDirectory, input.lease.requestId, child.pid!, 'projected');
          try { recordRuntimeIsolationProjection(input.lease, projected.snapshot); }
          catch { fail('lease_write_failed'); }
        }
      } else {
        try {
          ownerQuiescent = false;
          preparationTask = Promise.resolve().then(() => {
            if (preparation.signal.aborted) throw new WindowsIsolationClientError('cancelled');
            return input.prepareProjection!({ ...ready, workspacePlan: structuredClone(owned.workspacePlan), signal: preparation.signal });
          });
          void preparationTask.then(() => { ownerQuiescent = true; }, () => { ownerQuiescent = true; });
          command = await Promise.race([preparationTask, new Promise<never>((_, reject) => {
            const cancelled = () => reject(new WindowsIsolationClientError(failure?.code ?? connection?.failure?.code ?? 'preparation_failed'));
            if (preparation.signal.aborted) cancelled(); else preparation.signal.addEventListener('abort', cancelled, { once: true });
          })]);
        } catch { throw failure ?? connection.failure ?? new WindowsIsolationClientError('preparation_failed'); }
      }
      if (!result) {
        if (stopping || input.signal?.aborted) throw failure ?? new WindowsIsolationClientError('cancelled');
        revalidateRuntimeIsolationLease(input.lease);
        if (connection.failure) throw connection.failure;
        if (connection.hasExtraMessages || !command) fail();
        const run = buildIsolationCommandFrame(command, ready.projectionDirectory, input.lease.requestId, input.timeoutMs, maxOutputBytes);
        deadline(input.timeoutMs + 12000, 'execution_timeout');
        await connection.send(run);
        const terminal = await connection.next(); if (terminal.type !== 'result') fail(); result = terminal;
      }
    } else fail();
    const exited = await waitClosed(8000); if (!exited) fail('cleanup_failed');
    validateResult(result, exited); trustedResult = true;
    if (failure) throw new WindowsIsolationClientError(failure.code, result.cleanupConfirmed && (!result.profileCreated || result.profileDeleted));
  } catch (error) {
    failure ??= error instanceof WindowsIsolationClientError ? error : new WindowsIsolationClientError('protocol_failed'); stop();
    if (connection) {
      const exited = await waitClosed(10000);
      if (!exited) failure = new WindowsIsolationClientError('cleanup_failed');
      // A cancelled preparation may receive its native cleanup receipt after
      // the wait was interrupted. Consume it without ever reviving execution.
      if (exited && !connection.failure) {
        try {
          while (connection.hasExtraMessages) {
            const late = await connection.next();
            if (late.type === 'ready' && !readySeen && !result) { validateReady(late); readySeen = true; }
            else if (late.type === 'projected' && nativeCommand && readySeen && !projectedSeen && !result) {
              if (!samePath(late.snapshot.projectionDirectory, path.join(owned.leaseDirectory, 'projection'))) fail();
              projectedSeen = true;
            }
            else if (late.type === 'result' && !result) result = late;
            else fail();
          }
          if (result) { validateResult(result, exited); trustedResult = true; }
        } catch { trustedResult = false; }
      }
    }
  } finally {
    clearTimeout(timer); clearTimeout(killTimer); clearTimeout(leaseTimer); preparation.abort(); input.signal?.removeEventListener('abort', abort);
    if (preparationTask && !ownerQuiescent) {
      let guard: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([preparationTask.catch(() => {}), new Promise<void>(resolve => { guard = setTimeout(resolve, 5000); })]); }
      finally { clearTimeout(guard); }
    }
    child?.stdin.destroy(); child?.stdout.destroy(); child?.stderr.destroy();
  }
  const cleanupConfirmed = ownerQuiescent && trustedResult && result?.cleanupConfirmed === true && (!result.profileCreated || result.profileDeleted);
  try { settleRuntimeIsolationLease(input.lease, { succeeded: !failure && result?.failureCode === null && result.exitCode === 0,
    cleanupConfirmed, failureCode: failure?.code ?? result?.failureCode ?? (result?.exitCode ? 'command_exit_nonzero' : null) }); }
  catch { throw new WindowsIsolationClientError('lease_write_failed', cleanupConfirmed); }
  if (failure) throw new WindowsIsolationClientError(failure.code, cleanupConfirmed);
  return result ?? fail();
}
