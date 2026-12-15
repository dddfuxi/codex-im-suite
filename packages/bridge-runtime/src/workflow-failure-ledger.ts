import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type {
  WorkflowFailureLedgerContract,
  WorkflowFailureLedgerEntryContract,
  WorkflowFailureLedgerKind,
  WorkflowReplaySafety,
  WorkflowRetryDisposition,
  WorkflowRunStatus,
  WorkflowStage,
} from '@codex-im-suite/contracts';

import { CTI_HOME } from './config.js';
import { writeUtf8TextAtomic } from './atomic-text-file.js';

const MAX_LEDGER_ENTRIES = 5_000;

function nowIso(): string {
  return new Date().toISOString();
}

export function getWorkflowFailureLedgerPath(): string {
  const ctiHome = process.env.CTI_HOME?.trim() || CTI_HOME;
  return path.join(ctiHome, 'runtime', 'workflow-failure-ledger.json');
}

function emptyLedger(): WorkflowFailureLedgerContract {
  return {
    protocol: 'workflow-failure-ledger/v1',
    updatedAt: nowIso(),
    nextSequence: 1,
    retainedFromSequence: 1,
    entries: [],
  };
}

export function readWorkflowFailureLedger(): WorkflowFailureLedgerContract {
  const ledgerPath = getWorkflowFailureLedgerPath();
  let content: string;
  try {
    content = fs.readFileSync(ledgerPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyLedger();
    throw new Error('workflow_failure_ledger_unavailable');
  }
  try {
    const parsed = JSON.parse(content) as Partial<WorkflowFailureLedgerContract>;
    if (parsed.protocol !== 'workflow-failure-ledger/v1' || !Array.isArray(parsed.entries)) {
      throw new Error('workflow failure ledger protocol mismatch');
    }
    if (!Number.isSafeInteger(parsed.nextSequence) || parsed.nextSequence! < 1
      || !Number.isSafeInteger(parsed.retainedFromSequence) || parsed.retainedFromSequence! < 1
      || parsed.entries.some((entry, index, entries) => !entry
        || !Number.isSafeInteger(entry.sequence) || entry.sequence < 1
        || (index > 0 && entry.sequence <= entries[index - 1].sequence)
        || typeof entry.fingerprint !== 'string'
        || !Array.isArray(entry.failureCodes)
        || entry.failureCodes.some((code) => typeof code !== 'string'))
      || (parsed.entries.at(-1)?.sequence || 0) >= parsed.nextSequence!) {
      throw new Error('workflow failure ledger invalid sequence');
    }
    const entries = parsed.entries.slice(-MAX_LEDGER_ENTRIES);
    const highestSequence = entries.reduce((maximum, entry) => Math.max(maximum, Number(entry.sequence) || 0), 0);
    return {
      protocol: 'workflow-failure-ledger/v1',
      updatedAt: parsed.updatedAt || nowIso(),
      nextSequence: Math.max(highestSequence + 1, Number(parsed.nextSequence) || 1),
      retainedFromSequence: entries[0]?.sequence || Math.max(1, Number(parsed.retainedFromSequence) || 1),
      entries,
    };
  } catch {
    // 损坏不是空库。保留原文件并尽量备份；后续 mutation 必须失败关闭。
    const digest = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    try {
      fs.copyFileSync(ledgerPath, `${ledgerPath}.corrupt-${digest}.bak`, fs.constants.COPYFILE_EXCL);
    } catch {
      // 备份失败也不能覆盖原始证据；观察调用在最外层 best-effort 收口。
    }
    throw new Error('workflow_failure_ledger_corrupt');
  }
}

function stableFingerprint(input: {
  kind: WorkflowFailureLedgerKind;
  stage: WorkflowStage;
  workflowStatus: WorkflowRunStatus;
  failureCodes: string[];
  replaySafety?: WorkflowReplaySafety;
  retryDisposition?: WorkflowRetryDisposition;
}): string {
  const normalized = JSON.stringify({
    kind: input.kind,
    stage: input.stage,
    workflowStatus: input.workflowStatus,
    failureCodes: [...input.failureCodes].sort(),
    replaySafety: input.replaySafety || null,
    retryDisposition: input.retryDisposition || null,
  });
  return `sha256:${crypto.createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

export function recordWorkflowFailureLedgerEntry(input: {
  kind: WorkflowFailureLedgerKind;
  stage: WorkflowStage;
  workflowStatus: WorkflowRunStatus;
  failureCodes: readonly string[];
  replaySafety?: WorkflowReplaySafety;
  retryDisposition?: WorkflowRetryDisposition;
  occurredAt?: string;
}): WorkflowFailureLedgerEntryContract {
  const current = readWorkflowFailureLedger();
  const failureCodes = Array.from(new Set(input.failureCodes.map((item) => item.trim()).filter(Boolean))).sort().slice(0, 12);
  const entry: WorkflowFailureLedgerEntryContract = {
    sequence: current.nextSequence,
    fingerprint: stableFingerprint({ ...input, failureCodes }),
    occurredAt: input.occurredAt || nowIso(),
    kind: input.kind,
    state: 'observed',
    stage: input.stage,
    workflowStatus: input.workflowStatus,
    failureCodes,
    replaySafety: input.replaySafety,
    retryDisposition: input.retryDisposition,
  };
  const entries = [...current.entries, entry].slice(-MAX_LEDGER_ENTRIES);
  const next: WorkflowFailureLedgerContract = {
    protocol: 'workflow-failure-ledger/v1',
    updatedAt: nowIso(),
    nextSequence: entry.sequence + 1,
    retainedFromSequence: entries[0]?.sequence || entry.sequence,
    entries,
  };
  writeUtf8TextAtomic(getWorkflowFailureLedgerPath(), JSON.stringify(next, null, 2));
  return entry;
}

export function recordWorkflowFailureLedgerEntryBestEffort(
  input: Parameters<typeof recordWorkflowFailureLedgerEntry>[0],
): void {
  try {
    recordWorkflowFailureLedgerEntry(input);
  } catch {
    // 失败账本是观察链，状态库锁或写入异常不能覆盖 Primary 的真实终态。
  }
}
