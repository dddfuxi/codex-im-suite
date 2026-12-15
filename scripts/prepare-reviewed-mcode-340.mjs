// Stage two of 3.4.0. All inputs and hunks are fixed; this never discovers or writes live files.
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
const expectedSha256 = '9c92a273c25483ab92407e8f920baf8da5357fc596219512d577c77f0a1ebe6c';
const baseline = readArchive('suite340/candidate/dist/daemon.mjs').toString('utf8');
const built = fs.readFileSync(path.join(runtime, 'dist/daemon.mjs'));
if (hash(baseline) !== expectedSha256 || esbuild.version !== '0.25.12'
    || hash(built) !== '170edefa692c52007a4fdf8257346717a7af9c71ec3f823224d4be61d83f3f3d') {
  throw new Error('Re-review the MCode development build and baseline.');
}
const inventory = {
  'main': 'abf678181cb6a041b7cce51a679135a995b1d6e45bd1fb03fa648962a8cb6efb',
  'mavis-executor-provider': 'd6f868a34742fe36e8dcca83d8cff3066f540e34cb35cf3edc7a2423ab46987e',
  'executor-registry': '8fb29b6d190f0d7073251ebd670eb822e0b06799939d81493b1927cb950613e9',
  'mcode-executor': '52f30d61362d57240a743a29f269960355c23cfddc1241704efef7291197fcc1',
  'runtime-process': 'b12b832d8e9659bcc37c81bd549c2c1021b45e32636aa991198723eb49cff631',
  'strict-json-record': 'eceae91f0a50d61c502711f17108e3d42572239f5c6050e831f71bbbcfdd1a07',
  'sse-utils': '6163d209edb0977ed2616ae576e790df6749092eb5bb5137442575a4c05c2b48',
};
const sources = Object.entries(inventory).map(([name, sha256]) => {
  const file = 'packages/bridge-runtime/src/' + name + '.ts';
  if (hash(fs.readFileSync(path.join(root, file))) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const build = await esbuild.build({ absWorkingDir: runtime, write: false, metafile: true, platform: 'node',
  entryPoints: ['src/mcode-executor.ts'], bundle: true, format: 'iife', target: 'node20', globalName: '__ctiMcode' });
if (Object.keys(build.metafile.inputs).sort().join(',') !==
  'src/mcode-executor.ts,src/runtime-process.ts,src/sse-utils.ts,src/strict-json-record.ts') throw new Error('Unexpected MCode dependencies.');
const old = baseline.split('\n'), next = built.toString('utf8').split('\n');
const span = (lines, start, end) => lines.slice(start - 1, end).join('\n');
const regions = [
  ['mcode.manifest', 240782,240792, 244247,244257],
  ['mavis.owner', 241904,241910, 245360,245373],
  ['mcode.routing', 252547,252559, 254529,254548],
  ['mcode.dispatch', 252750,252752, 254739,254740],
  ['mcode.stream', 252772,252774, 254760,254768],
  ['mavis.registry', 253544,253558, 255538,255558],
  ['mavis.binding', 253573,253573, 255573,255573],
];
const changes = regions.map(([id, a,b,c,d]) => ({
  id, before: span(old,a,b),
  after: span(next,c,d).replace(/\bpath131\b/gu, 'path104').replace(/\bpath103\b/gu, 'path85')
    .replace(/\bfs93\b/gu, 'fs76').replace(/\broute2\b/gu, 'route')
    .replace(/\b(isMcodePath|runMcodeText)\b/gu, '__ctiMcode.$1'),
}));
const anchor = 'function isMavisEnabled(config2) {';
changes.push({ id: 'mcode.module', before: anchor, after: build.outputFiles[0].text + '\n' + anchor });
const { code, review } = createReviewedDaemonCandidate({ baseline, expectedSha256, changes, sources, toolchain: { esbuild: esbuild.version } });
if (review.candidate !== 'b049b57fe576dcbf8c07606f07f80440776d1fbe4b1589b0cfb0578aab54907c'
    || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('Review MCode digest and companions: ' + review.candidate);
}
const companion = { name: 'mcp-credential-maintenance-host.mjs', sha256: 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a' };
if (hash(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion.name)) !== companion.sha256) {
  throw new Error('Unexpected companion.');
}
putArchive(root, 'suite340/modern/dist/daemon.mjs', code);
putArchive(root, 'suite340/mcode-review.json', JSON.stringify({ version: '3.4.0', built: hash(built), recipe: hash(JSON.stringify(regions)),
  ...review, companion }, null, 2) + '\n');
console.log(JSON.stringify({ before: expectedSha256, after: review.candidate, changes: changes.length }));
