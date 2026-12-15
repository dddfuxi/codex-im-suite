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
const baseline = readArchive('suite323/candidate/dist/daemon.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
const input = '5387a37ecc8c6fc77caf546cd47f1c421dce6d3e68c81cdac14c497ca91903ce';
const base = '77652a8df7d88ae97c6670aa1f98532be6e0aca0553ca86ed7a481167e05e341';
if (digest(baseline) !== base || digest(built) !== input) throw new Error('Unexpected 3.2.3 baseline or development build.');
const inventory = {
  'packages/bridge-core/src/lib/bridge/agent-architecture.ts': '77750502169f90457953f72a7d7d54845e7b9ddca2b8c7b556908dbbaeee80c5',
  'packages/bridge-core/src/lib/bridge/turn-context.ts': '01f49cd37cabe7f1c2fb448fc39206e8b321fda82427472e9a2f3e08d5f35510',
  'packages/bridge-core/src/lib/bridge/turn-context-broker.ts': '172f283dcc491f966ea079b515f51fb907ee59e656cee1ff3e1412ca3340affd',
  'packages/bridge-core/src/lib/bridge/bridge-manager.ts': 'bbe71dc98312d5d196b03a1afb2ae4437c860c2cae41435c88b4afb90e4293d8',
  'packages/bridge-core/src/lib/bridge/conversation-engine.ts': 'b009812e18be6f44846958321baa893dba85813257c251812046f55f13610013',
  'packages/bridge-core/src/lib/bridge/host.ts': '6e7de3c8981f4c560f26652dc912858ac4fad06102937b05180c7b79813d204c',
  'packages/bridge-runtime/src/main.ts': '84d4b5cb80936fe558f29411a302ca51a463d80f56eca0f314f4ed3d7609d4c2',
  'packages/bridge-runtime/src/agent-home.ts': '0b985c995c88eef2e0c6129111f6ac19a8ad263a8750500406c922838f7e07e8',
  'packages/bridge-runtime/src/work-profile.ts': 'cdbd5e1d372813ed7f4ce9939e945c5176e61aea839cf845dfc29c4999f5d5b8',
  'packages/bridge-runtime/src/work-profile-retrieval.ts': 'af7893ca6bde63a818d1031c74e1005a6549c3256fba2c8564af6a88164f3afd',
  'packages/bridge-runtime/src/codex-provider.ts': 'c387aed608755516b4b4abea4170809fd7955c39dfa57469f215921f087165d5',
};
const sources = Object.entries(inventory).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
// esbuild renumbered shared fs/path bindings after moving the work-profile parser.
// Compare the actual installed preimages first; never ship these unrelated renames.
const original = baseline.toString('utf8'), development = built.toString('utf8');
const previous = readArchive('suite324/dev-before.mjs');
if (digest(previous) !== 'bb90f4633e8afd091ba9584e8f7683955e04569a56a009f2c01d51ccf73b3fee')
  throw new Error('Unexpected development preimage.');
const regions = {
  contextPolicy: ['        id: "context_broker.bounded_evidence",', '        promptLines:'],
  classifierPolicy: ['        id: "capability_router.standalone_advice_sdk",', '        id: "capability_router.provider_attempt",'],
  current: ['function formatStructuredTurnContext(', 'function resolverEvidenceRank('],
  classify: ['  if (lease && (lease.home !== home', '    fs'],
  output: ['function buildBridgeReplyGuardrails(', 'function summarizeToolBlocks('],
  gate: ['function isStandaloneAdviceTurn(', 'function isIsolatedAdviceTurn('],
  profileFlag: ['async function loadAgentHomePromptSections(input) {', '  } catch (error'],
  selectedHit: ['        priorityTurnContext: standaloneAdvice ? void 0 : options2?.priorityTurnContext,', '        workingDirectory:'],
  retainHit: ['  sections.push(`Bridge reply style:', '  if (historyEntries.length > 0)'],
  query: ['    const agentHomeSections = await loadAgentHomePromptSections({', '      channelType:'],
  broker: ['    prompt: formatStructuredTurnContext(', '    hasPlatformEvidence:'],
  request: ['    const resolvedTurnContext = await resolveStructuredTurnContext({', '      channelType:'],
  home: ['function readAgentHomePromptSections(', 'function sourceGroup('],
  host: ['      readPromptSections: async (input) => readAgentHomePromptSections(', '        maxDocumentChars:'],
};
function extract(text, [start, stop]) {
  const i = text.indexOf(start), end = text.indexOf(stop, i + start.length);
  if (i < 0 || i !== text.lastIndexOf(start) || end <= i || end-i > 12000) throw new Error('Ambiguous block: '+start);
  return text.slice(i, end);
}
function rebind(id, block, old) {
  if (id === 'selectedHit') return block.replaceAll('binding2.', 'binding.');
  if (id === 'classify') return block.replaceAll('path47.join(home,', 'path31.join(home,');
  if (id === 'home') return block.replaceAll(old ? 'path54.' : 'path55.', 'path38.')
    .replaceAll(old ? 'fs44.' : 'fs45.', 'fs30.');
  return block;
}
const changes = Object.entries(regions).map(([id, region]) => {
  // In 3.2.3 the entry following the tutorial is execution_evidence.
  const before = extract(original, id === 'classifierPolicy'
    ? [region[0], '        id: "capability_router.execution_evidence",'] : region);
  const preimage = rebind(id, extract(previous.toString('utf8'), region), true);
  if (before !== preimage) throw new Error('Preimage drift: ' + id);
  const after = rebind(id, extract(development, region), false);
  return { id, before, after };
});
// Preserve the existing writer. A private closure owns only the read index and
// its parser; use the verified constants from this baseline's v2 document writer.
const constants = ['var PROFILE_MARKER = ', 'var RECENT_CHANGE_LIMIT = '];
if (extract(original,constants) !== extract(development,constants)) throw new Error('Profile revision mismatch');
const parser = extract(development, ['function* entryBlocks(existing) {', 'function parseRecentChanges(']);
const ranker = extract(development, ['var indexes = /* @__PURE__ */ new Map();\nvar MAX_PATHS = 16;', '// src/human-document-governance.ts']);
if (/\b(?:profileHash324|retrieveWorkProfile|WORK_PROFILE_QUERY_LIMIT)\b/.test(original)) throw new Error('Name collision');
const homeChange = changes.find(c => c.id === 'home');
homeChange.after = [
  'import { createHash as profileHash324 } from "node:crypto";',
  extract(development, ['var WORK_PROFILE_QUERY_LIMIT = ', 'function resolvePromotedWorkProfilePath(']),
  'const retrieveWorkProfile = (() => {', parser, ranker.replace('createHash7("sha256")', 'profileHash324("sha256")'),
  'return retrieveWorkProfile;', '})();', homeChange.after,
].join('\n');
const { code, review } = createReviewedDaemonCandidate({
  baseline: baseline.toString('utf8'), expectedSha256: base,
  changes, sources, toolchain: { esbuild },
});
if (review.candidate !== 'd2d8b46c330ba9d295271246160f2e7a96b29365fca6596a3fc6b52e38de0601'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.2.4 output or companion inventory changed: ' + review.candidate);
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite324/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite324/review.json', JSON.stringify({
  version: '3.2.4', built: digest(built), recipe: digest(JSON.stringify(regions)), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
