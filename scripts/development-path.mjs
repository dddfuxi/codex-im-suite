import { fileURLToPath } from 'node:url';
import { archiveDirectory, developmentRoot, scratchDirectory } from './lib/development-paths.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const [kind = 'root', name, ...rest] = process.argv.slice(2);
if (rest.length || (kind === 'root' && name !== undefined)
    || !['root', 'scratch', 'archive'].includes(kind)) {
  throw new Error('Usage: node scripts/development-path.mjs [root | scratch [folder] | archive [folder]]');
}
const resolve = { root: developmentRoot, scratch: scratchDirectory, archive: archiveDirectory }[kind];
console.log(resolve(repo, name));
