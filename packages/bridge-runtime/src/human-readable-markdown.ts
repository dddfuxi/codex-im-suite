import { AgentHomeDocumentError } from './agent-home-document.js';

function verifyBlocks(content: string): void {
  const names = new Set<string>();
  let open: string | undefined;
  for (const match of content.matchAll(/<!-- cti-([a-z0-9-]+):(start|end) -->/gu)) {
    const [, name, side] = match;
    const start = match.index!;
    const end = start + match[0].length;
    // Inline marker examples and pasted snippets are not ownership records.
    if ((start > 0 && content[start - 1] !== '\n' && !(start === 1 && content[0] === '\uFEFF'))
      || (end < content.length && content[end] !== '\n' && !content.startsWith('\r\n', end))) {
      throw new AgentHomeDocumentError('invalid_block');
    }
    if (side === 'start') {
      if (open || names.has(name)) throw new AgentHomeDocumentError('invalid_block');
      open = name;
      names.add(name);
    } else {
      if (open !== name) throw new AgentHomeDocumentError('invalid_block');
      open = undefined;
    }
  }
  if (open) throw new AgentHomeDocumentError('invalid_block');
}

/**
 * 只替换机器拥有的 Markdown 区块，区块之外的用户内容与其他领域投影保持原样。
 * 这是 Agent Home 多个事实源共享同一人类入口时的基础合并原语。
 */
export function upsertManagedMarkdownBlock(
  existing: string,
  startMarker: string,
  endMarker: string,
  block: string,
): string {
  const normalizedBlock = block.trimEnd();
  verifyBlocks(existing);
  verifyBlocks(normalizedBlock);
  const startIndex = existing.indexOf(startMarker);
  const endIndex = startIndex >= 0 ? existing.indexOf(endMarker, startIndex + startMarker.length) : -1;
  if (startIndex >= 0 && endIndex >= startIndex) {
    return `${existing.slice(0, startIndex)}${normalizedBlock}${existing.slice(endIndex + endMarker.length)}`;
  }
  const separator = existing.length === 0
    ? ''
    : existing.endsWith('\n\n')
      ? ''
      : existing.endsWith('\n')
        ? '\n'
        : '\n\n';
  return `${existing}${separator}${normalizedBlock}\n`;
}

export function ensureMarkdownTitle(existing: string, title: string): string {
  if (existing.trim()) return existing;
  return `${title}\n`;
}

export const MEMORY_INDEX_BLOCK_START = '<!-- cti-memory-index:start -->';
export const MEMORY_INDEX_BLOCK_END = '<!-- cti-memory-index:end -->';

/** 只替换完整的初始模板。无标记的旧索引可能夹有手写内容，不能凭一句文案推断所有权。 */
export function upsertMemoryIndexManagedBlock(existingContent: string, block: string): string {
  const existing = ensureMarkdownTitle(existingContent, '# 记忆总索引');
  const initial = /^(\uFEFF?# 记忆总索引\r?\n\r?\n)当前尚未生成记忆索引。索引器会根据真实记忆源文件更新本文件。\r?\n$/u;
  return upsertManagedMarkdownBlock(existing.replace(initial, '$1'), MEMORY_INDEX_BLOCK_START, MEMORY_INDEX_BLOCK_END, block);
}
