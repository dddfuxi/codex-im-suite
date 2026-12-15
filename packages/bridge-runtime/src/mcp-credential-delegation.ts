import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { retryLockedFileOperation } from './atomic-text-file.js';
import { resolveMcpCredentialVaultRoot } from './mcp-credential-vault.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';

export type McpCredentialBinding = { id: string; bundledDigest: string; effectiveDigest: string };

type State = 'delegated' | 'restored';
type Action = 'delegate' | 'restore' | 'revoke';
type Identity = { path: string; stat: fs.BigIntStats };
type RecordSnapshot = { stat: fs.BigIntStats; text: string; binding: McpCredentialBinding; state: State; grantId: string };

const SCHEMA = 'cti-mcp-credential-delegation/v1';
const SERVICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const MAX_BYTES = 2048;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const canonical = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
const identityMatches = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const statMatches = (a: fs.BigIntStats, b: fs.BigIntStats) => identityMatches(a, b) && a.size === b.size
  && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

function validBinding(value: McpCredentialBinding): boolean {
  return typeof value?.id === 'string' && SERVICE_ID.test(value.id)
    && typeof value.bundledDigest === 'string' && DIGEST.test(value.bundledDigest)
    && typeof value.effectiveDigest === 'string' && DIGEST.test(value.effectiveDigest);
}

function bindingMatches(a: McpCredentialBinding, b: McpCredentialBinding): boolean {
  return a.id === b.id && a.bundledDigest === b.bundledDigest && a.effectiveDigest === b.effectiveDigest;
}

function slot(ctiHome: string, binding: McpCredentialBinding) {
  if (!validBinding(binding)) throw new Error('invalid_credential_delegation');
  const root = resolveMcpCredentialVaultRoot(ctiHome);
  const secretDirectory = path.join(root, 'secrets');
  const directory = path.join(secretDirectory, 'mcp-credentials');
  const file = path.join(directory, `delegation-${hash(binding.id)}.json`);
  return { directory, file, lock: `${file}.lock`, secretDirectory,
    rootDigest: hash(JSON.stringify([SCHEMA, canonical(root)])) };
}

function safePath(file: string): void {
  if (canonical(fs.realpathSync.native(file)) !== canonical(file)) throw new Error('credential_delegation_redirected');
}

function safeDirectory(directory: string): fs.BigIntStats | undefined {
  const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('credential_delegation_directory_invalid');
  safePath(directory);
  return stat;
}

function confirmDirectories(chain: readonly Identity[]): void {
  for (const expected of chain) {
    const actual = safeDirectory(expected.path);
    if (!actual || !identityMatches(actual, expected.stat)) throw new Error('credential_delegation_directory_changed');
  }
}

function directoryChain(target: ReturnType<typeof slot>, create: boolean): Identity[] | undefined {
  const volume = path.parse(target.directory).root;
  const parts = [volume];
  for (const part of path.relative(volume, target.directory).split(path.sep)) parts.push(path.join(parts.at(-1)!, part));
  const chain: Identity[] = [];
  for (const directory of parts) {
    let stat = safeDirectory(directory);
    if (!stat) {
      if (!create || (directory !== target.directory && directory !== target.secretDirectory)) return undefined;
      confirmDirectories(chain);
      try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error;
      }
      stat = safeDirectory(directory);
      if (!stat) throw new Error('credential_delegation_directory_missing');
    }
    chain.push({ path: directory, stat });
  }
  confirmDirectories(chain);
  return chain;
}

function requirePlainFile(file: string, stat: fs.BigIntStats): void {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('credential_delegation_file_invalid');
  safePath(file);
}

function readRecord(target: ReturnType<typeof slot>, id: string): RecordSnapshot | undefined {
  const before = fs.lstatSync(target.file, { bigint: true, throwIfNoEntry: false });
  if (!before) return undefined;
  requirePlainFile(target.file, before);
  if (before.size < 2n || before.size > BigInt(MAX_BYTES)) throw new Error('credential_delegation_file_invalid');
  const fd = fs.openSync(target.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !statMatches(before, opened)) throw new Error('credential_delegation_file_changed');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (n === 0) break;
      length += n;
    }
    const after = fs.lstatSync(target.file, { bigint: true });
    requirePlainFile(target.file, after);
    if (BigInt(length) !== opened.size || !statMatches(opened, after)
      || !statMatches(opened, fs.fstatSync(fd, { bigint: true }))) throw new Error('credential_delegation_file_changed');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    const record = parseStrictJsonObjectText(text, 1);
    const binding = { id: record.id, bundledDigest: record.bundledDigest, effectiveDigest: record.effectiveDigest } as McpCredentialBinding;
    if (Object.keys(record).length !== 7 || record.schema !== SCHEMA || record.rootDigest !== target.rootDigest
      || typeof record.grantId !== 'string' || !/^[a-f0-9]{32}$/u.test(record.grantId)
      || !validBinding(binding) || binding.id !== id || (record.state !== 'delegated' && record.state !== 'restored')) {
      throw new Error('credential_delegation_record_invalid');
    }
    return { stat: after, text, binding, state: record.state, grantId: record.grantId };
  } finally { fs.closeSync(fd); }
}

function confirmRecord(target: ReturnType<typeof slot>, id: string, previous: RecordSnapshot | undefined): void {
  const current = readRecord(target, id);
  if (previous ? !current || !statMatches(previous.stat, current.stat) || previous.text !== current.text : current) {
    throw new Error('credential_delegation_file_changed');
  }
}

function removeOwned(file: string, owner: fs.BigIntStats, chain: readonly Identity[]): void {
  try {
    confirmDirectories(chain);
    const current = fs.lstatSync(file, { bigint: true });
    requirePlainFile(file, current);
    if (identityMatches(owner, current)) fs.unlinkSync(file);
  } catch { /* Preserve any entry whose identity or directory is uncertain. */ }
}

/** This decision contains only binding metadata. It does not authorize secrets on its own. */
export function readMcpCredentialDelegationRecord(ctiHome: string, binding: McpCredentialBinding): { state: State; scopeDigest: string } | undefined {
  try {
    const target = slot(ctiHome, binding);
    const chain = directoryChain(target, false);
    if (!chain || fs.lstatSync(target.lock, { throwIfNoEntry: false })) return undefined;
    const record = readRecord(target, binding.id);
    confirmDirectories(chain);
    confirmRecord(target, binding.id, record);
    confirmDirectories(chain);
    if (fs.lstatSync(target.lock, { throwIfNoEntry: false })) return undefined;
    return record && bindingMatches(record.binding, binding)
      ? { state: record.state, scopeDigest: hash(JSON.stringify([record.grantId, binding.bundledDigest, binding.effectiveDigest])) }
      : undefined;
  } catch { return undefined; }
}

export function readMcpCredentialDelegation(ctiHome: string, binding: McpCredentialBinding): State | undefined {
  return readMcpCredentialDelegationRecord(ctiHome, binding)?.state;
}

/** Call only from trusted local administration or an authorized host operation. */
export function writeMcpCredentialDelegation(ctiHome: string, binding: McpCredentialBinding, action: Action): State | 'revoked' | undefined {
  try {
    if (action !== 'delegate' && action !== 'restore' && action !== 'revoke') return undefined;
    const target = slot(ctiHome, binding);
    const chain = directoryChain(target, action === 'delegate');
    if (!chain) return action === 'revoke' ? 'revoked' : undefined;
    const lock = fs.openSync(target.lock, 'wx', 0o600);
    let lockOwner: fs.BigIntStats | undefined;
    try {
      const owner = lockOwner = fs.fstatSync(lock, { bigint: true });
      const confirm = () => {
        confirmDirectories(chain);
        const current = fs.lstatSync(target.lock, { bigint: true });
        requirePlainFile(target.lock, current);
        if (!identityMatches(owner, current)) throw new Error('credential_delegation_lock_changed');
      };
      confirm();
      const previous = readRecord(target, binding.id);
      if (action === 'revoke') {
        if (previous) retryLockedFileOperation(() => {
          confirm();
          confirmRecord(target, binding.id, previous);
          fs.unlinkSync(target.file);
        });
        return 'revoked';
      }

      const matches = !!previous && bindingMatches(previous.binding, binding);
      if (action === 'restore' && !matches) return undefined;
      if (matches && (action === 'delegate' || previous.state === 'restored')) return previous.state;
      const state: State = action === 'delegate' ? 'delegated' : 'restored';
      const grantId = previous && matches ? previous.grantId : randomUUID().replaceAll('-', '');
      const text = JSON.stringify({ schema: SCHEMA, rootDigest: target.rootDigest, id: binding.id, grantId,
        bundledDigest: binding.bundledDigest, effectiveDigest: binding.effectiveDigest, state }) + '\n';
      const temporary = `${target.file}.${randomUUID()}.tmp`;
      confirm();
      const fd = fs.openSync(temporary, 'wx', 0o600);
      let temporaryOwner: fs.BigIntStats | undefined;
      try {
        let expectedStage: fs.BigIntStats;
        try {
          temporaryOwner = fs.fstatSync(fd, { bigint: true });
          fs.writeFileSync(fd, text, 'utf8');
          fs.fsyncSync(fd);
          expectedStage = fs.fstatSync(fd, { bigint: true });
        } finally { fs.closeSync(fd); }
        retryLockedFileOperation(() => {
          confirm();
          confirmRecord(target, binding.id, previous);
          const staged = fs.lstatSync(temporary, { bigint: true });
          requirePlainFile(temporary, staged);
          if (!statMatches(expectedStage, staged) || staged.size !== BigInt(Buffer.byteLength(text))) {
            throw new Error('credential_delegation_stage_changed');
          }
          fs.renameSync(temporary, target.file);
        });
        return state;
      } finally { if (temporaryOwner) removeOwned(temporary, temporaryOwner, chain); }
    } finally {
      fs.closeSync(lock);
      if (lockOwner) removeOwned(target.lock, lockOwner, chain);
    }
  } catch { return undefined; }
}
