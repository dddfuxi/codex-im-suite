import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('development snapshot preserves staged bytes and keeps credentials, release and cache out', t => {
  const temp = fs.realpathSync.native(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, 'cti-snapshot-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(base)), temp);
    assert.ok(path.basename(base).startsWith('cti-snapshot-'));
    fs.rmSync(base, { recursive: true });
  });
  const cwd = path.join(base, 'repo');
  const cache = path.join(base, 'cache');
  const env = { ...process.env, LOCALAPPDATA: cache, XDG_CACHE_HOME: cache, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR)$/i.test(key)) delete env[key];
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, env, stdio: 'pipe' });
  const git = (...args) => run('git', '-c', 'core.hooksPath=disabled', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args);
  const put = (p, content) => {
    fs.mkdirSync(path.dirname(path.join(cwd, p)), { recursive: true });
    fs.writeFileSync(path.join(cwd, p), content);
  };
  for (const p of ['inventory-development-changes.mjs', 'lib/development-paths.mjs']) {
    put('scripts/' + p, fs.readFileSync(new URL('../' + p, import.meta.url)));
  }
  const src = 'packages/example/src/用例.ts';
  git('init', '-q');
  put(src, 'baseline');
  git('add', '--', src);
  git('commit', '-qm', 'fixture');
  put(src, 'index');
  git('add', '--', src);
  const index = fs.readFileSync(path.join(cwd, '.git/index'));
  put(src, 'worktree');
  put('docs/new.md', 'new doc');
  for (const p of ['config/config.env.bak.json', 'release/generated.js', 'tmp/input.ts', '.codex/config.toml']) put(p, 'private');
  const snapshot = tag => run(process.execPath, 'scripts/inventory-development-changes.mjs', '--snapshot', tag);
  assert.throws(() => snapshot('../bad'));
  const { out } = JSON.parse(snapshot('3.5.0'));
  const report = JSON.parse(fs.readFileSync(path.join(out, 'inventory.json')));
  assert.ok(out.startsWith(cache + path.sep));
  assert.equal(report.entries.find(e => e.path === src)?.status, 'MM');
  assert.equal(report.entries.some(e => e.path.startsWith('tmp/')), false);
  assert.deepEqual(fs.readdirSync(path.join(out, 'source')).sort(), ['docs', 'packages', 'scripts']);
  assert.equal(fs.readFileSync(path.join(out, 'source', src), 'utf8'), 'worktree');
  assert.equal(fs.readFileSync(path.join(out, 'source/docs/new.md'), 'utf8'), 'new doc');
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.git/index')), index);
});
