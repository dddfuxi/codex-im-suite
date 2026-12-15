import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.js';
import { assertUnredirectedPath, matchesIsolationLeaseDirectory, openInterruptedProjectionRecovery, type IsolationDiskCleanupProof } from './artifacts/isolation-lease.js';
import { runRuntimeProcess } from './runtime-process.js';

export function resolveWindowsIsolationHost(config: Config) {
  return {
    hostDll: config.toolIsolationHostDll || fileURLToPath(new URL(fileURLToPath(import.meta.url).endsWith('.ts')
      ? '../native/WindowsIsolationHost/bin/Release/net9.0-windows/CodexImSuite.WindowsIsolationHost.dll'
      : './windows-isolation/CodexImSuite.WindowsIsolationHost.dll', import.meta.url)),
    dotnetExecutable: config.toolIsolationDotnetExecutable || path.join(process.env.ProgramFiles || 'C:\\Program Files', 'dotnet', 'dotnet.exe'),
  };
}

type Host = ReturnType<typeof resolveWindowsIsolationHost>;
const ownerRecheckWindowMs = 8_000;
const ownerRecheckIntervalMs = 250;

export async function reclaimWindowsIsolationProjection(input: Host & {
  requestId: string; leaseDirectory: string; proof: Omit<IsolationDiskCleanupProof, 'runtimePid'>; signal?: AbortSignal;
}): Promise<boolean> {
  try {
    for (const file of [input.dotnetExecutable, input.hostDll]) {
      assertUnredirectedPath(file);
      if (!fs.lstatSync(file).isFile()) return false;
    }
    if (!matchesIsolationLeaseDirectory(input.leaseDirectory, input.proof)) return false;
    const result = await runRuntimeProcess({ executable: input.dotnetExecutable, cwd: input.leaseDirectory,
      args: [input.hostDll, '--reclaim-turn-projection', input.requestId, input.proof.projectionFileId, input.proof.leaseFileId, input.proof.terminalOwnerSha256],
      signal: input.signal, timeoutMs: 60000, maxOutputBytes: 4096 });
    return result.exitCode === 0 && matchesIsolationLeaseDirectory(input.leaseDirectory, input.proof)
      && !fs.lstatSync(path.join(input.leaseDirectory, 'projection'), { throwIfNoEntry: false });
  } catch { return false; }
}

/** Startup maintenance only. Never enumerates the native tree or restores a command lease. */
export async function recoverInterruptedWindowsIsolation(input: Host & { scratchRoot: string; signal?: AbortSignal }) {
  const result = { removed: 0, retained: 0, unresolved: 0, limited: false };
  if (process.platform !== 'win32' || input.signal?.aborted) return result;
  const signal = input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
  let entries = 0;
  let attempts = 0;
  const waiting = new Map<string, number>();
  const observe = async (lease: string): Promise<void> => {
    const recheckUntil = waiting.get(lease);
    let candidate: ReturnType<typeof openInterruptedProjectionRecovery>;
    try {
      candidate = openInterruptedProjectionRecovery(input.scratchRoot, lease);
    } catch {
      // A previously verified owner can replace its receipt between the bounded
      // stat and open. A reread inside the original window grants no cleanup.
      if (recheckUntil !== undefined && performance.now() < recheckUntil) return;
      waiting.delete(lease);
      if (!signal.aborted) result.unresolved++;
      return;
    }
    if (signal.aborted) return;
    if (!candidate) {
      if (waiting.delete(lease)) result.unresolved++;
      return;
    }
    if (recheckUntil === undefined) attempts++;
    if (candidate.kind === 'wait') {
      if (recheckUntil === undefined) waiting.set(lease, performance.now() + ownerRecheckWindowMs);
      else if (performance.now() >= recheckUntil) { waiting.delete(lease); result.unresolved++; }
      return;
    }
    waiting.delete(lease);
    try {
      if (candidate.kind === 'review') {
        if (!candidate.confirmReview() || signal.aborted) { if (!signal.aborted) result.unresolved++; return; }
        candidate = openInterruptedProjectionRecovery(input.scratchRoot, lease);
        if (candidate?.kind !== 'remove') { result.unresolved++; return; }
      }
      if (candidate.kind === 'retain') {
        if (candidate.confirmRetained()) result.retained++;
        else result.unresolved++;
      } else if (await reclaimWindowsIsolationProjection({ ...input, ...candidate, signal }) && !signal.aborted && candidate.confirmRemoved()) {
        result.removed++;
      } else if (!signal.aborted) result.unresolved++;
    } catch {
      if (!signal.aborted) result.unresolved++;
    }
  };
  async function* directories(directory: string, format: RegExp) {
    let handle: fs.Dir;
    try { assertUnredirectedPath(directory); handle = await fs.promises.opendir(directory); }
    catch { return; }
    for await (const entry of handle) {
      if (signal.aborted || ++entries > 16_384 || attempts >= 32) { result.limited = true; return; }
      if (entry.isDirectory() && format.test(entry.name)) yield path.join(directory, entry.name);
    }
  }
  const segment = /^[A-Za-z0-9_.-]{1,80}$/u;
  for await (const session of directories(input.scratchRoot, segment)) {
    for await (const turn of directories(session, segment)) {
      for await (const lease of directories(path.join(turn, 'isolation'), /^[a-f0-9]{32}$/u)) {
        if (signal.aborted) { result.limited = true; return result; }
        await observe(lease);
      }
    }
  }
  // Do not rescan the tree or block ready leases on a slowly terminating owner.
  while (waiting.size > 0 && !signal.aborted) {
    try { await delay(ownerRecheckIntervalMs, undefined, { signal }); }
    catch (error) { if (signal.aborted) break; throw error; }
    for (const lease of waiting.keys()) {
      if (signal.aborted) break;
      await observe(lease);
    }
  }
  if (signal.aborted) result.limited = true;
  return result;
}
