import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { ScheduledTaskActionHost } from 'claude-to-im/host';
import type { BridgeRuntimeAudit } from 'claude-to-im/runtime-audit';
import { currentOwnerSnapshot } from '../artifacts/workspace-change-approval.js';
import { runRuntimeProcess } from '../runtime-process.js';
import type { ScheduledToolDefinition } from '../scheduled-task-host.js';
import type { ScheduledTaskStore } from './store.js';
import type { InspectionCheckpoint, ScheduledTaskCreate } from './types.js';

const TOOL = 'computer.inspect';
const UNKNOWN = '未知';
const DENIED = '未完成：请核对权限页的个人 Owner 身份及原飞书私聊绑定。';
const labels = { cpu: 'CPU', memory: '内存', disk: '系统盘', gpu: '显存', bridge: 'Bridge 心跳', feishu: '飞书连接', model: '本地模型服务' };
type Metric = keyof typeof labels;
type Reading = { text: string; abnormal?: boolean };
export type InspectionReadings = Record<Metric, Reading> & { processes: string };
type HealthSources = {
  audit: Pick<BridgeRuntimeAudit, 'pid' | 'lastHeartbeatAt' | 'feishuWs'>;
  local: { enabled: boolean; serverReachable?: boolean; lastCheckAt?: string };
};

function cpuTicks() {
  return os.cpus().reduce((sum, cpu) => {
    const { user, nice, sys, idle, irq } = cpu.times;
    return { idle: sum.idle + idle, total: sum.total + user + nice + sys + idle + irq };
  }, { idle: 0, total: 0 });
}

function usage(used: number, total: number, threshold: number): Reading {
  if (!Number.isFinite(used) || !Number.isFinite(total) || used < 0 || total <= 0 || used > total) return { text: UNKNOWN };
  const percent = 100 * used / total;
  return { text: percent.toFixed(1) + '%', abnormal: percent >= threshold };
}

async function cpuUsage(signal: AbortSignal) {
  const before = cpuTicks();
  await delay(400, undefined, { signal });
  const after = cpuTicks();
  const total = after.total - before.total;
  return usage(total - (after.idle - before.idle), total, 90);
}

const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

// No user-controlled text, profiles, network calls, process names or command lines.
async function processSummary(signal: AbortSignal): Promise<string> {
  if (process.platform !== 'win32') return UNKNOWN;
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '[Console]::InputEncoding = $OutputEncoding',
    '[Console]::OutputEncoding = $OutputEncoding',
    '$items = [Diagnostics.Process]::GetProcesses()',
    '$largest = 0',
    'foreach ($item in $items) { try { $largest = [Math]::Max([long]$largest, $item.WorkingSet64) } catch {} finally { $item.Dispose() } }',
    '[Console]::Write(("{0},{1}" -f $items.Count, $largest))',
  ].join('\n');
  const result = await runRuntimeProcess({
    executable: path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    cwd: system32, timeoutMs: 4_000, maxOutputBytes: 2048, signal,
  });
  const parsed = /^([1-9]\d{0,6}),(\d{1,16})$/u.exec(result.stdout.trim());
  if (result.exitCode !== 0 || !parsed) return UNKNOWN;
  return parsed[1] + ' 个，最大工作集 ' + (Number(parsed[2]) > 0 ? Math.round(Number(parsed[2]) / 1024 ** 2) + ' MiB' : UNKNOWN);
}

async function gpuUsage(signal: AbortSignal): Promise<Reading> {
  if (process.platform !== 'win32') return { text: UNKNOWN };
  const result = await runRuntimeProcess({
    executable: path.join(system32, 'nvidia-smi.exe'),
    args: ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'],
    cwd: system32, timeoutMs: 4_000, maxOutputBytes: 4096, signal,
  });
  if (result.exitCode !== 0) return { text: UNKNOWN };
  const readings = result.stdout.trim().split(/\r?\n/u).map(line => {
    const match = /^(\d{1,9}),\s*(\d{1,9})$/u.exec(line.trim());
    return match ? usage(Number(match[1]), Number(match[2]), 95) : { text: UNKNOWN, abnormal: undefined };
  });
  return { text: readings.map(item => item.text).join(' / '),
    abnormal: readings.some(item => item.abnormal) ? true : readings.every(item => item.abnormal === false) ? false : undefined };
}

function recent(value: string | undefined, now: number, maxAge: number): boolean {
  const age = now - Date.parse(value || '');
  return age >= 0 && age <= maxAge;
}

export function inspectionHealth({ audit, local }: HealthSources, now = Date.now()): Pick<InspectionReadings, 'bridge' | 'feishu' | 'model'> {
  const own = audit.pid === process.pid;
  const ws = own ? audit.feishuWs : undefined;
  const heartbeat = own && Number.isFinite(Date.parse(audit.lastHeartbeatAt || '')) && Date.parse(audit.lastHeartbeatAt!) <= now
    ? recent(audit.lastHeartbeatAt, now, 60_000) : undefined;
  return {
    bridge: heartbeat === undefined ? { text: UNKNOWN } : { text: heartbeat ? '正常' : '超时', abnormal: !heartbeat },
    feishu: ws?.state === 'connected' && recent(ws.updatedAt, now, 5 * 60_000)
      ? { text: '近期连接记录正常', abnormal: false }
      : ws?.state && ['error', 'closed', 'disconnected'].includes(ws.state)
        ? { text: '上次记录异常', abnormal: true } : { text: UNKNOWN },
    model: !local.enabled ? { text: '未启用' }
      : recent(local.lastCheckAt, now, 10 * 60_000) && typeof local.serverReachable === 'boolean'
        ? { text: local.serverReachable ? '近期可达' : '近期不可达', abnormal: !local.serverReachable }
        : { text: UNKNOWN },
  };
}

export async function collectComputerInspection(health: HealthSources, signal: AbortSignal): Promise<InspectionReadings> {
  signal.throwIfAborted();
  const [cpu, disk, gpu, processes] = await Promise.all([
    cpuUsage(signal).catch(() => ({ text: UNKNOWN })),
    fs.promises.statfs(process.platform === 'win32' ? system32 : '/')
      .then(s => usage(s.blocks - s.bavail, s.blocks, 95)).catch(() => ({ text: UNKNOWN })),
    gpuUsage(signal).catch(() => ({ text: UNKNOWN })),
    processSummary(signal).catch(() => UNKNOWN),
  ]);
  signal.throwIfAborted();
  let memory: Reading = { text: UNKNOWN };
  try { const total = os.totalmem(); memory = usage(total - os.freemem(), total, 90); } catch { /* unknown */ }
  return { cpu, memory, disk, gpu, processes, ...inspectionHealth(health) };
}

function report(readings: InspectionReadings): string {
  const metric = (key: Metric) => labels[key] + ' ' + readings[key].text + (readings[key].abnormal ? '（异常）' : '');
  return ['电脑只读巡检', [metric('cpu'), metric('memory'), metric('disk'), metric('gpu')].join(' · '),
    '进程 ' + readings.processes, [metric('bridge'), metric('feishu'), metric('model')].join(' · ')].join('\n');
}

function nextInspection(readings: InspectionReadings, taskVersion: number, previous?: InspectionCheckpoint): InspectionCheckpoint {
  const same = previous?.taskVersion === taskVersion ? previous : undefined;
  const keys = Object.keys(labels) as Metric[];
  const abnormal = keys.filter(key => readings[key].abnormal === true);
  const notified = keys.filter(key => readings[key].abnormal !== false && Array.isArray(same?.notified) && same.notified.includes(key));
  const alert = abnormal.filter(key => Array.isArray(same?.abnormal) && same.abnormal.includes(key) && !notified.includes(key));
  return { taskVersion, abnormal, notified, alert };
}

type InspectionDependencies = {
  permissionsPath: string;
  store: Pick<ScheduledTaskStore, 'getState'>;
  boundPrivateSession: (chatId: string, sessionId: string) => boolean;
  runtimeSignal: AbortSignal;
  collect: (signal: AbortSignal) => Promise<InspectionReadings>;
};

export function createComputerInspection(deps: InspectionDependencies) {
  const owner = (userId: string, chatId: string, messageId?: string) => !!currentOwnerSnapshot(deps.permissionsPath,
    { channel: 'feishu', userId, chatId, messageId: messageId || '' });
  const validate = (task: ScheduledTaskCreate) => {
    const { action, executionContext, delivery, owner: creator } = task;
    if (action.kind !== 'controlled_tool' || action.toolName !== TOOL || action.timeoutMs !== undefined
      || !(action.input === null || (typeof action.input === 'object' && !Array.isArray(action.input)
        && Object.getPrototypeOf(action.input) === Object.prototype && Object.keys(action.input).length === 0))) {
      return '电脑巡检不接受参数或自定义命令。';
    }
    if (creator.channelType !== 'feishu' || delivery.channelType !== 'feishu' || delivery.chatType !== 'p2p'
      || !['none', 'summary', 'result'].includes(delivery.mode) || delivery.notifyTargets?.length || delivery.accountId || delivery.threadId
      || executionContext.workspaceMode !== 'none' || executionContext.workspaceId || !executionContext.sourceSessionId
      || !owner(creator.userId, delivery.chatId, creator.sourceMessageId)
      || !deps.boundPrivateSession(delivery.chatId, executionContext.sourceSessionId)) return DENIED;
    return undefined;
  };
  const tool: ScheduledToolDefinition = {
    name: TOOL, idempotent: true, requiredRole: 'owner', validate,
    async execute(input, { task, run, signal }) {
      if (task.action.kind !== 'controlled_tool' || input !== task.action.input || validate(task)) {
        return { ok: false, errorKind: 'permission', error: DENIED, executionStarted: false };
      }
      const sample = await deps.collect(signal);
      const previous = (await deps.store.getState(task.id))?.inspection;
      signal.throwIfAborted();
      if (validate(task)) return { ok: false, errorKind: 'permission', error: DENIED, executionStarted: true };
      const inspection = nextInspection(sample, task.version, previous);
      const alertOnly = task.delivery.mode === 'summary' && run.trigger !== 'manual';
      const suppress = alertOnly && inspection.alert.length === 0;
      const prefix = !alertOnly ? '' : suppress ? '无新增连续异常，未通知。\n'
        : '连续两次异常：' + inspection.alert.map(key => labels[key as Metric]).join('、') + '\n';
      const summary = prefix + report(sample);
      return { ok: true, summary, inspection,
        ...(suppress ? { suppressDelivery: true } : task.delivery.mode !== 'none' ? { deliveryPayload: { text: summary, parseMode: 'plain' } } : {}) };
    },
  };
  const inspectComputer: NonNullable<ScheduledTaskActionHost['inspectComputer']> = async ({ actor, chatId, signal }) => {
    const allowed = () => actor.channelType === 'feishu' && actor.role === 'owner' && owner(actor.userId, chatId, actor.messageId);
    if (!allowed()) return { text: DENIED, status: 'denied' };
    const combined = AbortSignal.any([deps.runtimeSignal, signal]);
    combined.throwIfAborted();
    const sample = await deps.collect(combined);
    combined.throwIfAborted();
    return allowed() ? { text: report(sample), status: 'executed' } : { text: DENIED, status: 'denied' };
  };
  return { tools: new Map([[TOOL, tool]]), inspectComputer };
}
