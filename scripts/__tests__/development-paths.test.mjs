import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveDirectory, archiveInput, developmentRoot, putArchive, scratchDirectory } from '../lib/development-paths.mjs';

const windows = process.platform === 'win32';
const cacheKey = windows ? 'LOCALAPPDATA' : 'XDG_CACHE_HOME';

function fixture(t) {
  const previous = process.env[cacheKey];
  const temp = fs.realpathSync.native(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, 'suite-dev-paths-'));
  const repo = path.join(base, 'repo with spaces');
  const cache = path.join(base, 'new-cache');
  t.after(() => {
    if (previous === undefined) delete process.env[cacheKey];
    else process.env[cacheKey] = previous;
    assert.equal(path.dirname(fs.realpathSync.native(base)), temp);
    assert.ok(path.basename(base).startsWith('suite-dev-paths-'));
    fs.rmSync(base, { recursive: true });
  });
  fs.mkdirSync(repo);
  process.env[cacheKey] = cache;
  return { base, repo, cache };
}

test('same physical checkout has one root; separate checkouts and scratch stay independent', t => {
  const { repo, cache, base } = fixture(t);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(repo, alias, windows ? 'junction' : 'dir');
  const id = createHash('sha256').update(windows ? repo.toLowerCase() : repo).digest('hex').slice(0, 12);
  const root = path.join(cache, 'CodexImSuite', 'development', id);
  assert.equal(developmentRoot(repo + path.sep), root);
  assert.equal(developmentRoot(alias), root);
  assert.notEqual(developmentRoot(tempRepo(base)), root);
  assert.equal(fs.existsSync(cache), false);
  const scratch = scratchDirectory(repo, 'proof/staging');
  assert.equal(scratch, path.join(root, 'scratch', 'proof', 'staging'));
  assert.equal(fs.statSync(scratch).isDirectory(), true);
  assert.equal(archiveDirectory(repo), path.join(root, 'archive'));
  assert.deepEqual(fs.readdirSync(repo), []);
});

function tempRepo(base) {
  const checkout = path.join(base, 'another');
  fs.mkdirSync(checkout);
  return checkout;
}

test('legacy inputs are opt-in and stop at the first archive for that release', t => {
  const { repo, cache } = fixture(t);
  const name = 'suite340/modern-before/main.ts';
  const source = path.join(repo, 'tmp', name);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'old');
  assert.throws(() => archiveInput(repo, name), { code: 'ENOENT' });
  assert.equal(archiveInput(repo, name, { allowLegacy: true }), source);
  assert.equal(fs.existsSync(cache), false);
  putArchive(repo, 'suite350/review.json', '{}');
  assert.equal(archiveInput(repo, name, { allowLegacy: true }), source);
  archiveDirectory(repo, 'suite340');
  assert.throws(() => archiveInput(repo, name, { allowLegacy: true }), { code: 'ENOENT' });
  const file = putArchive(repo, name, 'new');
  assert.equal(archiveInput(repo, name, { allowLegacy: true }), file);
  assert.equal(fs.readFileSync(source, 'utf8'), 'old');
});

test('candidate reruns confirm bytes, reject conflicts and never write through a hard link', t => {
  const { repo } = fixture(t);
  const name = 'suite350/candidate/dist/daemon.mjs';
  const file = putArchive(repo, name, 'verified');
  assert.equal(putArchive(repo, name, Buffer.from('verified')), file);
  assert.throws(() => putArchive(repo, name, 'unexpected'), /conflicting/);
  fs.linkSync(file, path.join(repo, 'other'));
  assert.throws(() => archiveInput(repo, name), /linked/);
  assert.throws(() => putArchive(repo, name, 'verified'), /linked/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'verified');
  assert.equal(fs.existsSync(path.join(repo, 'tmp')), false);
});

test('bad or in-tree cache roots, traversal, drive, device and stream paths fail closed', t => {
  const { repo, cache } = fixture(t);
  for (const invalid of ['../file', './file', '/tmp/file', 'C:/file', 'dir\\file', 'a//b', 'dir./file', 'con.txt', 'data:alt']) {
    assert.throws(() => scratchDirectory(repo, invalid), /Invalid/);
    assert.throws(() => putArchive(repo, invalid, ''), /Invalid/);
    assert.throws(() => archiveInput(repo, invalid, { allowLegacy: true }), /Invalid/);
  }
  assert.equal(fs.existsSync(cache), false);
  process.env[cacheKey] = 'relative';
  assert.throws(() => developmentRoot(repo), /absolute/);
  process.env[cacheKey] = path.join(repo, 'storage');
  assert.throws(() => scratchDirectory(repo), /outside/);
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('redirected cache ancestors and archive or legacy parents cannot supply files or receive writes', t => {
  const { repo, base, cache } = fixture(t);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  const link = windows ? 'junction' : 'dir';
  fs.symlinkSync(outside, path.join(repo, 'tmp'), link);
  assert.throws(() => archiveInput(repo, 'suite300/source', { allowLegacy: true }), /redirected/);
  fs.symlinkSync(outside, cache, link);
  assert.throws(() => scratchDirectory(repo, 'new/output'), /redirected/);
  fs.unlinkSync(cache);
  fs.symlinkSync(outside, path.join(archiveDirectory(repo), 'suite300'), link);
  assert.throws(() => archiveInput(repo, 'suite300/source', { allowLegacy: true }), /redirected/);
  assert.throws(() => putArchive(repo, 'suite300/output/data', 'no'), /redirected/);
  assert.deepEqual(fs.readdirSync(outside), []);
});
