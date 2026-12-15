// Prepare only. Rebuild the pinned development source in memory, then apply
// the reviewed spans below to the separately pinned installed image.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const readArchive = file => fs.readFileSync(archiveInput(root, file, { allowLegacy: true }));
const runtime = path.join(root, 'packages/bridge-runtime');
const esbuild = createRequire(path.join(runtime, 'scripts/build.js'))('esbuild');
const hash = data => createHash('sha256').update(data).digest('hex');
const read = file => fs.readFileSync(path.join(root, file));
const expectedSha256 = '6abe0d914e8123136e97c154b5fcdecb42bda7c087618ecfbdbbf0aea8bcab0c';
const baseline = readArchive('suite350/candidate/dist/daemon.mjs').toString('utf8');
if (hash(baseline) !== expectedSha256 || esbuild.version !== '0.25.12') throw new Error('Unexpected 3.5.0 baseline.');
const inventory = {
  "packages/bridge-runtime/src/main.ts": "da2b1785eb7070fefe24cb50ffc2203c1cda12d3f494b41c63a51e224a30f676",
  "packages/bridge-runtime/src/config.ts": "195b00f48117c1003ee3e5a411167725c79308d208a06451140ac232b0aa2abc",
  "packages/bridge-runtime/src/panel-settings-host.ts": "b1abfe0adcefe794e3949e01837a7e0a152ba4e1010889f6e91acd6cfc9130bd",
  "packages/bridge-runtime/src/harness-router.ts": "12a9290cb102eda798ef202a8a4dc1fcf1588427de6c4d23230113e3f4be2d50",
  "packages/bridge-runtime/src/deepseek.ts": "6d6c8bea108064721d1f3ed384644938e38c2542c2a4f1c607ab1756c9279c0e",
  "packages/bridge-runtime/src/deepseek-harness.ts": "69ea1b7a4af71563928d1701d20b0165b652e088a0805f0361536b44c9083682",
  "packages/bridge-runtime/src/deepseek-harness-layout.ts": "603d4d15c35831164047e1542963abcb8004f1697d1cfda21646be1a74301677",
  "packages/bridge-runtime/src/runtime-process.ts": "8797a0c1bf261bfc01fefc5e6494b4783bf55723caa5cf1bcc2d53b8c6dd528b",
  "packages/bridge-runtime/src/mcp-credential-vault.ts": "677e0c033e693a383ccfc6d89af1a4621ca2d0a2d04dc1d388d779f9a180dd71",
  "packages/bridge-runtime/src/strict-json-record.ts": "eceae91f0a50d61c502711f17108e3d42572239f5c6050e831f71bbbcfdd1a07",
  "packages/bridge-runtime/src/atomic-text-file.ts": "16ffb40411fa543e2cd9502fd823b7284f29c0e85413db671aac3d16a649c8b3",
  "packages/bridge-runtime/src/executor-registry.ts": "bd12c065683a21952f3ac9315530b92b29b8d6c8cabe4f12149932063a4418f4",
  "packages/bridge-runtime/src/executor-status.ts": "b74bc4290f66daa31b0f43ce56cbf3a93b40b41262e4295c09e39781180685ed",
  "packages/bridge-runtime/src/codex-local-cli-provider.ts": "fb2be8d7047b2329971e720b5e07c8b5af76efba024d3e0961c1913accc357ca",
  "packages/bridge-runtime/src/turn-model-usage.ts": "390da7d74f07c2cea5e182e8293c6b67ceb55d3c892e58d3564e635990b6692f",
  "packages/bridge-runtime/src/local-llm-router.ts": "89a1582e2ce9cc804c4f94867dbfe731a391dc4365bdcb825bdbb9df414c5071",
  "packages/bridge-core/src/lib/bridge/host.ts": "6b0f32b4a6bef6583d600641a3b4ff76bc0ac83f70796d1ac5d6ab4b78e25eab",
  "packages/bridge-core/src/lib/bridge/bridge-manager.ts": "c46e28a70f64ffb905fe901208702a9e8ab1d83cfed0cbffd40db3377a69c96b",
  "packages/bridge-core/src/lib/bridge/agent-architecture.ts": "0aedc929d77921e9c43bc3cec928f1c4539667e45a2d19c40c9043ee2615921f"
};
const sources = Object.entries(inventory).map(([name, sha256]) => {
  const file = name;
  if (hash(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const opt = { absWorkingDir: runtime, bundle: true, platform: 'node', target: 'node20', write: false, metafile: true };
const dev = await esbuild.build({ ...opt, entryPoints: ['src/main.ts'], format: 'esm', outfile: 'dist/daemon.mjs',
  external: ['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk', 'bufferutil', 'utf-8-validate', 'zlib-sync', 'erlpack',
    'fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'tls', 'stream', 'events', 'url', 'util', 'child_process', 'worker_threads', 'node:*'],
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" } });
const built = hash(dev.outputFiles[0].contents);
if (built !== 'ba10cc9b11a01a02cbdce40c35c2bd169d2822636e414b42db04940abf03c882') throw new Error('Unreviewed development image.');
// Keep the installed credential companion, meter, permission reader and local-only
// policy. Closures are evaluated at call time, after the daemon has initialized.
const ports = {
  './config.js': 'import os from "node:os"; import path from "node:path"; export const CTI_HOME = process.env.CTI_HOME || path.join(os.homedir(), ".claude-to-im");',
  './artifacts/workspace-change-approval.js': 'export const currentOwnerSnapshot = (...args) => __cti360.owner(...args);',
  './executor-registry.js': 'export const readSessionExecutorDefaults = (...args) => __cti360.defaults(...args);',
  './local-llm-router.js': 'export const getLocalRouterMode = (...args) => __cti360.mode(...args);',
  './turn-model-usage.js': 'export const beginModelCall = (...args) => __cti360.usage(...args);',
};
const helper = await esbuild.build({ ...opt, format: 'iife', globalName: '__ctiDeepSeek',
  stdin: { contents: 'export * from "./deepseek.ts";export * from "./deepseek-harness.ts";export * from "./harness-router.ts";export { RuntimeProcessError } from "./runtime-process.ts";',
    resolveDir: path.join(runtime, 'src'), loader: 'ts' },
  plugins: [{ name: 'fixed-installed-ports', setup(build) {
    build.onResolve({ filter: /^\.\// }, args => Object.hasOwn(ports, args.path) ? { namespace: 'installed', path: args.path } : undefined);
    build.onLoad({ filter: /.*/, namespace: 'installed' }, args => ({ contents: ports[args.path] }));
  } }],
});
const inputs = Object.keys(helper.metafile.inputs).sort();
if (inputs.filter(file => file.startsWith('src/')).map(file => path.basename(file)).join(',') !==
    'atomic-text-file.ts,deepseek-harness-layout.ts,deepseek-harness.ts,deepseek.ts,harness-router.ts,mcp-credential-vault.ts,runtime-process.ts,strict-json-record.ts'
    || inputs.length !== 14) throw new Error('Unexpected helper dependencies: ' + inputs);
const old = baseline.split('\n'), next = dev.outputFiles[0].text.split('\n');
const span = (lines, start, end) => lines.slice(start - 1, end).join('\n');
const bind = text => text.replace(/\bselection2\b/gu, 'selection').replace(/\bfailure2\b/gu, 'failure')
  .replace(/\bpath102\b/gu, 'path82').replace(/\bfs92\b/gu, 'fs73')
  .replace(/\b(DEEPSEEK_SECRET|DSH_SECRET|deepSeekModel|deepSeekCiphertext|openDsh|deepSeekToolSettings|deepSeekRejection|isDeepSeekSecret|deepSeekHarnessAvailable|completeDeepSeekHarness|RuntimeProcessError|bindRetryExecutor|createHarnessRouter|guardLegacyHarness|harnessConfig)\b/gu, '__ctiDeepSeek.$1');
const regions = [
  ['terminal.check',173288,173290,174496,174499],
  ['terminal.message',173291,173291,174500,174504],
  ['settings.load',178003,178004,178782,178786],
  ['terminal.phase',194788,194788,196772,196774],
  ['usage.optional',194822,194831,196808,196815],
  ['terminal.cause',195242,195242,197230,197230],
  ['tools.constructor',195250,195253,197238,197245],
  ['tools.source',195265,195266,197257,197266],
  ['tools.transport',195333,195334,197333,197334],
  ['tools.replay',195540,195543,197540,197544],
  ['tools.progress',195718,195720,197719,197722],
  ['tools.rejection',195823,195823,197825,197825],
  ['tools.inference',196155,196156,198157,198190],
  ['ingress',223930,223930,226070,226082],
  ['catalog.enabled',241139,241146,244675,244684],
  ['catalog.start',241602,241604,244712,244714],
  ['catalog.mavis',241664,241664,244774,244774],
  ['catalog.dsh',241679,241683,244789,244812],
  ['select.pinned',241725,241738,244854,244868],
  ['select.session',241752,241765,244882,244912],
  ['panel.guard',251024,251024,249969,249974],
  ['observe.catalog',254351,254357,256126,256133],
  ['observe.source',254392,254392,256168,256168],
  ['provider.dsh',254476,254476,256252,256275],
  ['provider.owner',254534,254534,256333,256333],
  ['provider.map',254578,254586,256379,256404],
  ['retry.identity',254731,254731,256549,256549],
  ['settings.validate',256347,256360,178562,178582],
];
const changes = regions.map(([id, a,b,c,d]) => ({id, before: span(old,a,b), after: bind(span(next,c,d))}));
function insertAfter(id, a, b, line, c, d = c) {
  changes.push({ id, before: span(old,a,b), after: [span(old,a,line),bind(span(next,c,d)),span(old,line+1,b)].filter(Boolean).join('\n') });
}
function replaceLine(id, a, b, line, c) {
  changes.push({ id, before: span(old,a,b), after: [span(old,a,line-1),bind(span(next,c,c)),span(old,line+1,b)].filter(Boolean).join('\n') });
}
insertAfter('claude.absent',254554,254557,254555,256355);
insertAfter('claude.offline',254562,254566,254564,256365);
replaceLine('dispatch.fixed',253613,253616,253615,255390);
replaceLine('hub.fixed',253722,253724,253723,255498);
replaceLine('hub.catalog',253736,253738,253737,255512);
replaceLine('observe.fixed',254372,254374,254373,256149);
replaceLine('observe.status',254385,254387,254386,256162);
changes.push({ id: 'harness.module', before: span(old,176798,177225), after:
  'const __cti360 = { owner: (...a) => currentOwnerSnapshot(...a), defaults: (...a) => readSessionExecutorDefaults(...a), mode: (...a) => getLocalRouterMode(...a), usage: (...a) => beginModelCall(...a) };\n' +
  helper.outputFiles[0].text.trimEnd() });
const { code, review } = createReviewedDaemonCandidate({ baseline, expectedSha256, changes, sources, toolchain: { esbuild: esbuild.version } });
const companion = { name: 'mcp-credential-maintenance-host.mjs', sha256: 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a' };
if (hash(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion.name)) !== companion.sha256) throw new Error('Unexpected companion.');
if (review.candidate !== '60a4c9bf25d28ddba2e5b1486b856df19cf016bbb9a7e52edacde5475ffb2ced' || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('Review harness digest and companions: ' + review.candidate);
}
putArchive(root, 'suite360/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite360/review.json', JSON.stringify({ version: '3.6.0', built, recipe: hash(JSON.stringify(regions)),
  ...review, companion }, null, 2) + '\n');
console.log(JSON.stringify({ before: expectedSha256, after: review.candidate, changes: changes.length }));
