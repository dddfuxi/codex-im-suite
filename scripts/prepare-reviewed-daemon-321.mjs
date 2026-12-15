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
const baseline = readArchive('suite320/candidate/dist/daemon.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
const input = '342f5fa4bd92a2735acea4cadc76034582f5a5db06fd23be566a8d192242a503';
const base = '4b4ed50dde6527f77328047f1453f61a8820346a9d16d2a77bdc3467ab9563fd';
if (digest(baseline) !== base || digest(built) !== input) throw new Error('Unexpected 3.2.0 baseline or development build.');
const inventory = {
  'packages/bridge-core/src/lib/bridge/agent-architecture.ts': '3693dafc69b45aa0ea2addb55f79f5953192476daf57481bf821caa5600f4872',
  'packages/bridge-core/src/lib/bridge/application/owner-development.ts': '744402a325e9165417a71289b69c6aadf6cf0aff0a0086a6152966ac52f91ba6',
  'packages/bridge-core/src/lib/bridge/host.ts': '970e3331e0fa44ae372ef0ae5fcc9fdd5d7225df9fa720ae870ec8f03d15c891',
  'packages/bridge-runtime/src/projects/owner-development.ts': 'd01e32e00846e9d85a22bda9347e09046df80a8fe124892f2ee88733d33e6775',
  'packages/bridge-runtime/src/projects/owner-git-pull.ts': '690ea25375ac00224f67505fdf905480ebeb96e6c26d5b5bb9a3a8a0e453c18c',
};
const sources = Object.entries(inventory).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
// Preserve the installed closures, imports, providers and unrelated code.
// Only replace the policy line, native card handling, Git checks and grant forwarding.
const regions = [
  ['owner-policy', '        responsibility: "A fresh private Owner in code mode', '', '\n'],
  ['owner-card', 'var PROJECT_ACTION = "owner-pull:";', '  pending.set(nonce, {', '\n}\n'],
  ['owner-git', 'var windows = process.platform === "win32";\nvar git = windows ?', 'async function runOwnerGitPull', '\n}\n'],
  ['owner-grant', '    async pull(input, fingerprint', '', '        store.releaseSessionLock(input.sessionId, lock);'],
];
const changes = regions.map(([id, start, anchor, stop]) => {
  function extract(text) {
    const from = text.indexOf(start);
    const marker = text.indexOf(anchor, from);
    const end = text.indexOf(stop, marker);
    if (from < 0 || from !== text.lastIndexOf(start) || marker < from || end < marker) throw new Error('Unmatched ' + id);
    return text.slice(from, end + stop.length);
  }
  return { id, before: extract(baseline.toString('utf8')), after: extract(built.toString('utf8')) };
});
const { code, review } = createReviewedDaemonCandidate({
  baseline: baseline.toString('utf8'), expectedSha256: base,
  changes, sources, toolchain: { esbuild },
});
if (review.candidate !== '1fd0ee8611e819987d049669226359832c1e8cb566076e994b429b1eb394d21f'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.2.1 output or companion inventory changed.');
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite321/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite321/review.json', JSON.stringify({
  version: '3.2.1', built: digest(built), recipe: digest(JSON.stringify(regions)), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
