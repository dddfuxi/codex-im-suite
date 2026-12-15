import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildScheduledTaskCheckInHistoryEvidencePrompt,
  buildScheduledTaskCheckInHistoryAnswer,
  buildScheduledTaskReadEvidencePrompt,
  resolveCheckInHistoryWindow,
  resolveScheduledTaskCheckInDeliveryText,
  resolveScheduledTaskReadIntent,
} from '../../lib/bridge/application/scheduled-task-read-policy.js';

describe('scheduled task read policy', () => {
  it('recognizes pure read requests without swallowing mutations or generic plans', () => {
    assert.equal(resolveScheduledTaskReadIntent('列出你的所有计划任务'), 'list');
    assert.equal(resolveScheduledTaskReadIntent('现在有哪些定时提醒？'), 'list');
    assert.equal(resolveScheduledTaskReadIntent('列出计划任务并删除失效项'), null);
    assert.equal(resolveScheduledTaskReadIntent('列出这个项目的后续计划'), null);
  });

  it('routes local interactive check-in comparisons to the local history reader, not Feishu attendance', () => {
    assert.equal(resolveScheduledTaskReadIntent('对比一下两周的喝水打卡'), 'check_in_history');
    assert.equal(resolveScheduledTaskReadIntent('统计最近两周的签到情况'), 'check_in_history');
    assert.equal(resolveScheduledTaskReadIntent('谁参加了喝水打卡？'), 'check_in_history');
    assert.equal(resolveScheduledTaskReadIntent('对比两周飞书考勤打卡'), null);
    assert.equal(resolveScheduledTaskReadIntent('创建两周喝水打卡统计'), null);
  });

  it('reads ordinary record queries and skeptical follow-ups instead of searching chat memory', () => {
    for (const text of [
      '让你查你那个喝水任务的打卡记录',
      '你天天发的喝水打卡没记录？？',
      '查询喝水打卡记录',
      '每日运动签到明细',
      '打卡历史',
      '没有签到数据吗？',
      '帮我查一下喝水打卡记录',
      '现在查一下签到记录',
      '看看昨天完成的运动打卡记录',
    ]) assert.equal(resolveScheduledTaskReadIntent(text), 'check_in_history', text);
  });

  it('does not turn check-in execution, mixed mutations or external attendance into a read-only answer', () => {
    for (const text of [
      '喝水打卡！', '帮我打卡', '给大家补打卡记录', '查打卡记录并补打卡',
      '打卡成功', '保存这次签到记录', '查询飞书考勤打卡记录', '查看上下班打卡明细',
    ]) assert.equal(resolveScheduledTaskReadIntent(text), null, text);
  });

  it('keeps unavailable check-in history distinct from a successful empty result and overrides stale answers', () => {
    const failed = buildScheduledTaskCheckInHistoryEvidencePrompt({ ok: false, items: [] });
    const empty = buildScheduledTaskCheckInHistoryEvidencePrompt({ ok: true, items: [] });
    assert.match(failed, /"status":"error"/u);
    assert.match(empty, /"status":"ready","tasks":\[\]/u);
    assert.match(failed, /never turn a read failure into zero records/u);
    assert.match(empty, /takes precedence over earlier assistant claims/u);
  });

  it('projects Host data into bounded evidence without prompts, paths, or identities', () => {
    const prompt = buildScheduledTaskReadEvidencePrompt({
      ok: true,
      tasks: [],
      items: [{
        task: {
          id: 'task_001',
          name: '每日汇总',
          enabled: true,
          version: 3,
          schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
          action: { kind: 'agent_turn', prompt: '不得进入 evidence 的敏感正文' },
          owner: { userId: 'ou_secret' },
          executionContext: { workspaceId: 'C:\\secret\\workspace' },
        },
        state: {
          nextRunAt: '2026-08-10T01:00:00.000Z',
          runningRunId: null,
          lastRunStatus: 'ok',
          lastDeliveryStatus: 'delivered',
        },
      }],
    });
    assert.match(prompt, /cti-scheduled-task-list-evidence\/v1/u);
    assert.match(prompt, /每日汇总/u);
    assert.match(prompt, /2026-08-10T01:00:00.000Z/u);
    assert.doesNotMatch(prompt, /敏感正文/u);
    assert.doesNotMatch(prompt, /ou_secret/u);
    assert.doesNotMatch(prompt, /C:\\secret/u);
  });

  it('keeps Host failures distinct from an empty successful list', () => {
    const prompt = buildScheduledTaskReadEvidencePrompt({ ok: false, tasks: [], error: 'C:\\secret\\state.json locked' });
    assert.match(prompt, /"status":"error"/u);
    assert.match(prompt, /scheduled_task_list_unavailable/u);
    assert.doesNotMatch(prompt, /state\.json/u);
  });

  it('projects local check-in history with verified member names and without task IDs or paths', () => {
    const prompt = buildScheduledTaskCheckInHistoryEvidencePrompt({
      ok: true,
      items: [{
        task: {
          id: 'task_private',
          name: '工作日喝水打卡',
          action: { kind: 'check_in' },
          owner: { userId: 'ou_secret' },
        },
        runs: [{
          taskId: 'task_private',
          queuedAt: '2026-08-10T01:00:00.000Z',
          executionStatus: 'ok',
          deliveryStatus: 'delivered',
          checkInCount: 4,
          participants: [{ userId: 'ou_secret', name: '张三', checkedInAt: '2026-08-10T01:01:00.000Z' }],
        }],
      }],
    });
    assert.match(prompt, /cti-scheduled-check-in-history-evidence\/v1/u);
    assert.match(prompt, /工作日喝水打卡/u);
    assert.match(prompt, /"checkInCount":4/u);
    assert.match(prompt, /"name":"张三"/u);
    assert.match(prompt, /Do not call lark-cli, request Feishu user authorization/u);
    assert.doesNotMatch(prompt, /task_private|ou_secret|userId/u);
  });

  it('resolves relative windows in a supplied task timezone and projects a bounded aggregate instead of raw runs', () => {
    const now = new Date('2026-08-31T01:00:00.000Z'); // 2026-08-31 09:00 Asia/Shanghai
    assert.deepEqual(resolveCheckInHistoryWindow('上周打卡统计', now, 'Asia/Shanghai'), {
      label: '上周', startDate: '2026-08-24', endDateExclusive: '2026-08-31',
    });
    assert.deepEqual(resolveCheckInHistoryWindow('近 2 周签到趋势', now, 'Asia/Shanghai'), {
      label: '近 2 周', startDate: '2026-08-18', endDateExclusive: '2026-09-01',
    });

    const prompt = buildScheduledTaskCheckInHistoryEvidencePrompt({
      ok: true,
      items: [{
        task: { name: '任意互动任务', schedule: { timezone: 'Asia/Shanghai' }, action: { kind: 'check_in' } },
        runs: [
          { queuedAt: '2026-08-24T01:00:00.000Z', executionStatus: 'ok', deliveryStatus: 'delivered', checkInCount: 2 },
          { queuedAt: '2026-08-30T01:00:00.000Z', executionStatus: 'ok', deliveryStatus: 'delivered', checkInCount: 3 },
          { queuedAt: '2026-08-31T01:00:00.000Z', executionStatus: 'ok', deliveryStatus: 'delivered', checkInCount: 9 },
        ],
      }],
    }, { requestText: '上周任意互动任务打卡排行榜', now });
    assert.match(prompt, /"scheduledRuns":2/u);
    assert.match(prompt, /"checkInCount":5/u);
    assert.match(prompt, /"date":"2026-08-24"/u);
    assert.doesNotMatch(prompt, /2026-08-31T01:00:00.000Z|"checkInCount":9/u);
    assert.doesNotMatch(prompt, /"runs"/u);
  });

  it('supports the current month and produces a deterministic display draft with the latest participants', () => {
    const now = new Date('2026-11-11T12:00:00.000Z');
    assert.deepEqual(resolveCheckInHistoryWindow('查询这个月的喝水打卡记录', now, 'Asia/Shanghai'), {
      label: '本月', startDate: '2026-11-01', endDateExclusive: '2026-11-12',
    });
    const answer = buildScheduledTaskCheckInHistoryAnswer({
      ok: true,
      items: [{
        task: { name: '工作日喝水打卡', action: { kind: 'check_in' }, schedule: { timezone: 'Asia/Shanghai' } },
        runs: [{
          queuedAt: '2026-11-09T03:00:00.000Z', executionStatus: 'ok', deliveryStatus: 'delivered', checkInCount: 2,
          participants: [{ name: '刘丹', checkedInAt: '2026-11-09T03:01:00.000Z' }, { name: '小明', checkedInAt: '2026-11-09T03:02:00.000Z' }],
        }],
      }],
    }, { requestText: '查询这个月的喝水打卡记录', now });
    assert.match(answer, /共 2 人次/u);
    assert.match(answer, /刘丹（1次）/u);
    assert.match(answer, /最近一轮/u);
  });

  it('does not present older participants as checked in for the latest empty slot and preserves unresolved counts', () => {
    const task = { name: '每日活动', action: { kind: 'check_in' }, schedule: { timezone: 'Asia/Shanghai' } };
    const answer = buildScheduledTaskCheckInHistoryAnswer({ ok: true, items: [{ task, runs: [
      { queuedAt: '2026-11-11T10:00:00Z', checkInCount: 1, participants: [{ name: '甲' }] },
      { queuedAt: '2026-11-11T11:00:00Z', checkInCount: 0 },
    ] }] }, { requestText: '现在谁打卡了' });
    assert.match(answer, /本轮尚无人打卡/u);
    assert.doesNotMatch(answer, /已打卡：甲/u);
    const unresolved = buildScheduledTaskCheckInHistoryEvidencePrompt({ ok: true, items: [{ task, runs: [
      { queuedAt: '2026-11-11T11:00:00Z', checkInCount: 2 },
    ] }] }, { requestText: '谁打卡了' });
    assert.match(resolveScheduledTaskCheckInDeliveryText(unresolved), /已打卡 2 人/u);
    assert.match(resolveScheduledTaskCheckInDeliveryText(unresolved), /姓名暂未解析/u);
    assert.match(resolveScheduledTaskCheckInDeliveryText('invalid'), /暂时无法读取/u);
    assert.deepEqual(resolveCheckInHistoryWindow('本月记录', new Date('2026-12-31T16:30:00Z'), 'Asia/Shanghai'), {
      label: '本月', startDate: '2027-01-01', endDateExclusive: '2027-01-02',
    });
  });
});
