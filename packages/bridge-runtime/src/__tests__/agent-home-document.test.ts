import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { ensureAgentHome, readAgentHomePromptSections, writeMemoryMasterIndex } from '../agent-home.js';
import { AgentHomeDocumentError, readAgentHomeDocument, writeAgentHomeDocument } from '../agent-home-document.js';
import type { KnowledgeIndex } from '../knowledge-indexer.js';
import { refreshHumanDocumentGovernanceProjection } from '../human-document-governance.js';

function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cti-agent-home-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshot(memoryRoot: string, confirmedCount = 2): KnowledgeIndex {
  return {
    schema: 'codex-im-suite/knowledge-index/v1', memoryRoot, generatedAt: '2026-12-15T02:03:04.000Z',
    itemCount: 0, conflictCount: 0, items: [],
    stats: { confirmedCount, candidateCount: 1, archivedCount: 0, legacyCount: 0, conflictCount: 0 },
  };
}

test('Agent Home rejects unsafe bytes without rewriting or discarding other prompt entries', t => {
  const root = fixture(t);
  const file = path.join(root, '机器人身份.md');
  const master = path.join(root, '记忆总索引.md');
  const guide = path.join(root, '记忆库说明.md');
  for (const bytes of [
    Buffer.alloc(0), Buffer.from('  \n'), Buffer.from([0xef, 0xbb, 0xbf, 0xe5, 0x88]),
    Buffer.from('身份\0越界'), Buffer.from('片段\uFFFD'), Buffer.from('\uFEFF\uFEFF重复'),
    Buffer.alloc(1024 * 1024 + 1, 0x41),
  ]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => readAgentHomeDocument(file), AgentHomeDocumentError);
    assert.deepEqual(readAgentHomePromptSections(root).map(item => item.id), ['agent-home.safety-rules', 'agent-home.tool-rules']);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.existsSync(master), false, 'the prompt path must not initialize the master index');
  }
  fs.writeFileSync(guide, Buffer.from([0xff, 0xe5]));
  const current = Buffer.from('\uFEFF# 身份\r\n独立记录\r\n');
  fs.writeFileSync(file, current);
  assert.match(readAgentHomePromptSections(root)[0].content, /独立记录/u);
  assert.deepEqual(fs.readFileSync(file), current);
  assert.throws(() => refreshHumanDocumentGovernanceProjection(root), AgentHomeDocumentError);
  assert.deepEqual(fs.readFileSync(guide), Buffer.from([0xff, 0xe5]));
});

test('Agent Home refuses hard links, redirected parents, stale edits and unsafe output', t => {
  const root = fixture(t);
  const source = path.join(root, '原件.md');
  fs.writeFileSync(source, '正文');
  const file = path.join(root, '机器人身份.md');
  fs.linkSync(source, file);
  assert.throws(() => readAgentHomeDocument(file), AgentHomeDocumentError);
  assert.throws(() => writeAgentHomeDocument(file, null, '模板'), AgentHomeDocumentError);
  assert.equal(fs.readFileSync(source, 'utf8'), '正文');
  const linked = path.join(root, '重定向');
  const target = path.join(root, '目标');
  fs.mkdirSync(target);
  fs.symlinkSync(target, linked, 'junction');
  assert.throws(() => writeAgentHomeDocument(path.join(linked, '记忆库说明.md'), null, '说明'), AgentHomeDocumentError);
  assert.deepEqual(fs.readdirSync(target), []);
  const safe = path.join(root, '测试.md');
  writeAgentHomeDocument(safe, null, '新版');
  assert.throws(() => writeAgentHomeDocument(safe, '旧版', '模板'), { code: 'conflict' });
  assert.throws(() => writeAgentHomeDocument(safe, '新版', '信息\uFFFD'), { code: 'invalid_text' });
  assert.equal(readAgentHomeDocument(safe), '新版');
});

test('master and guide retain handwritten text and other blocks; unchanged timestamps cause no writes', t => {
  const root = fixture(t);
  const master = path.join(root, '记忆总索引.md');
  const guide = path.join(root, '记忆库说明.md');
  const intro = '\uFEFF# 记忆总索引\r\n\r\n当前尚未生成记忆索引。索引器会根据真实记忆源文件更新本文件。\r\n我的导读  \r\n';
  const other = '<!-- cti-agent-home-index:start -->\r\n其他领域投影\r\n<!-- cti-agent-home-index:end -->\r\n';
  fs.writeFileSync(master, intro + other);
  fs.writeFileSync(guide, '\uFEFF# 原样保留  \r\n');
  writeMemoryMasterIndex(root, snapshot(root));
  assert.ok(fs.readFileSync(master, 'utf8').startsWith(intro + other));
  assert.doesNotMatch(fs.readFileSync(master, 'utf8'), /记忆归档索引/u);
  assert.ok(fs.readFileSync(guide, 'utf8').startsWith('\uFEFF# 原样保留  \r\n'));
  assert.match(fs.readFileSync(guide, 'utf8'), /已确认：2；候选：1/u);
  const later = { ...snapshot(root), generatedAt: '2026-12-15T03:04:05.000Z' };
  writeMemoryMasterIndex(root, later, () => assert.fail('unexpected timestamp-only rewrite'));
  const archive = path.join(root, 'archive', 'memory-items', '记忆归档索引.md');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, '归档');
  writeMemoryMasterIndex(root, snapshot(root, 9));
  assert.match(fs.readFileSync(master, 'utf8'), /记忆归档索引/u);
  assert.match(fs.readFileSync(guide, 'utf8'), /已确认：9；候选：1/u);
});

test('malformed or overlapping blocks fail closed without changing either document', t => {
  const root = fixture(t);
  ensureAgentHome(root);
  const master = path.join(root, '记忆总索引.md');
  const guide = path.join(root, '记忆库说明.md');
  const original = fs.readFileSync(master);
  const start = '<!-- cti-memory-layout:start -->';
  const end = '<!-- cti-memory-layout:end -->';
  for (const invalid of [start, end, end + start, start + start + end, start + '\n<!-- cti-other:start -->\n' + end]) {
    fs.writeFileSync(guide, invalid);
    assert.throws(() => writeMemoryMasterIndex(root, snapshot(root)), { code: 'invalid_block' });
    assert.deepEqual(fs.readFileSync(master), original);
    assert.equal(fs.readFileSync(guide, 'utf8'), invalid);
  }
});

test('second projection failure restores the exact prior master but protects a concurrent change', t => {
  const root = fixture(t);
  const master = path.join(root, '记忆总索引.md');
  const guide = path.join(root, '记忆库说明.md');
  writeMemoryMasterIndex(root, snapshot(root));
  const original = fs.readFileSync(master);
  const originalGuide = fs.readFileSync(guide);
  for (const concurrent of [false, true]) {
    assert.throws(() => writeMemoryMasterIndex(root, snapshot(root, 4), (file, before, after) => {
      if (file === master) return writeAgentHomeDocument(file, before, after);
      if (concurrent) fs.writeFileSync(master, '用户刚刚改过');
      throw new Error('test_write_failure');
    }), concurrent ? { code: 'rollback_failed' } : /test_write_failure/u);
    assert.deepEqual(fs.readFileSync(master), concurrent ? Buffer.from('用户刚刚改过') : original);
    assert.deepEqual(fs.readFileSync(guide), originalGuide);
  }
});
