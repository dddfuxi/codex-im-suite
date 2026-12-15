// Prepare only. The installed daemon has an independent dependency closure.
// Transfer only reviewed behavior and memory boundaries from a pinned build.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = path.join(root, 'packages/bridge-runtime');
const esbuild = createRequire(path.join(runtime, 'scripts/build.js'))('esbuild');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => fs.readFileSync(path.join(root, file));
const expectedSha256 = 'd12b78f5c2f7d9b394c99f155e4f29f84c5bd067cd6dba15f3606a44284dfa9e';
const built = 'a02a2720756cde8a4e150ec06542db3a89bc61c589109730f2d6c3df41ff6173';
const baseline = fs.readFileSync(archiveInput(root, 'suite361/candidate/dist/daemon.mjs'), 'utf8');
const dev = read('packages/bridge-runtime/dist/daemon.mjs').toString('utf8');
if (hash(dev) !== built || hash(baseline) !== expectedSha256 || esbuild.version !== '0.25.12') {
  throw new Error('Unreviewed image.');
}
const sources = [
  {
    "path": "packages/bridge-core/src/lib/bridge/agent-architecture.ts",
    "sha256": "30194a7a5ade64e1806ddc5e8f0a7794f788c9b91aa783eb65a0a48e3e98c5f2"
  },
  {
    "path": "packages/bridge-core/src/lib/bridge/application/standalone-advice.ts",
    "sha256": "182f257c12d596b2c6d40c6ceb2ec5e1dfe18c9c4f61634ff9bc095bc051a110"
  },
  {
    "path": "packages/bridge-core/src/lib/bridge/bridge-manager.ts",
    "sha256": "6eeb4c4a016499ab281d9938560464b4b0fa9d7fd4d037c9b6ec03fd3fd071e6"
  },
  {
    "path": "packages/bridge-core/src/lib/bridge/conversation-engine.ts",
    "sha256": "f528f025034e28082cc6ed03ab5b5aa36ebf09d5ee56359e18f7058a4d06df5d"
  },
  {
    "path": "packages/bridge-core/src/lib/bridge/host.ts",
    "sha256": "7a3327263597bd4df1ea6c1a61b7552c92df297c5781e00beb61f1cbfe52aecc"
  },
  {
    "path": "packages/bridge-runtime/src/agent-home.ts",
    "sha256": "e8e373ffb9a007cac584343a57a135690b89d1da2462044cf213b61a09fdd560"
  },
  {
    "path": "packages/bridge-runtime/src/codex-local-cli-provider.ts",
    "sha256": "341b28a6d48c25d32bb7e133b07e222af0ca430c4388226cd413c885a7317215"
  },
  {
    "path": "packages/bridge-runtime/src/codex-provider.ts",
    "sha256": "e0aa5e626a9edb66d4c46b58258d70cdb9f661f353e72d58b31278de35fef245"
  },
  {
    "path": "packages/bridge-runtime/src/config.ts",
    "sha256": "65b1d4f5fefd70ac021147e1b76817984bdafed2929f858f704e9dfa2b75fc8d"
  },
  {
    "path": "packages/bridge-runtime/src/llm-provider.ts",
    "sha256": "0a473b5495419a29127615fd74aa47182dc6e39f6603de87a7a797a4f2d3899d"
  },
  {
    "path": "packages/bridge-runtime/src/local-llm-router.ts",
    "sha256": "157356b0fc300c8e6a43860cca5fcb404b86febcf7bb8ee1942220dffaaa9a18"
  },
  {
    "path": "packages/bridge-runtime/src/main.ts",
    "sha256": "4a1060921fbc68b39dc6504fc02f48aa7e22b4ca787e85e1f6d38a298d0b9ce8"
  },
  {
    "path": "packages/bridge-runtime/src/mavis-executor-provider.ts",
    "sha256": "6722acf39f8d5a4e6ba15879bc0d544cd1f704426b243f15e92494f038f2e897"
  }
];
for (const file of sources) if (hash(read(file.path)) !== file.sha256) throw new Error('Re-review ' + file.path);

// Inclusive, one-based line spans within the two byte-pinned images. Bindings
// are local to each span: generated names differ between the dependency trees.
const regions = [
  ['behavior.project', 173369, 173372, 174578, 174612],
  ['behavior.policy', 173587, 173590, 174827, 174840],
  ['group.policy', 173690, 173693, 174948, 174961],
  ['memory.fleet', 178295, 178298, 178773, 178780, {path24: 'path18'}],
  ['codex.advice', 182523, 182526, 183729, 183733, {style2: 'style'}],
  ['codex.turn', 182540, 182543, 183747, 183752],
  ['local.light', 238388, 238391, 189674, 189678, {identity5: 'identity2'}],
  ['tools.dsh', 196588, 196596, 198237, 198249],
  ['tools.direct', 196598, 196602, 198251, 198255],
  ['tools.api', 196622, 196630, 198275, 198282],
  ['tools.oss', 196683, 196688, 198335, 198339],
  ['advice.identity', 174820, 174824, 212756, 212760, {name2: 'name'}],
  ['group.history', 211771, 211775, 214291, 214296],
  ['group.mode', 211789, 211794, 214310, 214315],
  ['conversation.home', 211832, 211843, 214353, 214365, {binding2: 'binding'}],
  ['group.prompt', 211894, 211898, 214416, 214442],
  ['conversation.pass', 211939, 211946, 214483, 214491, {binding2: 'binding'}],
  ['adapter.name', 221802, 221809, 223583, 223590, {identity5: 'identity2'}],
  ['adapter.pass', 225685, 225689, 227468, 227473],
  ['adapter.group', 225723, 225726, 227507, 227511],
  ['memory.budget', 230068, 230080, 233439, 233452],
  ['claude.turn', 235162, 235167, 238341, 238347],
  ['mavis.turn', 243387, 243393, 246068, 246075],
  ['local.text', 254288, 254292, 255602, 255609],
  ['home.read', 257214, 257217, 256972, 256982, {settings2: 'settings'}],
  ['schedule.read', 257319, 257322, 257084, 257088],
  ['schedule.pass', 257332, 257336, 257098, 257104],
  ['home.chat', 257555, 257565, 257324, 257328],
];
const prior = baseline.split('\n'), compiled = dev.split('\n');
const span = (lines, first, last) => lines.slice(first - 1, last).join('\n');
const changes = regions.map(([id, a, b, c, d, bindings = {}]) => {
  const before = span(prior, a, b);
  let after = span(compiled, c, d).replace(/\b[A-Za-z_$][\w$]*\b/gu, name =>
    Object.hasOwn(bindings, name) ? bindings[name] : name);
  if (id === 'adapter.pass' || id === 'adapter.group') after = after.replace(/^  /gmu, '');
  return { id, before, after };
});
const { code, review } = createReviewedDaemonCandidate({
  baseline, expectedSha256, changes, sources, toolchain: { esbuild: esbuild.version },
});
if (review.candidate !== '01f81f9f4e6b6a772c513d65be968b9378a40e057c5e2732e10109bbf8e7c8af' ||
    JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('Review bundle or companion: ' + review.candidate);
}
// Preserve the first reviewed 3.7.0 bundle and its decision record.
putArchive(root, 'suite370-group/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite370-group/daemon-review.json', JSON.stringify({ version: '3.7.0', built, ...review }, null, 2) + '\n');
console.log(JSON.stringify({ before: expectedSha256, after: review.candidate, changes: changes.length }));
