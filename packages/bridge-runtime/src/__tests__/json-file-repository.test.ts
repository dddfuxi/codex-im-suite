import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { JsonFileRepository, JsonFileRepositoryError } from '../json-file-repository.js';

const roots: string[] = [];
const target = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-json-repository-'));
  roots.push(root);
  return path.join(root, 'state.json');
};
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

test('missing JSON starts empty and durable UTF-8 can be reloaded', () => {
  const file = target();
  const files = new JsonFileRepository();
  assert.deepEqual(files.read(file, {}), {});
  files.write(file, { title: '会话与身份' });
  assert.deepEqual(new JsonFileRepository().read(file, {}), { title: '会话与身份' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('malformed, wrong-container and invalid UTF-8 files never become writable empty state', () => {
  for (const bytes of [Buffer.from('{broken'), Buffer.from('[]'), Buffer.from('null'), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]) {
    const file = target();
    fs.writeFileSync(file, bytes);
    const files = new JsonFileRepository();
    assert.throws(() => files.read(file, {}), { code: 'json_invalid' });
    assert.throws(() => files.write(file, {}), { code: 'json_repository_blocked' });
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
});

test('a stale store cannot overwrite another writer and cannot reuse its mutated cache', () => {
  const file = target();
  const a = new JsonFileRepository();
  const b = new JsonFileRepository();
  a.read(file, {}); b.read(file, {});
  a.write(file, { a: true });
  assert.throws(() => b.write(file, { b: true }), { code: 'json_conflict' });
  assert.throws(() => b.read(file, {}), { code: 'json_repository_blocked' });
  assert.deepEqual(new JsonFileRepository().read(file, {}), { a: true });
});

test('corruption after loading is preserved when the cached writer tries to save', () => {
  const file = target();
  fs.writeFileSync(file, '{"old":true}', 'utf8');
  const files = new JsonFileRepository();
  files.read(file, {});
  fs.writeFileSync(file, 'damaged during runtime', 'utf8');
  assert.throws(() => files.write(file, { new: true }), { code: 'json_conflict' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'damaged during runtime');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('an existing unobserved file and an existing writer lock are never overwritten', () => {
  const file = target();
  fs.writeFileSync(file, '{"keep":true}', 'utf8');
  assert.throws(() => new JsonFileRepository().write(file, {}), { code: 'json_conflict' });
  const files = new JsonFileRepository();
  files.read(file, {});
  const lock = `${file}.write.lock`;
  const owner = JSON.stringify({ pid: process.pid, nonce: 'another-writer' });
  fs.writeFileSync(lock, owner, 'utf8');
  assert.throws(() => files.write(file, {}), { code: 'json_locked' });
  assert.equal(fs.readFileSync(lock, 'utf8'), owner);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"keep":true}');
});

test('non-file facts fail closed and fixed errors contain neither paths nor source bytes', () => {
  const file = target();
  fs.mkdirSync(file);
  const files = new JsonFileRepository();
  assert.throws(() => files.read(file, {}), (error: unknown) => {
    assert.ok(error instanceof JsonFileRepositoryError);
    assert.equal(error.code, 'json_read_failed');
    assert.doesNotMatch(error.message, /cti-json-repository|state.json/);
    return true;
  });
});
