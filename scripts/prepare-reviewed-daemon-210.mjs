// Prepare only. This recipe cannot publish, modify the installed app or select a target path.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';
import { documentChanges } from './lib/reviewed-daemon-210-documents.mjs';
import { evidenceChanges } from './lib/reviewed-daemon-210-evidence.mjs';
import { routerChanges } from './lib/reviewed-daemon-210-router.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const readArchive = file => fs.readFileSync(archiveInput(root, file, { allowLegacy: true }));
const read = file => fs.readFileSync(path.join(root, file));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const esbuild = createRequire(path.join(root, 'packages/bridge-runtime/scripts/build.js'))('esbuild').version;
if (esbuild !== '0.25.12') throw new Error('Use the reviewed Runtime build toolchain.');
const baseline = readArchive('suite204/candidate/dist/daemon.mjs').toString('utf8');
const built = read('packages/bridge-runtime/dist/daemon.mjs').toString('utf8');
const sources = [
  "packages/bridge-core/src/lib/bridge/agent-architecture.ts",
  "packages/bridge-core/src/lib/bridge/execution-requirement.ts",
  "packages/bridge-core/src/lib/bridge/conversation-engine.ts",
  "packages/bridge-runtime/src/main.ts",
  "packages/bridge-runtime/src/config.ts",
  "packages/bridge-runtime/src/codex-tool-receipt.ts",
  "packages/bridge-runtime/src/codex-provider.ts",
  "packages/bridge-runtime/src/codex-local-cli-provider.ts",
  "packages/bridge-runtime/src/mavis-executor-provider.ts",
  "packages/bridge-runtime/src/feishu-cloud-documents.ts",
  "packages/bridge-runtime/src/provider-turn-route.ts",
  "packages/bridge-runtime/src/provider-stream-policy.ts",
  "packages/bridge-runtime/src/codex-api-failover-provider.ts"
].map(file => ({ path: file, sha256: digest(read(file)) }));
const sourceDigest = digest(JSON.stringify(sources));
const { code, review } = createReviewedDaemonCandidate({
  baseline, expectedSha256: '6fc3e0bef8a5a1f75b833359ded0c38610e4a62ccc9dfe4a23c7ede06dd82885',
  changes: [...documentChanges(baseline, built), ...evidenceChanges(baseline, built), ...routerChanges(baseline, built)],
  sources, toolchain: { esbuild },
});

if (sourceDigest !== '517638d266c16423506fe2c9378b9115a7cb1f2122d8588dfb8dcf8c1ccd6764'
  || review.candidate !== '57f144b1cd0ce774526acae315ae1e41972e5bc0a054d4735c48c67ce8899734'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 2.1.0 source, output or companion inventory changed.');
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite210/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite210/review.json', JSON.stringify({
  version: '2.1.0', ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
