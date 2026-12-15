import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { WORKFLOW_CONTROL_PROTOCOL, handleWorkflowControlRequest, startWorkflowControlService, workflowControlDirectories, type WorkflowControlRequest } from '../workflow-control.js';
import { appendWorkflowEvent, claimNextWorkflowRetry, failWorkflowRetry, failWorkflowRun, readWorkflowStatus, recordWorkflowRecoveryInfo, recordWorkflowDeliveryState, startWorkflowRun } from '../workflow-status.js';

let home = '';
const previousHome = process.env.CTI_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-workflow-control-'));
  process.env.CTI_HOME = home;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.CTI_HOME;
  else process.env.CTI_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});
function request(runId: string): WorkflowControlRequest & { action: 'retry_execution' } {
  return { protocol: WORKFLOW_CONTROL_PROTOCOL, requestId: 'request-1', action: 'retry_execution', runId, requestedAt: new Date().toISOString() };
}
function failedRun() {
  const run = startWorkflowRun({ sessionId: 'test', prompt: 'test' });
  recordWorkflowRecoveryInfo(run.id, { prompt: 'test' });
  failWorkflowRun(run.id, 'temporary error before dispatch');
  return run;
}
test('only Runtime consumes a request and acknowledges its durable retry state', () => {
  const run = failedRun();
  const service = startWorkflowControlService({ pollMs: 60_000 });
  try {
    const dirs = workflowControlDirectories();
    const input = request(run.id);
    fs.writeFileSync(path.join(dirs.requests, `${input.requestId}.json`), JSON.stringify(input));
    assert.equal(readWorkflowStatus().runs[0].status, 'failed');
    service.pollNow();
    const result = JSON.parse(fs.readFileSync(path.join(dirs.responses, `${input.requestId}.json`), 'utf8'));
    assert.equal(result.ok, true);
    assert.equal(result.run.status, 'retry_pending');
    assert.equal(handleWorkflowControlRequest(input).ok, true);
    assert.equal(readWorkflowStatus().runs[0].retry?.attempts, 0);
    assert.equal(readWorkflowStatus().runs[0].events.filter((event) => event.type === 'workflow.retry.requested').length, 1);
  } finally { service.stop(); }
});

test('Runtime selects delivery retry for completed unsafe execution and preserves execution attempt counts', () => {
  const run = failedRun();
  assert.equal(handleWorkflowControlRequest(request(run.id)).ok, true);
  assert.ok(claimNextWorkflowRetry('execution-worker'));
  appendWorkflowEvent(run.id, 'failed', 'execution.evidence', 'mutating tool already completed', { replaySafety: 'unsafe_side_effects' });
  failWorkflowRetry(run.id, 'execution completed, delivery not started');
  const executionBudget = readWorkflowStatus().runs[0].retry?.maxAttempts;
  recordWorkflowDeliveryState(run.id, { status: 'unknown', resultHash: 'a'.repeat(64), attempts: 2, sentParts: 1, totalParts: 2 });
  const accepted = handleWorkflowControlRequest({ ...request(run.id), action: 'retry_delivery', resultHash: 'a'.repeat(64), deliveryStatus: 'unknown' });
  assert.equal(accepted.ok, true); assert.equal(accepted.run?.retry?.mode, 'delivery');
  assert.equal(accepted.run?.retry?.maxAttempts, executionBudget);
  assert.match(accepted.detail, /不会重新执行 Agent/u);
  const claimed = claimNextWorkflowRetry('worker');
  assert.equal(claimed?.retry?.attempts, 1);
  assert.equal(claimed?.execution?.replaySafety, 'unsafe_side_effects');
  failWorkflowRetry(run.id, 'send failed');
  assert.equal(readWorkflowStatus().runs[0].status, 'failed');
  assert.equal(readWorkflowStatus().runs[0].delivery?.attempts, 2);
});

test('stale panel actions leave the ledger untouched and cannot change what is retried', () => {
  const run = failedRun();
  const ledger = path.join(home, 'runtime', 'workflow-runs.json');
  const before = fs.readFileSync(ledger, 'utf8');
  const partial = { ...request(run.id), action: 'deliver_partial' as const, resultHash: 'a'.repeat(64), deliveryStatus: 'pending' as const };
  assert.equal(handleWorkflowControlRequest(partial).ok, false);
  assert.equal(fs.readFileSync(ledger, 'utf8'), before);
  recordWorkflowDeliveryState(run.id, { kind: 'partial_artifacts', status: 'unknown', resultHash: 'b'.repeat(64), attempts: 1, sentParts: 1, totalParts: 2 });
  const after = fs.readFileSync(ledger, 'utf8');
  assert.equal(handleWorkflowControlRequest(request(run.id)).ok, false);
  assert.equal(handleWorkflowControlRequest(partial).ok, false);
  assert.equal(handleWorkflowControlRequest({ ...partial, resultHash: 'b'.repeat(64) }).ok, false);
  assert.equal(handleWorkflowControlRequest({ ...partial, action: 'retry_delivery', resultHash: 'b'.repeat(64), deliveryStatus: 'unknown' }).ok, false);
  assert.equal(handleWorkflowControlRequest({ ...request(run.id), protocol: 'cti-workflow-control/v1', action: 'retry' } as unknown as WorkflowControlRequest).ok, false);
  assert.equal(fs.readFileSync(ledger, 'utf8'), after);
});

for (const changed of ['missing', 'hash', 'status'] as const) {
  test(`worker refuses a previously queued delivery when its binding is ${changed}`, () => {
    const run = failedRun();
    const resultHash = 'a'.repeat(64);
    recordWorkflowDeliveryState(run.id, { kind: 'partial_artifacts', status: 'pending', resultHash, attempts: 0, sentParts: 0, totalParts: 2 });
    const input = { ...request(run.id), action: 'deliver_partial' as const, resultHash, deliveryStatus: 'pending' as const };
    assert.equal(handleWorkflowControlRequest(input).ok, true);
    const ledger = path.join(home, 'runtime', 'workflow-runs.json');
    const snapshot = readWorkflowStatus();
    if (changed === 'missing') delete snapshot.runs[0].delivery;
    if (changed === 'hash') snapshot.runs[0].delivery!.resultHash = 'b'.repeat(64);
    if (changed === 'status') snapshot.runs[0].delivery!.status = 'unknown';
    fs.writeFileSync(ledger, JSON.stringify(snapshot));
    assert.equal(handleWorkflowControlRequest(input).ok, false);
    assert.equal(claimNextWorkflowRetry('worker'), null);
    assert.equal(readWorkflowStatus().runs[0].retry?.status, 'unavailable');
    assert.equal(readWorkflowStatus().runs[0].retry?.attempts, 0);
    if (changed === 'missing') assert.equal(handleWorkflowControlRequest(request(run.id)).ok, false);
  });
}
test('expired, unsafe, unknown and stopped requests do not mutate the ledger', () => {
  const run = failedRun();
  const original = fs.readFileSync(path.join(home, 'runtime', 'workflow-runs.json'), 'utf8');
  assert.equal(handleWorkflowControlRequest(request(run.id), Date.now() + 20_000).disposition, 'expired');
  assert.equal(handleWorkflowControlRequest(request('missing')).ok, false);
  assert.equal(fs.readFileSync(path.join(home, 'runtime', 'workflow-runs.json'), 'utf8'), original);
  appendWorkflowEvent(run.id, 'failed', 'execution.evidence', 'unsafe', { replaySafety: 'unsafe_side_effects' });
  assert.equal(handleWorkflowControlRequest(request(run.id)).ok, false);
  const service = startWorkflowControlService({ pollMs: 60_000 });
  service.stop();
  const dirs = workflowControlDirectories();
  fs.writeFileSync(path.join(dirs.requests, 'request-1.json'), JSON.stringify(request(run.id)));
  service.pollNow();
  assert.equal(fs.existsSync(path.join(dirs.responses, 'request-1.json')), false);
});

test('rejects unknown request fields and unsafe legacy pending requests before acknowledging acceptance', () => {
  const run = failedRun();
  assert.equal(handleWorkflowControlRequest({ ...request(run.id), owner: true } as WorkflowControlRequest).ok, false);
  assert.equal(handleWorkflowControlRequest(request(run.id)).ok, true);
  appendWorkflowEvent(run.id, 'failed', 'execution.evidence', 'unsafe', { replaySafety: 'unsafe_side_effects' });
  assert.equal(handleWorkflowControlRequest(request(run.id)).ok, false);
});

test('a durable command receipt prevents late duplicates from allocating another attempt', () => {
  const run = failedRun();
  const service = startWorkflowControlService({ pollMs: 60_000 });
  try {
    const dirs = workflowControlDirectories();
    const file = path.join(dirs.requests, 'request-1.json');
    fs.writeFileSync(file, JSON.stringify(request(run.id)));
    service.pollNow();
    claimNextWorkflowRetry('worker');
    failWorkflowRetry(run.id, 'failed again');
    const before = JSON.stringify(readWorkflowStatus());
    fs.writeFileSync(file, JSON.stringify(request(run.id)));
    service.pollNow();
    assert.equal(JSON.stringify(readWorkflowStatus()), before);
    assert.equal(fs.existsSync(file), false);
  } finally { service.stop(); }
});

test('real CLI round trip binds a partial result and cleans up its command files', async () => {
  const run = failedRun();
  const resultHash = 'a'.repeat(64);
  recordWorkflowDeliveryState(run.id, { kind: 'partial_artifacts', status: 'pending', resultHash, attempts: 0, sentParts: 0, totalParts: 2 });
  const service = startWorkflowControlService({ pollMs: 50 });
  try {
    const cli = fileURLToPath(new URL('../workflow-control-cli.ts', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', cli, 'deliver_partial', run.id, resultHash, 'pending', '--json'], {
      env: { ...process.env, CTI_HOME: home }, timeout: 15_000, windowsHide: true,
    });
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.run.id, run.id);
    assert.equal(readWorkflowStatus().runs[0].status, 'retry_pending');
    assert.deepEqual(claimNextWorkflowRetry('delivery-worker')?.retry?.deliveryExpectation, { action: 'deliver_partial', resultHash, deliveryStatus: 'pending' });
    const dirs = workflowControlDirectories();
    assert.deepEqual(fs.readdirSync(dirs.requests), []);
    assert.deepEqual(fs.readdirSync(dirs.responses), []);
  } finally { service.stop(); }
});
