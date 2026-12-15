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
const built = 'c4fb921e16ffaabdfbd9c1122bb5eea7d35842fd3ddf08a7183636e6ac3cea65';
const baseline = fs.readFileSync(archiveInput(root, 'suite361/candidate/dist/daemon.mjs'), 'utf8');
const dev = read('packages/bridge-runtime/dist/daemon.mjs').toString('utf8');
if (hash(dev) !== built || hash(baseline) !== expectedSha256 || esbuild.version !== '0.25.12') {
  throw new Error('Unreviewed image.');
}
const sources = [
  {
    "path": "packages/bridge-core/src/lib/bridge/agent-architecture.ts",
    "sha256": "f550ffc7672e5ec46df672c7b365624f36522c4506606d32ae8a2d39e311a7f7"
  },
  {
    "path": "packages/bridge-core/src/lib/bridge/application/standalone-advice.ts",
    "sha256": "182f257c12d596b2c6d40c6ceb2ec5e1dfe18c9c4f61634ff9bc095bc051a110"
  },
  {
    "path": "packages/bridge-core/src/lib/bridge/bridge-manager.ts",
    "sha256": "1dc49d85c7fee42fa0e90488f07d8501a814a0966b1f484828d14896396d4000"
  },
  {
    "path": "packages/bridge-core/src/lib/bridge/conversation-engine.ts",
    "sha256": "c4168a89feac51b05660a492a68deaad1c956b3b954b5c29603a30b1fd0a2353"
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
  ['memory.fleet', 178295, 178298, 178763, 178770, {path24: 'path18'}],
  ['codex.advice', 182523, 182526, 183719, 183723, {style2: 'style'}],
  ['codex.turn', 182540, 182543, 183737, 183742],
  ['local.light', 238388, 238391, 189664, 189668, {identity5: 'identity2'}],
  ['tools.dsh', 196588, 196596, 198227, 198239],
  ['tools.direct', 196598, 196602, 198241, 198245],
  ['tools.api', 196622, 196630, 198265, 198272],
  ['tools.oss', 196683, 196688, 198325, 198329],
  ['advice.identity', 174820, 174824, 212746, 212750, {name2: 'name'}],
  ['conversation.home', 211839, 211842, 214349, 214353],
  ['conversation.pass', 211939, 211942, 214450, 214454],
  ['adapter.name', 221802, 221809, 223550, 223557, {identity5: 'identity2'}],
  ['adapter.pass', 225686, 225689, 227436, 227440],
  ['memory.budget', 230068, 230080, 233405, 233418],
  ['claude.turn', 235162, 235167, 238307, 238313],
  ['mavis.turn', 243387, 243393, 246034, 246041],
  ['local.text', 254288, 254292, 255568, 255575],
  ['home.read', 257214, 257217, 256938, 256948, {settings2: 'settings'}],
  ['schedule.read', 257319, 257322, 257050, 257054],
  ['schedule.pass', 257332, 257336, 257064, 257070],
  ['home.chat', 257555, 257565, 257290, 257294],
];
const prior = baseline.split('\n'), compiled = dev.split('\n');
const span = (lines, first, last) => lines.slice(first - 1, last).join('\n');
const changes = regions.map(([id, a, b, c, d, bindings = {}]) => {
  const before = span(prior, a, b);
  let after = span(compiled, c, d).replace(/\b[A-Za-z_$][\w$]*\b/gu, name =>
    Object.hasOwn(bindings, name) ? bindings[name] : name);
  if (id === 'adapter.pass') after = after.replace(/^  /gmu, '');
  return { id, before, after };
});
const { code, review } = createReviewedDaemonCandidate({
  baseline, expectedSha256, changes, sources, toolchain: { esbuild: esbuild.version },
});
if (review.candidate !== '262521c0fad0d98b6ac232a7bcd3d9abe703cfb5cee37993aeeb76054503492b' ||
    JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('Review bundle or companion: ' + review.candidate);
}
putArchive(root, 'suite370/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite370/daemon-review.json', JSON.stringify({ version: '3.7.0', built, ...review }, null, 2) + '\n');
console.log(JSON.stringify({ before: expectedSha256, after: review.candidate, changes: changes.length }));
