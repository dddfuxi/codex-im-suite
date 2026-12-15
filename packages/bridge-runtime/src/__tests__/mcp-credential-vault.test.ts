import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  activateStagedMcpCredential, readMcpCredentialVault, resolveMcpCredentialVaultRoot, stageMcpCredentialVault, writeMcpCredentialVault,
} from '../mcp-credential-vault.js';

const serviceId = 'fictionalService';
const credentialKey = 'FICTIONAL_SERVICE_TOKEN';
const windowOnly = { skip: process.platform !== 'win32', timeout: 50_000 };

function newRoot(): string { return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cti-mcp-credential-vault-test-')); }
function vaultPath(root: string): string { return path.join(root, 'secrets', 'mcp-credentials'); }
function recordPath(root: string): string {
  const files = fs.readdirSync(vaultPath(root)).filter(file => /^[a-f0-9]{64}\.dpapi$/u.test(file));
  assert.equal(files.length, 1);
  return path.join(vaultPath(root), files[0]);
}

function stagedPath(root: string): string {
  const files = fs.readdirSync(vaultPath(root)).filter(file => /^[a-f0-9]{64}\.staged\.dpapi$/u.test(file));
  assert.equal(files.length, 1);
  return path.join(vaultPath(root), files[0]);
}

test('a missing MCP credential is read-only, and an invalid or redirected root cannot be opened', async () => {
  const root = newRoot();
  try {
    assert.throws(() => resolveMcpCredentialVaultRoot('relative-data-root'), /invalid_root/u);
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), undefined);
    assert.deepEqual(fs.readdirSync(root), []);
    await assert.rejects(readMcpCredentialVault(root, '../invalid', credentialKey), /invalid_binding/u);
    const real = fs.mkdirSync(path.join(root, 'elsewhere'), { recursive: true })!;
    fs.symlinkSync(real, path.join(root, 'secrets'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(readMcpCredentialVault(root, serviceId, credentialKey), /read_failed/u);
    assert.deepEqual(fs.readdirSync(real), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Windows current-user DPAPI preserves the exact value, binds it to the vault root and rotates atomically', windowOnly, async () => {
  const root = newRoot();
  const other = newRoot();
  const first = '  合成夹具:/+!Q=α  ';
  const second = 'fixture-only:rotation/%';
  try {
    await writeMcpCredentialVault(root, serviceId, credentialKey, first);
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), first);
    assert.equal(await readMcpCredentialVault(root, 'differentService', credentialKey), undefined);
    const slot = recordPath(root);
    const bytes = fs.readFileSync(slot, 'utf8');
    assert.match(bytes, /^cti-mcp-vault\/v1\n[A-Za-z0-9+/=]+\n$/u);
    assert.ok(!bytes.includes(first));
    assert.ok(!bytes.includes(Buffer.from(first, 'utf8').toString('base64')));

    fs.mkdirSync(vaultPath(other), { recursive: true });
    fs.copyFileSync(slot, path.join(vaultPath(other), path.basename(slot)));
    await assert.rejects(readMcpCredentialVault(other, serviceId, credentialKey), /read_failed/u);

    await writeMcpCredentialVault(root, serviceId, credentialKey, second);
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), second);
    assert.notEqual(fs.readFileSync(recordPath(root), 'utf8'), bytes);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('hard links, corrupt records and an active writer lock cannot be read or overwritten', windowOnly, async () => {
  const root = newRoot();
  try {
    await writeMcpCredentialVault(root, serviceId, credentialKey, 'fixture-only:initial');
    const slot = recordPath(root);
    const additional = path.join(root, 'link');
    fs.linkSync(slot, additional);
    await assert.rejects(readMcpCredentialVault(root, serviceId, credentialKey), /read_failed/u);
    await assert.rejects(writeMcpCredentialVault(root, serviceId, credentialKey, 'fixture-only:replacement'), /read_failed/u);
    fs.unlinkSync(additional);
    const lock = `${slot}.lock`;
    fs.writeFileSync(lock, '', { flag: 'wx' });
    await assert.rejects(writeMcpCredentialVault(root, serviceId, credentialKey, 'fixture-only:replacement'), /write_failed/u);
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), 'fixture-only:initial');
    fs.unlinkSync(lock);
    fs.writeFileSync(slot, 'cti-mcp-vault/v1\nYm9ndXM=\n');
    await assert.rejects(readMcpCredentialVault(root, serviceId, credentialKey), /read_failed/u);
    await assert.rejects(writeMcpCredentialVault(root, serviceId, credentialKey, 'fixture-only:replacement'), /read_failed/u);
    assert.equal(fs.readFileSync(slot, 'utf8'), 'cti-mcp-vault/v1\nYm9ndXM=\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('staged DPAPI is quarantined from active readers until commit, then retained without replaying across subsequent rotations', windowOnly, async () => {
  const root = newRoot();
  const fake = '准备件:fixture-83c82/+%';
  try {
    assert.equal(await activateStagedMcpCredential(root, serviceId, credentialKey, () => true), 'no_staged_credential');
    assert.deepEqual(fs.readdirSync(root), []);
    await stageMcpCredentialVault(root, serviceId, credentialKey, fake);
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), undefined);
    const sealed = fs.readFileSync(stagedPath(root), 'utf8');
    assert.match(sealed, /^cti-mcp-vault-staged\/v1\n[A-Za-z0-9+/=]+\n$/u);
    assert.ok(!sealed.includes(fake) && !sealed.includes(Buffer.from(fake, 'utf8').toString('base64')));

    let checks = 0;
    assert.equal(await activateStagedMcpCredential(root, serviceId, credentialKey, () => (++checks > 0)), 'rotated');
    assert.equal(checks, 2);
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), fake);
    const active = fs.readFileSync(recordPath(root), 'utf8');
    assert.equal(await activateStagedMcpCredential(root, serviceId, credentialKey, () => true), 'no_staged_credential');
    assert.equal(fs.readFileSync(recordPath(root), 'utf8'), active);
    assert.equal(fs.readFileSync(stagedPath(root), 'utf8'), sealed);

    await writeMcpCredentialVault(root, serviceId, credentialKey, 'fixture:new-active');
    assert.equal(await activateStagedMcpCredential(root, serviceId, credentialKey, () => true), 'no_staged_credential');
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), 'fixture:new-active');
    assert.equal(fs.readFileSync(stagedPath(root), 'utf8'), sealed);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('activation revalidates the grant and the sealed staged preimage, and shares the direct writer lock', windowOnly, async () => {
  const root = newRoot();
  try {
    await writeMcpCredentialVault(root, serviceId, credentialKey, 'fixture:active-before');
    const slot = recordPath(root);
    const before = fs.readFileSync(slot, 'utf8');
    await stageMcpCredentialVault(root, serviceId, credentialKey, 'fixture:old-staged');
    const oldSealed = fs.readFileSync(stagedPath(root), 'utf8');
    await stageMcpCredentialVault(root, serviceId, credentialKey, 'fixture:reviewed-staged');
    const staged = stagedPath(root);
    const reviewed = fs.readFileSync(staged, 'utf8');

    let checks = 0;
    await assert.rejects(activateStagedMcpCredential(root, serviceId, credentialKey, () => (++checks === 1)), /activation_denied/u);
    assert.equal(checks, 2);
    assert.equal(fs.readFileSync(slot, 'utf8'), before);
    assert.equal(fs.readFileSync(staged, 'utf8'), reviewed);

    checks = 0;
    await assert.rejects(activateStagedMcpCredential(root, serviceId, credentialKey, () => {
      if (++checks === 2) fs.writeFileSync(staged, oldSealed);
      return true;
    }), /write_failed/u);
    assert.equal(fs.readFileSync(slot, 'utf8'), before);
    fs.writeFileSync(staged, reviewed);

    // Correct-looking active version text cannot turn the differently bound DPAPI blob active.
    fs.writeFileSync(slot, reviewed.replace('cti-mcp-vault-staged/v1', 'cti-mcp-vault/v1'));
    await assert.rejects(readMcpCredentialVault(root, serviceId, credentialKey), /read_failed/u);
    fs.writeFileSync(slot, before);

    const rotating = activateStagedMcpCredential(root, serviceId, credentialKey, () => true);
    await assert.rejects(stageMcpCredentialVault(root, serviceId, credentialKey, 'fixture:concurrent-stage'), /write_failed/u);
    assert.equal(await rotating, 'rotated');
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), 'fixture:reviewed-staged');
    assert.equal(fs.readFileSync(staged, 'utf8'), reviewed);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a staged record is valid only for its sealed delegation snapshot', windowOnly, async () => {
  const root = newRoot();
  const first = 'a'.repeat(64), second = 'b'.repeat(64);
  try {
    await writeMcpCredentialVault(root, serviceId, credentialKey, 'fixture:before-scope');
    const before = fs.readFileSync(recordPath(root), 'utf8');
    await assert.rejects(stageMcpCredentialVault(root, serviceId, credentialKey, 'fixture:invalid', undefined, 'A'.repeat(64)), /invalid_binding/u);
    await stageMcpCredentialVault(root, serviceId, credentialKey, 'fixture:first-scope', undefined, first);
    for (const scope of [second, undefined]) {
      await assert.rejects(activateStagedMcpCredential(root, serviceId, credentialKey, () => true, undefined, scope), /activation_denied/u);
    }
    assert.equal(fs.readFileSync(recordPath(root), 'utf8'), before);

    await stageMcpCredentialVault(root, serviceId, credentialKey, 'fixture:second-scope', undefined, second);
    await assert.rejects(activateStagedMcpCredential(root, serviceId, credentialKey, () => true, undefined, first), /activation_denied/u);
    assert.equal(fs.readFileSync(recordPath(root), 'utf8'), before);
    assert.equal(await activateStagedMcpCredential(root, serviceId, credentialKey, () => true, undefined, second), 'rotated');
    assert.equal(await readMcpCredentialVault(root, serviceId, credentialKey), 'fixture:second-scope');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
