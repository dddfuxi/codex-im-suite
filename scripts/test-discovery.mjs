import fs from 'node:fs';
import path from 'node:path';

/** Discover all colocated tests; a new subdirectory must never silently lose coverage. */
export function discoverTests(root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...discoverTests(target));
    else if (entry.isFile() && /\.test\.(?:ts|tsx|mjs|js)$/u.test(entry.name)) files.push(target);
  }
  return files.sort();
}
