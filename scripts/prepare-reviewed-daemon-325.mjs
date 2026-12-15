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
const baseline = readArchive('suite324/candidate/dist/daemon.mjs');
const previous = readArchive('suite325/dev-before.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
const base = 'd2d8b46c330ba9d295271246160f2e7a96b29365fca6596a3fc6b52e38de0601';
if (digest(baseline) !== base ||
    digest(previous) !== '5387a37ecc8c6fc77caf546cd47f1c421dce6d3e68c81cdac14c497ca91903ce' ||
    digest(built) !== '7f9fdb70404908fa9a717bf476072a9bc43e840642f74ebca3beee75708d0172') {
  throw new Error('Unexpected 3.2.4 baseline or development image.');
}
const inventory = {
  'packages/bridge-core/src/lib/bridge/agent-architecture.ts': '39b1c75c27aebaadf1e382562c5aef5da0a7883bf617f2de62639a929c05af68',
  'packages/bridge-core/src/lib/bridge/application/owner-development.ts': '00a42a6728c9fa516d06dec9b865190f6ed4498abfb01c3372f161219bd01f27',
  'packages/bridge-core/src/lib/bridge/execution-requirement.ts': 'eb8badd892cf3081f76904728299168e036c4e1973fcfb90800815ef9744c367',
  'packages/bridge-core/src/lib/bridge/conversation-engine.ts': 'b832ffde0cd0f61eae27071596fbdb676ad80fb7da9b4a693fe902b48ed0ef11',
};
const sources = Object.entries(inventory).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
// The installed project commands live in a private closure. Replace only
// matching function bodies/blocks, preserving that closure and its exports.
// [unique preimage start, stop, optional new start including a private helper]
const regions = {
  policy: ['        id: "policy_registry.owner_development",', '        promptLines:'],
  development: ['function isDevelopmentRequest(', 'function classifyExecutionRequirementInternal('],
  claim: ['function isUnsupportedPermissionClaim(', 'function mayReplanWithoutEvidence('],
  query: ['function projectCommand(', 'function challengeCard(', 'function asksAboutProjectAccess('],
  response: ['  if (command === "access")\n', '  if (command === "intent") {'],
  route: ['    const ownerDevelopment = !!ownerAccess && isDevelopmentRequest(', '    const notifyBlocked = async (reason)'],
  refusal: ['      const blockedText = !result.executionEvidence.toolUseCount', '      result = {'],
};
function extract(text, start, stop) {
  const i = text.indexOf(start), end = text.indexOf(stop, i + start.length);
  if (i < 0 || i !== text.lastIndexOf(start) || end <= i || end - i > 12000) throw new Error('Ambiguous block: ' + start);
  return text.slice(i, end);
}
const original = baseline.toString('utf8'), development = built.toString('utf8');
const prior = previous.toString('utf8');
if (/\b(?:asksAboutProjectAccess|hasDevelopmentAction)\b/u.test(original)) throw new Error('Helper name collision');
let replay = prior;
const changes = Object.entries(regions).map(([id, [start, stop, current = start]]) => {
  const before = extract(prior, start, stop);
  if (before !== extract(original, start, stop)) throw new Error('Preimage drift: ' + id);
  const after = extract(development, current, stop);
  replay = replay.replace(before, () => after);
  return { id, before, after };
});
if (replay !== development) throw new Error('Unreviewed development changes.');
const { code, review } = createReviewedDaemonCandidate({
  baseline: baseline.toString('utf8'), expectedSha256: base,
  changes, sources, toolchain: { esbuild },
});
if (review.candidate !== '6f3e91614b02adc3c2686588f2d5b5b81d01b9de54b1a481ee67aecb901b5b9a'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.2.5 output or companion inventory changed: ' + review.candidate);
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite325/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite325/review.json', JSON.stringify({
  version: '3.2.5', built: digest(built), recipe: digest(JSON.stringify(regions)), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
