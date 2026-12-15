import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createFeishuDocumentMemoryHost } from '../feishu-document-memory-host.js';
import { buildFeishuDocumentGuideMarkdown } from 'claude-to-im/policy';

const roots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-doc-memory-'));
  roots.push(root);
  const host = createFeishuDocumentMemoryHost(root);
  const dir = path.join(root, 'data', 'documents');
  return { root, host, dir, index: path.join(dir, 'index.json'), guide: path.join(dir, 'DOCUMENT_GUIDE.md') };
}
const input = { title: '第一份文档', url: 'https://www.feishu.cn/docx/doc-first', documentId: 'doc-first', chatId: 'chat-1', sourceText: '第一份摘要' };
afterEach(() => { mock.restoreAll(); while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });

describe('Runtime Feishu document index transactions', () => {
  it('removes exactly the indexed entry and refreshes the guide', () => {
    const { host, index, guide } = fixture();
    const first = host.record(input);
    host.record({ ...input, documentId: 'doc-second', url: 'https://www.feishu.cn/docx/doc-second', title: '第二份文档' });
    assert.equal(host.remove(first.id)?.documentId, 'doc-first');
    assert.deepEqual(host.list().map((entry) => entry.documentId), ['doc-second']);
    assert.equal(fs.existsSync(index), true);
    assert.doesNotMatch(fs.readFileSync(guide, 'utf8'), /第一份文档/);
    assert.match(fs.readFileSync(guide, 'utf8'), /第二份文档/);
  });

  it('does not modify either file when the stable entry id is unknown', () => {
    const { host, index, guide } = fixture(); host.record(input);
    const before = [fs.readFileSync(index), fs.readFileSync(guide)];
    assert.equal(host.remove(input.url), null);
    assert.equal(host.remove('unknown'), null);
    assert.deepEqual([fs.readFileSync(index), fs.readFileSync(guide)], before);
  });

  it('preserves malformed source bytes instead of replacing them with an empty index', () => {
    const { host, index } = fixture();
    for (const bytes of [Buffer.from('{bad'), Buffer.from([0xc3, 0x28]), Buffer.from('{"documents":{}}')]) {
      fs.writeFileSync(index, bytes);
      assert.throws(() => host.list(), /managed_file_/);
      assert.throws(() => host.record(input), /managed_file_/);
      assert.throws(() => host.remove('doc-first'), /managed_file_/);
      assert.deepEqual(fs.readFileSync(index), bytes);
    }
  });

  it('rolls back the index if the Markdown projection cannot commit', () => {
    const { host, index, guide } = fixture(); host.record(input);
    const before = [fs.readFileSync(index), fs.readFileSync(guide)];
    const rename = fs.renameSync;
    let failed = false;
    mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === guide && !failed) { failed = true; throw Object.assign(new Error('fixture failure'), { code: 'EIO' }); }
      return rename(from, to);
    });
    assert.throws(() => host.remove('doc-first'), /managed_file_write_failed/);
    assert.equal(failed, true);
    assert.deepEqual([fs.readFileSync(index), fs.readFileSync(guide)], before);
    assert.equal(host.list().length, 1);
  });

  it('preserves user-written text and migrates only an exact generated legacy guide', () => {
    const { host, guide } = fixture(); host.record(input);
    fs.writeFileSync(guide, buildFeishuDocumentGuideMarkdown(host.list()), 'utf8');
    host.record({ ...input, title: '更新标题' });
    assert.doesNotMatch(host.readGuide(), /第一份文档/);
    const handwritten = '用户手写：请保留。\r\n';
    fs.writeFileSync(guide, handwritten + host.readGuide(), 'utf8');
    host.remove('doc-first');
    assert.ok(host.readGuide().startsWith(handwritten));
    assert.match(host.readGuide(), /暂无已记录/);
  });

  it('rejects ambiguous projection markers without committing the index', () => {
    const { host, index, guide } = fixture(); host.record(input);
    const before = fs.readFileSync(index);
    fs.writeFileSync(guide, '<!-- cti-document-guide:start -->\n用户内容', 'utf8');
    assert.throws(() => host.remove('doc-first'), /managed_file_invalid/);
    assert.deepEqual(fs.readFileSync(index), before);
  });

  it('serializes separate host instances and rejects an active domain lock', () => {
    const { root, host, dir } = fixture();
    const second = createFeishuDocumentMemoryHost(root);
    host.record(input);
    second.record({ ...input, documentId: 'doc-second', url: input.url + '-second' });
    assert.equal(host.list().length, 2);
    const lock = path.join(dir, '.cti-file-transaction.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    assert.throws(() => host.record(input), /managed_file_locked/);
    assert.equal(fs.existsSync(lock), true);
  });

  it('does not overwrite a concurrently updated cloud-guide identity', () => {
    const { host } = fixture();
    const first = { documentId: 'guide-first', title: '导览', url: input.url, updatedAt: '2026-11-18T00:00:00.000Z' };
    host.writeGuideMeta(first, null);
    assert.deepEqual(host.readGuideMeta(), first);
    assert.throws(() => host.writeGuideMeta({ ...first, documentId: 'guide-second' }, null), /managed_file_conflict/);
    assert.deepEqual(host.readGuideMeta(), first);
  });

  it('rejects a directory junction introduced after the Host was created', () => {
    const { root, host } = fixture();
    host.record(input);
    const external = path.join(root, 'external');
    fs.mkdirSync(external); fs.mkdirSync(path.join(external, 'documents'));
    const sentinel = path.join(external, 'documents', 'index.json');
    fs.writeFileSync(sentinel, 'external sentinel');
    fs.renameSync(path.join(root, 'data'), path.join(root, 'data-before'));
    fs.symlinkSync(external, path.join(root, 'data'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => host.record(input), /managed_file_/);
    assert.throws(() => createFeishuDocumentMemoryHost(root), /managed_file_/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'external sentinel');
  });

  it('keeps all acknowledged updates from two real concurrent writer processes', async () => {
    const { root, host } = fixture();
    const moduleUrl = pathToFileURL(path.resolve('src/feishu-document-memory-host.ts')).href;
    const script = path.join(root, 'writer.mjs');
    fs.writeFileSync(script, [
      `import { createFeishuDocumentMemoryHost } from ${JSON.stringify(moduleUrl)};`,
      `const host = createFeishuDocumentMemoryHost(${JSON.stringify(root)});`,
      `for (let i = 0; i < 4; i += 1) {`,
      `  const id = process.argv[2] + '-' + i; let attempts = 0;`,
      `  for (;;) { try { host.record({ title: id, url: 'https://example.feishu.cn/docx/' + id, documentId: id, chatId: 'chat' }); break; }`,
      `    catch (error) { if (error.code !== 'locked' || ++attempts > 200) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } }`,
      `}`,
    ].join('\n'), 'utf8');
    const run = (name: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), script, name], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      const timer = setTimeout(() => { child.kill(); }, 10000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`writer exited ${code}: ${stderr}`)); });
    });
    const results = await Promise.allSettled([run('writer-a'), run('writer-b')]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    const entries = host.list();
    assert.equal(entries.length, 8);
    assert.equal(new Set(entries.map((entry) => entry.id)).size, 8);
    for (const entry of entries) assert.ok(host.readGuide().includes(entry.title));
  });
});
