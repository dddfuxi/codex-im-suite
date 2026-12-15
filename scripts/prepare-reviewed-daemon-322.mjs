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
const baseline = readArchive('suite321/candidate/dist/daemon.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
const input = 'a1f712a17988b1376a426fa30451de5fcf50d06b6cfb0b6d9e4e5a53a9818d5b';
const base = '1fd0ee8611e819987d049669226359832c1e8cb566076e994b429b1eb394d21f';
if (digest(baseline) !== base || digest(built) !== input) throw new Error('Unexpected 3.2.1 baseline or development build.');
const inventory = {
  'packages/bridge-runtime/src/feishu-private-text.ts': 'a20796cde073ab9f6fe7245c83b8c3a9310626e9b99dfd9401767808753f17de',
  'packages/bridge-runtime/src/feishu-desktop-dispatch.ts': '4fde3408b2c07ba8349fb7f00ee66e0217f61ee8ad3dcd62592cb13ed671b4ed',
  'packages/bridge-runtime/src/owner-panel/host.ts': '6e244b63867642b0fb237dbf74e217ab52ba4249d83d451c29df3519619acaac',
  'packages/bridge-runtime/src/owner-panel/session-topic.ts': 'dc0e0ca26d306e13ee881c4a4dba8c25a721f9e24feac41847beecb23dfb231f',
  'packages/bridge-runtime/src/owner-panel/sessions.ts': '6353ef65b385fba14667e41333a4c5ff761126c14f9a56664df66259940989ea',
  'packages/bridge-runtime/src/strict-json-record.ts': 'eceae91f0a50d61c502711f17108e3d42572239f5c6050e831f71bbbcfdd1a07',
  'packages/bridge-runtime/src/artifacts/isolation-lease.ts': 'f6ac88170049b4f556ec1193056fd1e9cb81bb6132e4835303a8952c9a652081',
};
const sources = Object.entries(inventory).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
// The installed Owner panel is a private closure. Bring the two pure helpers
// into that closure, leaving desktop dispatch and its transport untouched.
const original = baseline.toString('utf8'), development = built.toString('utf8');
const previous = readArchive('suite322/dev-before.mjs');
if (digest(previous) !== '342f5fa4bd92a2735acea4cadc76034582f5a5db06fd23be566a8d192242a503')
  throw new Error('Unexpected development preimage.');
const regions = {
  privacy: ['function safeFeishuPrivateText(value) {', '\n}\n'],
  topics: ['function shortTopic(text4, limit) {', '// src/owner-panel/sessions.ts'],
  oldList: ['function describe(ctx, row) {', '// src/owner-panel/extensions.ts'],
  newList: ['function topic(ctx, session2) {', '// src/owner-panel/extensions.ts'],
  home: ['async function route(ctx, command, deps) {', 'function createOwnerPanelHost('],
};
function extract(text, [start, stop]) {
  const from = text.indexOf(start);
  const end = text.indexOf(stop, from);
  if (from < 0 || from !== text.lastIndexOf(start) || end <= from) throw new Error('Missing or ambiguous ' + start);
  return text.slice(from, end);
}
function before(region) {
  const live = extract(original, region);
  if (live !== extract(previous.toString('utf8'), region)) throw new Error('Unrelated drift in reviewed session code.');
  return live;
}
const home = before(regions.home);
const changes = [
  { id: 'session-topics', before: before(regions.oldList),
    after: extract(development, regions.privacy) + regions.privacy[1] +
      extract(development, regions.topics) + extract(development, regions.newList) },
  { id: 'home-topic', before: home, after: extract(development, regions.home) },
];
if (changes[1].after !== home.replace('ctx.request.sessionId.slice(0, 8)', 'currentSessionLabel(ctx)'))
  throw new Error('Unreviewed home menu change.');
const { code, review } = createReviewedDaemonCandidate({
  baseline: baseline.toString('utf8'), expectedSha256: base,
  changes, sources, toolchain: { esbuild },
});
if (review.candidate !== '57b2b5f5f153e58b2c54802d0fbfabec7ca06ad57534f407865ed14adab44d8f'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.2.2 output or companion inventory changed.');
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite322/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite322/review.json', JSON.stringify({
  version: '3.2.2', built: digest(built), recipe: digest(JSON.stringify(regions)), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
