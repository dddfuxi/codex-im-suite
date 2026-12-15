import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { repairMemoryIndex } from '../repair-memory-index.mjs';

const script = fileURLToPath(new URL('../repair-memory-index.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const tail = [
  '', '', '<!-- cti-memory-index:start -->', '生成时间：2026-10-07T01:00:00.000Z', '',
  '本文件只保存真实源文件引用、状态计数和更新时间，不复制具体事实，不是第二事实源。',
  '', '总计：已确认 2 / 候选 1 / 已归档 0 / 兼容项 0', '',
  '## 用户印象', '', '- 仅供夹具 → `memory/users/feishu/id/用户印象.md`（已确认 2 / 候选 1 / 已归档 0 / 兼容项 0；更新：2026-10-07T01:00:00.000Z）', '',
  '## 群聊记忆', '', '暂无。', '', '## 公共长期记忆', '', '暂无。', '', '## 待迁移旧记忆', '', '暂无。', '',
  '<!-- cti-memory-index:end -->',
].join('\n');

function fixture(t, suffix = '\n') {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cti-index-repair-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, '带 空格的记忆目录');
  fs.mkdirSync(root);
  const target = path.join(root, '记忆总索引.md');
  const original = Buffer.concat([Buffer.alloc(87), Buffer.from(tail + suffix)]);
  const fixed = Buffer.from('# 记忆总索引' + tail + suffix);
  fs.writeFileSync(target, original);
  const folder = path.join(root, 'backups', 'agent-home-index');
  const backup = path.join(folder, sha(original) + '.bin');
  const args = ['--root', root];
  const apply = [...args, '--action', 'Apply', '--sha256', sha(original)];
  const rollback = [...args, '--action', 'Rollback', '--sha256', sha(original)];
  const status = path.join(root, '.cti-index', 'status.json');
  const watch = fields => {
    fs.mkdirSync(path.dirname(status), { recursive: true });
    fs.writeFileSync(status, JSON.stringify({
      schema: 'codex-im-suite/knowledge-index-status/v1', memoryRoot: root, watching: false, ...fields,
    }));
  };
  return { tmp, root, target, original, fixed, folder, backup, args, apply, rollback, watch, status };
}

test('CLI defaults to read-only Check, prints no private text and only repairs the title', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [script, ...f.args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const check = JSON.parse(result.stdout);
  assert.equal(check.changed, false);
  assert.equal(check.originalSha256, sha(f.original));
  assert.equal(check.repairedSha256, sha(f.fixed));
  assert.doesNotMatch(result.stdout, /仅供夹具|带 空格的记忆目录/u);
  assert.deepEqual(fs.readdirSync(f.root), ['记忆总索引.md']);
  assert.deepEqual(fs.readFileSync(f.target), f.original);
  const other = path.join(f.root, '记忆库说明.md');
  fs.writeFileSync(other, '私有导读');
  fs.mkdirSync(f.folder, { recursive: true });
  fs.writeFileSync(path.join(f.folder, '其他备份'), '旧备份');
  const applied = repairMemoryIndex(f.apply);
  assert.equal(applied.currentSha256, sha(f.fixed));
  assert.deepEqual(fs.readFileSync(f.target), f.fixed);
  assert.deepEqual(fs.readFileSync(f.backup), f.original);
  assert.throws(() => repairMemoryIndex(f.apply), /source_changed/u);
  const rollback = repairMemoryIndex(f.rollback);
  assert.equal(rollback.currentSha256, sha(f.original));
  assert.deepEqual(fs.readFileSync(f.target), f.original);
  repairMemoryIndex(f.apply); // An existing matching backup is reusable.
  assert.equal(fs.readFileSync(other, 'utf8'), '私有导读');
  assert.equal(fs.readFileSync(path.join(f.folder, '其他备份'), 'utf8'), '旧备份');
});

test('requires an exact original hash and a single trusted absolute root', t => {
  const f = fixture(t);
  for (const args of [
    [], ['--root', '.'], ['--root', f.root + path.sep + '..' + path.sep + path.basename(f.root)],
    [...f.args, '--root', f.root], [...f.args, '--file', '其他文件'], [...f.args, '--action', 'Apply'],
    [...f.apply, '--sha256', sha(f.original)], [...f.apply.slice(0, -1), 'f'.repeat(64)],
  ]) assert.throws(() => repairMemoryIndex(args));
  if (process.platform === 'win32') {
    for (const root of ['\\目录', 'C:目录', '\\\\server\\share', '\\\\?\\C:\\dir', f.root + ':alternate', f.root + '.']) {
      assert.throws(() => repairMemoryIndex(['--root', root]), /invalid_root/u);
    }
  }
  assert.deepEqual(fs.readdirSync(f.root), ['记忆总索引.md']);
});

test('rejects bad bytes, arbitrary body text, extra or ambiguous blocks, and excessive size', t => {
  const f = fixture(t);
  for (const bytes of [
    f.fixed, Buffer.alloc(0), Buffer.alloc(1024 * 1024 + 1),
    Buffer.concat([f.original, Buffer.from([0xff])]),
    ...[
      tail + '\n\n', tail + '\n我的备注', tail + '\n<!-- cti-agent-home-index:start -->',
      tail.replace('暂无。', '我的说明'), tail.replace('暂无。', '<!-- cti-memory-index:end -->'),
      tail.replace('仅供夹具', '<!-- 控制 -->'), tail.replace('仅供夹具', '\uFFFD'),
      tail.replace('仅供夹具', '我的\u0000内容'), tail.replace('生成时间：', '更新时间：'),
      tail.replace('用户印象', '临时分类'), tail.replaceAll('\n', '\r\n'), tail.slice(0, -1),
    ].map(value => Buffer.concat([Buffer.alloc(2), Buffer.from(value)])),
  ]) {
    fs.writeFileSync(f.target, bytes);
    assert.throws(() => repairMemoryIndex([...f.apply.slice(0, -1), sha(bytes)]));
    assert.deepEqual(fs.readFileSync(f.target), bytes);
  }
  assert.equal(fs.existsSync(f.folder), false);
});

test('permits a normally stopped watcher, blocks active, malformed and uncertain watcher state', t => {
  const f = fixture(t, '');
  f.watch({ watching: true });
  assert.equal(repairMemoryIndex(f.args).watcherActive, true);
  assert.throws(() => repairMemoryIndex(f.apply), /watcher_active/u);
  f.watch({ watcherPid: process.pid });
  assert.throws(() => repairMemoryIndex(f.apply), /watcher_active/u);
  f.watch({ watcherPid: -1 });
  assert.throws(() => repairMemoryIndex(f.apply), /invalid_watcher_status/u);
  fs.writeFileSync(f.status, '{');
  assert.throws(() => repairMemoryIndex(f.apply), /invalid_watcher_status/u);
  assert.equal(fs.existsSync(f.folder), false);
  const stopped = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(stopped.status, 0);
  f.watch({ watcherPid: stopped.pid });
  repairMemoryIndex(f.apply);
  assert.deepEqual(fs.readFileSync(f.target), f.fixed);
  f.watch({ watching: true, watcherPid: process.pid });
  assert.throws(() => repairMemoryIndex(f.rollback), /watcher_active/u);
});

test('stale Windows watcher requires an exact post-stop pin, dead PID and unchanged state', t => {
  const f = fixture(t);
  const stopped = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(stopped.status, 0);
  const pin = pid => ['--stopped-watcher', pid + ':' + sha(fs.readFileSync(f.status))];
  f.watch({ watching: true, watcherPid: process.pid });
  assert.throws(() => repairMemoryIndex([...f.apply, ...pin(process.pid)]), /watcher_active/u);
  f.watch({ watching: true, watcherPid: stopped.pid });
  assert.throws(() => repairMemoryIndex(f.apply), /watcher_active/u);
  assert.throws(() => repairMemoryIndex([...f.apply, ...pin(process.pid)]), /watcher_changed/u);
  const stale = pin(stopped.pid);
  const sync = fs.fsyncSync;
  const mock = t.mock.method(fs, 'fsyncSync', fd => {
    sync(fd);
    if (fs.existsSync(f.backup)) f.watch({ watching: true, watcherPid: process.pid });
  });
  assert.throws(() => repairMemoryIndex([...f.apply, ...stale]), /watcher_changed/u);
  assert.deepEqual(fs.readFileSync(f.target), f.original);
  mock.mock.restore();
  f.watch({ watching: true, watcherPid: stopped.pid });
  assert.equal(repairMemoryIndex([...f.args, ...stale]).watcherActive, false);
  repairMemoryIndex([...f.apply, ...stale]);
  assert.deepEqual(fs.readFileSync(f.target), f.fixed);
});

test('rejects redirected roots, backup directories and hard-linked targets', t => {
  const f = fixture(t);
  const redirected = path.join(f.tmp, 'redirect');
  fs.symlinkSync(f.root, redirected, 'junction');
  assert.throws(() => repairMemoryIndex(['--root', redirected]), /unsafe_directory/u);
  const external = path.join(f.tmp, 'outside');
  fs.mkdirSync(external);
  fs.symlinkSync(external, path.join(f.root, 'backups'), 'junction');
  assert.throws(() => repairMemoryIndex(f.apply), /unsafe_directory/u);
  assert.deepEqual(fs.readdirSync(external), []);
  fs.linkSync(f.target, path.join(external, 'hardlink'));
  assert.throws(() => repairMemoryIndex(f.args), /unsafe_file/u);
  assert.deepEqual(fs.readFileSync(f.target), f.original);
});

test('never overwrites an untrusted backup or a later user edit on rollback', t => {
  const f = fixture(t);
  fs.mkdirSync(f.folder, { recursive: true });
  fs.writeFileSync(f.backup, '已存在的其他备份');
  assert.throws(() => repairMemoryIndex(f.apply), /backup_changed/u);
  assert.deepEqual(fs.readFileSync(f.target), f.original);
  fs.writeFileSync(f.backup, f.original);
  repairMemoryIndex(f.apply);
  fs.appendFileSync(f.target, '用户增补');
  assert.throws(() => repairMemoryIndex(f.rollback), /source_changed/u);
  assert.match(fs.readFileSync(f.target, 'utf8'), /用户增补$/u);
  fs.writeFileSync(f.target, f.fixed);
  fs.writeFileSync(f.backup, '被更改的备份');
  assert.throws(() => repairMemoryIndex(f.rollback), /backup_changed/u);
  assert.deepEqual(fs.readFileSync(f.target), f.fixed);
});

test('refuses a concurrent edit between backup and rename; preserves both versions', t => {
  const f = fixture(t);
  const sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', fd => {
    sync(fd);
    if (fs.existsSync(f.backup)) fs.writeFileSync(f.target, '并发写入');
  });
  assert.throws(() => repairMemoryIndex(f.apply), /source_changed/u);
  assert.equal(fs.readFileSync(f.target, 'utf8'), '并发写入');
  assert.deepEqual(fs.readFileSync(f.backup), f.original);
  assert.deepEqual(fs.readdirSync(f.folder), [path.basename(f.backup)]);
});

test('an existing lock or failed rename leaves the original intact', t => {
  const f = fixture(t);
  fs.mkdirSync(f.folder, { recursive: true });
  const lock = path.join(f.folder, '.repair.lock');
  fs.writeFileSync(lock, 'other writer');
  assert.throws(() => repairMemoryIndex(f.apply), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(lock, 'utf8'), 'other writer');
  fs.unlinkSync(lock);
  t.mock.method(fs, 'renameSync', () => { throw new Error('test rename failed'); });
  assert.throws(() => repairMemoryIndex(f.apply), /test rename failed/u);
  assert.deepEqual(fs.readFileSync(f.target), f.original);
  assert.deepEqual(fs.readFileSync(f.backup), f.original);
  assert.deepEqual(fs.readdirSync(f.folder), [path.basename(f.backup)]);
  assert.equal(fs.readdirSync(f.root).some(name => name.endsWith('.tmp')), false);
});
