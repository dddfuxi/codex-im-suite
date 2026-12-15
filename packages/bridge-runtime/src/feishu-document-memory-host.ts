import fs from 'node:fs';
import path from 'node:path';
import type { FeishuDocumentMemoryHost, FeishuDocumentMemoryIndex, FeishuDocumentGuideMeta } from 'claude-to-im/host';
import { buildFeishuDocumentMemoryEntry, buildFeishuDocumentGuideMarkdown, isFeishuDocumentMemoryIndex } from 'claude-to-im/policy';
import { ManagedFileTransaction, ManagedFileTransactionError } from './managed-file-transaction.js';
import { upsertManagedMarkdownBlock } from './human-readable-markdown.js';

const INDEX = 'index.json';
const GUIDE = 'DOCUMENT_GUIDE.md';
const META = 'guide-meta.json';
const START = '<!-- cti-document-guide:start -->';
const END = '<!-- cti-document-guide:end -->';

function readIndex(raw: string | null): FeishuDocumentMemoryIndex {
  if (raw === null) return { documents: [] };
  try {
    const value: unknown = JSON.parse(raw);
    if (isFeishuDocumentMemoryIndex(value)) return value;
  } catch { /* Fixed diagnostics only. */ }
  throw new ManagedFileTransactionError('invalid');
}

function readMeta(raw: string | null): FeishuDocumentGuideMeta | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as FeishuDocumentGuideMeta;
    if (value && typeof value === 'object' && !Array.isArray(value)
      && ['title', 'url', 'updatedAt'].every((key) => typeof value[key as keyof FeishuDocumentGuideMeta] === 'string')
      && (value.documentId === undefined || typeof value.documentId === 'string')) return value;
  } catch { /* Fixed diagnostics only. */ }
  throw new ManagedFileTransactionError('invalid');
}

function projectGuide(existing: string | null, before: FeishuDocumentMemoryIndex, after: FeishuDocumentMemoryIndex): string {
  let text = existing || '';
  // Only an exact previous generated projection is safe to migrate as machine-owned.
  if (text === buildFeishuDocumentGuideMarkdown(before.documents)) text = '';
  const starts = text.split(START).length - 1;
  const ends = text.split(END).length - 1;
  if (starts !== ends || starts > 1 || (starts === 1 && text.indexOf(END) < text.indexOf(START))) {
    throw new ManagedFileTransactionError('invalid');
  }
  return upsertManagedMarkdownBlock(text, START, END, `${START}\n${buildFeishuDocumentGuideMarkdown(after.documents).trimEnd()}\n${END}`);
}

/** Configured Runtime root only. No cwd or hard-coded memory-root fallback. */
export function createFeishuDocumentMemoryHost(memoryRoot: string): FeishuDocumentMemoryHost {
  if (!path.isAbsolute(memoryRoot)) throw new ManagedFileTransactionError('invalid');
  fs.mkdirSync(memoryRoot, { recursive: true });
  const canonicalRoot = fs.realpathSync(memoryRoot);
  let directory = canonicalRoot;
  for (const name of ['data', 'documents']) {
    directory = path.join(directory, name);
    if (!fs.existsSync(directory)) fs.mkdirSync(directory);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ManagedFileTransactionError('invalid');
  }
  const repository = new ManagedFileTransaction(directory, [INDEX, GUIDE, META]);
  return {
    list: () => repository.run((snapshot) => ({ result: readIndex(snapshot.get(INDEX)!).documents })),
    record: (input) => repository.run((snapshot) => {
      const before = readIndex(snapshot.get(INDEX)!);
      const now = new Date().toISOString();
      const entry = buildFeishuDocumentMemoryEntry(before.documents, input, now);
      const after = { updatedAt: now, documents: [entry, ...before.documents.filter((item) => item.id !== entry.id && item.url !== entry.url)] };
      if (!isFeishuDocumentMemoryIndex(after)) throw new ManagedFileTransactionError('invalid');
      return { result: entry, writes: new Map([
        [INDEX, JSON.stringify(after, null, 2)], [GUIDE, projectGuide(snapshot.get(GUIDE)!, before, after)],
      ]) };
    }),
    remove: (id) => repository.run((snapshot) => {
      const before = readIndex(snapshot.get(INDEX)!);
      const entry = before.documents.find((item) => item.id === id);
      if (!entry) return { result: null };
      const after = { updatedAt: new Date().toISOString(), documents: before.documents.filter((item) => item.id !== id) };
      return { result: entry, writes: new Map([
        [INDEX, JSON.stringify(after, null, 2)], [GUIDE, projectGuide(snapshot.get(GUIDE)!, before, after)],
      ]) };
    }),
    readGuide: () => repository.run((snapshot) => { readIndex(snapshot.get(INDEX)!); return { result: snapshot.get(GUIDE) || '' }; }),
    readGuideMeta: () => repository.run((snapshot) => ({ result: readMeta(snapshot.get(META)!) })),
    writeGuideMeta: (meta, expected) => repository.run((snapshot) => {
      const current = readMeta(snapshot.get(META)!);
      if (JSON.stringify(current) !== JSON.stringify(expected)) throw new ManagedFileTransactionError('conflict');
      const text = JSON.stringify(meta, null, 2);
      readMeta(text);
      return { result: undefined, writes: new Map([[META, text]]) };
    }),
  };
}
