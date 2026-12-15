import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const zip = 'codex-im-suite-portable.zip';
const portable = 'portable/.suite-release.json';
const payload = 'installer/payload/.suite-release.json';
const binary = 'installer/CodexImSuiteInstaller.exe';
const example = 'installer/payload/docs/说明.md';

function fixture(t) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, 'cti-release-copy-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(base)), temp);
    assert.ok(path.basename(base).startsWith('cti-release-copy-'));
    fs.rmSync(base, { recursive: true });
  });
  const repo = path.join(base, 'test repo');
  const cache = path.join(base, 'cache');
  const env = { ...process.env, LOCALAPPDATA: cache, XDG_CACHE_HOME: cache };
  const run = (...args) => JSON.parse(execFileSync(process.execPath, ['scripts/archive-release.mjs', ...args],
    { cwd: repo, env, stdio: 'pipe' }));
  const put = (name, data) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), data);
  };
  for (const name of ['archive-release.mjs', 'lib/development-paths.mjs']) {
    put('scripts/' + name, fs.readFileSync(new URL('../' + name, import.meta.url)));
  }
  const marker = (file, releaseRunId) => {
    const targetName = file === portable ? 'portable artifact' : 'installer payload';
    put('release/' + file, '\uFEFF' + JSON.stringify({ schema: 'codex-im-suite/release-fingerprint/v1',
      targetName, targetRole: 'generated ' + targetName, releaseRunId }));
  };
  for (const file of [portable, payload]) marker(file, 'run-1');
  for (const file of [zip, binary, example, 'portable/other', 'artifacts/log']) put('release/' + file, file);
  return { run, marker, cache, base, source: name => path.join(repo, 'release', name) };
}

test('release snapshots keep both markers, ZIP and full installer in separate verified copies', t => {
  const { run, source, cache } = fixture(t);
  const { out, files } = run();
  assert.ok(out.startsWith(cache + path.sep));
  assert.equal(path.basename(path.dirname(out)), 'run-1');
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json')));
  assert.equal(manifest.releaseRunId, 'run-1');
  assert.equal(files, 5);
  assert.deepEqual(manifest.entries.map(e => e.path).sort(), [portable, payload, binary, example, zip].sort());
  for (const entry of manifest.entries) {
    const bytes = fs.readFileSync(source(entry.path));
    assert.deepEqual(fs.readFileSync(path.join(out, entry.path)), bytes);
    assert.equal(entry.bytes, bytes.length);
    assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'));
  }
  fs.writeFileSync(source(example), 'new');
  const second = run();
  assert.notEqual(out, second.out);
  assert.equal(fs.readFileSync(path.join(out, example), 'utf8'), example);
  assert.equal(fs.readFileSync(path.join(second.out, example), 'utf8'), 'new');
});

test('wrong batches, unsafe IDs, extra arguments and missing ZIP cannot create a snapshot', t => {
  const { run, marker, source, cache } = fixture(t);
  assert.throws(() => run('other-folder'), /Usage/);
  marker(payload, 'other-batch');
  assert.throws(run, /batch mismatch/);
  for (const file of [portable, payload]) marker(file, '../outside');
  assert.throws(run, /Invalid release fingerprint/);
  fs.unlinkSync(source(zip));
  assert.throws(run, /ENOENT/);
  assert.equal(fs.existsSync(cache), false);
});

test('installer links and private state are rejected before copying', t => {
  const { run, source, base, cache } = fixture(t);
  const link = source('installer/payload/link');
  fs.linkSync(source(binary), link);
  assert.throws(run, /linked/);
  fs.unlinkSync(link);
  fs.symlinkSync(base, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(run, /linked/);
  fs.unlinkSync(link);
  fs.writeFileSync(source('installer/payload/config.env'), 'fixture');
  assert.throws(run, /private/);
  assert.equal(fs.existsSync(cache), false);
});
