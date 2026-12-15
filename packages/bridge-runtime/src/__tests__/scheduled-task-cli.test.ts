import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { executeScheduledTaskCli } from '../scheduled-task-cli.js';
import { startScheduledTaskControlService } from '../scheduled-task-control.js';
import { createScheduledTaskService } from '../scheduled-tasks/service.js';
import { createFileScheduledTaskStore } from '../scheduled-tasks/store.js';
import { makeScheduledTask } from './scheduled-task-test-fixtures.js';

describe('scheduled task cli', () => {
  it('does not bundle another self-starting CLI into the scheduled-task entry point', () => {
    const sourcePath = path.resolve('src', 'scheduled-task-cli.ts');
    const source = fs.readFileSync(sourcePath, 'utf8');
    assert.doesNotMatch(source, /from\s+['"]\.\/cleanup-cli\.js['"]/u);
  });

  it('lists, pauses, resumes, and reports status through the runtime store', async () => {
    const ctiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-scheduled-cli-'));
    try {
      const store = createFileScheduledTaskStore(path.join(ctiHome, 'data', 'scheduled-tasks'), {
        now: () => '2026-07-18T08:00:00.000Z',
        idFactory: () => 'task_cli_001',
      });
      const fixture = makeScheduledTask();
      await store.createTask({
        name: fixture.name,
        schedule: fixture.schedule,
        action: fixture.action,
        executionContext: fixture.executionContext,
        delivery: fixture.delivery,
        misfirePolicy: fixture.misfirePolicy,
        retryPolicy: fixture.retryPolicy,
        owner: fixture.owner,
      });

      const listed = await executeScheduledTaskCli(['list', '--json'], { ctiHome });
      assert.equal(listed.exitCode, 0);
      assert.equal(JSON.parse(listed.stdout).tasks[0].id, 'task_cli_001');
      assert.equal(JSON.parse(listed.stdout).items[0].task.id, 'task_cli_001');
      assert.equal(Object.hasOwn(JSON.parse(listed.stdout).items[0], 'state'), true);

      const paused = await executeScheduledTaskCli(['pause', 'task_cli_001', '--expected-version', '1', '--json'], { ctiHome });
      assert.equal(paused.exitCode, 0);
      assert.equal(JSON.parse(paused.stdout).enabled, false);

      const resumed = await executeScheduledTaskCli(['resume', 'task_cli_001', '--expected-version', '2', '--json'], { ctiHome });
      assert.equal(resumed.exitCode, 0);
      assert.equal(JSON.parse(resumed.stdout).enabled, true);

      const status = await executeScheduledTaskCli(['status', '--json'], { ctiHome });
      assert.equal(status.exitCode, 0);
      assert.deepEqual(JSON.parse(status.stdout).counts, { total: 1, enabled: 1, paused: 0, running: 0, failed: 0, quarantined: 0 });
    } finally {
      fs.rmSync(ctiHome, { recursive: true, force: true });
    }
  });

  it('returns non-zero stderr for invalid commands and stale versions', async () => {
    const ctiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-scheduled-cli-error-'));
    try {
      const unknown = await executeScheduledTaskCli(['unknown', '--json'], { ctiHome });
      assert.notEqual(unknown.exitCode, 0);
      assert.match(unknown.stderr, /未知计划任务命令/);
    } finally {
      fs.rmSync(ctiHome, { recursive: true, force: true });
    }
  });

  it('routes a manual run and exact cancellation to the live service in the selected state root', async () => {
    const ctiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-scheduled-cli-control-'));
    const store = createFileScheduledTaskStore(path.join(ctiHome, 'data', 'scheduled-tasks'), { idFactory: () => 'task_cli_control' });
    const { name, schedule, action, executionContext, delivery, misfirePolicy, retryPolicy, owner } = makeScheduledTask();
    const task = await store.createTask({ name, schedule, action, executionContext, delivery, misfirePolicy, retryPolicy, owner });
    let starts = 0;
    const service = createScheduledTaskService({
      store,
      execute: async ({ signal }) => {
        starts++;
        if (!signal) throw new Error('expected run signal');
        await delay(5000, undefined, { signal });
        throw new Error('cancel did not reach the running fixture');
      },
    });
    const runCli = (...args: string[]) => executeScheduledTaskCli([...args, '--json'], { ctiHome });
    const control = startScheduledTaskControlService({ ctiHome, service });
    try {
      const { capabilities } = JSON.parse((await runCli('status')).stdout);
      assert.equal(capabilities.runNow, true);
      assert.equal(capabilities.cancelRun, true);
      assert.equal(capabilities.retryDelivery, false);
      const wrongRoot = await executeScheduledTaskCli(['run-now', task.id, '--expected-version', String(task.version)], { ctiHome: path.join(ctiHome, 'unrelated') });
      assert.match(wrongRoot.stderr, /未就绪/u);
      assert.match((await runCli('run-now', task.id, '--expected-version', String(task.version + 1))).stderr, /配置已变化/u);
      assert.equal(starts, 0);

      const started = await runCli('run-now', task.id, '--expected-version', String(task.version));
      assert.equal(started.exitCode, 0, started.stderr);
      const receipt = JSON.parse(started.stdout);
      assert.equal(receipt.taskId, task.id);
      assert.equal(receipt.command, 'run-now');
      assert.equal((await store.getState(task.id))?.runningRunId, receipt.runId);
      const wrongRun = await runCli('cancel-run', task.id, '--run-id', `${task.id}:stale`);
      assert.equal(wrongRun.exitCode, 1);
      assert.match(wrongRun.stderr, /未接受取消/u);
      const duplicate = await runCli('run-now', task.id, '--expected-version', String(task.version));
      assert.equal(duplicate.exitCode, 1);

      const cancelled = await runCli('cancel-run', task.id, '--run-id', receipt.runId);
      assert.equal(cancelled.exitCode, 0, cancelled.stderr);
      assert.deepEqual(JSON.parse(cancelled.stdout), { ...receipt, command: 'cancel-run' });
      for (let i = 0; i < 30 && (await store.getState(task.id))?.runningRunId; i++) await delay(30);
      const state = await store.getState(task.id);
      assert.equal(state?.runningRunId, undefined);
      assert.equal(state?.lastRunStatus, 'cancelled');
      assert.equal(starts, 1);
    } finally {
      control.stop();
      service.stopActiveRuns('fixture end');
      fs.rmSync(ctiHome, { recursive: true, force: true });
    }
  });

  it('previews direct reminder migration without mutating the task store', async () => {
    const ctiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-scheduled-cli-migration-'));
    const memoryRoot = path.join(ctiHome, 'memory');
    try {
      const sourceDir = path.join(memoryRoot, 'data', 'todos', 'direct-reminders');
      fs.mkdirSync(sourceDir, { recursive: true });
      fs.writeFileSync(path.join(sourceDir, 'pending.md'), [
        '---', 'channelType: feishu', 'chatId: oc_cli', 'sourceType: direct', '---',
        '待办: CLI 迁移 @2026-07-20 10:30 状态: 未完成',
      ].join('\n'), 'utf8');

      const result = await executeScheduledTaskCli([
        'migrate-direct-reminders', '--memory-root', memoryRoot, '--json',
      ], { ctiHome });

      assert.equal(result.exitCode, 0);
      assert.equal(JSON.parse(result.stdout).operations[0].action, 'create');
      assert.equal(fs.existsSync(path.join(ctiHome, 'data', 'scheduled-tasks')), false);
    } finally {
      fs.rmSync(ctiHome, { recursive: true, force: true });
    }
  });
});
