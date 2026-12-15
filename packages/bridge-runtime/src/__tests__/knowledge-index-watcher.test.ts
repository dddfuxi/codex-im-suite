import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  getKnowledgeStatusPath, readKnowledgeIndexStatus, rebuildKnowledgeIndex, startKnowledgeIndexWatcher,
} from '../knowledge-index-service.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(process.env.CTI_TEST_ROOT || os.tmpdir(), 'cti-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  const write = (relative: string, data: string | Buffer) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  return { root, write };
}

function memory(text: string, version = 'v3') {
  return ['---', 'schema: codex-im-suite/memory/' + version, 'memoryScope: long_term', '---', '事实：' + text].join('\n');
}

// Keep disk reads, publication and source validation real. Control only OS
// notifications, including cases that cannot reliably be forced on Windows.
function emulatedWatch(t: TestContext, root: string) {
  const events = new class extends EventEmitter { close() { this.removeAllListeners(); } }();
  t.mock.method(fs, 'watch', (_root: string, _options: unknown, onChange: (...args: unknown[]) => void) =>
    events.on('change', onChange));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watcher = startKnowledgeIndexWatcher(root);
  const notify = (name: string | null, event = 'change') => {
    events.emit('change', event, name);
    t.mock.timers.tick(1000);
  };
  return { events, watcher, notify };
}

const source = 'memory/long-term/公共长期记忆.md';
const legacy = 'data/memory/v2/long-term/旧版.md';

it('keeps real filesystem events from human and machine projections idle after one source update', async (t) => {
  const { root, write } = fixture(t);
  write(source, memory('首次'));
  const watcher = startKnowledgeIndexWatcher(root);
  try {
    assert.equal(watcher.status().watching, true);
    write(source, memory('首次\n事实：新增'));
    const deadline = Date.now() + 6000;
    while (watcher.status().itemCount !== 2 && Date.now() < deadline) await delay(50);
    assert.equal(watcher.status().itemCount, 2);
    const published = watcher.status().lastIndexedAt;
    write('docs/临时说明.md', '说明');
    await delay(1800);
    assert.equal(watcher.status().lastIndexedAt, published);
    assert.equal(watcher.status().lastError, undefined);
  } finally {
    watcher.close();
  }
});

it('separates source and directory events from derived files, backups, and nameless echoes', (t) => {
  const { root, write } = fixture(t);
  const { watcher, notify } = emulatedWatch(t, root);
  try {
    const rename = t.mock.method(fs, 'renameSync');
    write(source, memory('已更新'));
    for (const name of ['记忆总索引.md', '记忆库说明.md', 'docs/笔记.md', 'work/demo/工作档案.md',
      '.cti-index/knowledge.json', 'backups/memory/long-term/副本.md', 'memory/long-term/test.bak.md',
      'memory/long-term/backup/copy.md', 'memory/long-term/.cache/test.md', 'archive/memory-items/记忆归档索引.md']) {
      notify(name);
    }
    assert.equal(rename.mock.callCount(), 0);
    notify('memory', 'rename');
    assert.equal(watcher.status().itemCount, 1);
    const afterSource = rename.mock.callCount();
    for (const name of [source, null, '', '.cti-index/status.json']) notify(name);
    assert.equal(rename.mock.callCount(), afterSource);
    write(legacy, memory('旧版事实', 'v2'));
    notify(legacy.replaceAll('/', '\\'));
    assert.equal(watcher.status().itemCount, 2);
    const id = 'c'.repeat(64);
    const archive = 'archive/memory-items/user/' + id + '.json';
    write(archive, JSON.stringify({ schema: 'codex-im-suite/memory-item-archive/v1', archiveId: id }));
    notify(archive);
    assert.equal(watcher.status().archivedCount, 1);
    fs.renameSync(path.join(root, 'data'), path.join(root, 'backups'));
    notify('data', 'rename');
    assert.equal(watcher.status().itemCount, 1);
    fs.unlinkSync(path.join(root, archive));
    notify(null);
    assert.equal(watcher.status().archivedCount, 0);
    const afterArchive = rename.mock.callCount();
    notify(null);
    assert.equal(rename.mock.callCount(), afterArchive);
  } finally {
    watcher.close();
  }
});

it('keeps the last healthy index when corrupt source bytes are present at startup or mid-watch', async (t) => {
  const { root, write } = fixture(t);
  write(source, memory('健康记忆'));
  const original = rebuildKnowledgeIndex(root);
  const protectedFiles = [original.indexPath, original.memoryGraphPath!, path.join(root, '记忆总索引.md')];
  const before = protectedFiles.map(file => fs.readFileSync(file));
  write(source, Buffer.concat([Buffer.from(memory('private-marker')), Buffer.from([0xc0, 0x80])]));
  assert.throws(() => rebuildKnowledgeIndex(root), /编码异常/u);
  const { watcher, notify, events } = emulatedWatch(t, root);
  try {
    assert.equal(watcher.status().watching, true);
    assert.equal(watcher.status().lastIndexedAt, original.lastIndexedAt);
    assert.equal(watcher.status().itemCount, 1);
    assert.match(watcher.status().lastError || '', /编码异常/u);
    assert.match(readKnowledgeIndexStatus(root).lastError || '', /编码异常/u);
    const persisted = fs.readFileSync(getKnowledgeStatusPath(root), 'utf8');
    assert.doesNotMatch(persisted, /private-marker/u);
    const rename = t.mock.method(fs, 'renameSync');
    notify(null);
    assert.equal(rename.mock.callCount(), 0);
    for (const bad of ['\0', '\ufffd']) {
      write(source, memory('private-marker' + bad));
      notify(source);
      assert.match((await watcher.rebuild()).lastError || '', /编码异常/u);
      assert.deepEqual(protectedFiles.map(file => fs.readFileSync(file)), before);
    }
    write(source, '\ufeff' + memory('恢复后\n事实：有效'));
    notify(source);
    assert.equal(watcher.status().itemCount, 2);
    assert.equal(readKnowledgeIndexStatus(root).lastError, undefined);
    events.emit('error', new Error('private-marker'));
    assert.equal(watcher.status().watching, false);
    assert.match(watcher.status().lastError || '', /监听已中断/u);
    assert.doesNotMatch(fs.readFileSync(getKnowledgeStatusPath(root), 'utf8'), /private-marker/u);
  } finally {
    watcher.close();
  }
});

it('survives a corrupt first startup without manufacturing a successful empty index', (t) => {
  const { root, write } = fixture(t);
  write(legacy, Buffer.from([0x80]));
  const { watcher, notify } = emulatedWatch(t, root);
  try {
    assert.equal(watcher.status().exists, false);
    assert.equal(watcher.status().lastIndexedAt, undefined);
    assert.equal(fs.existsSync(watcher.status().indexPath), false);
    assert.ok(watcher.status().lastError);
    write(legacy, memory('修复了', 'v2'));
    notify(null);
    assert.equal(watcher.status().itemCount, 1);
    assert.equal(watcher.status().lastError, undefined);
  } finally {
    watcher.close();
  }
});

it('rejects redirected, hard-linked and oversized sources before publication', (t) => {
  const { root, write } = fixture(t);
  write(source, memory('先前的记忆'));
  const { watcher, notify } = emulatedWatch(t, root);
  const prior = () => fs.readFileSync(watcher.status().indexPath);
  try {
    let healthy = prior();
    write('fixture/long-term/test.md', memory('不会进入索引', 'v2'));
    fs.mkdirSync(path.join(root, 'data'));
    fs.symlinkSync(path.join(root, 'fixture'), path.join(root, 'data/memory'), process.platform === 'win32' ? 'junction' : 'dir');
    notify('data', 'rename');
    assert.match(watcher.status().lastError || '', /路径异常/u);
    assert.deepEqual(prior(), healthy);
    fs.unlinkSync(path.join(root, 'data/memory'));
    notify(null);
    assert.equal(watcher.status().lastError, undefined);
    healthy = prior();
    const linked = path.join(root, 'memory/long-term/linked.md');
    fs.linkSync(path.join(root, 'fixture/long-term/test.md'), linked);
    notify(null);
    assert.match(watcher.status().lastError || '', /非独立/u);
    assert.deepEqual(prior(), healthy);
    fs.unlinkSync(linked);
    notify(null);
    assert.equal(watcher.status().lastError, undefined);
    healthy = prior();
    fs.truncateSync(path.join(root, source), 16 * 1024 * 1024 + 1);
    notify(source);
    assert.match(watcher.status().lastError || '', /16 MiB/u);
    assert.deepEqual(prior(), healthy);
  } finally {
    watcher.close();
  }
});
