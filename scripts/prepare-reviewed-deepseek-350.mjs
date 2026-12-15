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
const expectedSha256 = 'b049b57fe576dcbf8c07606f07f80440776d1fbe4b1589b0cfb0578aab54907c';
const baseline = readArchive('suite340/modern/dist/daemon.mjs').toString('utf8');
const previous = hash(readArchive('suite350/dev-before.mjs'));
if (hash(baseline) !== expectedSha256 || esbuild.version !== '0.25.12'
    || previous !== '170edefa692c52007a4fdf8257346717a7af9c71ec3f823224d4be61d83f3f3d') throw new Error('Unexpected 3.4 baseline.');
const inventory = {
  'src/main.ts': '3a8cc66b441dd426f4eca3366783ab5619e894c6e42d4b8991487e3c6ab95fc4',
  'src/deepseek.ts': '3215a231f89d1b691dee01a4f2a6bcfe29700b78458152cd4f6cfc3c163600fa',
  'src/config.ts': 'bf24ab1274cc94a574595abab78fe57830b63a4a67c29d9bf4258d9f580bace1',
  'src/executor-registry.ts': '6ce75b6f05f48a98458aff51d489093feee1119d872038ac21aaf8c1c111fa48',
  'src/codex-local-cli-provider.ts': '5525d781342c1898df380f22062470ddc6327778110e5bf416ffb000884c074c',
  'src/model-api-transport.ts': '63e6c83a6df4f6ec5b04ffa04694549bf5be43930569be66cc58c6410344ccfe',
  'src/mcp-credential-vault.ts': '677e0c033e693a383ccfc6d89af1a4621ca2d0a2d04dc1d388d779f9a180dd71',
  'src/runtime-process.ts': 'b12b832d8e9659bcc37c81bd549c2c1021b45e32636aa991198723eb49cff631',
  'src/strict-json-record.ts': 'eceae91f0a50d61c502711f17108e3d42572239f5c6050e831f71bbbcfdd1a07',
  'src/atomic-text-file.ts': '16ffb40411fa543e2cd9502fd823b7284f29c0e85413db671aac3d16a649c8b3',
  'scripts/build.js': '41b42045db6a9e5feb3991e55bc3034154c73788b0bc03fa7b5cd6638d1da121',
};
const sources = Object.entries(inventory).map(([name, sha256]) => {
  const file = 'packages/bridge-runtime/' + name;
  if (hash(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const opt = { absWorkingDir: runtime, bundle: true, platform: 'node', target: 'node20', write: false, metafile: true };
const dev = await esbuild.build({ ...opt, entryPoints: ['src/main.ts'], format: 'esm', outfile: 'dist/daemon.mjs',
  external: ['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk', 'bufferutil', 'utf-8-validate', 'zlib-sync', 'erlpack',
    'fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'tls', 'stream', 'events', 'url', 'util', 'child_process', 'worker_threads', 'node:*'],
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" } });
const built = hash(dev.outputFiles[0].contents);
if (built !== 'b075a748a3613d08098362596a31a14f3f0ba0ebdd03806e8bdfdf0dcfd882b7') throw new Error('Unreviewed development image.');
const helper = await esbuild.build({ ...opt, entryPoints: ['src/deepseek.ts'], format: 'iife', globalName: '__ctiDeepSeek' });
if (Object.keys(helper.metafile.inputs).sort().join(',') !==
    'src/atomic-text-file.ts,src/deepseek.ts,src/mcp-credential-vault.ts,src/runtime-process.ts,src/strict-json-record.ts') {
  throw new Error('Unexpected DeepSeek grant module dependencies.');
}
const old = baseline.split('\n'), next = dev.outputFiles[0].text.split('\n');
const span = (lines, start, end) => lines.slice(start - 1, end).join('\n');
// One-based inclusive ranges on the two pinned builds. Preserve the installed
// MCP companion and the full original execution, isolation and evidence loops.
const regions = [
  ['deepseek.transport', 176834,176873, 177850,177910],
  ['deepseek.binding', 177552,177553, 178662,178667],
  ['deepseek.grant', 194795,194809, 196533,196551],
  ['deepseek.status', 194869,194875, 196611,196614],
  ['deepseek.progress', 195262,195263, 197001,197003],
  ['deepseek.rejection', 195357,195369, 197097,197106],
  ['deepseek.tool', 195437,195446, 197174,197180],
  ['deepseek.evidence', 195558,195567, 197292,197298],
  ['deepseek.inference', 195723,195724, 197454,197455],
  ['deepseek.executor', 241145,241145, 244333,244334],
  ['deepseek.hint', 252988,252989, 254688,254689],
  ['deepseek.observation', 253942,253946, 255642,255648],
  ['deepseek.route', 254025,254025, 255727,255751],
  ['deepseek.primary', 254105,254105, 255831,255831],
  ['deepseek.config', 255872,255877, 178449,178462],
];
const changes = regions.map(([id, a,b,c,d]) => ({
  id, before: span(old,a,b), after: span(next,c,d)
    .replace(/\bselection2\b/gu, 'selection').replace(/\bprotocol3\b/gu, 'protocol2')
    .replace(/\b(DEEPSEEK_ENDPOINT|DEEPSEEK_SECRET|deepSeekModel|deepSeekCiphertext|deepSeekManifest|openDeepSeek|deepSeekToolSettings|deepSeekRejection|deepSeekHttpMessage|isDeepSeekSecret)\b/gu, '__ctiDeepSeek.$1'),
}));
const anchor = 'var init_model_api_transport = __esm({';
changes.push({ id: 'deepseek.module', before: anchor, after: helper.outputFiles[0].text + '\n' + anchor });
// The installed companion projects all settings except its own grants. A
// plaintext entry is rejected above; clear the sealed setting before any child
// process starts, while retaining the existing credential allowlist.
const hydrate = '  __ctiHydratePrivateCredentialEnvironment();';
changes.push({ id: 'deepseek.environment', before: hydrate, after:
  hydrate + '\n  for (const key of Object.keys(process.env)) if (__ctiDeepSeek.isDeepSeekSecret(key)) delete process.env[key];' });
const { code, review } = createReviewedDaemonCandidate({ baseline, expectedSha256, changes, sources, toolchain: { esbuild: esbuild.version } });
if (review.candidate !== '6abe0d914e8123136e97c154b5fcdecb42bda7c087618ecfbdbbf0aea8bcab0c' || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('Review DeepSeek digest and companions: ' + review.candidate);
}
const companion = { name: 'mcp-credential-maintenance-host.mjs', sha256: 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a' };
if (hash(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion.name)) !== companion.sha256) throw new Error('Unexpected companion.');
putArchive(root, 'suite350/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite350/review.json', JSON.stringify({ version: '3.5.0', previous, built, recipe: hash(JSON.stringify(regions)),
  ...review, companion }, null, 2) + '\n');
console.log(JSON.stringify({ before: expectedSha256, after: review.candidate, changes: changes.length }));
