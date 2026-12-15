import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createBundleEdits, verifyBundleEdits } from '../prepare-live-scheduled-task-control.mjs';

const planPath = process.env.CTI_SCHEDULED_TASK_SMOKE_PLAN;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hostMarker = '// src/scheduled-task-host.ts\nimport fs44 from "node:fs";';
const scheduleMarker = '// src/scheduled-tasks/schedule.ts\n';

function sectionThrough(source, marker, lastFunction) {
  const start = source.indexOf(marker);
  const end = createBundleEdits(source).functionRange(lastFunction).end;
  assert.ok(start >= 0 && source.lastIndexOf(marker) === start && start < end, `${marker}: exact section start`);
  return source.slice(start, end);
}

async function loadFixtureModules(planFile, tempRoot) {
  assert.ok(path.isAbsolute(planFile), 'the opt-in candidate plan must be an absolute path');
  const parent = path.dirname(planFile);
  const { planHash, ...plan } = JSON.parse(await fs.readFile(planFile, 'utf8'));
  assert.equal(plan.schema, 'codex-im-suite/scheduled-task-control-candidate/v1');
  assert.equal(digest(JSON.stringify(plan)), planHash);
  const files = new Map(plan.files.map(file => [file.name, file]));
  assert.deepEqual([...files.keys()].sort(), ['daemon.mjs', 'scheduled-task-cli.mjs']);
  const readPair = async name => {
    const file = files.get(name);
    assert.equal(file.relative, `dist/${name}`);
    const candidatePath = path.join(parent, 'candidate', file.relative);
    const [before, candidate] = await Promise.all([fs.readFile(path.join(parent, 'before', file.relative)), fs.readFile(candidatePath)]);
    assert.equal(digest(before), file.beforeHash);
    assert.equal(digest(candidate), file.afterHash);
    verifyBundleEdits(before, candidate, file.hunks);
    return { candidate, candidatePath, hunks: file.hunks };
  };
  const [daemon, cli] = await Promise.all([readPair('daemon.mjs'), readPair('scheduled-task-cli.mjs')]);
  const ipcHunk = daemon.hunks.find(item => item.name === 'daemon control module');
  assert.ok(ipcHunk);
  const inserted = daemon.candidate.subarray(ipcHunk.afterStart, ipcHunk.afterStart + ipcHunk.afterLength).toString('utf8');
  assert.ok(inserted.endsWith(hostMarker));
  const ipc = inserted.slice(0, -hostMarker.length);
  // The live daemon entrypoint is never imported. Keep the exact candidate code of
  // its control, executor, scheduler and ledger only; inject no channel/provider.
  const source = daemon.candidate.toString('utf8');
  const fixtureModule = path.join(tempRoot, 'daemon-scheduled-control-only.mjs');
  await fs.writeFile(fixtureModule, [
    'import { createRequire } from "node:module";',
    'import crypto44 from "node:crypto";',
    'const require = createRequire(import.meta.url);',
    ipc,
    sectionThrough(source, hostMarker, 'createBridgeScheduledTaskActionHost'),
    sectionThrough(source, scheduleMarker, 'createFileScheduledTaskStore'),
    'export const { startScheduledTaskControlService } = __ctiScheduledTaskControlRelease;',
    'export { createFileScheduledTaskStore, createScheduledTaskService, createScheduledTaskRunExecutor, createScheduledTaskScheduler };',
  ].join('\n'), { flag: 'wx' });
  return Promise.all([import(pathToFileURL(fixtureModule).href), import(pathToFileURL(cli.candidatePath).href)]);
}

function expectedJson(result) {
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function expectedError(result, pattern) {
  assert.equal(result.exitCode, 1, result.stdout);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, pattern);
}

test('prepared live bundle controls a matching run using only temporary state and fake execution', {
  skip: !planPath && 'set CTI_SCHEDULED_TASK_SMOKE_PLAN to the reviewed candidate plan', timeout: 20_000,
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-live-scheduled-smoke-'));
  const home = path.join(root, 'bridge-home');
  const otherHome = path.join(root, 'other-home');
  const previousHome = process.env.CTI_HOME;
  let bus, service, scheduler;
  const unexpected = [];
  try {
    await Promise.all([fs.mkdir(home), fs.mkdir(otherHome)]);
    process.env.CTI_HOME = home;
    const [daemon, { executeScheduledTaskCli }] = await loadFixtureModules(planPath, root);
    const cli = (...argv) => executeScheduledTaskCli(argv, { ctiHome: home });
    const status = async () => expectedJson(await cli('status', '--json'));
    assert.equal((await status()).root, path.join(home, 'data', 'scheduled-tasks'));
    assert.equal((await status()).capabilities.runNow, false);
    const store = daemon.createFileScheduledTaskStore(path.join(home, 'data', 'scheduled-tasks'));
    const task = await store.createTask({
      name: 'offline smoke fixture',
      schedule: { kind: 'every', everyMs: 60 * 60_000, anchorAt: new Date().toISOString() },
      action: { kind: 'agent_turn', prompt: 'offline fixture', sessionMode: 'isolated' },
      executionContext: { sourceSessionId: 'offline_fixture', workspaceMode: 'none' },
      delivery: { channelType: 'fixture', chatId: 'offline_fixture', mode: 'result' },
      misfirePolicy: { mode: 'skip', maxLatenessMs: 1000 },
      retryPolicy: { maxAttempts: 0, backoffMs: [], retryOn: [] },
      owner: { channelType: 'fixture', userId: 'offline_fixture' },
    });
    let runsStarted = 0, deliveries = 0;
    const execute = daemon.createScheduledTaskRunExecutor({
      resolveWorkspacePlan: async () => assert.fail('no workspace or provider access'),
      runAgentTurn: async ({ signal }) => {
        runsStarted += 1;
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { ok: true, deliveryPayload: { text: 'never deliver' } };
      },
      deliver: async () => { deliveries += 1; return { ok: false, error: 'forbidden fixture delivery' }; },
      tools: new Map(),
    });
    service = daemon.createScheduledTaskService({ store, execute, onBackgroundError: error => unexpected.push(error) });
    scheduler = daemon.createScheduledTaskScheduler({ service, pollMs: 15_000, backgroundFirstTick: true, onError: error => unexpected.push(error) });
    await scheduler.start();
    const naturalNextRun = (await service.ensureTaskState(task.id)).nextRunAt;
    bus = daemon.startScheduledTaskControlService({ ctiHome: home, service, onError: error => unexpected.push(error) });
    assert.equal((await status()).capabilities.runNow, true);
    assert.equal((await status()).capabilities.cancelRun, true);
    assert.equal((await status()).capabilities.retryDelivery, false);
    assert.equal(expectedJson(await executeScheduledTaskCli(['status', '--json'], { ctiHome: otherHome })).capabilities.runNow, false);
    expectedError(await cli('run-now', task.id, '--expected-version', String(task.version + 1), '--json'), /配置已变化/u);

    const admitted = expectedJson(await cli('run-now', task.id, '--expected-version', String(task.version), '--json'));
    assert.deepEqual(admitted, { ok: true, command: 'run-now', taskId: task.id, runId: admitted.runId });
    const { runId } = admitted;
    assert.ok(runId.startsWith(`${task.id}:manual:`));
    assert.equal((await status()).counts.running, 1);
    expectedError(await cli('run-now', task.id, '--expected-version', String(task.version), '--json'), /已有运行/u);
    expectedError(await cli('cancel-run', task.id, '--run-id', `${task.id}:stale`, '--json'), /未接受取消/u);
    assert.deepEqual(expectedJson(await cli('cancel-run', task.id, '--run-id', runId, '--json')),
      { ok: true, command: 'cancel-run', taskId: task.id, runId });

    for (let retry = 0; retry < 50 && (await status()).counts.running; retry++) await delay(10);
    const { runs } = expectedJson(await cli('history', task.id, '--json'));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].runId, runId);
    assert.equal(runs[0].executionStatus, 'cancelled');
    assert.equal(runs[0].deliveryStatus, 'not_requested');
    assert.equal((await store.getState(task.id)).nextRunAt, naturalNextRun);
    assert.equal(runsStarted, 1);
    assert.equal(deliveries, 0);
    assert.deepEqual(unexpected, []);
    bus.stop();
    assert.equal((await status()).capabilities.runNow, false);
  } finally {
    bus?.stop();
    scheduler?.stop();
    service?.stopActiveRuns('offline smoke cleanup');
    if (previousHome === undefined) delete process.env.CTI_HOME;
    else process.env.CTI_HOME = previousHome;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
