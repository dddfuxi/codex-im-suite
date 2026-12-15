import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ManagedFileTransaction } from '../managed-file-transaction.js';

const roots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-managed-files-'));
  roots.push(root);
  const file = (name: string) => path.join(root, name);
  const repo = new ManagedFileTransaction(root, ['index.json', 'guide.md']);
  fs.writeFileSync(file('index.json'), 'before-index');
  fs.writeFileSync(file('guide.md'), '\ufeff手写 before-guide\r\n');
  return { root, file, repo };
}
afterEach(() => { while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });

it('rejects stale snapshots and preserves a noncooperating external edit', () => {
  const { file, repo } = fixture();
  assert.throws(() => repo.run(() => {
    fs.writeFileSync(file('index.json'), 'external-edit');
    return { result: 0, writes: new Map([['index.json', 'candidate']]) };
  }), /managed_file_conflict/);
  assert.equal(fs.readFileSync(file('index.json'), 'utf8'), 'external-edit');
});

it('refuses reentrant access while the domain writer is active', () => {
  const { root, repo } = fixture();
  repo.run(() => {
    const other = new ManagedFileTransaction(root, ['index.json', 'guide.md']);
    assert.throws(() => other.run(() => ({ result: true })), /managed_file_locked/);
    assert.throws(() => other.inspect(() => true), /managed_file_locked/);
    return { result: true };
  });
});

it('inspection detects concurrent edits without holding a lock or recovering a pending journal', () => {
  const { file, repo } = fixture();
  assert.throws(() => repo.inspect(snapshot => {
    assert.equal(snapshot.get('index.json'), 'before-index');
    assert.equal(fs.existsSync(file('.cti-file-transaction.lock')), false);
    fs.writeFileSync(file('index.json'), 'external edit');
  }), /managed_file_conflict/);
  const journal = JSON.stringify({ schema: 'cti-managed-files/v1', phase: 'prepared',
    changes: [{ name: 'index.json', before: 'before-index', after: 'external edit' }] });
  fs.writeFileSync(file('.cti-file-transaction.json'), journal);
  assert.throws(() => repo.inspect(() => assert.fail('pending transaction exposed to inspection')), /managed_file_recovery_required/);
  assert.equal(fs.readFileSync(file('index.json'), 'utf8'), 'external edit');
  assert.equal(fs.readFileSync(file('.cti-file-transaction.json'), 'utf8'), journal);
});

it('rejects invalid Unicode output before creating a journal or mutating files', () => {
  const { file, repo } = fixture();
  assert.throws(() => repo.run(() => ({ result: true, writes: new Map([['guide.md', '\ud800']]) })), /managed_file_invalid/);
  assert.equal(fs.existsSync(file('.cti-file-transaction.json')), false);
  assert.equal(fs.readFileSync(file('guide.md'), 'utf8'), '\ufeff手写 before-guide\r\n');
});

it('rejects undeclared targets and corrupt journals without rewriting user files', () => {
  const { file, repo } = fixture();
  assert.throws(() => repo.run(() => ({ result: true, writes: new Map([['../escape', 'bad']]) })), /managed_file_invalid/);
  for (const journal of ['{broken', JSON.stringify({ schema: 'cti-managed-files/v1', phase: 'prepared', changes: [{ name: '../escape', before: null, after: 'bad' }] })]) {
    fs.writeFileSync(file('.cti-file-transaction.json'), journal);
    assert.throws(() => repo.run(() => ({ result: true })), /managed_file_recovery_required/);
    assert.equal(fs.readFileSync(file('index.json'), 'utf8'), 'before-index');
    assert.equal(fs.readFileSync(file('.cti-file-transaction.json'), 'utf8'), journal);
  }
});

it('recovers a partially applied prepared journal and preserves exact BOM and CRLF bytes', () => {
  const { file, repo } = fixture();
  const before = fs.readFileSync(file('guide.md'), 'utf8');
  fs.writeFileSync(file('index.json'), 'after-index');
  fs.writeFileSync(file('guide.md'), 'after-guide');
  fs.writeFileSync(file('.cti-file-transaction.json'), JSON.stringify({
    schema: 'cti-managed-files/v1', phase: 'prepared', changes: [
      { name: 'index.json', before: 'before-index', after: 'after-index' },
      { name: 'guide.md', before, after: 'after-guide' },
    ],
  }));
  repo.run((snapshot) => {
    assert.equal(snapshot.get('index.json'), 'before-index');
    assert.equal(snapshot.get('guide.md'), before);
    return { result: true };
  });
  assert.deepEqual(fs.readFileSync(file('guide.md')), Buffer.from(before, 'utf8'));
  assert.equal(fs.existsSync(file('.cti-file-transaction.json')), false);
});

it('preserves committed results when only journal cleanup was interrupted', () => {
  const { file, repo } = fixture();
  fs.writeFileSync(file('index.json'), 'after-index');
  fs.writeFileSync(file('.cti-file-transaction.json'), JSON.stringify({
    schema: 'cti-managed-files/v1', phase: 'committed', changes: [{ name: 'index.json', before: 'before-index', after: 'after-index' }],
  }));
  assert.equal(repo.run((snapshot) => ({ result: snapshot.get('index.json') })), 'after-index');
});

it('does not roll back over a user edit discovered during recovery', () => {
  const { file, repo } = fixture();
  fs.writeFileSync(file('index.json'), 'user-edit');
  fs.writeFileSync(file('.cti-file-transaction.json'), JSON.stringify({
    schema: 'cti-managed-files/v1', phase: 'prepared', changes: [{ name: 'index.json', before: 'before-index', after: 'after-index' }],
  }));
  assert.throws(() => repo.run(() => ({ result: true })), /managed_file_recovery_required/);
  assert.equal(fs.readFileSync(file('index.json'), 'utf8'), 'user-edit');
});

it('recovers a real crashed writer only after its confirmed-dead lock is explicitly cleared', () => {
  const { root, file, repo } = fixture();
  const moduleUrl = pathToFileURL(path.resolve('src/managed-file-transaction.ts')).href;
  const script = file('crash-fixture.mjs');
  fs.writeFileSync(script, [
    `import fs from 'node:fs'; import { ManagedFileTransaction } from ${JSON.stringify(moduleUrl)};`,
    `const rename = fs.renameSync;`,
    `fs.renameSync = (from, to) => { rename(from, to); if (String(to) === ${JSON.stringify(file('index.json'))}) process.exit(73); };`,
    `new ManagedFileTransaction(${JSON.stringify(root)}, ['index.json','guide.md']).run(() => ({ result: true, writes: new Map([['index.json','after-index'],['guide.md','after-guide']]) }));`,
  ].join('\n'), 'utf8');
  const child = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), script], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(child.status, 73, child.stderr);
  assert.equal(fs.readFileSync(file('index.json'), 'utf8'), 'after-index');
  assert.throws(() => repo.run(() => ({ result: true })), /managed_file_locked/);
  // The fixture process is confirmed terminal. Production never auto-clears uncertain locks.
  fs.unlinkSync(file('.cti-file-transaction.lock'));
  assert.equal(repo.run((snapshot) => ({ result: snapshot.get('index.json') })), 'before-index');
});
