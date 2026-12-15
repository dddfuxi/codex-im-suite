import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeUtf8TextAtomic } from './atomic-text-file.js';

export type JsonFileFailureCode = 'json_read_failed' | 'json_invalid' | 'json_conflict' | 'json_locked' | 'json_write_failed' | 'json_repository_blocked';

/** Fixed diagnostics: callers must never expose filesystem paths or original JSON. */
export class JsonFileRepositoryError extends Error {
  constructor(readonly code: JsonFileFailureCode) { super(code); this.name = 'JsonFileRepositoryError'; }
}

const digest = (bytes: Buffer | null): string | null => bytes === null ? null : crypto.createHash('sha256').update(bytes).digest('hex');

function readBytes(filePath: string): Buffer | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new JsonFileRepositoryError('json_read_failed');
    return fs.readFileSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new JsonFileRepositoryError('json_read_failed');
  }
}

function matchesContainer(value: unknown, fallback: unknown): boolean {
  if (Array.isArray(fallback)) return Array.isArray(value);
  if (fallback === null || (typeof fallback === 'object' && fallback !== null)) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
  return typeof value === typeof fallback;
}

/**
 * One reader/writer owns its observed versions. Missing files may start empty;
 * unreadable or malformed files never do. A failed writer must be recreated
 * from durable state before retrying, since its caller may have mutated caches.
 * All cooperating writers use the same exclusive lock and compare base hashes.
 */
export class JsonFileRepository {
  private versions = new Map<string, string | null>();
  private blocked = false;

  read<T>(filePath: string, fallback: T, validate?: (value: unknown) => boolean): T {
    if (this.blocked) throw new JsonFileRepositoryError('json_repository_blocked');
    const target = path.resolve(filePath);
    try {
      const bytes = readBytes(target);
      if (bytes === null) { this.versions.set(target, null); return fallback; }
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw new JsonFileRepositoryError('json_invalid'); }
      if (!matchesContainer(value, fallback) || (validate && !validate(value))) throw new JsonFileRepositoryError('json_invalid');
      this.versions.set(target, digest(bytes));
      return value as T;
    } catch (error) {
      this.blocked = true;
      throw error instanceof JsonFileRepositoryError ? error : new JsonFileRepositoryError('json_read_failed');
    }
  }

  write(filePath: string, value: unknown): void {
    if (this.blocked) throw new JsonFileRepositoryError('json_repository_blocked');
    const target = path.resolve(filePath);
    const lockPath = `${target}.write.lock`;
    let descriptor: number | undefined;
    const owner = JSON.stringify({ pid: process.pid, nonce: crypto.randomUUID() });
    try {
      const text = JSON.stringify(value, null, 2);
      if (typeof text !== 'string') throw new JsonFileRepositoryError('json_invalid');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try { descriptor = fs.openSync(lockPath, 'wx', 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new JsonFileRepositoryError('json_locked');
        throw error;
      }
      fs.writeFileSync(descriptor, owner, 'utf8');
      fs.fsyncSync(descriptor);
      // A new destination must be absent until explicitly read by this owner.
      const expected = this.versions.get(target) ?? null;
      if (digest(readBytes(target)) !== expected) throw new JsonFileRepositoryError('json_conflict');
      writeUtf8TextAtomic(target, text);
      this.versions.set(target, digest(Buffer.from(text, 'utf8')));
    } catch (error) {
      this.blocked = true;
      throw error instanceof JsonFileRepositoryError ? error : new JsonFileRepositoryError('json_write_failed');
    } finally {
      if (descriptor !== undefined) {
        fs.closeSync(descriptor);
        try {
          const stat = fs.lstatSync(lockPath);
          if (stat.isFile() && !stat.isSymbolicLink() && fs.readFileSync(lockPath, 'utf8') === owner) fs.unlinkSync(lockPath);
        } catch { /* Keep an uncertain lock for explicit recovery; never unlink another writer. */ }
      }
    }
  }
}
