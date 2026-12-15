import type { FeishuDocumentMemoryInput } from '../../../feishu-document-memory.js';
import { containsFeishuCloudDocumentLink, isGenericFeishuDocumentTitle } from './document-request-policy.js';

export interface FeishuCreatedDocument {
  documentId?: string;
  title: string;
  url: string;
}

export interface FeishuDocumentCreationPlan {
  markdown: string;
  createOptions: {
    title: string | undefined;
    ownerUserId: string | undefined;
  };
  recordContext: Omit<FeishuDocumentMemoryInput, 'title' | 'url' | 'documentId'>;
}

export type FeishuDocumentGuideSyncPlan =
  | {
    mode: 'replace';
    documentId: string;
    options: { title: '飞书文档导览'; ownerUserId: string | undefined };
  }
  | {
    mode: 'create';
    options: { title: '飞书文档导览'; ownerUserId: string | undefined };
  };

export interface FeishuDocumentGuideMeta {
  documentId?: string;
  title: string;
  url: string;
  updatedAt: string;
}

export function buildFeishuDocumentCreationPlan(input: {
  markdown: string;
  requestedTitle?: string;
  ownerUserId?: string;
  chatId: string;
  requesterId?: string;
  workspace?: string;
  sourceText?: string;
}): FeishuDocumentCreationPlan {
  const requestedTitle = input.requestedTitle?.trim() || '';
  return {
    markdown: input.markdown,
    createOptions: {
      title: requestedTitle && !isGenericFeishuDocumentTitle(requestedTitle)
        ? requestedTitle
        : undefined,
      ownerUserId: input.ownerUserId?.trim() || undefined,
    },
    recordContext: {
      chatId: input.chatId,
      requesterId: input.requesterId,
      workspace: input.workspace,
      sourceText: input.sourceText,
      markdown: input.markdown,
    },
  };
}

export function buildFeishuDocumentRecordInput(
  plan: FeishuDocumentCreationPlan,
  document: FeishuCreatedDocument,
): FeishuDocumentMemoryInput {
  return {
    documentId: document.documentId,
    title: document.title,
    url: document.url,
    ...plan.recordContext,
  };
}

export function buildFeishuDocumentGuideSyncPlan(input: {
  configuredDocumentId?: string;
  storedDocumentId?: string;
  ownerUserId?: string;
}): FeishuDocumentGuideSyncPlan {
  const documentId = input.configuredDocumentId?.trim()
    || input.storedDocumentId?.trim()
    || '';
  const options = {
    title: '飞书文档导览' as const,
    ownerUserId: input.ownerUserId?.trim() || undefined,
  };
  return documentId
    ? { mode: 'replace', documentId, options }
    : { mode: 'create', options };
}

export function buildFeishuDocumentGuideMeta(
  plan: FeishuDocumentGuideSyncPlan,
  document: FeishuCreatedDocument,
  updatedAt: string,
): FeishuDocumentGuideMeta {
  return {
    documentId: document.documentId || (plan.mode === 'replace' ? plan.documentId : undefined),
    title: document.title,
    url: document.url,
    updatedAt,
  };
}

export function buildFeishuDocumentSuccessMessage(
  document: Pick<FeishuCreatedDocument, 'title' | 'url'>,
  guide?: Pick<FeishuCreatedDocument, 'title' | 'url'> | null,
): string {
  const base = `已生成飞书文档《${document.title}》\n${document.url}`;
  return guide ? `${base}\n\n文档导览已更新：${guide.url}` : base;
}

export function buildFeishuDocumentFailureMessage(error: unknown): string {
  const rawDetail = error instanceof Error
    ? error.message.trim()
    : typeof error === 'string'
      ? error.trim()
      : '';
  const detail = rawDetail
    .replace(/\b(access[_-]?token|refresh[_-]?token|app[_-]?secret|authorization|device[_-]?code)\s*[:=]\s*[^\s"']+/giu, '$1=[REDACTED]')
    .replace(/\b[A-Za-z]:\\[^\s"'<>|?*]+/gu, '[本地路径]')
    .slice(0, 500)
    .trim();
  return `飞书文档创建失败：${detail || '未知错误'}`;
}

export function buildFeishuDocumentIndexFailureMessage(document: Pick<FeishuCreatedDocument, 'title' | 'url'>): string {
  return `${buildFeishuDocumentSuccessMessage(document)}\n\n文档索引更新失败，导览尚未确认更新。请先核验上方已有文档，避免重复创建。`;
}

/** Recovered platform receipts must identify one exact cloud document, not arbitrary text. */
export function isFeishuCreatedDocumentReceipt(value: unknown): value is FeishuCreatedDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const document = value as FeishuCreatedDocument;
  if (typeof document.title !== 'string' || !document.title.trim() || document.title.length > 500
    || /[\r\n\u0000-\u001f]/u.test(document.title) || typeof document.url !== 'string'
    || document.url.length > 2048 || /\s/u.test(document.url)
    || (document.documentId !== undefined && (typeof document.documentId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(document.documentId)))) return false;
  try {
    const url = new URL(document.url);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      && /^\/(?:docx|docs)\/[A-Za-z0-9_-]+\/?$/u.test(url.pathname) && containsFeishuCloudDocumentLink(url.href);
  } catch { return false; }
}

export function buildFeishuDocumentRecoveryMessage(document: FeishuCreatedDocument, guide?: FeishuCreatedDocument | null): string {
  if (!isFeishuCreatedDocumentReceipt(document) || (guide && !isFeishuCreatedDocumentReceipt(guide))) {
    throw new Error('document_recovery_receipt_invalid');
  }
  return `${buildFeishuDocumentSuccessMessage(document, guide)}\n\n已根据持久回执恢复交付，未重复创建。文档索引状态尚未重新核验${guide ? '。' : '，导览状态尚未确认。'}`;
}
