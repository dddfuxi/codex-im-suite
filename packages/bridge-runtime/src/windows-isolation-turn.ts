import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  WINDOWS_ISOLATION_PROTOCOL, WINDOWS_ISOLATION_TURN_PROTOCOL, WINDOWS_ISOLATION_PROJECTION_MAX_BYTES,
  type WindowsIsolationTurnMessage, type WindowsIsolationTurnCommandResult, type WindowsIsolationTurnReviewed, type WindowsProjectionSnapshot,
} from '@codex-im-suite/contracts/windows-isolation';
import {
  assertUnredirectedPath, claimRuntimeIsolationLease, revalidateRuntimeIsolationLease,
  recordRuntimeIsolationProjection, settleRuntimeIsolationLease, recordRuntimeIsolationCommand, recordRuntimeIsolationDiskCleanup,
  matchesIsolationLeaseDirectory, recordRuntimeIsolationStartupIdentity, recordRuntimeIsolationReviewIntent, type RuntimeIsolationLease,
} from './artifacts/isolation-lease.js';
import { buildRuntimeProcessEnvironment } from './runtime-process.js';
import { reclaimWindowsIsolationProjection } from './windows-isolation-recovery.js';
import {
  IsolationWireConnection, WindowsIsolationClientError, parseIsolationWireRecord, parseWindowsIsolationMessage,
  buildIsolationCommandFrame, verifyIsolationOwnerLedger,
} from './windows-isolation-client.js';
import { buildProjectionRequest, bindProjectionCommand, type WindowsProjectedCommand } from './windows-isolation-projection.js';

const protocol = WINDOWS_ISOLATION_TURN_PROTOCOL;
const digest = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function invalid(): never { throw new WindowsIsolationClientError('protocol_failed'); }

export function parseWindowsIsolationTurnMessage(bytes: Uint8Array): WindowsIsolationTurnMessage {
  try {
    const value = parseIsolationWireRecord(bytes);
    if (value.protocol !== protocol) invalid();
    if (value.type === 'reviewed') {
      if (Object.keys(value).length !== 4 || typeof value.requestId !== 'string' || !/^[a-f0-9]{32}$/u.test(value.requestId)
          || typeof value.reviewSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.reviewSha256)) invalid();
      return value as unknown as WindowsIsolationTurnReviewed;
    }
    if (value.type !== 'command_result') {
      const parsed = parseWindowsIsolationMessage(Buffer.from(JSON.stringify({ ...value, protocol: WINDOWS_ISOLATION_PROTOCOL })));
      return { ...parsed, protocol };
    }
    const fields = ['protocol', 'type', 'requestId', 'sequence', 'exitCode', 'stdout', 'stderr', 'cleanupConfirmed'];
    if (Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field))
        || typeof value.requestId !== 'string' || !/^[a-f0-9]{32}$/u.test(value.requestId)
        || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1 || Number(value.sequence) > 256
        || !Number.isSafeInteger(value.exitCode) || Number(value.exitCode) < -0x80000000 || Number(value.exitCode) > 0x7fffffff
        || value.cleanupConfirmed !== true || [value.stdout, value.stderr].some(text => typeof text !== 'string'
          || Buffer.from(text, 'utf8').toString('utf8') !== text)) invalid();
    return value as unknown as WindowsIsolationTurnCommandResult;
  } catch { return invalid(); }
}

export interface WindowsIsolationTurn {
  /** One native copy, stable for every command. Never grants write-back. */
  readonly snapshot: WindowsProjectionSnapshot;
  /** Trusted transport keeps unconfirmed side effect evidence for inspection. */
  retainProjectionEvidence(): void;
  /** Schedule a review of final writable mount bytes on orderly close. */
  requestWorkspaceChangeReview(): void;
  run(command: Omit<WindowsProjectedCommand, 'toolFiles' | 'toolDirectories' | 'runtimes' | 'limits'> & { timeoutMs: number }): Promise<WindowsIsolationTurnCommandResult>;
}

/** Own the complete turn, including idle time between model/tool iterations.
 * The callback cannot retain a usable session after return, cancellation or TTL. */
export async function withWindowsIsolationTurn<T>(input: {
  lease: RuntimeIsolationLease; dotnetExecutable: string; hostDll: string; signal?: AbortSignal;
  projection: WindowsProjectedCommand; maxOutputBytes?: number; preparationTimeoutMs?: number;
  requireDiskCleanup?: boolean;
  operation: (turn: WindowsIsolationTurn) => Promise<T>;
}): Promise<T> {
  if (input.signal?.aborted) throw new WindowsIsolationClientError('cancelled', true);
  if (process.platform !== 'win32') throw new WindowsIsolationClientError('unsupported_platform', true);
  const maxOutputBytes = input.maxOutputBytes ?? 1024 * 1024;
  const preparationTimeoutMs = input.preparationTimeoutMs ?? 30000;
  if (!Number.isSafeInteger(preparationTimeoutMs) || preparationTimeoutMs < 1 || preparationTimeoutMs > 900000) throw new WindowsIsolationClientError('invalid_options', true);
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 16 * 1024 ** 2) throw new WindowsIsolationClientError('invalid_options', true);
  const projection = structuredClone(input.projection);
  for (const file of [input.dotnetExecutable, input.hostDll]) {
    assertUnredirectedPath(file);
    if (!fs.statSync(file).isFile()) throw new WindowsIsolationClientError('invalid_options', true);
  }
  const owned = claimRuntimeIsolationLease(input.lease);
  const leaseIdentity = fs.lstatSync(owned.leaseDirectory, { bigint: true });
  if (!leaseIdentity.isDirectory() || leaseIdentity.ino <= 0n) invalid();
  const boundLease = { leaseFileId: leaseIdentity.ino.toString(), leaseDeviceId: leaseIdentity.dev.toString() };
  const projectionDirectory = path.join(owned.leaseDirectory, 'projection');
  let projectionFileId: bigint | undefined;
  let retainProjection = false, reviewRequested = false, reviewSent = false;
  let reviewSha256: string | undefined;
  // On Windows libuv otherwise kills its child Host when Runtime dies, before
  // the Host can observe the parent handle and close its own AppContainer Job.
  // Only the trusted owner survives that boundary; projected commands still
  // start inside the native Job. Keep the child and its pipes referenced.
  const child = spawn(input.dotnetExecutable, [input.hostDll, '--turn-session', String(process.pid)], { cwd: owned.leaseDirectory,
    detached: true, windowsHide: true, shell: false, stdio: 'pipe', env: buildRuntimeProcessEnvironment() });
  let sequence = 0, busy = false, sealed = false, stopping = false, closeSent = false;
  let ready = false, projected = false, terminal: Extract<WindowsIsolationTurnMessage, { type: 'result' }> | undefined;
  let terminalDuringCommand = false, terminalPrecedesStop = false;
  let error: unknown, failure: WindowsIsolationClientError | undefined, result: T | undefined;
  let operation: Promise<T> | undefined, operationQuiescent = true, operationFailed = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true; sealed = true; child.stdin.end();
    killTimer = setTimeout(() => { child.kill('SIGKILL'); }, 7000);
  };
  const connection = new IsolationWireConnection<WindowsIsolationTurnMessage>(child, maxOutputBytes * 6 + 8192, stop, true, {
    parse: parseWindowsIsolationTurnMessage, maxMessages: 260, maxTotalBytes: 200 * 1024 ** 2 + WINDOWS_ISOLATION_PROJECTION_MAX_BYTES,
    validate: message => {
      if (terminal || message.requestId !== input.lease.requestId) invalid();
      if (message.type === 'ready') { if (ready || projected) invalid(); ready = true; }
      else if (message.type === 'projected') { if (!ready || projected) invalid(); projected = true; }
      else if (message.type === 'command_result') {
        if (!projected || !busy || message.sequence !== sequence
            || Buffer.byteLength(message.stdout) + Buffer.byteLength(message.stderr) > maxOutputBytes) invalid();
        busy = false;
      } else if (message.type === 'reviewed') {
        if (!reviewSent || !closeSent || !projected || busy || reviewSha256) invalid();
        reviewSha256 = message.reviewSha256;
      } else {
        if (message.failureCode === null && (!closeSent || busy || message.exitCode !== 0 || message.stdout || message.stderr
            || reviewSent && !reviewSha256) || message.failureCode !== null && reviewSha256) invalid();
        terminal = message;
        terminalDuringCommand = busy;
        terminalPrecedesStop = !stopping;
      }
    },
  });
  const abort = () => { failure ??= new WindowsIsolationClientError('cancelled'); connection.interrupt('cancelled'); stop(); };
  const expiry = setTimeout(() => { failure ??= new WindowsIsolationClientError('lease_expired'); connection.interrupt('lease_expired'); stop(); },
    Math.max(1, Date.parse(owned.expiresAt) - Date.now()));
  input.signal?.addEventListener('abort', abort, { once: true });
  const next = async (ms: number, timeoutCode: 'handshake_timeout' | 'execution_timeout' = 'handshake_timeout') => {
    let guard: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([connection.next(), new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new WindowsIsolationClientError(timeoutCode)), ms);
    })]); } finally { clearTimeout(guard); }
  };
  const waitClosed = async () => {
    let guard: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([connection.closed, new Promise<undefined>(resolve => { guard = setTimeout(() => resolve(undefined), 10000); })]); }
    finally { clearTimeout(guard); }
  };
  try {
    if (input.signal?.aborted) abort();
    if (failure) throw failure;
    await connection.send({ protocol, type: 'open', requestId: input.lease.requestId, leaseDirectory: owned.leaseDirectory,
      maxActiveProcesses: 32, maxCommittedBytes: 1024 ** 3 });
    const opening = await next(15000);
    if (opening.type !== 'ready' || opening.maxActiveProcesses !== 32 || opening.maxCommittedBytes !== 1024 ** 3
        || path.resolve(opening.projectionDirectory).toLowerCase() !== projectionDirectory.toLowerCase()) invalid();
    verifyIsolationOwnerLedger(owned.leaseDirectory, input.lease.requestId, child.pid!, 'prepared');
    revalidateRuntimeIsolationLease(input.lease);
    assertUnredirectedPath(projectionDirectory);
    const identity = fs.lstatSync(projectionDirectory, { bigint: true });
    if (!identity.isDirectory() || identity.ino <= 0n || identity.dev !== leaseIdentity.dev
        || !matchesIsolationLeaseDirectory(owned.leaseDirectory, boundLease)) invalid();
    projectionFileId = identity.ino;
    recordRuntimeIsolationStartupIdentity(input.lease, { ...boundLease, projectionFileId: projectionFileId.toString() });
    const request = buildProjectionRequest(input.lease.requestId, owned.workspacePlan, projection);
    await connection.send({ ...request, protocol });
    const receipt = await next(preparationTimeoutMs);
    if (receipt.type !== 'projected') throw new WindowsIsolationClientError('preparation_failed');
    const snapshot = receipt.snapshot;
    bindProjectionCommand(snapshot, request, projection);
    verifyIsolationOwnerLedger(owned.leaseDirectory, input.lease.requestId, child.pid!, 'projected');
    recordRuntimeIsolationProjection(input.lease, snapshot);
    const turn: WindowsIsolationTurn = {
      get snapshot() { return structuredClone(snapshot); },
      retainProjectionEvidence: () => { retainProjection = true; },
      requestWorkspaceChangeReview: () => {
        if (sealed || stopping || busy || terminal) invalid();
        reviewRequested = true;
      },
      run: async command => {
        if (sealed || stopping || terminal || busy || sequence >= 256 || failure) throw failure ?? new WindowsIsolationClientError('invalid_options');
        if (input.signal?.aborted) throw new WindowsIsolationClientError('cancelled');
        if (!Number.isSafeInteger(command.timeoutMs) || command.timeoutMs < 1 || command.timeoutMs > 900000) throw new WindowsIsolationClientError('invalid_options');
        revalidateRuntimeIsolationLease(input.lease);
        const candidate = { ...projection, ...command, toolFiles: projection.toolFiles, toolDirectories: projection.toolDirectories, runtimes: projection.runtimes, limits: projection.limits };
        // Reuse the original receipt; never recopy the project between commands.
        buildProjectionRequest(input.lease.requestId, owned.workspacePlan, candidate);
        const frame = buildIsolationCommandFrame(bindProjectionCommand(snapshot, request, candidate), snapshot.projectionDirectory,
          input.lease.requestId, command.timeoutMs, maxOutputBytes);
        busy = true; sequence++;
        recordRuntimeIsolationCommand(input.lease, { sequence, commandSha256: digest(frame) });
        await connection.send({ ...frame, protocol, sequence });
        const value = await next(command.timeoutMs + 12000, 'execution_timeout').catch((cause: unknown) => {
          if (cause instanceof WindowsIsolationClientError && cause.code === 'execution_timeout') {
            failure ??= cause;
            stop();
          }
          throw cause;
        });
        if (value.type !== 'command_result') throw new WindowsIsolationClientError('command_failed');
        recordRuntimeIsolationCommand(input.lease, { sequence, resultSha256: digest(value) });
        if (failure) throw failure;
        return value;
      },
    };
    operationQuiescent = false;
    operation = Promise.resolve().then(() => input.operation(turn)).catch(cause => { operationFailed = true; throw cause; });
    void operation.then(() => { operationQuiescent = true; }, () => { operationQuiescent = true; });
    const disconnected = connection.closed.then(() => { throw failure ?? new WindowsIsolationClientError('protocol_failed'); });
    result = await Promise.race([operation, disconnected]);
    if (failure) throw failure;
    sealed = true;
    if (busy) invalid();
    closeSent = true;
    reviewSent = reviewRequested && !retainProjection && snapshot.mounts.some(mount => !mount.readOnly);
    if (reviewSent && sequence > 0) recordRuntimeIsolationReviewIntent(input.lease, sequence);
    await connection.send({ protocol, type: reviewSent ? 'close_with_review' : 'close', requestId: input.lease.requestId });
    const closeReceipt = await next(reviewSent ? 40000 : 10000);
    const ended = closeReceipt.type === 'reviewed' ? await next(6000) : closeReceipt;
    if (ended.type !== 'result') invalid();
  } catch (cause) {
    error = cause;
    if (!operationFailed || cause instanceof WindowsIsolationClientError)
      failure ??= cause instanceof WindowsIsolationClientError ? cause : new WindowsIsolationClientError('preparation_failed');
    stop();
  } finally {
    sealed = true;
    const exited = await waitClosed();
    if (!exited) { failure = new WindowsIsolationClientError('cleanup_failed'); stop(); }
    // Retain late native cleanup evidence without returning a cancelled result.
    if (!terminal && exited && !connection.failure) {
      try { while (connection.hasExtraMessages) { const value = await connection.next(); if (value.type !== 'result' && value.type !== 'reviewed') invalid(); } }
      catch { failure = new WindowsIsolationClientError('protocol_failed'); }
    }
    if (operation && !operationQuiescent) {
      let guard: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([operation.catch(() => {}), new Promise<void>(resolve => { guard = setTimeout(resolve, 5000); })]); }
      finally { clearTimeout(guard); }
    }
    let cleanupConfirmed = operationQuiescent && !!exited && !exited.signal && !connection.failure && !!terminal
      && exited.code === (terminal.failureCode === null ? 0 : 1) && terminal.cleanupConfirmed && terminal.profileCreated && terminal.profileDeleted;
    let terminalOwnerSha256: string | undefined;
    try {
      if (terminal && exited) terminalOwnerSha256 = verifyIsolationOwnerLedger(owned.leaseDirectory, input.lease.requestId, child.pid!, 'terminal',
        { ...terminal, protocol: WINDOWS_ISOLATION_PROTOCOL }, reviewSha256 ? { sequence, reviewSha256 } : undefined);
      else cleanupConfirmed = false;
    } catch { cleanupConfirmed = false; }
    const nativeFailureCode = cleanupConfirmed ? terminal?.failureCode : undefined;
    const reportNativeFailure = nativeFailureCode && terminalPrecedesStop && failure?.code !== 'cancelled' && failure?.code !== 'lease_expired';
    if (!cleanupConfirmed) failure = new WindowsIsolationClientError('cleanup_failed');
    // A verified terminal receipt can arrive just before the child closes its
    // pipes. Classify that outcome here, after checking exit and owner evidence,
    // instead of making the order of the two promises determine the result.
    else if (reportNativeFailure) {
      const code = reviewSent ? 'change_review_failed' : terminalDuringCommand
        ? nativeFailureCode === 'timeout' ? 'execution_timeout' : 'command_failed'
        : projected ? 'protocol_failed' : 'preparation_failed';
      failure = new WindowsIsolationClientError(code);
    }
    if (reviewSent && (failure || error)) retainProjection = true;
    const diskCleanupProof = cleanupConfirmed && projectionFileId !== undefined && terminalOwnerSha256 && !retainProjection
      ? { ...boundLease, projectionFileId: projectionFileId.toString(), terminalOwnerSha256 } : undefined;
    let settled = false;
    const requireChangeReview = reviewSent && !!diskCleanupProof;
    let reviewCommitted = false;
    try {
      if (requireChangeReview && !reviewSha256) invalid();
      settleRuntimeIsolationLease(input.lease, { succeeded: !failure && !error && terminal?.failureCode === null,
      cleanupConfirmed, diskCleanup: diskCleanupProof ? 'pending' : 'retained', diskCleanupProof,
      changeReviewOwnerSha256: requireChangeReview ? reviewSha256 : undefined,
      failureCode: reportNativeFailure && !reviewSent
        ? nativeFailureCode : failure?.code ?? (error ? 'operation_failed' : null) }); settled = true;
      reviewCommitted = requireChangeReview;
    } catch {
      if (requireChangeReview) {
        try {
          settleRuntimeIsolationLease(input.lease, { succeeded: false, cleanupConfirmed, diskCleanup: 'retained', failureCode: 'change_review_failed' });
          failure = new WindowsIsolationClientError('change_review_failed', cleanupConfirmed);
        } catch { failure = new WindowsIsolationClientError('lease_write_failed', cleanupConfirmed); }
      } else failure = new WindowsIsolationClientError('lease_write_failed', cleanupConfirmed);
    }
    clearTimeout(expiry); clearTimeout(killTimer); input.signal?.removeEventListener('abort', abort);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    if (failure) failure = new WindowsIsolationClientError(failure.code, cleanupConfirmed, nativeFailureCode);
    let diskCleanupConfirmed = false;
    if (settled && diskCleanupProof && (!requireChangeReview || reviewCommitted)) {
      const removed = await reclaimWindowsIsolationProjection({ hostDll: input.hostDll, dotnetExecutable: input.dotnetExecutable,
        requestId: input.lease.requestId, leaseDirectory: owned.leaseDirectory, proof: diskCleanupProof });
      try {
        recordRuntimeIsolationDiskCleanup(input.lease, removed);
        diskCleanupConfirmed = removed;
      }
      catch { /* The durable pending receipt does not assert removal. Never replay the turn. */ }
    }
    // In strict mode, a confirmed native shutdown alone does not prove the
    // projection is gone. Do not return a clean cancellation without both.
    if (input.requireDiskCleanup && !diskCleanupConfirmed && ((!failure && !error) || failure?.code === 'cancelled'))
      failure = new WindowsIsolationClientError('cleanup_failed', cleanupConfirmed);
  }
  if (failure) throw failure;
  if (error) throw error;
  return result as T;
}
