import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseStrictJsonObjectText } from './strict-json-record.js';

const protocol = 'cti-scheduled-task-control/v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const taskIdPattern = /^[a-z0-9][a-z0-9_-]{5,80}$/iu;
const lifetimeMs = 5_000;
const maxBytes = 4096;

export type ScheduledTaskControlAction =
  | { command: 'run-now'; taskId: string; expectedVersion: number }
  | { command: 'cancel-run'; taskId: string; runId: string };

type ScheduledTaskControlReceipt = { ok: true; command: ScheduledTaskControlAction['command']; taskId: string; runId: string };

interface ScheduledTaskControlServiceOptions {
  ctiHome: string;
  service: {
    startManualRun(taskId: string, expectedVersion: number): Promise<{ runId: string }>;
    cancelRun(taskId: string, runId: string): Promise<boolean>;
  };
  onError?: (error: unknown) => void;
}

function busRoot(ctiHome: string, create = false): string {
  if (!path.isAbsolute(ctiHome) || (process.platform === 'win32' && !path.parse(ctiHome).root.includes(':') && !ctiHome.startsWith('\\\\'))) {
    throw new Error('计划任务控制需要完整的 CTI_HOME。');
  }
  const runtime = path.join(ctiHome, 'runtime');
  const root = path.join(runtime, 'scheduled-task-control');
  for (const dir of [path.resolve(ctiHome), runtime, root]) {
    if (create && dir !== path.resolve(ctiHome)) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('计划任务控制目录不是普通目录。');
  }
  return root;
}

function controlRecord(file: string): Record<string, unknown> | null {
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) return null;
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > maxBytes) return null;
      const bytes = Buffer.alloc(maxBytes + 1);
      const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (size !== stat.size || size > maxBytes) return null;
      return parseStrictJsonObjectText(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)), 2);
    } finally {
      fs.closeSync(fd);
    }
  } catch { return null; }
}

function publishControlRecord(file: string, value: unknown): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try { fs.renameSync(temp, file); }
  catch (error) { try { fs.unlinkSync(temp); } catch { /* keep original error */ } throw error; }
}

function readyGeneration(root: string): string | null {
  const status = controlRecord(path.join(root, 'ready.json'));
  if (!status || status.protocol !== protocol || typeof status.generation !== 'string' || !uuid.test(status.generation)
    || typeof status.at !== 'number' || Date.now() - status.at > lifetimeMs || status.at > Date.now() + 1000
    || typeof status.pid !== 'number' || !Number.isSafeInteger(status.pid) || status.pid < 1) return null;
  try { process.kill(status.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return null; }
  return status.generation;
}

export function isScheduledTaskControlReady(ctiHome: string): boolean {
  try { return readyGeneration(busRoot(ctiHome)) !== null; } catch { return false; }
}

function validRunId(taskId: string, runId: unknown): runId is string {
  return typeof runId === 'string' && runId.startsWith(`${taskId}:`) && /^[A-Za-z0-9._:-]{1,200}$/u.test(runId);
}

function validAction(value: Record<string, unknown>): boolean {
  if (typeof value.taskId !== 'string' || !taskIdPattern.test(value.taskId)) return false;
  if (value.command === 'run-now') return Number.isSafeInteger(value.expectedVersion) && (value.expectedVersion as number) > 0 && !Object.hasOwn(value, 'runId');
  return value.command === 'cancel-run' && validRunId(value.taskId, value.runId) && !Object.hasOwn(value, 'expectedVersion');
}

const inboxName = /^([0-9a-f-]{36})\.(request|receipt)\.json$/u;

export function startScheduledTaskControlService(options: ScheduledTaskControlServiceOptions): { stop(): void } {
  const root = busRoot(options.ctiHome, true);
  const readyPath = path.join(root, 'ready.json');
  const generation = randomUUID();
  const renew = () => publishControlRecord(readyPath, { protocol, generation, pid: process.pid, at: Date.now() });
  let stopped = false;
  let pumping = false;
  let lastReadyAt = 0;
  // Keep a claim until its request could no longer be valid; consumption precedes dispatch.
  const consumed = new Map<string, number>();
  const poll = async () => {
    if (stopped || pumping) return;
    pumping = true;
    try {
      if (busRoot(options.ctiHome) !== root) return;
      const now = Date.now();
      for (const [requestId, expires] of consumed) if (expires < now) consumed.delete(requestId);
      if (now - lastReadyAt >= 1000) {
        renew();
        lastReadyAt = now;
      }
      const dir = fs.opendirSync(root);
      const names: string[] = [];
      try {
        for (let scanned = 0; scanned < 512 && names.length < 64; scanned++) {
          const entry = dir.readSync();
          if (!entry) break;
          if (inboxName.test(entry.name)) names.push(entry.name);
        }
      } finally { dir.closeSync(); }
      for (const name of names) {
        if (stopped) break;
        const match = inboxName.exec(name)!;
        const [, requestId, kind] = match;
        if (!uuid.test(requestId)) continue;
        const source = path.join(root, name);
        if (kind === 'receipt') {
          if (Date.now() - fs.lstatSync(source).mtimeMs > 30_000) fs.unlinkSync(source);
          continue;
        }
        const request = controlRecord(source);
        try { fs.unlinkSync(source); } catch { continue; }
        const at = Date.now();
        if (!request || request.protocol !== protocol || request.generation !== generation || request.requestId !== requestId
          || typeof request.at !== 'number' || !Number.isSafeInteger(request.at) || request.at > at + 1000 || at - request.at > lifetimeMs
          || Object.keys(request).length !== 7 || !validAction(request) || consumed.has(requestId)) continue;
        consumed.set(requestId, at + lifetimeMs + 1000);
        const action = request as unknown as ScheduledTaskControlAction;
        const { command, taskId } = action;
        let result: { ok: true; runId: string } | { ok: false; detail: string };
        try {
          if (command === 'run-now') {
            const receipt = await options.service.startManualRun(taskId, action.expectedVersion);
            if (!validRunId(taskId, receipt.runId)) throw new Error('计划任务已受理，但运行标识无效，请查运行历史。');
            result = { ok: true, runId: receipt.runId };
          } else {
            result = await options.service.cancelRun(taskId, action.runId)
              ? { ok: true, runId: action.runId }
              : { ok: false, detail: '该次运行已经结束、正在收尾或不在当前 Bridge 进程中，未接受取消。' };
          }
        } catch (error) {
          result = { ok: false, detail: error instanceof Error && /^计划任务/u.test(error.message)
            ? error.message.slice(0, 300) : 'Bridge 未能确认计划任务请求，请刷新后查看运行历史。' };
        }
        publishControlRecord(path.join(root, `${requestId}.receipt.json`), { protocol, generation, requestId, command, taskId, ...result });
      }
    } catch (error) { options.onError?.(error); }
    finally { pumping = false; }
  };

  renew();
  lastReadyAt = Date.now();
  const timer = setInterval(() => { void poll(); }, 150);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      try {
        if (controlRecord(readyPath)?.generation === generation) fs.unlinkSync(readyPath);
      } catch { /* readiness expires */ }
    },
  };
}

export async function requestScheduledTaskControl(ctiHome: string, action: ScheduledTaskControlAction): Promise<ScheduledTaskControlReceipt> {
  if (!validAction(action)) throw new Error('计划任务控制参数无效。');
  let root: string;
  try { root = busRoot(ctiHome); }
  catch { throw new Error('计划任务控制未就绪，请确认 Bridge 在线且使用同一数据目录。'); }
  const generation = readyGeneration(root);
  if (!generation) throw new Error('计划任务控制未就绪，请确认 Bridge 在线且使用同一数据目录。');
  const requestId = randomUUID();
  const at = Date.now();
  const requestPath = path.join(root, `${requestId}.request.json`);
  publishControlRecord(requestPath, { protocol, generation, requestId, at, ...action });
  const receiptPath = path.join(root, `${requestId}.receipt.json`);
  while (Date.now() - at < lifetimeMs + 1500) {
    const response = controlRecord(receiptPath);
    if (response) {
      if (response.protocol !== protocol || response.generation !== generation || response.requestId !== requestId
        || response.taskId !== action.taskId || response.command !== action.command || Object.keys(response).length !== 7) break;
      if (response.ok === false && typeof response.detail === 'string') throw new Error(response.detail);
      if (response.ok === true && validRunId(action.taskId, response.runId)
        && (action.command === 'run-now' || response.runId === action.runId)) {
        return { ok: true, command: action.command, taskId: action.taskId, runId: response.runId };
      }
      break;
    }
    await delay(75);
  }
  try { fs.unlinkSync(requestPath); } catch { /* may already have been consumed */ }
  throw new Error('未收到匹配的 Bridge 回执，请先刷新运行历史确认结果，再决定是否重试。');
}
