import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  readMcpCredentialDelegation, writeMcpCredentialDelegation, type McpCredentialBinding,
} from '../mcp-credential-delegation.js';

const binding: McpCredentialBinding = { id: 'SyntheticMcp', bundledDigest: '1'.repeat(64), effectiveDigest: '2'.repeat(64) };
const nextEffective = { ...binding, effectiveDigest: '3'.repeat(64) };
const fixturePrefix = 'cti-mcp-delegation-test-';
const tempRoot = fs.realpathSync.native(os.tmpdir());
const root = () => fs.mkdtempSync(path.join(tempRoot, fixturePrefix));
const directory = (home: string) => path.join(home, 'secrets', 'mcp-credentials');

function clean(home: string): void {
  assert.equal(path.dirname(home), tempRoot);
  assert.ok(path.basename(home).startsWith(fixturePrefix));
  fs.rmSync(home, { recursive: true, force: true });
}

function recordPath(home: string): string {
  const files = fs.readdirSync(directory(home));
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^delegation-[a-f0-9]{64}\.json$/u);
  return path.join(directory(home), files[0]!);
}

test('restore requires exact local delegation, owner can replace a changed grant and revoke without the old digest', t => {
  const home = root();
  t.after(() => clean(home));
  assert.equal(readMcpCredentialDelegation(home, binding), undefined);
  assert.equal(writeMcpCredentialDelegation(home, binding, 'restore'), undefined);
  assert.deepEqual(fs.readdirSync(home), []);

  assert.equal(writeMcpCredentialDelegation(home, binding, 'delegate'), 'delegated');
  assert.equal(readMcpCredentialDelegation(home, binding), 'delegated');
  assert.equal(readMcpCredentialDelegation(home, { ...binding, id: binding.id.toLowerCase() }), undefined);
  assert.equal(writeMcpCredentialDelegation(home, nextEffective, 'restore'), undefined);
  assert.equal(writeMcpCredentialDelegation(home, binding, 'restore'), 'restored');
  assert.equal(writeMcpCredentialDelegation(home, binding, 'delegate'), 'restored');
  assert.equal(readMcpCredentialDelegation(home, binding), 'restored');
  assert.equal(readMcpCredentialDelegation(home, { ...binding, bundledDigest: '4'.repeat(64) }), undefined);
  assert.equal(readMcpCredentialDelegation(home, nextEffective), undefined);
  assert.equal(writeMcpCredentialDelegation(home, nextEffective, 'delegate'), 'delegated');
  assert.equal(readMcpCredentialDelegation(home, nextEffective), 'delegated');
  assert.equal(readMcpCredentialDelegation(home, binding), undefined);

  const file = recordPath(home);
  assert.equal(writeMcpCredentialDelegation(home, binding, 'revoke'), 'revoked');
  assert.equal(fs.existsSync(file), false);
  assert.equal(writeMcpCredentialDelegation(home, binding, 'revoke'), 'revoked');
  assert.equal(readMcpCredentialDelegation(home, nextEffective), undefined);
});

test('unsafe roots, wrong-root records, and linked or locked entries cannot grant or change authority', t => {
  const home = root(), otherHome = root();
  t.after(() => { clean(home); clean(otherHome); });
  assert.equal(writeMcpCredentialDelegation('relative', binding, 'delegate'), undefined);
  assert.equal(writeMcpCredentialDelegation(home, { ...binding, id: '../invalid' }, 'delegate'), undefined);
  fs.mkdirSync(path.join(otherHome, 'unmanaged'));
  const redirected = path.join(home, 'secrets');
  fs.symlinkSync(path.join(otherHome, 'unmanaged'), redirected, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(writeMcpCredentialDelegation(home, binding, 'delegate'), undefined);
  assert.deepEqual(fs.readdirSync(path.join(otherHome, 'unmanaged')), []);
  fs.unlinkSync(redirected);

  assert.equal(writeMcpCredentialDelegation(home, binding, 'delegate'), 'delegated');
  const file = recordPath(home);
  fs.mkdirSync(directory(otherHome), { recursive: true });
  fs.copyFileSync(file, path.join(directory(otherHome), path.basename(file)));
  assert.equal(readMcpCredentialDelegation(otherHome, binding), undefined);

  const alias = path.join(home, 'other-linked-file.json');
  fs.linkSync(file, alias);
  assert.equal(readMcpCredentialDelegation(home, binding), undefined);
  assert.equal(writeMcpCredentialDelegation(home, binding, 'revoke'), undefined);
  assert.equal(fs.statSync(file).nlink, 2);
  fs.unlinkSync(alias);

  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'in progress', { flag: 'wx' });
  assert.equal(readMcpCredentialDelegation(home, binding), undefined);
  assert.equal(writeMcpCredentialDelegation(home, binding, 'restore'), undefined);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'in progress');
  fs.unlinkSync(lock);
  assert.equal(readMcpCredentialDelegation(home, binding), 'delegated');
});

test('malformed and duplicate-key delegation records fail closed without replacement', t => {
  const home = root();
  t.after(() => clean(home));
  assert.equal(writeMcpCredentialDelegation(home, binding, 'delegate'), 'delegated');
  const file = recordPath(home);
  const original = fs.readFileSync(file, 'utf8');
  for (const malformed of [
    Buffer.from(original.replace('"state":"delegated"', '"state":"restored","state":"delegated"')),
    Buffer.from(original.replace('"state":"delegated"', '"unexpected":true,"state":"delegated"')),
    Buffer.from([0x7b, 0xc0, 0xaf, 0x7d]),
  ]) {
    fs.writeFileSync(file, malformed);
    assert.equal(readMcpCredentialDelegation(home, binding), undefined);
    assert.equal(writeMcpCredentialDelegation(home, binding, 'delegate'), undefined);
    assert.deepEqual(fs.readFileSync(file), malformed);
  }
});
