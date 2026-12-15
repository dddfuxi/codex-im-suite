import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAgentHomeEntries,
  buildMemoryLayoutSummary,
  buildMemoryLifecycleView,
  buildMemoryQueryRefreshKey,
  buildSelfMaintenanceMetrics,
  buildWorkspacePathSections,
  memoryItemActions,
  readAgentHomePreview,
  runPanelRefresh,
} from './memory-page-view-model.js';

describe('memory page refresh view model', () => {
  it('invalidates the current memory query when the global refresh revision changes', () => {
    const before = buildMemoryQueryRefreshKey('all', 'all', 3);
    const after = buildMemoryQueryRefreshKey('all', 'all', 4);

    assert.notEqual(before, after);
  });

  it('invalidates the memory query when a filter changes', () => {
    assert.notEqual(
      buildMemoryQueryRefreshKey('all', 'all', 4),
      buildMemoryQueryRefreshKey('fact', 'all', 4),
    );
  });

  it('refreshes global state before invalidating page-local data', async () => {
    const calls: string[] = [];

    await runPanelRefresh({
      refreshState: async () => { calls.push('state'); },
      refreshRuntimeUnits: async () => { calls.push('runtime'); },
      invalidatePageData: () => { calls.push('page'); },
    });

    assert.deepEqual(calls, ['state', 'runtime', 'page']);
  });

  it('keeps legacy additional directories in read-only diagnostics', () => {
    const sections = buildWorkspacePathSections({
      defaultWorkDir: 'F:\\unity\\ST4',
      allowedRoots: 'F:\\unity\\ST4;C:\\unity\\ST3',
      memoryRepo: 'E:\\cli-md',
      additionalDirs: 'F:\\legacy',
    });

    assert.deepEqual(sections.editable.map((item) => item.key), ['defaultWorkDir', 'allowedRoots', 'memoryRepo']);
    assert.equal(sections.diagnostics[0].editable, false);
    assert.match(sections.diagnostics[0].note, /不再自动挂载/u);
  });

  it('provides the five visible Agent Home entries from the memory root', () => {
    const entries = buildAgentHomeEntries('E:\\cli-md');

    assert.deepEqual(entries.map((item) => item.name), [
      '机器人身份.md',
      '行为与安全规则.md',
      '工具与环境.md',
      '记忆总索引.md',
      '记忆库说明.md',
    ]);
    assert.equal(entries[3].path, 'E:\\cli-md\\记忆总索引.md');
    assert.ok(entries.every(item => item.health === 'unknown' && !item.canPreview && !item.canOpen));
  });

  it('only previews verified fixed document identities and leaves damaged files visible', () => {
    const entries = buildAgentHomeEntries('root', [
      { id: 'guide', name: '记忆库说明.md', exists: true, health: 'utf8' },
      { id: 'identity', name: '机器人身份.md', exists: true, health: 'redirected' },
      { id: 'tools', name: '工具与环境.md', exists: true, health: 'invalid_utf8' },
      { id: 'safety', name: '另一个文档.md', exists: true, health: 'utf8' },
    ]);
    assert.deepEqual(entries.filter(e => e.canPreview).map(e => e.id), ['guide']);
    assert.deepEqual(entries.filter(e => e.canOpen).map(e => e.id), ['tools', 'guide']);
    assert.equal(entries[1].health, 'unknown');
    assert.equal(entries[2].label, '编码异常');
    const raw = '<img src="https://example.invalid/tracker" />中文';
    assert.equal(readAgentHomePreview('guide', { id: 'guide', text: raw }), raw);
    assert.throws(() => readAgentHomePreview('guide', { id: 'index', text: raw }));
    assert.throws(() => readAgentHomePreview('guide', { id: 'guide', text: 'x'.repeat(1048577) }));
  });

  it('keeps unclassified root markdown visible as a warning instead of hiding or moving it', () => {
    const summary = buildMemoryLayoutSummary({
      layoutVersion: 'v3',
      migrationState: 'v3_only',
      v3SourceCount: 2,
      legacySourceCount: 0,
      unclassifiedRootDocuments: [
        { name: 'CodexNotes.md', path: 'E:\\cli-md\\CodexNotes.md' },
      ],
    });

    assert.equal(summary.migrationLabel, '已使用 v3 可见布局');
    assert.equal(summary.unclassifiedCount, 1);
    assert.deepEqual(summary.unclassifiedRootDocuments, [
      { name: 'CodexNotes.md', path: 'E:\\cli-md\\CodexNotes.md' },
    ]);
  });

  it('exposes self-maintenance archives, backups, and the last update time as observable metrics', () => {
    const metrics = buildSelfMaintenanceMetrics({
      dailyReflectionCount: 2,
      workProfileCount: 3,
      correctionDocumentCount: 4,
      versionBackupCount: 5,
      classifierCalls: 12,
      classifierSkips: 8,
      classifierApplied: 3,
      classifierRejected: 2,
      classifierErrors: 1,
      averageDurationMs: 95,
      lockConflicts: 1,
      hashConflicts: 1,
      trialRuleCount: 2,
      confirmedRuleCount: 3,
      regressedRuleCount: 1,
      lastUpdatedAt: '2026-07-18T08:00:00.000Z',
      metricsUpdatedAt: '2026-07-18T08:01:00.000Z',
      statusPath: 'E:\\cli-md\\.cti-self-history\\status.json',
    });

    assert.deepEqual(metrics.map((item) => [item.label, item.value]), [
      ['工作档案', '3'],
      ['每日反思', '2'],
      ['纠错档案', '4'],
      ['备份文档', '5'],
      ['分类器调用', '12 / 跳过 8'],
      ['平均耗时', '95 ms'],
      ['分类结果', '应用 3 / 拒绝 2 / 错误 1'],
      ['规则状态', '试用 2 / 已确认 3 / 回归 1'],
      ['并发冲突', '锁 1 / 哈希 1'],
    ]);
    assert.equal(metrics[0].updatedAt, '2026-07-18T08:01:00.000Z');
  });

  it('distinguishes measured zeroes from unavailable maintenance counters', () => {
    assert.ok(buildSelfMaintenanceMetrics(undefined).every(metric => metric.value.includes('未知')));
    const metrics = buildSelfMaintenanceMetrics({ classifierCalls: 0, classifierSkips: null, lockConflicts: 0, hashConflicts: null });
    assert.equal(metrics.find(metric => metric.label === '分类器调用')?.value, '0 / 跳过 未知');
    assert.equal(metrics.find(metric => metric.label === '并发冲突')?.value, '锁 0 / 哈希 未知');
    assert.equal(metrics.find(metric => metric.label === '平均耗时')?.value, '未调用');
  });

  it('keeps candidates out of confirmed rows and exposes candidate actions', () => {
    const model = buildMemoryLifecycleView({
      confirmed: [{
        itemId: 'confirmed-1',
        key: '工作区规则',
        entry: { value: '记忆库不挂载', updatedAt: '2026-07-20T08:00:00.000Z', confidence: 1, status: 'confirmed', sourceKind: 'explicit' },
        status: 'confirmed',
        scope: 'long_term',
        sourceRelativePath: 'memory/long-term/公共长期记忆.md',
        sourceBaseHash: 'hash-confirmed',
      }],
      candidates: [{
        itemId: 'candidate-1',
        key: '暂定-preference',
        entry: {
          value: '我更喜欢先给结论，再列验证证据。',
          updatedAt: '2026-07-20T09:00:00.000Z',
          confidence: 0.71,
          status: 'candidate',
          sourceKind: 'candidate_observation',
          distinctSessionCount: 3,
          lastEvidenceAt: '2026-07-20T09:00:00.000Z',
        },
        status: 'candidate',
        scope: 'user',
        sourceRelativePath: 'memory/users/feishu/ou_user/用户印象.md',
        sourceBaseHash: 'hash-candidate',
      }],
      archives: [],
    }, 'candidate');

    assert.deepEqual(model.rows.map((row) => row.status), ['candidate']);
    assert.deepEqual(model.counts, { confirmed: 1, candidate: 1, archived: 0 });
    assert.deepEqual(memoryItemActions(model.rows[0]), ['confirm', 'archive']);
    assert.equal(model.rows[0].distinctSessionCount, 3);
  });

  it('offers restore and permanent delete only for archived items', () => {
    const model = buildMemoryLifecycleView({
      confirmed: [],
      candidates: [],
      archives: [{
        archiveId: 'archive-1',
        itemId: 'confirmed-1',
        previousStatus: 'confirmed',
        key: '工作区规则',
        entry: { value: '记忆库不挂载', updatedAt: '2026-07-20T08:00:00.000Z', confidence: 1, status: 'confirmed', sourceKind: 'explicit' },
        scope: 'long_term',
        sourceRelativePath: 'memory/long-term/公共长期记忆.md',
        sourceBaseHash: 'hash-confirmed',
        archivedAt: '2026-07-20T10:00:00.000Z',
        archivedBy: 'control-panel',
      }],
    }, 'archived');

    assert.deepEqual(model.rows.map((row) => row.status), ['archived']);
    assert.deepEqual(memoryItemActions(model.rows[0]), ['restore', 'delete']);
    assert.equal(model.rows[0].previousStatus, 'confirmed');
  });
});
