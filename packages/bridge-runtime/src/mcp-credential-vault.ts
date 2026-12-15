import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeUtf8TextAtomic } from './atomic-text-file.js';
import { runRuntimeProcess } from './runtime-process.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';

const PREFIX = 'cti-mcp-vault/v1\n';
const STAGED_PREFIX = 'cti-mcp-vault-staged/v1\n';
export const MAX_MCP_CREDENTIAL_BYTES = 8 * 1024;
const MAX_RECORD_BYTES = 32 * 1024;
const DIGEST = /^[a-f0-9]{64}$/u;

class McpCredentialVaultError extends Error {
  constructor(readonly code: 'unsupported' | 'invalid_root' | 'invalid_binding' | 'invalid_input' | 'read_failed' | 'write_failed' | 'activation_denied') {
    super(`mcp_credential_vault_${code}`);
  }
}

const DPAPI_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$data = $null
$result = $null
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  foreach ($p in $request.paths) {
    if (([IO.File]::GetAttributes([string]$p) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse_point' }
  }
  Add-Type -AssemblyName System.Security
  $entropy = [Convert]::FromBase64String($request.entropy)
  $data = [Convert]::FromBase64String($request.data)
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($request.action -ceq 'protect') {
    $result = [Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope)
  } elseif ($request.action -ceq 'unprotect') {
    $result = [Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope)
  } else { throw 'invalid_action' }
  [Console]::Out.Write([Convert]::ToBase64String($result))
} catch {
  [Console]::Error.WriteLine('mcp_vault_native_failed')
  exit 1
} finally {
  if ($null -ne $data) { [Array]::Clear($data, 0, $data.Length) }
  if ($null -ne $result) { [Array]::Clear($result, 0, $result.Length) }
}`;

export function resolveMcpCredentialVaultRoot(ctiHome = process.env.CTI_HOME ?? path.join(os.homedir(), '.claude-to-im')): string {
  if (!path.isAbsolute(ctiHome) || ctiHome.trim() !== ctiHome || ctiHome.includes('\0')
    || (process.platform === 'win32' && (path.parse(ctiHome).root.length <= 1 || /^\\\\[?.]\\/u.test(ctiHome)))) {
    throw new McpCredentialVaultError('invalid_root');
  }
  return path.resolve(ctiHome);
}

function comparePath(value: string): string { return process.platform === 'win32' ? value.toLowerCase() : value; }

function binding(ctiHome: string, id: string, key: string, kind: 'active' | 'staged' = 'active') {
  const root = resolveMcpCredentialVaultRoot(ctiHome);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(id) || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key)) {
    throw new McpCredentialVaultError('invalid_binding');
  }
  const dir = path.join(root, 'secrets', 'mcp-credentials');
  const slot = createHash('sha256').update(JSON.stringify([id, key])).digest('hex');
  // Preserve the active v1 pathname and entropy. Staged ciphertext cannot be used as an active v1 record.
  const prefix = kind === 'staged' ? STAGED_PREFIX : PREFIX;
  const entropy = createHash('sha256').update(JSON.stringify([prefix, comparePath(root), id, key])).digest('base64');
  return { root, dir, file: path.join(dir, `${slot}${kind === 'staged' ? '.staged' : ''}.dpapi`), entropy, prefix };
}

function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'; }

function safeDirectory(directory: string): fs.Stats {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || comparePath(fs.realpathSync.native(directory)) !== comparePath(directory)) {
    throw new McpCredentialVaultError('read_failed');
  }
  return stat;
}

/** Walk the actual state root one component at a time. Only the two fixed child directories may be created. */
function checkDirectories(slot: ReturnType<typeof binding>, create = false): string[] | undefined {
  const volume = path.parse(slot.dir).root;
  const directories = [volume];
  for (const part of path.relative(volume, slot.dir).split(path.sep)) directories.push(path.join(directories.at(-1)!, part));
  for (const directory of directories) {
    try { safeDirectory(directory); } catch (error) {
      if (!isMissing(error)) throw error;
      if (!create) return undefined;
      if (directory !== slot.dir && directory !== path.dirname(slot.dir)) throw new McpCredentialVaultError('write_failed');
      try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
      safeDirectory(directory);
    }
  }
  return directories;
}

function singleRecord({ file, prefix }: ReturnType<typeof binding>): string | undefined {
  let before: fs.Stats;
  try { before = fs.lstatSync(file); } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < prefix.length + 5 || before.size > MAX_RECORD_BYTES
    || comparePath(fs.realpathSync.native(file)) !== comparePath(file)) {
    throw new McpCredentialVaultError('read_failed');
  }
  const fd = fs.openSync(file, 'r');
  const bytes = Buffer.allocUnsafe(before.size);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size
      || fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new McpCredentialVaultError('read_failed');
    const after = fs.lstatSync(file);
    if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size
      || after.mtimeMs !== before.mtimeMs) throw new McpCredentialVaultError('read_failed');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.startsWith(prefix) || !text.endsWith('\n')) throw new McpCredentialVaultError('read_failed');
    const encoded = text.slice(prefix.length, -1);
    if (!canonicalBase64(encoded)) throw new McpCredentialVaultError('read_failed');
    return encoded;
  } finally { fs.closeSync(fd); bytes.fill(0); }
}

function takeWriterLock(file: string) {
  const lock = `${file}.lock`;
  const fd = fs.openSync(lock, 'wx', 0o600);
  const ownsLock = () => {
    const own = fs.fstatSync(fd);
    const current = fs.lstatSync(lock);
    return current.isFile() && !current.isSymbolicLink() && current.nlink === 1 && current.ino === own.ino && current.dev === own.dev;
  };
  return {
    assertHeld() { if (!ownsLock()) throw new McpCredentialVaultError('write_failed'); },
    release() {
      let held = false;
      try { held = ownsLock(); } catch { /* An uncertain lock remains in place. */ }
      try { fs.closeSync(fd); if (held) fs.unlinkSync(lock); } catch { /* A later write must fail closed. */ }
    },
  };
}

function canonicalBase64(value: string): boolean {
  return value.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/u.test(value) && Buffer.from(value, 'base64').toString('base64') === value;
}

function validatedCredential(value: string): void {
  if (!value.trim() || /[\p{Cc}\p{Surrogate}]/u.test(value) || Buffer.byteLength(value, 'utf8') > MAX_MCP_CREDENTIAL_BYTES) {
    throw new McpCredentialVaultError('invalid_input');
  }
}

async function currentUserDpapi(action: 'protect' | 'unprotect', data: string, entropy: string, paths: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  if (process.platform !== 'win32') throw new McpCredentialVaultError('unsupported');
  const request = Buffer.from(JSON.stringify({ action, data, entropy, paths }), 'utf8');
  try {
    const result = await runRuntimeProcess({
      executable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(DPAPI_SCRIPT, 'utf16le').toString('base64')],
      cwd, signal, timeoutMs: 5000, maxOutputBytes: 48 * 1024, stdinBytes: request,
    });
    if (result.exitCode !== 0 || !canonicalBase64(result.stdout)) throw new McpCredentialVaultError(action === 'protect' ? 'write_failed' : 'read_failed');
    return result.stdout;
  } finally { request.fill(0); }
}

/** Internal transport only. No vault path, credential selection, or grant is inferred here. */
export async function unprotectCurrentUserText(ciphertext: string, entropy: string, signal?: AbortSignal): Promise<string> {
  if (ciphertext.length > MAX_RECORD_BYTES || !canonicalBase64(ciphertext)) throw new McpCredentialVaultError('invalid_input');
  const encoded = await currentUserDpapi('unprotect', ciphertext, Buffer.from(entropy, 'utf8').toString('base64'),
    [], process.env.SystemRoot || 'C:\\Windows', signal);
  const bytes = Buffer.from(encoded, 'base64');
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  finally { bytes.fill(0); }
}

async function unseal(slot: ReturnType<typeof binding>, encrypted: string, directories: string[], signal?: AbortSignal): Promise<string> {
  const encoded = await currentUserDpapi('unprotect', encrypted, slot.entropy, [...directories, slot.file], slot.dir, signal);
  const decoded = Buffer.from(encoded, 'base64');
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decoded); }
  finally { decoded.fill(0); }
}

async function decrypt(slot: ReturnType<typeof binding>, encrypted: string, directories: string[], signal?: AbortSignal): Promise<string> {
  const value = await unseal(slot, encrypted, directories, signal);
  validatedCredential(value);
  return value;
}

async function seal(slot: ReturnType<typeof binding>, value: string, existingPaths: string[], signal?: AbortSignal): Promise<string> {
  const plain = Buffer.from(value, 'utf8');
  try { return await currentUserDpapi('protect', plain.toString('base64'), slot.entropy, existingPaths, slot.dir, signal); }
  finally { plain.fill(0); }
}

function recordDigest(encrypted: string | undefined): string | null {
  return encrypted === undefined ? null : createHash('sha256').update(encrypted).digest('hex');
}

async function decodeStaged(slot: ReturnType<typeof binding>, encrypted: string, directories: string[], signal?: AbortSignal) {
  try {
    const data = parseStrictJsonObjectText(await unseal(slot, encrypted, directories, signal), 2);
    if (Object.keys(data).some(key => !['value', 'activeDigest', 'scopeDigest'].includes(key)) || typeof data.value !== 'string'
      || !(data.activeDigest === null || (typeof data.activeDigest === 'string' && DIGEST.test(data.activeDigest)))
      || !(data.scopeDigest === undefined || (typeof data.scopeDigest === 'string' && DIGEST.test(data.scopeDigest)))) throw new Error();
    validatedCredential(data.value);
    return { value: data.value, activeDigest: data.activeDigest, scopeDigest: data.scopeDigest };
  } catch { signal?.throwIfAborted(); throw new McpCredentialVaultError('read_failed'); }
}

function validateScope(scopeDigest: string | undefined) {
  if (scopeDigest !== undefined && (typeof scopeDigest !== 'string' || !DIGEST.test(scopeDigest))) {
    throw new McpCredentialVaultError('invalid_binding');
  }
}

function commitRecord(slot: ReturnType<typeof binding>, encrypted: string): void {
  if (slot.prefix.length + encrypted.length + 1 > MAX_RECORD_BYTES) throw new McpCredentialVaultError('write_failed');
  writeUtf8TextAtomic(slot.file, `${slot.prefix}${encrypted}\n`);
}

export async function readMcpCredentialVault(ctiHome: string, id: string, key: string, signal?: AbortSignal): Promise<string | undefined> {
  const slot = binding(ctiHome, id, key);
  try {
    signal?.throwIfAborted();
    const directories = checkDirectories(slot);
    if (!directories) return undefined;
    const encrypted = singleRecord(slot);
    return encrypted === undefined ? undefined : await decrypt(slot, encrypted, directories, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof McpCredentialVaultError) throw error;
    throw new McpCredentialVaultError('read_failed');
  }
}

/** Private pairing: callers must validate the exact effective service/key grant before writing. */
export async function writeMcpCredentialVault(ctiHome: string, id: string, key: string, value: string, signal?: AbortSignal): Promise<void> {
  const slot = binding(ctiHome, id, key);
  validatedCredential(value);
  if (process.platform !== 'win32') throw new McpCredentialVaultError('unsupported');
  let lock: ReturnType<typeof takeWriterLock> | undefined;
  try {
    signal?.throwIfAborted();
    const directories = checkDirectories(slot, true)!;
    lock = takeWriterLock(slot.file);
    const previous = singleRecord(slot);
    if (previous !== undefined) await decrypt(slot, previous, directories, signal);
    const encrypted = await seal(slot, value, directories, signal);
    signal?.throwIfAborted();
    if (!checkDirectories(slot) || singleRecord(slot) !== previous) {
      throw new McpCredentialVaultError('write_failed');
    }
    lock.assertHeld();
    commitRecord(slot, encrypted);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof McpCredentialVaultError) throw error;
    throw new McpCredentialVaultError('write_failed');
  } finally { lock?.release(); }
}

/** Reserve a replacement for the active revision reviewed during staging; existing active users are untouched. */
export async function stageMcpCredentialVault(ctiHome: string, id: string, key: string, value: string, signal?: AbortSignal,
  scopeDigest?: string): Promise<void> {
  const active = binding(ctiHome, id, key), staged = binding(ctiHome, id, key, 'staged');
  validatedCredential(value);
  validateScope(scopeDigest);
  if (process.platform !== 'win32') throw new McpCredentialVaultError('unsupported');
  let lock: ReturnType<typeof takeWriterLock> | undefined;
  try {
    signal?.throwIfAborted();
    const directories = checkDirectories(active, true)!;
    lock = takeWriterLock(active.file);
    const previousActive = singleRecord(active), previousStaged = singleRecord(staged);
    if (previousActive !== undefined) await decrypt(active, previousActive, directories, signal);
    if (previousStaged !== undefined) await decodeStaged(staged, previousStaged, directories, signal);
    const encrypted = await seal(staged, JSON.stringify({ value, activeDigest: recordDigest(previousActive), scopeDigest }), directories, signal);
    signal?.throwIfAborted();
    if (!checkDirectories(active) || singleRecord(active) !== previousActive || singleRecord(staged) !== previousStaged) {
      throw new McpCredentialVaultError('write_failed');
    }
    lock.assertHeld();
    commitRecord(staged, encrypted);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof McpCredentialVaultError) throw error;
    throw new McpCredentialVaultError('write_failed');
  } finally { lock?.release(); }
}

/** The caller owns authorization; a staged revision is immutable for this attempt and cannot replay across active rotations. */
export async function activateStagedMcpCredential(ctiHome: string, id: string, key: string, validate: () => boolean,
  signal?: AbortSignal, scopeDigest?: string): Promise<'rotated' | 'no_staged_credential'> {
  const active = binding(ctiHome, id, key), staged = binding(ctiHome, id, key, 'staged');
  validateScope(scopeDigest);
  if (process.platform !== 'win32') throw new McpCredentialVaultError('unsupported');
  let lock: ReturnType<typeof takeWriterLock> | undefined;
  const requireGrant = () => { if (validate() !== true) throw new McpCredentialVaultError('activation_denied'); };
  try {
    signal?.throwIfAborted();
    requireGrant();
    const directories = checkDirectories(active);
    if (!directories || singleRecord(staged) === undefined) return 'no_staged_credential';
    lock = takeWriterLock(active.file);
    const previousStaged = singleRecord(staged);
    if (previousStaged === undefined) return 'no_staged_credential';
    const previousActive = singleRecord(active);
    const candidate = await decodeStaged(staged, previousStaged, directories, signal);
    if (candidate.scopeDigest !== scopeDigest) throw new McpCredentialVaultError('activation_denied');
    const activeValue = previousActive === undefined ? undefined : await decrypt(active, previousActive, directories, signal);
    signal?.throwIfAborted();
    if (candidate.activeDigest !== recordDigest(previousActive) || candidate.value === activeValue) return 'no_staged_credential';
    const encrypted = await seal(active, candidate.value, directories, signal);
    signal?.throwIfAborted();
    requireGrant();
    signal?.throwIfAborted();
    if (!checkDirectories(active) || singleRecord(active) !== previousActive || singleRecord(staged) !== previousStaged) {
      throw new McpCredentialVaultError('write_failed');
    }
    lock.assertHeld();
    commitRecord(active, encrypted);
    return 'rotated';
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof McpCredentialVaultError) throw error;
    throw new McpCredentialVaultError('write_failed');
  } finally { lock?.release(); }
}
