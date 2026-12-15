import type { AgentHomeDocumentId, AgentHomeEntry, AgentHomeHealth, SelfMaintenanceLayoutSnapshot } from '@codex-im-suite/contracts/control-api';

/**
 * React effects use this stable key to distinguish filter changes from a
 * user-requested global refresh. Including the revision prevents page-local
 * search results from staying stale when PanelState itself has refreshed.
 */
export function buildMemoryQueryRefreshKey(kind: string, sourceGroup: string, refreshRevision: number): string {
  return JSON.stringify([kind, sourceGroup, refreshRevision]);
}

export async function runPanelRefresh(input: {
  refreshState: () => Promise<unknown>;
  refreshRuntimeUnits: () => Promise<unknown>;
  invalidatePageData: () => void;
}): Promise<void> {
  await input.refreshState();
  await input.refreshRuntimeUnits();
  input.invalidatePageData();
}

export interface WorkspacePathSettings {
  defaultWorkDir: string;
  allowedRoots: string;
  memoryRepo: string;
  additionalDirs: string;
}

export interface WorkspacePathField {
  key: keyof WorkspacePathSettings;
  label: string;
  value: string;
  editable: boolean;
  note: string;
}

export function buildWorkspacePathSections(settings: WorkspacePathSettings): {
  editable: WorkspacePathField[];
  diagnostics: WorkspacePathField[];
} {
  return {
    editable: [
      {
        key: 'defaultWorkDir',
        label: '当前工作区',
        value: settings.defaultWorkDir,
        editable: true,
        note: '每轮默认只挂载这个工作区；明确引用其他项目时才临时挂载。',
      },
      {
        key: 'allowedRoots',
        label: '项目注册根',
        value: settings.allowedRoots,
        editable: true,
        note: '只定义可访问上界，不会自动进入 Prompt 或附加目录。',
      },
      {
        key: 'memoryRepo',
        label: 'Agent Home / 记忆库',
        value: settings.memoryRepo,
        editable: true,
        note: '身份、规则、工具、总索引和分区记忆的集中入口，不作为工作区挂载。',
      },
    ],
    diagnostics: [{
      key: 'additionalDirs',
      label: '旧 Codex 附加目录',
      value: settings.additionalDirs,
      editable: false,
      note: '兼容读取旧配置，但不再自动挂载，也不再从控制面板修改。',
    }],
  };
}

function joinWindowsDisplayPath(root: string, fileName: string): string {
  const normalizedRoot = root.replace(/[\\/]+$/u, '');
  if (!normalizedRoot) return fileName;
  const separator = normalizedRoot.includes('\\') || /^[A-Za-z]:/u.test(normalizedRoot) ? '\\' : '/';
  return `${normalizedRoot}${separator}${fileName}`;
}

const homeFiles: Record<AgentHomeDocumentId, string> = {
  identity: '机器人身份.md', safety: '行为与安全规则.md', tools: '工具与环境.md',
  index: '记忆总索引.md', guide: '记忆库说明.md',
};

const homeHealth: Record<AgentHomeHealth, [string, string]> = {
  utf8: ['UTF-8 可读', ''],
  missing: ['缺失', '核对当前机器人的记忆目录，检查原文件是否已移动。'],
  empty: ['空文档', '检查备份或版本记录，确认是否需要恢复。'],
  invalid_utf8: ['编码异常', '请先备份原件，再用编辑器确认原编码并另存为 UTF-8。'],
  nul: ['含空字节', '可能是其他编码或二进制内容。请先备份，再核对原文件格式。'],
  replacement: ['含替换字符', '原文中已有替换字符。请对照历史版本恢复，仅切换编码无法还原。'],
  suspect: ['疑似乱码', '请预览并对照原稿。若预览也异常，先备份再核对历史版本。'],
  too_large: ['超过 1 MiB', '请用外部编辑器查看。面板未读取全文。'],
  redirected: ['链接已拦截', '请核对记忆目录与文档，确保它们不是链接或重定向。'],
  unreadable: ['读取失败', '请检查文件占用和读取权限，再刷新。'],
  unknown: ['未检查', '请在当前版本的本机面板刷新后再查看。'],
};

export function buildAgentHomeEntries(memoryRoot: string, entries?: readonly Partial<AgentHomeEntry>[]) {
  return (Object.keys(homeFiles) as AgentHomeDocumentId[]).map(id => {
    const name = homeFiles[id];
    const matches = entries?.filter(entry => entry.id === id && entry.name === name);
    const item = matches?.length === 1 ? matches[0] : undefined;
    const health = item?.health && Object.hasOwn(homeHealth, item.health) ? item.health : 'unknown';
    const [label, hint] = homeHealth[health];
    const canOpen = item?.exists === true && !['unknown', 'missing', 'redirected', 'unreadable'].includes(health);
    return { id, name, path: joinWindowsDisplayPath(memoryRoot, name), health, label, hint, canOpen,
      canPreview: canOpen && (health === 'utf8' || health === 'suspect') };
  });
}

export function readAgentHomePreview(id: AgentHomeDocumentId, value: unknown): string {
  if (value && typeof value === 'object' && 'id' in value && value.id === id && 'text' in value
      && typeof value.text === 'string' && value.text.trim() && value.text.length <= 1048576) return value.text;
  throw new Error('文档预览响应无效，请重新打开。');
}

export interface MemoryLayoutSummaryInput {
  layoutVersion?: string;
  migrationState?: string;
  v3SourceCount?: number;
  legacySourceCount?: number;
  unclassifiedRootDocuments?: Array<{ name: string; path: string }>;
}

export function buildMemoryLayoutSummary(layout: MemoryLayoutSummaryInput | undefined): {
  migrationLabel: string;
  unclassifiedCount: number;
  unclassifiedRootDocuments: Array<{ name: string; path: string }>;
} {
  const migrationLabel = layout?.migrationState === 'mixed'
    ? 'v3 与旧 v2 并存，等待迁移'
    : layout?.migrationState === 'legacy_only'
      ? '仅旧 v2，等待迁移'
      : layout?.migrationState === 'v3_only'
        ? '已使用 v3 可见布局'
        : '尚无分区记忆';
  const unclassifiedRootDocuments = layout?.unclassifiedRootDocuments || [];
  return {
    migrationLabel,
    unclassifiedCount: unclassifiedRootDocuments.length,
    unclassifiedRootDocuments,
  };
}

export type SelfMaintenanceMetricsInput = Partial<SelfMaintenanceLayoutSnapshot>;

export function buildSelfMaintenanceMetrics(input: SelfMaintenanceMetricsInput | undefined) {
  const amount = (value?: number | null, suffix = '') =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) + suffix : '未知';
  return [
    { label: '工作档案', value: amount(input?.workProfileCount) },
    { label: '每日反思', value: amount(input?.dailyReflectionCount) },
    { label: '纠错档案', value: amount(input?.correctionDocumentCount) },
    { label: '备份文档', value: amount(input?.versionBackupCount) },
    { label: '分类器调用', value: `${amount(input?.classifierCalls)} / 跳过 ${amount(input?.classifierSkips)}` },
    { label: '平均耗时', value: input?.classifierCalls === 0 ? '未调用' : amount(input?.averageDurationMs, ' ms') },
    { label: '分类结果', value: `应用 ${amount(input?.classifierApplied)} / 拒绝 ${amount(input?.classifierRejected)} / 错误 ${amount(input?.classifierErrors)}` },
    { label: '规则状态', value: `试用 ${amount(input?.trialRuleCount)} / 已确认 ${amount(input?.confirmedRuleCount)} / 回归 ${amount(input?.regressedRuleCount)}` },
    { label: '并发冲突', value: `锁 ${amount(input?.lockConflicts)} / 哈希 ${amount(input?.hashConflicts)}` },
  ].map(item => ({ ...item, updatedAt: input?.metricsUpdatedAt }));
}

export type MemoryLifecycleStatus = 'confirmed' | 'candidate' | 'archived';
export type MemoryLifecycleAction = 'confirm' | 'archive' | 'restore' | 'delete';

export interface MemoryLifecycleEntry {
  value: string;
  updatedAt: string;
  confidence: number;
  status: 'confirmed' | 'candidate';
  sourceKind: string;
  distinctSessionCount?: number;
  lastEvidenceAt?: string;
}

export interface MemoryLifecycleItemRecord {
  itemId: string;
  key: string;
  entry: MemoryLifecycleEntry;
  status: 'confirmed' | 'candidate';
  scope: string;
  sourceRelativePath: string;
  sourceBaseHash: string;
}

export interface MemoryLifecycleArchiveRecord {
  archiveId: string;
  itemId: string;
  previousStatus: 'confirmed' | 'candidate';
  key: string;
  entry: MemoryLifecycleEntry;
  scope: string;
  sourceRelativePath: string;
  sourceBaseHash: string;
  archivedAt: string;
  archivedBy: string;
}

export interface MemoryLifecycleSnapshot {
  confirmed: MemoryLifecycleItemRecord[];
  candidates: MemoryLifecycleItemRecord[];
  archives: MemoryLifecycleArchiveRecord[];
}

export interface MemoryLifecycleRow {
  id: string;
  itemId: string;
  archiveId?: string;
  key: string;
  value: string;
  status: MemoryLifecycleStatus;
  previousStatus?: 'confirmed' | 'candidate';
  scope: string;
  sourceRelativePath: string;
  sourceBaseHash: string;
  confidence: number;
  updatedAt: string;
  sourceKind: string;
  distinctSessionCount?: number;
  lastEvidenceAt?: string;
  archivedAt?: string;
}

function toLifecycleRow(item: MemoryLifecycleItemRecord): MemoryLifecycleRow {
  return {
    id: item.itemId,
    itemId: item.itemId,
    key: item.key,
    value: item.entry.value,
    status: item.status,
    scope: item.scope,
    sourceRelativePath: item.sourceRelativePath,
    sourceBaseHash: item.sourceBaseHash,
    confidence: item.entry.confidence,
    updatedAt: item.entry.updatedAt,
    sourceKind: item.entry.sourceKind,
    distinctSessionCount: item.entry.distinctSessionCount,
    lastEvidenceAt: item.entry.lastEvidenceAt,
  };
}

function toArchiveRow(item: MemoryLifecycleArchiveRecord): MemoryLifecycleRow {
  return {
    id: item.archiveId,
    archiveId: item.archiveId,
    itemId: item.itemId,
    key: item.key,
    value: item.entry.value,
    status: 'archived',
    previousStatus: item.previousStatus,
    scope: item.scope,
    sourceRelativePath: item.sourceRelativePath,
    sourceBaseHash: item.sourceBaseHash,
    confidence: item.entry.confidence,
    updatedAt: item.entry.updatedAt,
    sourceKind: item.entry.sourceKind,
    distinctSessionCount: item.entry.distinctSessionCount,
    lastEvidenceAt: item.entry.lastEvidenceAt,
    archivedAt: item.archivedAt,
  };
}

export function buildMemoryLifecycleView(snapshot: MemoryLifecycleSnapshot, status: MemoryLifecycleStatus): {
  rows: MemoryLifecycleRow[];
  counts: Record<MemoryLifecycleStatus, number>;
} {
  const rows = status === 'confirmed'
    ? snapshot.confirmed.map(toLifecycleRow)
    : status === 'candidate'
      ? snapshot.candidates.map(toLifecycleRow)
      : snapshot.archives.map(toArchiveRow);
  return {
    rows: rows.sort((left, right) => (right.archivedAt || right.updatedAt).localeCompare(left.archivedAt || left.updatedAt)),
    counts: {
      confirmed: snapshot.confirmed.length,
      candidate: snapshot.candidates.length,
      archived: snapshot.archives.length,
    },
  };
}

export function memoryItemActions(row: MemoryLifecycleRow): MemoryLifecycleAction[] {
  if (row.status === 'candidate') return ['confirm', 'archive'];
  if (row.status === 'confirmed') return ['archive'];
  return ['restore', 'delete'];
}
