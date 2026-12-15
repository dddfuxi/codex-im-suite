import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeUtf8TextAtomic } from './atomic-text-file.js';

import {
  buildKnowledgeIndexFromMarkdown,
  getKnowledgeIndexPath,
  readKnowledgeIndex,
  searchKnowledgeIndex,
  writeKnowledgeIndex,
  type KnowledgeIndex,
  type KnowledgeItem,
  type KnowledgeKind,
  type KnowledgeSourceFile,
} from './knowledge-indexer.js';
import {
  isIndexableMemoryV2SourceFile,
  MEMORY_V2_RELATIVE_DIR,
  MEMORY_V3_RELATIVE_DIR,
} from './memory-source-policy.js';
import {
  buildMemoryGraphFromKnowledgeIndex,
  getMemoryGraphIndexPath,
  readMemoryGraphIndex,
  writeMemoryGraphIndex,
} from './memory-graph.js';
import { writeMemoryMasterIndex } from './agent-home.js';
import { AgentHomeDocumentError, decodeMemoryMarkdown } from './agent-home-document.js';
import { readBoundedRegularFile, verifyUnredirectedPath } from './verified-file.js';

export interface KnowledgeIndexStatus {
  schema: 'codex-im-suite/knowledge-index-status/v1';
  memoryRoot: string;
  indexPath: string;
  watching: boolean;
  exists: boolean;
  markdownFileCount: number;
  itemCount: number;
  conflictCount: number;
  confirmedCount: number;
  candidateCount: number;
  archivedCount: number;
  legacyCount: number;
  memoryGraphPath?: string;
  memoryGraphNodeCount?: number;
  memoryGraphEdgeCount?: number;
  generatedAt?: string;
  lastIndexedAt?: string;
  lastEventAt?: string;
  watcherStartedAt?: string;
  watcherPid?: number;
  statusUpdatedAt?: string;
  lastError?: string;
}

export interface KnowledgeIndexWatcher {
  close: () => void;
  status: () => KnowledgeIndexStatus;
  rebuild: () => Promise<KnowledgeIndexStatus>;
}

const STATUS_SCHEMA: KnowledgeIndexStatus['schema'] = 'codex-im-suite/knowledge-index-status/v1';
const MAX_MARKDOWN_FILES = 2000;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const unsafeSource = () => new Error('invalid_memory_source_file');
const WATCHER_HEARTBEAT_MS = Math.max(5_000, Number.parseInt(process.env.CTI_MEMORY_WATCHER_HEARTBEAT_MS || '30000', 10) || 30_000);
const WATCHER_STATUS_FRESH_MS = Math.max(WATCHER_HEARTBEAT_MS * 3, Number.parseInt(process.env.CTI_MEMORY_WATCHER_STATUS_FRESH_MS || '120000', 10) || 120_000);

const MEMORY_ROOTS = [MEMORY_V3_RELATIVE_DIR, MEMORY_V2_RELATIVE_DIR];
const MEMORY_PARTITIONS = ['users', 'groups', 'long-term'];
const ARCHIVE_ROOT = path.join('archive', 'memory-items');
const WATCHED_ROOTS = [...MEMORY_ROOTS.flatMap((dir) => MEMORY_PARTITIONS.map((partition) => path.join(dir, partition))), ARCHIVE_ROOT];
const ARCHIVE_FILE = /^[a-f0-9]{64}\.json$/iu;
const BACKUP_FILE = /\.(?:bak|backup|tmp|orig)\.md$/iu;

function shouldSkipDirectory(name: string): boolean {
  return name.startsWith('.') || /^(?:node_modules|archive|backups?|cache)$/iu.test(name);
}

// A recursive watch also sees our own index/guide/status writes. Only source
// partitions and their ancestors can change the indexed data. A nameless event
// requests a comparison, never an unconditional rebuild or status write.
function mayChangeSources(event: string, filename: string | Buffer | null): boolean {
  if (!filename?.length) return true;
  const name = path.normalize(String(filename).replace(/\\/gu, '/')).toLowerCase();
  for (const base of WATCHED_ROOTS) {
    if (base === name || base.startsWith(name + path.sep)) return true;
    if (!name.startsWith(base + path.sep)) continue;
    const parts = name.slice(base.length + 1).split(path.sep);
    const leaf = parts.pop()!;
    if (parts.some(shouldSkipDirectory) || shouldSkipDirectory(leaf) || BACKUP_FILE.test(leaf)) return false;
    // A rename may be removal of a whole directory, so stat cannot classify it.
    return event === 'rename' || (base === ARCHIVE_ROOT ? ARCHIVE_FILE.test(leaf) : leaf.endsWith('.md'));
  }
  return false;
}

function collectMarkdownFiles(root: string, limit = MAX_MARKDOWN_FILES): string[] {
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!shouldSkipDirectory(entry.name)) visit(fullPath);
      } else if (entry.isFile() && /\.md$/i.test(entry.name) && !entry.name.startsWith('.') && !BACKUP_FILE.test(entry.name)) {
        if (files.length >= limit) throw new Error('memory_source_limit_exceeded');
        files.push(fullPath);
      }
    }
  };
  // 新可见布局优先，旧 v2 在迁移期继续只读索引。
  for (const dir of MEMORY_ROOTS) {
    const sourceRoot = path.join(root, dir);
    verifyUnredirectedPath(sourceRoot, true, unsafeSource);
    const stat = fs.lstatSync(sourceRoot, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid_memory_source_root');
    for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && MEMORY_PARTITIONS.includes(entry.name)) visit(path.join(sourceRoot, entry.name));
    }
  }
  return files;
}

class InvalidMemoryEncoding extends Error {}

function readMarkdownSource(filePath: string): KnowledgeSourceFile {
  const bytes = readBoundedRegularFile(filePath, MAX_SOURCE_BYTES, unsafeSource);
  const updatedAt = fs.lstatSync(filePath).mtime.toISOString();
  try {
    return {
      path: filePath,
      content: decodeMemoryMarkdown(bytes),
      updatedAt,
    };
  } catch {
    throw new InvalidMemoryEncoding('记忆源文件编码异常，已暂停更新索引。请检查 UTF-8、空字符或替换字符。');
  }
}

function collectIndexableMemorySources(root: string): KnowledgeSourceFile[] {
  return collectMarkdownFiles(root)
    .map(readMarkdownSource)
    .filter((file) => isIndexableMemoryV2SourceFile(root, file));
}

function scanArchives(root: string, digest: Hash) {
  const archiveDir = path.join(root, ARCHIVE_ROOT);
  verifyUnredirectedPath(archiveDir, true, unsafeSource);
  const archivedBySource = new Map<string, number>();
  let archivedCount = 0;
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory() && !shouldSkipDirectory(entry.name)) visit(fullPath);
      else if (entry.isFile() && ARCHIVE_FILE.test(entry.name)) {
        const bytes = readBoundedRegularFile(fullPath, MAX_SOURCE_BYTES, unsafeSource);
        digest.update(fullPath).update('\0').update(createHash('sha256').update(bytes).digest());
        try {
          const archive = JSON.parse(decodeMemoryMarkdown(bytes)) as {
            schema?: string; archiveId?: string; sourceRelativePath?: string;
          };
          if (archive.schema !== 'codex-im-suite/memory-item-archive/v1' || archive.archiveId !== entry.name.slice(0, -5)) continue;
          archivedCount++;
          const key = archive.sourceRelativePath;
          if (typeof key === 'string' && key) archivedBySource.set(key, (archivedBySource.get(key) || 0) + 1);
        } catch {
          // 损坏归档不进入计数，后续由归档中心隔离并展示诊断。
        }
      }
    }
  };
  if (fs.existsSync(archiveDir)) visit(archiveDir);
  return { archivedCount, archivedBySource };
}

function scanSources(root: string) {
  const sources = collectIndexableMemorySources(root);
  const digest = createHash('sha256');
  for (const source of sources) {
    digest.update(source.path).update('\0').update(source.updatedAt || '').update('\0').update(source.content).update('\0');
  }
  return { sources, ...scanArchives(root, digest), fingerprint: digest.digest('hex') };
}

function indexError(error: unknown): string {
  if (error instanceof InvalidMemoryEncoding || error instanceof AgentHomeDocumentError) return error.message;
  if (error instanceof Error && error.message === 'memory_source_limit_exceeded') return '记忆源文件数量超出上限，已暂停更新索引。';
  if (error instanceof Error && error.message === 'invalid_memory_source_file') return '记忆源路径异常、文件非独立或超过 16 MiB，已暂停更新索引。';
  return '记忆索引更新失败，请检查源文件、目录访问和磁盘状态。';
}

function makeStatus(
  memoryRoot: string,
  patch: Partial<KnowledgeIndexStatus> = {},
): KnowledgeIndexStatus {
  const index = readKnowledgeIndex(memoryRoot);
  const graph = readMemoryGraphIndex(memoryRoot);
  return {
    schema: STATUS_SCHEMA,
    memoryRoot,
    indexPath: getKnowledgeIndexPath(memoryRoot),
    watching: false,
    exists: !!index,
    markdownFileCount: 0,
    itemCount: index?.itemCount ?? 0,
    conflictCount: index?.conflictCount ?? 0,
    confirmedCount: index?.stats.confirmedCount ?? 0,
    candidateCount: index?.stats.candidateCount ?? 0,
    archivedCount: index?.stats.archivedCount ?? 0,
    legacyCount: index?.stats.legacyCount ?? 0,
    memoryGraphPath: getMemoryGraphIndexPath(memoryRoot),
    memoryGraphNodeCount: graph?.nodeCount ?? 0,
    memoryGraphEdgeCount: graph?.edgeCount ?? 0,
    generatedAt: index?.generatedAt,
    statusUpdatedAt: new Date().toISOString(),
    ...patch,
  };
}

export function getKnowledgeStatusPath(memoryRoot: string): string {
  return path.join(memoryRoot, '.cti-index', 'status.json');
}

function readPersistedStatus(memoryRoot: string): KnowledgeIndexStatus | null {
  const statusPath = getKnowledgeStatusPath(memoryRoot);
  try {
    if (!fs.existsSync(statusPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf-8')) as KnowledgeIndexStatus;
    if (parsed?.schema !== STATUS_SCHEMA) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isFreshWatcherStatus(status: KnowledgeIndexStatus | null): boolean {
  if (!status?.watching || !status.statusUpdatedAt) return false;
  const ageMs = Date.now() - Date.parse(status.statusUpdatedAt);
  return Number.isFinite(ageMs) && ageMs <= WATCHER_STATUS_FRESH_MS;
}

function writeKnowledgeStatus(memoryRoot: string, status: KnowledgeIndexStatus): void {
  const statusPath = getKnowledgeStatusPath(memoryRoot);
  writeUtf8TextAtomic(statusPath, JSON.stringify({
    ...status,
    statusUpdatedAt: new Date().toISOString(),
  }, null, 2));
}

type ProjectionWriter = (filePath: string, before: string | null, after: string) => void;

export function rebuildKnowledgeIndex(memoryRoot: string, writeProjection?: ProjectionWriter): KnowledgeIndexStatus {
  const root = path.resolve(memoryRoot);
  if (!fs.existsSync(root)) {
    return makeStatus(root, {
      exists: false,
      lastError: `记忆仓库不存在：${root}`,
    });
  }

  const status = publishKnowledgeIndex(root, scanSources(root), writeProjection);
  writeKnowledgeStatus(root, status);
  return status;
}

function publishKnowledgeIndex(
  root: string,
  { sources, archivedCount, archivedBySource }: ReturnType<typeof scanSources>,
  writeProjection?: ProjectionWriter,
): KnowledgeIndexStatus {
  const index = buildKnowledgeIndexFromMarkdown({
    memoryRoot: root,
    files: sources,
  });
  index.stats.archivedCount = archivedCount;
  const graph = buildMemoryGraphFromKnowledgeIndex(index);
  // Validate and refresh the human projection before replacing a healthy index.
  writeMemoryMasterIndex(root, { ...index, readableSources: sources, archivedBySource }, writeProjection);
  writeKnowledgeIndex(root, index);
  writeMemoryGraphIndex(root, graph);
  const status = makeStatus(root, {
    exists: true,
    markdownFileCount: sources.length,
    itemCount: index.itemCount,
    conflictCount: index.conflictCount,
    confirmedCount: index.stats.confirmedCount,
    candidateCount: index.stats.candidateCount,
    archivedCount: index.stats.archivedCount,
    legacyCount: index.stats.legacyCount,
    memoryGraphNodeCount: graph.nodeCount,
    memoryGraphEdgeCount: graph.edgeCount,
    generatedAt: index.generatedAt,
    lastIndexedAt: new Date().toISOString(),
  });
  return status;
}

export function readKnowledgeIndexStatus(memoryRoot: string): KnowledgeIndexStatus {
  const root = path.resolve(memoryRoot);
  const persisted = readPersistedStatus(root);
  const status = makeStatus(root, {
    lastIndexedAt: persisted?.lastIndexedAt,
    lastEventAt: persisted?.lastEventAt,
    lastError: persisted?.lastError,
    watcherStartedAt: persisted?.watcherStartedAt,
    watcherPid: persisted?.watcherPid,
    statusUpdatedAt: persisted?.statusUpdatedAt,
    watching: isFreshWatcherStatus(persisted),
  });
  try {
    status.markdownFileCount = collectIndexableMemorySources(root).length;
  } catch (error) {
    status.markdownFileCount = persisted?.markdownFileCount ?? 0;
    status.lastError = indexError(error);
  }
  return status;
}

export function searchKnowledge(
  memoryRoot: string,
  query: { query?: string; kinds?: KnowledgeKind[]; limit?: number },
): { index: KnowledgeIndex | null; hits: KnowledgeItem[] } {
  const root = path.resolve(memoryRoot);
  const index = readKnowledgeIndex(root);
  if (!index) return { index: null, hits: [] };
  return {
    index,
    hits: searchKnowledgeIndex(index, query),
  };
}

export function startKnowledgeIndexWatcher(memoryRoot: string): KnowledgeIndexWatcher {
  const root = path.resolve(memoryRoot);
  const previous = readPersistedStatus(root);
  let status = makeStatus(root, {
    markdownFileCount: previous?.markdownFileCount ?? 0,
    lastIndexedAt: previous?.lastIndexedAt,
  });
  let fingerprint: string | undefined;
  let timer: NodeJS.Timeout | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;
  const watcherStartedAt = new Date().toISOString();

  const persistStatus = (patch: Partial<KnowledgeIndexStatus> = {}) => {
    status = {
      ...status,
      ...patch,
      watcherStartedAt,
      watcherPid: process.pid,
      statusUpdatedAt: new Date().toISOString(),
    };
    try {
      if (fs.existsSync(root)) {
        writeKnowledgeStatus(root, status);
      }
    } catch {
      status.lastError = '记忆索引状态无法保存，请检查目录访问和磁盘状态。';
    }
  };

  const refresh = (force: boolean) => {
    let scanned = false;
    try {
      if (!fs.existsSync(root)) throw new Error('memory_root_missing');
      const scan = scanSources(root);
      if (!force && scan.fingerprint === fingerprint) return;
      scanned = true;
      fingerprint = scan.fingerprint;
      status = publishKnowledgeIndex(root, scan);
    } catch (error) {
      if (!scanned) fingerprint = undefined;
      const lastError = indexError(error);
      // Keep the last successful counts and timestamp. Even when a source is
      // corrupt, a nameless notification from status.json must not echo forever.
      if (!force && lastError === status.lastError) return;
      status.lastError = lastError;
    }
    persistStatus({ watching: !!watcher, lastEventAt: force ? undefined : new Date().toISOString() });
  };

  const stop = (lastError?: string) => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    watcher?.close();
    watcher = null;
    persistStatus({ watching: false, lastError: lastError ?? status.lastError });
  };

  refresh(true);
  try {
    if (fs.existsSync(root)) {
      watcher = fs.watch(root, { recursive: true }, (event, filename) => {
        if (!watcher || !mayChangeSources(event, filename)) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          refresh(false);
        }, 750);
      });
      watcher.on('error', () => stop('记忆索引监听已中断，请检查记忆目录后重启 Bridge。'));
    }
  } catch {
    status.lastError = '记忆索引监听无法启动，请检查记忆目录后重启 Bridge。';
  }
  persistStatus({ watching: !!watcher });

  if (watcher) {
    heartbeat = setInterval(() => {
      persistStatus({ watching: !!watcher });
    }, WATCHER_HEARTBEAT_MS);
    heartbeat.unref?.();
  }

  return {
    close: () => stop(),
    status: () => ({ ...status }),
    rebuild: async () => {
      if (timer) clearTimeout(timer);
      timer = null;
      refresh(true);
      return { ...status };
    },
  };
}
