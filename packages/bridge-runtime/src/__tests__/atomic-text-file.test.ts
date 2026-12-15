import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeUtf8TextAtomic } from '../atomic-text-file.js';

test('atomic writes preserve old bytes when Windows rename stays locked', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-atomic-'));
  const target = path.join(root, 'state.json');
  fs.writeFileSync(target, '{"previous":true}', 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('locked'), { code: 'EPERM' });
  });
  try {
    assert.throws(() => writeUtf8TextAtomic(target, '{"next":true}'), { code: 'EPERM' });
    assert.equal(fs.readFileSync(target, 'utf8'), '{"previous":true}');
    assert.deepEqual(fs.readdirSync(root), ['state.json']);
    assert.equal(rename.mock.callCount(), 6);
  } finally {
    rename.mock.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('atomic writes publish complete UTF-8 bytes after a transient lock', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-atomic-'));
  const target = path.join(root, 'state.json');
  fs.writeFileSync(target, 'before', 'utf8');
  const originalRename = fs.renameSync;
  let attempts = 0;
  const rename = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    if (++attempts === 1) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return originalRename(...args);
  });
  try {
    writeUtf8TextAtomic(target, '完整状态');
    assert.equal(fs.readFileSync(target, 'utf8'), '完整状态');
    assert.deepEqual(fs.readdirSync(root), ['state.json']);
  } finally {
    rename.mock.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
