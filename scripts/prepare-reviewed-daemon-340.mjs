// Prepare only. Never execute a daemon or discover files under the installation.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
const base = 'f71c7e31baf239c9bf2a547e8238fb85e4e3309718562e7ac6b2a669488caa01';
const baseline = readArchive('suite330/candidate/dist/daemon.mjs');
const previous = readArchive('suite340/dev-before.mjs');
// The official MCode follow-up changes these files. Preserve the reviewed
// intermediate image and its matching three inputs to reproduce stage one.
const built = readArchive('suite340/modern-before/daemon.mjs');
if (digest(baseline) !== base || digest(previous) !== '9cfbc47abd43e16146ea77bd8ccd9dc73a2632def889781a7caf59ff06e884e0'
    || digest(built) !== '51e010929fea03b4a930ab2c115e7b10c57f0d33bbd469ce88d8363f71149902') {
  throw new Error('Unexpected 3.3.0 baseline or development image.');
}
const inventory = {
  'config': 'ee42b3494fa55af4ecaf63cea01a7a7caa5278efe7f78b6c3f763dc09f03446c',
  'executor-registry': '02c8583328bfe7d055861b8be3b49f6812d5812cf28b388bc1521a1cbbe0edcb',
  'feishu-cli-user-auth': '2739ce5c3a292bd9e28db2f557763f8fb738b4ea15b56c69f5dee0a9c204ac49',
  'mavis-cli-client': 'e7f70aa51c924f38360d567a41e51693026710ad979975a069122ffbcc84eb09',
  'mavis-executor-provider': '49005e6a862c034cb3b17e54da42f8c6823d111d73741b8aaaed4d67610e0e5c',
  'mavis-session-store': 'c0ca1ef724c2683c9767ab67086c5409b2399472a7cd195376c10db2954a007b',
  'main': 'e19c84f81b3a309c4ff966db01984799735de774e4612e79e398109a3d6a99c9',
};
const sources = Object.entries(inventory).map(([name, sha256]) => {
  const file = 'packages/bridge-runtime/src/' + name + '.ts';
  const input = ['main', 'mavis-executor-provider', 'executor-registry'].includes(name)
    ? readArchive('suite340/modern-before/' + name + '.ts') : read(file);
  if (digest(input) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const original = baseline.toString('utf8');
const prior = previous.toString('utf8').split('\n');
const development = built.toString('utf8').split('\n');
// One-based inclusive ranges on hash-pinned builds. For each changed block,
// require the reviewed preimage to occur verbatim in the installed bundle,
// allowing only the listed esbuild aliases (plus IIFE indentation for Lark).
const aliases = {
  path20: 'path18', fs15: 'fs13', path100: 'path83', key4: 'key3',
  path102: 'path85', fs92: 'fs76', crypto61: 'crypto60', route2: 'route',
};
const regions = [
  ['config.identity', 177845,177848, 177902,177907],
  ['config.denied', 177889,177892, 177948,177954],
  ['config.binding', 177929,177932, 177991,177996],
  ['executor.default', 244068,244071, 244132,244136],
  ['executor.selection', 244096,244100, 244161,244165],
  ['mavis.shim', 244268,244271, 244334,244340],
  ['mavis.environment', 244336,244340, 244405,244415],
  ['mavis.spawn', 244369,244373, 244444,244448],
  ['mavis.workspace', 245129,245132, 245204,245215],
  ['mavis.resume', 245143,245147, 245226,245232],
  ['mavis.scope', 245200,245203, 245285,245300],
  ['mavis.persist', 245226,245229, 245323,245327],
  ['lark.environment', 252359,252362, 252457,252477],
  ['lark.status', 252367,252371, 252482,252486],
  ['lark.login', 252388,252396, 252503,252507],
  ['hub.binding', 254253,254256, 254364,254380],
  ['hub.fallback', 254472,254476, 254596,254600],
  ['hub.failure', 254495,254499, 254619,254623],
  ['hub.provider', 255284,255287, 255408,255414],
];
const extract = (lines, start, end) => lines.slice(start - 1, end).join('\n');
function adapt(id, part) {
  if (id.startsWith('lark.')) {
    return part.replace(/\bpath122\b/gu, 'import_node_path2.default').replace(/\bfs107\b/gu, 'import_node_fs.default')
      .replace(/\bbuildRuntimeProcessEnvironment\b/gu, '(0, import_runtime_process2.buildRuntimeProcessEnvironment)')
      .replace(/^/gmu, '  ');
  }
  return part.replace(/\b(?:path20|fs15|path100|key4|path102|fs92|crypto61|route2)\b/gu, key => aliases[key]);
}
const changes = regions.map(([id, a,b,c,d]) => ({
  id, before: adapt(id, extract(prior, a,b)), after: adapt(id, extract(development, c,d)),
}));
// Installed 3.3 uses a separate private credential companion. Preserve that
// entry point and its allowlist. Only validate/clear inherited values before it.
const validator = adapt('config', extract(development, 177745,177794));
const projection = extract(development, 177802,177810)
  .replace('parseEnvFile(contents)', 'readConfigEnvFile(CONFIG_PATH)')
  .replace('configPath, startingDaemon', 'CONFIG_PATH, true');
const main = 'async function main() {\n  __ctiHydratePrivateCredentialEnvironment();';
changes.push({ id: 'config.startup', before: main, after:
  validator + '\nasync function main() {\n' + projection + '\n  __ctiHydratePrivateCredentialEnvironment();' });
const { code, review } = createReviewedDaemonCandidate({
  baseline: original, expectedSha256: base, changes, sources, toolchain: { esbuild },
});
if (review.candidate !== '9c92a273c25483ab92407e8f920baf8da5357fc596219512d577c77f0a1ebe6c'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.4.0 output or companion inventory changed: ' + review.candidate);
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite340/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite340/review.json', JSON.stringify({
  version: '3.4.0', built: digest(built), recipe: digest(JSON.stringify(regions)), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length,
  sourceDigest: digest(JSON.stringify(sources)) }));
