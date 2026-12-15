// Prepare only. This recipe cannot publish, modify the installed app or select a target path.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const readArchive = file => fs.readFileSync(archiveInput(root, file, { allowLegacy: true }));
const read = file => fs.readFileSync(path.join(root, file));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const esbuild = createRequire(path.join(root, 'packages/bridge-runtime/scripts/build.js'))('esbuild').version;
if (esbuild !== '0.25.12') throw new Error('Use the reviewed Runtime build toolchain.');
const baseline = readArchive('suite210/candidate/dist/daemon.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
const recipeBytes = read('scripts/lib/reviewed-daemon-300.json').toString('utf8').replaceAll('\r\n', '\n');
if (digest(built) !== 'eb7586d03efefd9441d97f6c1c066fcdd3812ad81ef03021714bc241255060d5'
  || digest(recipeBytes) !== '7de15b43d9b323f8dc2cf0dffff8002552fe2c1dcf659e95c790ca828583f69c') {
  throw new Error('Unexpected 3.0.0 development build or release recipe.');
}
const recipe = JSON.parse(recipeBytes);
const sources = Object.entries(recipe.sources).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
// Regions contain unique anchors in the pinned 2.1.0 bundle. Each edit is a
// byte offset, removed length, and ordered slices of the pinned development
// build. Literal glue is limited to reviewed imports, wrappers and local names.
const changes = recipe.regions.map(([id, start, end, edits]) => {
  const parts = [];
  let cursor = start;
  for (const [offset, length, ...pieces] of edits) {
    if (offset < cursor || length < 0 || offset + length > end) throw new Error('Invalid region: ' + id);
    parts.push(baseline.subarray(cursor, offset));
    for (const piece of pieces) {
      parts.push(typeof piece === 'string' ? Buffer.from(piece) : built.subarray(piece[0], piece[0] + piece[1]));
    }
    cursor = offset + length;
  }
  parts.push(baseline.subarray(cursor, end));
  return { id, before: baseline.toString('utf8', start, end), after: Buffer.concat(parts).toString('utf8') };
});
const { code, review } = createReviewedDaemonCandidate({
  baseline: baseline.toString('utf8'), expectedSha256: '57f144b1cd0ce774526acae315ae1e41972e5bc0a054d4735c48c67ce8899734',
  changes, sources, toolchain: { esbuild },
});
if (review.candidate !== 'd78e2f59cee60089500e565e2f186663925cb77783e7a0c0f27d26d28dae89aa'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.0.0 output or companion inventory changed.');
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite300/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite300/review.json', JSON.stringify({
  version: '3.0.0', built: digest(built), recipe: digest(recipeBytes), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
