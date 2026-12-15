export interface FeishuDocumentMemoryEntry {
  id: string;
  title: string;
  url: string;
  documentId?: string;
  chatId: string;
  requesterId?: string;
  workspace?: string;
  sourceSummary?: string;
  tags: string[];
  imageCount: number;
  scenePaths: string[];
  permissionStatus: string;
  createdAt: string;
  updatedAt: string;
}

export interface FeishuDocumentMemoryInput {
  title: string;
  url: string;
  documentId?: string;
  chatId: string;
  requesterId?: string;
  workspace?: string;
  sourceText?: string;
  markdown?: string;
}

export interface FeishuDocumentMemoryIndex {
  updatedAt?: string;
  documents: FeishuDocumentMemoryEntry[];
}

export interface FeishuDocumentGuideMeta {
  documentId?: string;
  title: string;
  url: string;
  updatedAt: string;
}

/** Only the Runtime Host owns paths, locks and durable mutations. */
export interface FeishuDocumentMemoryHost {
  list(): FeishuDocumentMemoryEntry[];
  record(input: FeishuDocumentMemoryInput): FeishuDocumentMemoryEntry;
  remove(entryId: string): FeishuDocumentMemoryEntry | null;
  readGuide(): string;
  readGuideMeta(): FeishuDocumentGuideMeta | null;
  writeGuideMeta(meta: FeishuDocumentGuideMeta, expected: FeishuDocumentGuideMeta | null): void;
}

export function isFeishuDocumentMemoryIndex(value: unknown): value is FeishuDocumentMemoryIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const index = value as Partial<FeishuDocumentMemoryIndex>;
  if (index.updatedAt !== undefined && typeof index.updatedAt !== 'string') return false;
  if (!Array.isArray(index.documents)) return false;
  const ids = new Set<string>();
  return index.documents.every((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const required = ['id', 'title', 'url', 'chatId', 'permissionStatus', 'createdAt', 'updatedAt'] as const;
    const optional = ['documentId', 'requesterId', 'workspace', 'sourceSummary'] as const;
    if (!required.every((key) => typeof entry[key] === 'string') || !entry.id || ids.has(entry.id)) return false;
    ids.add(entry.id);
    return optional.every((key) => entry[key] === undefined || typeof entry[key] === 'string')
      && Number.isSafeInteger(entry.imageCount) && entry.imageCount >= 0
      && Array.isArray(entry.tags) && entry.tags.every((tag) => typeof tag === 'string')
      && Array.isArray(entry.scenePaths) && entry.scenePaths.every((item) => typeof item === 'string');
  });
}

function compactText(text: string | undefined, maxLen: number): string {
  const cleaned = (text || '')
    .replace(/<!--files:[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function extractTags(text: string): string[] {
  const tags = new Set<string>();
  const normalized = text.toLowerCase();
  const patterns = [
    [/unity|场景|scene|camera|previewcamera|timeline/i, 'Unity'],
    [/截图|image|图片|camera|previewcamera/i, '截图'],
    [/timeline|playabledirector|首帧/i, 'Timeline'],
    [/飞书|文档|docx/i, '飞书文档'],
    [/权限|owner|删除|delete|安全/i, '权限安全'],
  ] as const;
  for (const [pattern, tag] of patterns) {
    if (pattern.test(normalized)) tags.add(tag);
  }

  const codeLike = text.match(/\b[A-Za-z][A-Za-z0-9_./-]{3,}\b/g) || [];
  for (const token of codeLike.slice(0, 8)) {
    if (/^(http|https|docx|image|markdown)$/i.test(token)) continue;
    tags.add(token);
  }
  return Array.from(tags).slice(0, 12);
}

function extractScenePaths(text: string): string[] {
  const paths = new Set<string>();
  const matches = text.match(/[A-Za-z]:\\[^\r\n"'<>|?*]+\.unity\b/gi) || [];
  for (const match of matches) {
    paths.add(match.trim());
  }
  return Array.from(paths).slice(0, 12);
}

function countMarkdownImages(markdown: string | undefined): number {
  if (!markdown) return 0;
  return Array.from(markdown.matchAll(/!\[[^\]]*]\([^)]+\)/g)).length;
}

export function buildFeishuDocumentGuideMarkdown(entries: FeishuDocumentMemoryEntry[]): string {
  const sorted = [...entries].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const lines = [
    '# 飞书文档导览',
    '',
    '这份索引由飞书桥接自动维护，只记录文档摘要和入口，不保存完整聊天记录。',
    '',
  ];
  if (sorted.length === 0) {
    lines.push('暂无已记录的飞书文档。');
    return lines.join('\n');
  }

  for (const entry of sorted) {
    lines.push(`## ${entry.title}`);
    lines.push(`- 链接：${entry.url}`);
    lines.push(`- 更新时间：${entry.updatedAt}`);
    if (entry.workspace) lines.push(`- 工作区：${entry.workspace}`);
    if (entry.tags.length > 0) lines.push(`- 标签：${entry.tags.join('、')}`);
    if (entry.scenePaths.length > 0) lines.push(`- 相关场景：${entry.scenePaths.join('、')}`);
    if (entry.sourceSummary) lines.push(`- 摘要：${entry.sourceSummary}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function buildFeishuDocumentMemoryEntry(
  existing: readonly FeishuDocumentMemoryEntry[],
  input: FeishuDocumentMemoryInput,
  now: string,
): FeishuDocumentMemoryEntry {
  const sourceText = [input.sourceText, input.markdown].filter(Boolean).join('\n\n');
  const documentId = input.documentId || input.url.match(/\/docx\/([^/?#]+)/)?.[1] || undefined;
  const id = documentId || input.url;
  const previous = existing.find((entry) => entry.id === id || entry.url === input.url);
  const next: FeishuDocumentMemoryEntry = {
    id,
    title: input.title,
    url: input.url,
    documentId,
    chatId: input.chatId,
    requesterId: input.requesterId,
    workspace: input.workspace,
    sourceSummary: compactText(input.sourceText || input.markdown, 220),
    tags: extractTags(sourceText),
    imageCount: countMarkdownImages(input.markdown),
    scenePaths: extractScenePaths(sourceText),
    permissionStatus: previous?.permissionStatus || 'owner_or_editor_permission_best_effort',
    createdAt: previous?.createdAt || now,
    updatedAt: now,
  };

  return next;
}

export function renderFeishuDocumentMemoryList(
  documents: readonly FeishuDocumentMemoryEntry[],
  limit = 12,
): string {
  const entries = [...documents]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, limit);
  if (entries.length === 0) {
    return '还没有记录到机器人生成的飞书文档。';
  }

  const lines = [
    '已记录的飞书文档：',
    '',
  ];
  for (const entry of entries) {
    lines.push(`- ${entry.title}`);
    lines.push(`  ${entry.url}`);
    if (entry.sourceSummary) lines.push(`  摘要：${entry.sourceSummary}`);
  }
  return lines.join('\n');
}

export function readFeishuDocumentMemoryEvidence(host?: FeishuDocumentMemoryHost): { text: string; available: boolean } {
  if (!host) return { text: '文档索引服务未配置，无法核验已生成文档。', available: false };
  try { return { text: renderFeishuDocumentMemoryList(host.list()), available: true }; }
  catch { return { text: '文档索引读取失败，无法核验已生成文档；请保留原索引并检查存储状态。', available: false }; }
}
