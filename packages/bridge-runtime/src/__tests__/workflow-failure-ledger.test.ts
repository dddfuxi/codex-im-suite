import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  getWorkflowFailureLedgerPath, readWorkflowFailureLedger,
  recordWorkflowFailureLedgerEntry, recordWorkflowFailureLedgerEntryBestEffort,
} from '../workflow-failure-ledger.js';

test('failure ledger retains ordered sequence across a disk reload', () => {
  const target = getWorkflowFailureLedgerPath();
  try {
    const input = { kind: 'workflow_failed', stage: 'executing', workflowStatus: 'failed', failureCodes: ['transport'] } as const;
    assert.equal(recordWorkflowFailureLedgerEntry(input).sequence, 1);
    assert.equal(recordWorkflowFailureLedgerEntry(input).sequence, 2);
    const ledger = readWorkflowFailureLedger();
    assert.deepEqual(ledger.entries.map((entry) => entry.sequence), [1, 2]);
    assert.equal(ledger.nextSequence, 3);
  } finally { if (fs.existsSync(target)) fs.unlinkSync(target); }
});

test('failure ledger refuses mutations after corruption even when backup fails', (t) => {
  const target = getWorkflowFailureLedgerPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const before = '{"partial":';
  fs.writeFileSync(target, before, 'utf8');
  const copy = t.mock.method(fs, 'copyFileSync', () => {
    throw Object.assign(new Error('backup denied'), { code: 'EACCES' });
  });
  const input = {
    kind: 'workflow_failed', stage: 'executing', workflowStatus: 'failed', failureCodes: ['transport'],
  } as const;
  try {
    assert.throws(() => readWorkflowFailureLedger(), /workflow_failure_ledger_corrupt/);
    assert.throws(() => recordWorkflowFailureLedgerEntry(input), /workflow_failure_ledger_corrupt/);
    assert.doesNotThrow(() => recordWorkflowFailureLedgerEntryBestEffort(input));
    assert.equal(fs.readFileSync(target, 'utf8'), before);
  } finally {
    copy.mock.restore();
    fs.unlinkSync(target);
  }
});
