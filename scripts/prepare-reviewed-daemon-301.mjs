// 3.0.1: fixed reviewed program deltas, no install path or user data access.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const readArchive = file => fs.readFileSync(archiveInput(root, file, { allowLegacy: true }));
const read = file => fs.readFileSync(path.join(root, file));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const esbuild = createRequire(path.join(root, 'packages/bridge-runtime/scripts/build.js'))('esbuild').version;
const baseline = readArchive('suite300/candidate/dist/daemon.mjs').toString('utf8');
const built = read('packages/bridge-runtime/dist/daemon.mjs').toString('utf8');
const expectedSha256 = 'd78e2f59cee60089500e565e2f186663925cb77783e7a0c0f27d26d28dae89aa';
if (esbuild !== '0.25.12' || hash(built) !== 'bf5235b9afeabdc9b8687149955c76cebd44ecc8d214854c1e800fd33a7dd31c') throw Error('Unreviewed build.');
const sources = [
  'packages/bridge-core/src/lib/bridge/agent-architecture.ts',
  'packages/bridge-core/src/lib/bridge/host.ts',
  'packages/bridge-core/src/lib/bridge/adapters/feishu-adapter.ts',
  'packages/bridge-core/src/lib/bridge/channels/feishu/cards/scheduled-check-in.ts',
  'packages/bridge-core/src/lib/bridge/bridge-manager.ts',
  'packages/bridge-runtime/src/main.ts',
  'packages/bridge-runtime/src/scheduled-task-host.ts',
  ...['types','check-ins','check-in-host','presentation','service'].map(n => 'packages/bridge-runtime/src/scheduled-tasks/' + n + '.ts'),
].map(file => ({ path: file, sha256: hash(read(file)) }));
const sourceDigest = hash(JSON.stringify(sources));
const changes = [];
const edit = (id, before, after) => changes.push({ id, before, after });
const inject = (id, anchor, addition) => edit(id, anchor, addition + anchor);
function section(text, from, until) {
  const start = text.indexOf(from);
  const end = text.indexOf(until, start + from.length);
  if (start < 0 || end < 0) throw Error('Missing reviewed section: ' + from);
  return text.slice(start, end);
}
const part = (from, until) => section(built, from, until);
const line = prefix => part(prefix, '\n');
edit('owner', lineFromBase('        responsibility: "Route one-shot reminders'), line('        responsibility: "Route schedules through'));
function lineFromBase(prefix) { return section(baseline, prefix, '\n'); }
inject('native-event', 'var FeishuAdapter = class extends BaseChannelAdapter {',
  part('var checkInCallback = ', '// ../bridge-core/dist/lib/bridge/sticker-feedback-binding.js'));
const mobile = '      if (typeof callbackData === "string" && callbackData.startsWith(TURN_ACTION_PREFIX)) {';
inject('adapter', mobile, part('      if (typeof callbackData === "string" && callbackData.startsWith("scheduled-check-in:")) {', mobile));
const memberEnd = '  buildFeishuScopeApplyUrl(appId, scopes, baseUrl) {';
edit('roster', section(baseline, '  async fetchChatMemberNames(chatId) {', memberEnd),
  part('  async fetchChatMemberNames(chatId, signal, verifyOpenId) {', memberEnd));
edit('interactive-receipt', '        verifiedMediaAction: mediaAction\n      }, { sessionId: input.sessionId, dedupKey: input.dedupKey });',
  '        verifiedMediaAction: mediaAction,\n' + line('        feishuRequireInteractive: input.feishuRequireInteractive') +
  '\n      }, { sessionId: input.sessionId, dedupKey: input.dedupKey });');
// Keep the shipped process/control, retry, cancellation, and permission implementations intact.
const registry = part('// src/scheduled-tasks/check-in-host.ts\nimport ', '// src/scheduled-task-host.ts\nfunction createScheduledTaskIsolatedWorkspacePlan')
  .replaceAll(/\b(createHash[45]|randomUUID2|fs50|path61)\b/gu, 'suite301_$1');
inject('ledger-and-host', '// src/scheduled-tasks/presentation.ts\n', registry);
edit('label', 'function actionLabel(kind) {', line('function actionLabel(kind) {') + '\n' + line('  if (kind === "check_in") return '));
inject('execute', "            if (action.kind === 'notify') {", part('      if (action.kind === "check_in") {\n        if (!isScheduledGroupCheckIn', '      if (action.kind === "notify") {'));
inject('unsupported', '            const tool = requestedTool;\n            if (!tool) {',
  part('      if (action.kind !== "controlled_tool") {\n        return { ok: false, errorKind: "invalid_input"', '      const tool = requestedTool;'));
inject('bind-host', '        inspectComputer: options.inspectComputer,', line('    checkIn: options2.checkIn,').replace('options2.', 'options.') + '\n');
inject('admit', '    scheduledFor,\n    trigger,\n    attempt: 1,\n    queuedAt,', line('    ...task.action.kind === "check_in" ? { checkInVersion:') + '\n');
const deliveryStart = '    deliver: async ({ task, run, payload, redelivery }) => {';
const deliveryEnd = '\n  });\n  scheduledTaskService = createScheduledTaskService({';
edit('scheduled-delivery', section(baseline, deliveryStart, deliveryEnd), part(deliveryStart, deliveryEnd));
inject('runtime', '    ...computerInspection\n  });\n  const scheduledTaskScheduler',
  line('    checkIn: createScheduledCheckInHost(').replace('path118.', 'path104.') + '\n');
const { code, review } = createReviewedDaemonCandidate({baseline, expectedSha256, changes, sources, toolchain:{esbuild}});
if (sourceDigest !== '3ea02d42d6bdebe852bc7b7935931d16c1b5911efdea7225ade838698e3546ba'
  || review.candidate !== 'a21a6d52720003119b690e378bc83d8a8f8d38123a600207caf6cc76163e7944'
  || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') throw Error('Re-review scheduled check-in changes.');
const companion = 'mcp-credential-maintenance-host.mjs';
const sha256 = hash(readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + companion));
if (sha256 !== 'a608157368fcedae990327b93456b075334e291daa2aec579b23099801b5217a') throw Error('Companion changed.');
putArchive(root, 'suite301/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite301/review.json', JSON.stringify({ version: '3.0.1', built: hash(built), ...review, companion: { name: companion, sha256 } }, null, 2) + '\n');
console.log(JSON.stringify({sourceDigest, candidate: review.candidate, imports: review.relativeImports, changes: review.changes.length}));
