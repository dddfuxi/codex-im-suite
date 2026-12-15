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
const baseline = readArchive('suite322/candidate/dist/daemon.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
const input = 'bb90f4633e8afd091ba9584e8f7683955e04569a56a009f2c01d51ccf73b3fee';
const base = '57b2b5f5f153e58b2c54802d0fbfabec7ca06ad57534f407865ed14adab44d8f';
if (digest(baseline) !== base || digest(built) !== input) throw new Error('Unexpected 3.2.2 baseline or development build.');
const inventory = {
  'packages/bridge-runtime/src/owner-panel/administration.ts': 'f498e15c4537f8931c4e51e70561b0114e095ff9657baaf924e045ae130fe973',
};
const sources = Object.entries(inventory).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
// The whole development delta must be limited to this one panel domain.
// Reject a baseline where the original code inside the closure differs.
const previous = readArchive('suite323/dev-before.mjs');
if (digest(previous) !== 'a1f712a17988b1376a426fa30451de5fcf50d06b6cfb0b6d9e4e5a53a9818d5b')
  throw new Error('Unexpected development preimage.');
const regions = ['function page(title2, prefix, items, index = "1"', 'async function presetPage(ctx, index) {'];
function extract(bytes) {
  const text = bytes.toString('utf8');
  const [start, stop] = regions;
  const from = text.indexOf(start);
  const end = text.indexOf(stop);
  if (from < 0 || from !== text.lastIndexOf(start) || end <= from || end !== text.lastIndexOf(stop))
    throw new Error('Missing or ambiguous administration code.');
  return text.slice(from, end);
}
const before = extract(baseline), after = extract(built);
if (before !== extract(previous) || previous.toString('utf8').replace(before, () => after) !== built.toString('utf8'))
  throw new Error('Unexpected changes outside the reviewed administration code.');
const changes = [{ id: 'owner-member-names', before, after }];
const { code, review } = createReviewedDaemonCandidate({
  baseline: baseline.toString('utf8'), expectedSha256: base,
  changes, sources, toolchain: { esbuild },
});
if (review.candidate !== '77652a8df7d88ae97c6670aa1f98532be6e0aca0553ca86ed7a481167e05e341'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.2.3 output or companion inventory changed.');
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite323/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite323/review.json', JSON.stringify({
  version: '3.2.3', built: digest(built), recipe: digest(JSON.stringify(regions)), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
