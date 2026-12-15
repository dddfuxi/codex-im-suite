import fs from 'node:fs';
import path from 'node:path';

/** Shared by memory and isolation. Keep the failure type and limit under domain control. */
export function verifyUnredirectedPath(value: string, allowMissing: boolean, invalid: () => Error): void {
  try {
    if (!path.isAbsolute(value) || value.includes('\0') || (process.platform === 'win32' && (value.startsWith('\\\\') || value.slice(2).includes(':')))) throw new Error();
    const ancestors: string[] = [];
    for (let current = path.resolve(value); ; current = path.dirname(current)) {
      ancestors.push(current);
      if (path.dirname(current) === current) break;
    }
    // Verify each parent before touching a child path.
    for (const current of ancestors.reverse()) {
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat && !allowMissing) throw new Error();
      if (stat?.isSymbolicLink()) throw new Error();
      if (stat) {
        const actual = fs.realpathSync.native(current);
        const same = process.platform === 'win32' ? actual.toLowerCase() === current.toLowerCase() : actual === current;
        if (!same) throw new Error();
      }
    }
  } catch { throw invalid(); }
}

export function readBoundedRegularFile(file: string, maxBytes: number, invalid: () => Error): Buffer;
export function readBoundedRegularFile(file: string, maxBytes: number, invalid: () => Error, allowMissing: true): Buffer | null;
export function readBoundedRegularFile(file: string, maxBytes: number, invalid: () => Error, allowMissing = false): Buffer | null {
  verifyUnredirectedPath(file, allowMissing, invalid);
  const expected = fs.lstatSync(file, { bigint: true, throwIfNoEntry: !allowMissing });
  if (!expected) {
    if (allowMissing) return null;
    throw invalid();
  }
  if (!expected.isFile() || expected.nlink !== 1n || expected.size > BigInt(maxBytes)) throw invalid();
  const fd = fs.openSync(file, 'r');
  const matches = (stat: typeof expected) => stat.isFile() && stat.nlink === 1n && stat.size === expected.size
    && stat.ino === expected.ino && stat.dev === expected.dev && stat.mtimeNs === expected.mtimeNs;
  try {
    if (!matches(fs.fstatSync(fd, { bigint: true }))) throw invalid();
    const bytes = Buffer.alloc(Number(expected.size) + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
      if (!count) break;
      read += count;
    }
    if (BigInt(read) !== expected.size || !matches(fs.fstatSync(fd, { bigint: true }))) throw invalid();
    return bytes.subarray(0, read);
  } finally { fs.closeSync(fd); }
}
