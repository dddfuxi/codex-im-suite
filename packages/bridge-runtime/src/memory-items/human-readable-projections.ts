import type { MemoryItemArchive } from './types.js';
import { upsertManagedMarkdownBlock } from '../human-readable-markdown.js';

const GUIDE_BLOCK_START = '<!-- cti-memory-layout:start -->';
const GUIDE_BLOCK_END = '<!-- cti-memory-layout:end -->';

export function updateMemoryGuideCounts(
  existing: string,
  { confirmedCount, candidateCount, archivedCount }: { confirmedCount: number; candidateCount: number; archivedCount: number },
  generatedAt: string,
): string {
  const block = [
    GUIDE_BLOCK_START,
    '## 当前布局与状态',
    '',
    '- 生命周期：已确认 → 已归档 → 可还原；候选可确认或归档。',
    '- 主知识索引只读取已确认项；候选和归档不进入默认检索或 Prompt。',
    '- 永久删除只允许已归档项，并写入 tombstone 防止自动复活。',
    `- 当前计数：已确认：${confirmedCount}；候选：${candidateCount}；已归档：${archivedCount}。`,
    `- 最近同步：${generatedAt}。`,
    GUIDE_BLOCK_END,
  ].join('\n');
  const next = upsertManagedMarkdownBlock(existing, GUIDE_BLOCK_START, GUIDE_BLOCK_END, block);
  // Only the timestamp inside this domain's block can be ignored. Other text is byte-preserved.
  const withoutTimestamp = (text: string) => text.replace(
    /(- 最近同步：)\d{4}-\d\d-\d\dT[\d:.]+Z(?=。\r?\n<!-- cti-memory-layout:end -->)/gu, '$1',
  );
  return withoutTimestamp(existing) === withoutTimestamp(next) ? existing : next;
}

export function renderArchiveIndex(snapshot: { archives: MemoryItemArchive[]; generatedAt: string }): string {
  const lines = snapshot.archives
    .slice()
    .sort((left, right) => right.archivedAt.localeCompare(left.archivedAt))
    .map((archive) => `- 可还原：${archive.key}（原状态：${archive.previousStatus === 'confirmed' ? '已确认' : '候选'}；来源：\`${archive.sourceRelativePath}\`；归档：${archive.archivedAt}；ID：\`${archive.archiveId}\`）`);
  return [
    '# 记忆归档索引',
    '',
    `生成时间：${snapshot.generatedAt}`,
    '',
    '本文件只列可还原项目和真实来源，不保存完整聊天证据、删除审计或敏感身份字段。',
    '',
    ...(lines.length > 0 ? lines : ['暂无可还原项目。']),
    '',
  ].join('\n');
}
