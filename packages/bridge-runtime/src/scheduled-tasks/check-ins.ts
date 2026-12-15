import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { assertUnredirectedPath, readBoundedIsolationFile } from '../artifacts/isolation-lease.js';
import { parseStrictJsonObjectText } from '../strict-json-record.js';
import { SCHEDULED_TASK_RUN_SCHEMA, type ScheduledTaskRun } from './types.js';

const checkInSchema = 'codex-im-suite/scheduled-task-check-in/v1';
const checkInByteLimit = 4 * 1024 * 1024;
const checkInTaskId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{5,80}$/u;
const checkInSlotKey = /^[a-zA-Z0-9][a-zA-Z0-9_-]{5,128}$/u;

export type ScheduledTaskCheckInEntry = {
  channelType: string;
  userId: string;
  checkedInAt: string;
};

type CheckInSlot = { taskId: string; slotKey: string; runId: string };
export type ScheduledTaskCheckInState = CheckInSlot & {
  schema: typeof checkInSchema;
  updatedAt: string;
  entries: ScheduledTaskCheckInEntry[];
};

function checkInIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function checkInTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function checkInEntry(value: unknown): value is ScheduledTaskCheckInEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const entry = value as Record<string, unknown>;
  return checkInIdentity(entry.channelType) && checkInIdentity(entry.userId) && checkInTimestamp(entry.checkedInAt);
}

function parseCheckInState(bytes: Buffer, taskId: string, slotKey: string, runId?: string): ScheduledTaskCheckInState {
  const data = parseStrictJsonObjectText(new TextDecoder('utf-8', { fatal: true }).decode(bytes), 3);
  if (Object.keys(data).length !== 6 || data.schema !== checkInSchema || data.taskId !== taskId || data.slotKey !== slotKey
    || !checkInIdentity(data.runId) || (runId !== undefined && data.runId !== runId)
    || !checkInTimestamp(data.updatedAt) || !Array.isArray(data.entries)) throw new Error('invalid_check_in_record');
  const seen = new Set<string>();
  for (const entry of data.entries) {
    if (!checkInEntry(entry)) throw new Error('invalid_check_in_entry');
    const id = entry.channelType + '\0' + entry.userId;
    if (seen.has(id)) throw new Error('duplicate_check_in_entry');
    seen.add(id);
  }
  return data as ScheduledTaskCheckInState;
}

function checkInFile(root: string, taskId: string, slotKey: string): string {
  if (typeof taskId !== 'string' || !checkInTaskId.test(taskId)
    || typeof slotKey !== 'string' || !checkInSlotKey.test(slotKey)) {
    throw new Error('invalid_check_in_slot');
  }
  // v1 hashes the slot key again, even when the slot itself is a SHA-256.
  const name = createHash('sha256').update(slotKey).digest('hex') + '.json';
  return path.join(root, 'check-ins', taskId, name);
}

function readCheckInBytes(file: string): Buffer | null {
  assertUnredirectedPath(file, true);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  return readBoundedIsolationFile(file, checkInByteLimit);
}

function commitCheckIn(file: string, before: Buffer | null, state: ScheduledTaskCheckInState): void {
  const bytes = Buffer.from(JSON.stringify(state, null, 2) + '\n', 'utf8');
  if (bytes.length > checkInByteLimit) throw new Error('check_in_roster_too_large');
  const parent = path.dirname(file);
  assertUnredirectedPath(parent, true);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertUnredirectedPath(parent);
  const temporary = path.join(parent, '.' + randomUUID() + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  let committed = false;
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const latest = readCheckInBytes(file);
    if ((before === null ? latest !== null : !latest?.equals(before))
      || !readBoundedIsolationFile(temporary, checkInByteLimit).equals(bytes)) throw new Error('check_in_preimage_changed');
    fs.renameSync(temporary, file);
    committed = true;
  } finally {
    if (!committed) {
      assertUnredirectedPath(temporary, true);
      fs.rmSync(temporary, { force: true });
    }
  }
}

/** The Host verifies the native click, sender, chat, delivered run and window.
 * Only this daemon writes the roster. Keep read/deduplicate/publish synchronous
 * so callbacks cannot interleave, even through two store instances. */
export function createScheduledTaskCheckInStore(root: string) {
  if (!path.isAbsolute(root) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(root)
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/u.test(root))) {
    throw new Error('打卡账本目录无效。');
  }
  return {
    getDeliveredRun(taskId: string, runHash: string): ScheduledTaskRun | null {
      try {
        if (typeof taskId !== 'string' || !checkInTaskId.test(taskId)
          || typeof runHash !== 'string' || !/^[a-f0-9]{64}$/u.test(runHash)) throw new Error('invalid_check_in_run');
        const bytes = readCheckInBytes(path.join(root, 'runs', taskId, runHash + '.json'));
        if (bytes === null) return null;
        const run = parseStrictJsonObjectText(new TextDecoder('utf-8', { fatal: true }).decode(bytes), 12);
        if (run.schema !== SCHEDULED_TASK_RUN_SCHEMA || run.taskId !== taskId || !checkInIdentity(run.runId)
          || createHash('sha256').update(run.runId).digest('hex') !== runHash
          || typeof run.slotKey !== 'string' || !checkInSlotKey.test(run.slotKey)
          || run.executionStatus !== 'ok' || run.deliveryStatus !== 'delivered' || !checkInIdentity(run.messageId)
          || !checkInTimestamp(run.scheduledFor) || !checkInTimestamp(run.queuedAt)
          || (run.startedAt !== undefined && !checkInTimestamp(run.startedAt))
          || (run.endedAt !== undefined && !checkInTimestamp(run.endedAt))
          || !['scheduled', 'manual', 'catch_up', 'retry'].some(trigger => run.trigger === trigger)
          || typeof run.attempt !== 'number' || !Number.isSafeInteger(run.attempt) || run.attempt < 1) {
          throw new Error('unconfirmed_check_in_run');
        }
        return run as ScheduledTaskRun;
      } catch { throw new Error('无法核实本轮打卡卡片的投递回执。'); }
    },

    getCheckIns(taskId: string, slotKey: string, runId?: string): ScheduledTaskCheckInState | null {
      try {
        const bytes = readCheckInBytes(checkInFile(root, taskId, slotKey));
        return bytes === null ? null : parseCheckInState(bytes, taskId, slotKey, runId);
      } catch { throw new Error('打卡记录无法安全读取，请核对本轮账本。'); }
    },

    recordCheckIn(input: CheckInSlot & ScheduledTaskCheckInEntry): { recorded: boolean; state: ScheduledTaskCheckInState } {
      try {
        const { taskId, slotKey, runId, channelType, userId, checkedInAt } = input;
        const entry = { channelType, userId, checkedInAt };
        if (!checkInIdentity(runId) || !checkInEntry(entry)) throw new Error('invalid_check_in');
        const file = checkInFile(root, taskId, slotKey);
        const before = readCheckInBytes(file);
        const current = before && parseCheckInState(before, taskId, slotKey, runId);
        if (current?.entries.some(item => item.channelType === channelType && item.userId === userId)) {
          return { recorded: false, state: current };
        }
        const state: ScheduledTaskCheckInState = {
          schema: checkInSchema, taskId, runId, slotKey, updatedAt: checkedInAt,
          entries: [...(current?.entries ?? []), entry],
        };
        commitCheckIn(file, before, state);
        return { recorded: true, state };
      } catch { throw new Error('打卡记录未能安全保存，请核对本轮账本。'); }
    },
  };
}
