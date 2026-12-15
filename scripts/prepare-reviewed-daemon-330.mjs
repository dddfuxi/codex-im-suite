// Prepare only. Never import or execute either daemon. Every line range below
// refers to a hash-pinned function in a hash-pinned build, not a working tree.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { desktopModule } from './build-live-desktop-dispatch.mjs';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const readArchive = file => fs.readFileSync(archiveInput(root, file, { allowLegacy: true }));
const read = file => fs.readFileSync(path.join(root, file));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const esbuild = createRequire(path.join(root, 'packages/bridge-runtime/scripts/build.js'))('esbuild').version;
if (esbuild !== '0.25.12') throw new Error('Use the reviewed Runtime build toolchain.');
const base = '6f3e91614b02adc3c2686588f2d5b5b81d01b9de54b1a481ee67aecb901b5b9a';
const baseline = readArchive('suite325/candidate/dist/daemon.mjs');
const previous = readArchive('suite330/dev-before.mjs');
const built = read('packages/bridge-runtime/dist/daemon.mjs');
if (digest(baseline) !== base || digest(previous) !== '7f9fdb70404908fa9a717bf476072a9bc43e840642f74ebca3beee75708d0172'
    || digest(built) !== '9cfbc47abd43e16146ea77bd8ccd9dc73a2632def889781a7caf59ff06e884e0') {
  throw new Error('Unexpected 3.2.5 baseline or development image.');
}
const inventory = {
  "scripts/build-live-desktop-dispatch.mjs": "f0b7dcf14cd61b05bbdc8301d735d55d8457772cdf2695857eca0ebe06d1ec57",
  "packages/bridge-core/src/lib/bridge/agent-architecture.ts": "6e7ed19fba550d5e7555b7d3a94257c6650e1da2bfbbab8531c583a0e5c3f412",
  "packages/bridge-core/src/lib/bridge/host.ts": "e1c54fc5262fbbb2916620dcd2f295354dfe18c07b040a431163d000238a7b0e",
  "packages/bridge-core/src/lib/bridge/bridge-manager.ts": "b27582f0173b695fd402bdb3af5db1f802c416d53ce4867ae1452da4439c43c3",
  "packages/bridge-core/src/lib/bridge/application/feishu-desktop-dispatch.ts": "d430a19833cf675d8cc89bfe373bf3e176d99aaba78d039f65ff1d7179fb241a",
  "packages/bridge-core/src/lib/bridge/application/mcp-credential-maintenance-policy.ts": "056dce8630a48a8ccff8f71f2c44fb443be87bc8ad64f9629d84ae2c22384613",
  "packages/bridge-core/src/lib/bridge/application/owner-development.ts": "905999c7142d0498fa5a7b7200c215167bf56a2be1691ca42f696ad8715de579",
  "packages/bridge-core/src/lib/bridge/application/computer-inspection.ts": "ac121455e55cbeef531537fd8eff8c152055fba8f09d7f0c2974116725d96423",
  "packages/bridge-runtime/src/feishu-desktop-dispatch.ts": "99c0d2dabe71e24063037d3542d6dc6a8d24187f99f2c5984510f5066246257a",
  "packages/bridge-runtime/src/feishu-desktop-transport.ts": "20453514c58f87efc7ef47ba6bbdb0e6b18ac120884b9f91c40c290ba476134d",
  "packages/bridge-runtime/src/feishu-desktop-board.ts": "9604f25f98764417c64df3f415b67232ef9e647ab29261de9082c0907f279780",
  "packages/bridge-runtime/src/feishu-private-text.ts": "a20796cde073ab9f6fe7245c83b8c3a9310626e9b99dfd9401767808753f17de",
  "packages/bridge-runtime/src/strict-json-record.ts": "eceae91f0a50d61c502711f17108e3d42572239f5c6050e831f71bbbcfdd1a07",
  "packages/bridge-runtime/src/runtime-process.ts": "b12b832d8e9659bcc37c81bd549c2c1021b45e32636aa991198723eb49cff631",
  "packages/bridge-runtime/src/json-file-repository.ts": "e9356a82fefb320346a35b546f9d05b5f9cb84f8d0308f05039a0313cef1fdb0",
  "packages/bridge-runtime/src/atomic-text-file.ts": "16ffb40411fa543e2cd9502fd823b7284f29c0e85413db671aac3d16a649c8b3",
  "packages/bridge-runtime/src/scheduled-tasks/computer-inspection.ts": "b831fd0b9ea281014409a982943c5c418912091a8b820e67080fb7ed8befe983"
};
const sources = Object.entries(inventory).map(([file, sha256]) => {
  if (digest(read(file)) !== sha256) throw new Error('Re-review changed source: ' + file);
  return { path: file, sha256 };
});
const sourceDigest = digest(JSON.stringify(sources));
const original = baseline.toString('utf8'), development = built.toString('utf8'), prior = previous.toString('utf8');
function extract(text, start, stop) {
  const i = text.indexOf(start), end = text.indexOf(stop, i + start.length);
  if (i < 0 || i !== text.lastIndexOf(start) || end <= i) throw new Error('Ambiguous block: ' + start);
  return text.slice(i, end);
}
const start = '// Private desktop dispatch (reviewed narrow build).';
const stop = 'const { observeFeishuDesktopDispatch, isFreshFeishuPrivateUserText } = __ctiDesktop;\n';
const before = extract(original, start, stop) + stop;
const after = await desktopModule();
if (digest(after) !== '701e8ee94ffdd04ebd6bdd5fcdb38a826402fba739e5f63237caa3f1124f96fd') throw new Error('Private module drift.');
// New board imports renumber the IIFE's Node import aliases. Retain the same
// implementation of the process, storage, JSON and real-time inbound guards.
for (const file of ['runtime-process', 'atomic-text-file', 'json-file-repository', 'strict-json-record', 'mcp-credential-maintenance-policy']) {
  const body = text => text.split('  // desktop:' + file + '.ts\n').at(-1).split('  // desktop:')[0]
    .replace(/^  var import_node_\w+ = __toESM\(__require\("node:[\w/]+?"\)\);\n/gmu, '')
    .replace(/\b(import_node_[a-z_]+)\d+\b/gu, '$1');
  if (body(before) !== body(after)) throw new Error('Unrelated dependency changed: ' + file);
}
const changes = [{ id: 'desktop.module', before, after }];
const owner = text => extract(text, 'async function handleOwnerDevelopment(', '\n}');
if (owner(original) !== owner(prior)) throw new Error('Owner handler drift.');
changes.push({ id: 'owner.access', before: owner(original), after: owner(development) });
const inspection = text => extract(text, 'async function runComputerInspection(', '\n}');
changes.push({ id: 'inspection.observe', before: inspection(original), after: inspection(development) });
const collector = extract(original, '    const inspectComputer = async ({ actor, chatId, signal }) => {', '\n    };');
changes.push({ id: 'inspection.result', before: collector, after: collector
  .replace('return { text: DENIED };', 'return { text: DENIED, status: "denied" };')
  .replace('return { text: allowed() ? report(sample) : DENIED };',
    'return allowed() ? { text: report(sample), status: "executed" } : { text: DENIED, status: "denied" };') });

// Zero-based half-open ranges: [installed start, installed end, built start, built end].
// Keep every intervening line of the installed manager, including earlier private
// patches. Do not copy the development manager or its unrelated dependencies.
const regions = {
  access: [[243,243,243,244],[244,245,245,247],[246,246,248,249]],
  inspection: [[252,255,255,263]],
  greeting: [[555,556,564,572]],
  observe: [[705,706,721,723]],
  cancelled: [[740,740,757,758]],
  cloudNotice: [[817,817,835,836]],
  cloudDelivered: [[884,884,903,904]],
  cloudCancel: [[901,901,921,922]],
  tools: [[1081,1083,1102,1105]],
  thinking: [[1225,1225,1247,1248],[1226,1226,1249,1250]],
  providerFailure: [[1310,1310,1334,1335]],
  failureDelivery: [[1336,1337,1361,1362],[1344,1344,1369,1370],[1345,1345,1371,1372]],
  cliAuthorization: [[1436,1437,1465,1467],[1438,1438,1468,1469]],
  outcome: [[1623,1623,1664,1668]],
  journal: [[1695,1695,1740,1741]],
  card: [[1731,1731,1777,1778]],
  document: [[1739,1739,1786,1787],[1749,1749,1797,1798],[1752,1753,1801,1803]],
  attachments: [[1802,1803,1852,1854],[1806,1806,1857,1859],[1812,1812,1865,1866]],
  upload: [[1859,1860,1913,1914],[1865,1865,1919,1920],[1867,1867,1922,1923],[1876,1876,1932,1933]],
  fallback: [[1890,1891,1947,1948],[1896,1896,1953,1954]],
  complete: [[1909,1909,1968,1974]],
  failure: [[1961,1961,2031,2037]],
  final: [[1998,1998,2074,2078]],
};
const manager = text => extract(text, 'async function handleMessage(', 'async function handleCommand(').split('\n');
const installed = manager(original);
const compiled = manager(development);
for (const [name, edits] of Object.entries(regions)) {
  // Pad with unchanged context for unique byte anchors, never reformat it.
  const lo = edits[0][0] - 2, hi = edits.at(-1)[1] + 2;
  const from = installed.slice(lo, hi);
  const to = [...from];
  for (const [i,j,p,q] of [...edits].reverse()) {
    let insert = compiled.slice(p, q).join('\n');
    if (name === 'inspection') insert = insert.replace('await runComputerInspection(', 'await __ctiComputerInspection.runComputerInspection(');
    if (name === 'greeting') insert = insert.replaceAll('binding2', 'binding');
    if (name === 'tools') insert = insert.replaceAll('status2', 'status');
    if (name === 'complete') insert = insert.replace('else if (finalOutcomeError)',
      'else if (turnOutcomeError || result.hasError || isExplicitUnfinishedReplyText(durablePlan.text))');
    to.splice(i - lo, j - i, ...insert.split('\n'));
  }
  changes.push({ id: 'manager.' + name, before: from.join('\n'), after: to.join('\n') });
}
const { code, review } = createReviewedDaemonCandidate({
  baseline: original, expectedSha256: base, changes, sources, toolchain: { esbuild },
});
if (review.candidate !== 'f71c7e31baf239c9bf2a547e8238fb85e4e3309718562e7ac6b2a669488caa01'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('The reviewed 3.3.0 output or companion inventory changed: ' + review.candidate);
}
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = digest(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') {
  throw new Error('The companion differs from the one used for acceptance.');
}
putArchive(root, 'suite330/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite330/review.json', JSON.stringify({
  version: '3.3.0', built: digest(built), recipe: digest(JSON.stringify(regions)), ...review, companion: { name: companion, sha256 },
}, null, 2) + '\n');
console.log(JSON.stringify({ before: review.before, after: review.candidate, changes: review.changes.length, sourceDigest }));
