import fs from 'node:fs';
import path from 'node:path';
import { isWorkspaceProtectedBasename } from '@codex-im-suite/contracts/windows-isolation';

export interface WorkspacePathAccess {
  allowedRoots: readonly string[];
  deniedRoots?: readonly string[];
  deniedBasenames?: ReadonlySet<string>;
}

function key(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function inside(candidate: string, roots: readonly string[]): boolean {
  const normalized = key(candidate);
  return roots.some((value) => {
    const root = key(value);
    return normalized === root || normalized.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
  });
}

function blockedName(value: string, access: WorkspacePathAccess): boolean {
  return value.split(/[\\/]+/).some((part) =>
    isWorkspaceProtectedBasename(part) || access.deniedBasenames?.has(part.toLowerCase()));
}

/** Apply path scope and protected names without touching the filesystem. */
export function getWorkspacePathPolicyError(candidate: string, access: WorkspacePathAccess): string | null {
  if (!inside(candidate, access.allowedRoots)) return 'path is outside allowed roots';
  if (inside(candidate, access.deniedRoots || [])) return 'path is inside a denied root';
  if (blockedName(candidate, access)) return 'path is blocked by local read policy';
  return null;
}

/** Runtime filesystem check; this does not replace an operating-system sandbox. */
export function getWorkspacePathError(candidate: string, access: WorkspacePathAccess, allowMissing = false): string | null {
  try {
    const policyError = getWorkspacePathPolicyError(candidate, access);
    if (policyError) return policyError;
    let existing = candidate;
    while (allowMissing && !fs.existsSync(existing)) {
      // A dangling link is not an absent output directory.
      if (fs.lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()) return 'path contains a dangling symbolic link';
      const parent = path.dirname(existing);
      if (parent === existing) return 'path has no existing parent';
      existing = parent;
    }
    const actual = fs.realpathSync.native(existing);
    const realRoots = (roots: readonly string[]) => roots.flatMap((root) => {
      try { return [fs.realpathSync.native(root)]; } catch { return []; }
    });
    if (!inside(actual, realRoots(access.allowedRoots))) return 'resolved path is outside allowed roots';
    if (inside(actual, realRoots(access.deniedRoots || []))) return 'resolved path is inside a denied root';
    if (blockedName(actual, access)) return 'resolved path is blocked by local read policy';
    return null;
  } catch {
    return 'path is unavailable or cannot be resolved safely';
  }
}
