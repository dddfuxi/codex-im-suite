import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFeishuDocumentMemoryEntry,
  buildFeishuDocumentGuideMarkdown,
  isFeishuDocumentMemoryIndex,
  readFeishuDocumentMemoryEvidence,
  renderFeishuDocumentMemoryList,
} from '../../lib/bridge/feishu-document-memory.js';
const first = { title: '第一份文档', url: 'https://www.feishu.cn/docx/doc-first', documentId: 'doc-first', chatId: 'chat-1', sourceText: '第一份摘要' };
const now = '2026-11-18T00:00:00.000Z';

describe('Feishu document memory pure policy', () => {
  it('builds an updated entry without mutating source records', () => {
    const entry = buildFeishuDocumentMemoryEntry([], first, now);
    const source = [entry];
    const updated = buildFeishuDocumentMemoryEntry(source, { ...first, title: '更新标题' }, '2026-11-19T00:00:00.000Z');
    assert.equal(updated.createdAt, now);
    assert.equal(updated.title, '更新标题');
    assert.equal(entry.title, first.title);
    assert.equal(isFeishuDocumentMemoryIndex({ documents: source }), true);
    assert.match(buildFeishuDocumentGuideMarkdown(source), /第一份摘要/);
  });

  it('rejects malformed fields and duplicate stable IDs', () => {
    const entry = buildFeishuDocumentMemoryEntry([], first, now);
    for (const value of [null, [], {}, { documents: {} }, { documents: [entry, entry] },
      { documents: [{ ...entry, tags: [null] }] }, { documents: [{ ...entry, imageCount: -1 }] },
      { documents: [{ ...entry, workspace: {} }] }, { documents: [{ ...entry, id: '' }] }]) {
      assert.equal(isFeishuDocumentMemoryIndex(value), false);
    }
  });

  it('keeps an unavailable index distinct from a verified empty index', () => {
    const unavailable = readFeishuDocumentMemoryEvidence();
    assert.equal(unavailable.available, false);
    assert.match(unavailable.text, /无法核验/);
    assert.match(renderFeishuDocumentMemoryList([]), /还没有记录/);
    assert.match(renderFeishuDocumentMemoryList([buildFeishuDocumentMemoryEntry([], first, now)]), /第一份文档/);
  });
});
