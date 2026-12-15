import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeUtf8TextAtomic } from './atomic-text-file.js';

export class ManagedFileTransactionError extends Error {
  constructor(readonly code: 'invalid' | 'locked' | 'conflict' | 'read_failed' | 'write_failed' | 'recovery_required') {
    super(`managed_file_${code}`);
    this.name = 'ManagedFileTransactionError';
  }
}

interface Change { name: string; before: string | null; after: string | null }
interface Journal { schema: 'cti-managed-files/v1'; phase: 'prepared' | 'committed'; changes: Change[] }
const JOURNAL = '.cti-file-transaction.json';
const LOCK = '.cti-file-transaction.lock';
const MAX_BYTES = 32 * 1024 * 1024;
const digest = (text: string | null) => text === null ? null : crypto.createHash('sha256').update(text).digest('hex');

/** One fixed file domain. Transactional reads and mutations take the same cooperative lock.
 * Uncertain/stale locks fail closed; never remove a lock merely because it is old.
 * A retained journal is recovered only under the lock; inspectors reject it.
 */
export class ManagedFileTransaction {
  private readonly root: string;
  private readonly targets: Set<string>;

  constructor(root: string, names: readonly string[]) {
    if (!path.isAbsolute(root) || names.length === 0 || names.some((name) => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(name))) {
      throw new ManagedFileTransactionError('invalid');
    }
    fs.mkdirSync(root, { recursive: true });
    if (fs.lstatSync(root).isSymbolicLink()) throw new ManagedFileTransactionError('invalid');
    this.root = fs.realpathSync(root);
    this.targets = new Set(names);
  }

  private file(name: string): string {
    if (!this.targets.has(name) && name !== JOURNAL && name !== LOCK) throw new ManagedFileTransactionError('invalid');
    if (fs.realpathSync(this.root) !== this.root || fs.lstatSync(this.root).isSymbolicLink()) throw new ManagedFileTransactionError('conflict');
    return path.join(this.root, name);
  }

  private read(name: string): string | null {
    try {
      const target = this.file(name);
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw new ManagedFileTransactionError('read_failed');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(target));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error instanceof ManagedFileTransactionError ? error : new ManagedFileTransactionError('read_failed');
    }
  }

  private replace(name: string, text: string | null): void {
    const current = this.read(name); // Refuse links and invalid UTF-8 before replacement.
    if (current === text) return;
    if (text === null) fs.unlinkSync(this.file(name));
    else {
      if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new ManagedFileTransactionError('invalid');
      writeUtf8TextAtomic(this.file(name), text);
    }
  }

  private recover(): void {
    const raw = this.read(JOURNAL);
    if (raw === null) return;
    let journal: Journal;
    try {
      journal = JSON.parse(raw) as Journal;
      if (journal.schema !== 'cti-managed-files/v1' || !['prepared', 'committed'].includes(journal.phase)
        || !Array.isArray(journal.changes) || journal.changes.length > this.targets.size) throw new Error();
      const names = new Set<string>();
      for (const change of journal.changes) {
        if (!change || !this.targets.has(change.name) || names.has(change.name)
          || (change.before !== null && typeof change.before !== 'string')
          || (change.after !== null && typeof change.after !== 'string')) throw new Error();
        if ([change.before, change.after].some((text) => text !== null && Buffer.from(text, 'utf8').toString('utf8') !== text)) throw new Error();
        names.add(change.name);
        const current = this.read(change.name);
        if (journal.phase === 'committed' ? current !== change.after : current !== change.before && current !== change.after) throw new Error();
      }
    } catch { throw new ManagedFileTransactionError('recovery_required'); }
    try {
      if (journal.phase === 'prepared') {
        for (const change of journal.changes) this.replace(change.name, change.before);
      }
      fs.unlinkSync(this.file(JOURNAL));
    } catch { throw new ManagedFileTransactionError('recovery_required'); }
  }

  /** A separate read process must never strand the writer lock on cancellation. */
  inspect<T>(operation: (snapshot: ReadonlyMap<string, string | null>) => T): T {
    const idle = () => {
      if (fs.lstatSync(this.file(LOCK), { throwIfNoEntry: false })) throw new ManagedFileTransactionError('locked');
      if (fs.lstatSync(this.file(JOURNAL), { throwIfNoEntry: false })) throw new ManagedFileTransactionError('recovery_required');
    };
    idle();
    const snapshot = new Map([...this.targets].map(name => [name, this.read(name)]));
    idle();
    const result = operation(new Map(snapshot));
    idle();
    for (const [name, before] of snapshot) {
      if (this.read(name) !== before) throw new ManagedFileTransactionError('conflict');
    }
    idle();
    return result;
  }

  run<T>(operation: (snapshot: ReadonlyMap<string, string | null>) => { result: T; writes?: ReadonlyMap<string, string | null> }): T {
    const owner = JSON.stringify({ pid: process.pid, nonce: crypto.randomUUID() });
    let descriptor: number;
    try { descriptor = fs.openSync(this.file(LOCK), 'wx', 0o600); }
    catch (error) {
      throw new ManagedFileTransactionError((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'locked' : 'write_failed');
    }
    try {
      fs.writeFileSync(descriptor, owner, 'utf8');
      fs.fsyncSync(descriptor);
      this.recover();
      const snapshot = new Map([...this.targets].map((name) => [name, this.read(name)]));
      // The callback receives a separate map so it cannot change the before-images.
      const { result, writes } = operation(new Map(snapshot));
      if (!writes?.size) return result;
      const changes: Change[] = [];
      for (const [name, after] of writes) {
        if (!this.targets.has(name) || (after !== null && typeof after !== 'string')) throw new ManagedFileTransactionError('invalid');
        if (after !== null && Buffer.from(after, 'utf8').toString('utf8') !== after) throw new ManagedFileTransactionError('invalid');
        const before = snapshot.get(name)!;
        if (before !== after) changes.push({ name, before, after });
      }
      for (const [name, before] of snapshot) {
        if (digest(this.read(name)) !== digest(before)) throw new ManagedFileTransactionError('conflict');
      }
      if (changes.length === 0) return result;
      const journal: Journal = { schema: 'cti-managed-files/v1', phase: 'prepared', changes };
      this.replace(JOURNAL, JSON.stringify(journal));
      try {
        for (const change of changes) {
          if (this.read(change.name) !== change.before) throw new ManagedFileTransactionError('conflict');
          this.replace(change.name, change.after);
        }
        this.replace(JOURNAL, JSON.stringify({ ...journal, phase: 'committed' }));
      } catch (error) {
        this.recover();
        throw error instanceof ManagedFileTransactionError ? error : new ManagedFileTransactionError('write_failed');
      }
      // The committed journal is the commit point. Cleanup may be retried on the next access.
      try { fs.unlinkSync(this.file(JOURNAL)); } catch { /* Keep the committed journal. */ }
      return result;
    } catch (error) {
      throw error instanceof ManagedFileTransactionError ? error : new ManagedFileTransactionError('write_failed');
    } finally {
      fs.closeSync(descriptor);
      try { if (this.read(LOCK) === owner) fs.unlinkSync(this.file(LOCK)); } catch { /* Uncertain locks require explicit recovery. */ }
    }
  }
}
