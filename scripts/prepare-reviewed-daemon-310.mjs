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
const baseline = readArchive('suite301/candidate/dist/daemon.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
const recipeBytes = read('scripts/lib/reviewed-daemon-310.json').toString('utf8').replaceAll('\r\n', '\n');
if (digest(built) !== '50965f8ab7bd5ed6323a35deac6ddc52868bee5b134e3d6ffccf42ed9fd71b05'
  || digest(recipeBytes) !== '7d403f5405db9c0fa9bed44345e6d75947b8bc3a741f524d59e5bed48fbd4d63') {
  throw new Error('Unexpected 3.1.0 development build or release recipe.');
}
const recipe = JSON.parse(recipeBytes);
const sources = Object.entries(recipe.sources).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
// Regions contain unique anchors in the pinned 3.0.1 bundle. Each edit is a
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
  baseline: baseline.toString('utf8'), expectedSha256: 'a21a6d52720003119b690e378bc83d8a8f8d38123a600207caf6cc76163e7944',
  changes, sources, toolchain: { esbuild },
});
if (review.candidate !== '953a1e694f530edd87ba9fe8e070a2432b2c02d906e963f674d5f25c55485523'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.1.0 output or companion inventory changed.');
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite310/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite310/review.json', JSON.stringify({
  version: '3.1.0', built: digest(built), recipe: digest(recipeBytes), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
