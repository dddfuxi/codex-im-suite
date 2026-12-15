import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test, type TestContext } from 'node:test';
import { WINDOWS_ISOLATION_PROTOCOL, WINDOWS_ISOLATION_TURN_PROTOCOL, WORKSPACE_WRITEBACK_RETENTION_PREFIX } from '@codex-im-suite/contracts/windows-isolation';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { reclaimWindowsIsolationProjection } from '../windows-isolation-recovery.js';
import { buildWorkspaceWritebackInputPlan } from '../artifacts/workspace-change-preview.js';
import { createWorkspaceChangeApprovalHost } from '../artifacts/workspace-change-approval.js';
import { readWorkspaceRecoveryIntent, readWorkspaceReversalIntent } from '../artifacts/workspace-writeback-owner.js';
import { parseWindowsIsolationMessage } from '../windows-isolation-client.js';
import { parseWindowsIsolationTurnMessage, withWindowsIsolationTurn, type WindowsIsolationTurn } from '../windows-isolation-turn.js';
import { RuntimeIsolatedToolTurn } from '../isolated-turn-tools.js';
import { TurnToolExecutor } from '../turn-tool-executor.js';
import { McpBridge } from '../mcp-bridge.js';
import type { JsonToolRequest } from '../local-agent-tool-protocol.js';
import type { Config } from '../config.js';
import { runRuntimeProcess } from '../runtime-process.js';
import { readWorkspaceReviewPanel } from '../artifacts/workspace-review-panel.js';
import { getWorkspacePathError } from '../workspace-path-access.js';

test('turn receipts reject the single-command protocol, duplicate fields and invalid command receipts', () => {
  const receipt = { protocol: WINDOWS_ISOLATION_TURN_PROTOCOL, type: 'command_result', requestId: 'a'.repeat(32),
    sequence: 1, exitCode: 0, stdout: '中文', stderr: '', cleanupConfirmed: true };
  assert.deepEqual(parseWindowsIsolationTurnMessage(Buffer.from(JSON.stringify(receipt))), receipt);
  assert.throws(() => parseWindowsIsolationMessage(Buffer.from(JSON.stringify(receipt))));
  for (const patch of [{ protocol: WINDOWS_ISOLATION_PROTOCOL }, { sequence: 0 }, { sequence: 257 }, { cleanupConfirmed: false },
    { exitCode: null }, { stdout: '\ud800' }, { unexpected: 1 }])
    assert.throws(() => parseWindowsIsolationTurnMessage(Buffer.from(JSON.stringify({ ...receipt, ...patch }))));
  assert.throws(() => parseWindowsIsolationTurnMessage(Buffer.from(JSON.stringify(receipt).replace('"sequence":1', '"sequence":1,"sequence":1'))));
  const reviewed = { protocol: WINDOWS_ISOLATION_TURN_PROTOCOL, type: 'reviewed', requestId: receipt.requestId, reviewSha256: 'b'.repeat(64) };
  assert.deepEqual(parseWindowsIsolationTurnMessage(Buffer.from(JSON.stringify(reviewed))), reviewed);
  for (const patch of [{ reviewSha256: 'wrong' }, { path: 'untrusted.json' }, { requestId: null }]) {
    assert.throws(() => parseWindowsIsolationTurnMessage(Buffer.from(JSON.stringify({ ...reviewed, ...patch }))));
  }
});

const otherVolume = process.env.CTI_TEST_WRITEBACK_OTHER_VOLUME_ROOT;
function fixture(t: TestContext, ttlMs?: number, crossVolume = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-isolated-turn-'));
  t.after(async () => {
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    for (let retry = 0; ; retry++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (retry >= 30) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
  });
  const sourceFixture = crossVolume ? fs.mkdtempSync(path.join(otherVolume!, 'cti-writeback-volume-')) : root;
  if (crossVolume) {
    const identity = fs.lstatSync(sourceFixture, { bigint: true });
    t.after(() => {
      assert.equal(path.parse(sourceFixture).root.toLowerCase(), path.resolve(otherVolume!).toLowerCase());
      assert.match(path.basename(sourceFixture), /^cti-writeback-volume-[\w-]+$/u);
      const current = fs.lstatSync(sourceFixture, { bigint: true });
      assert(current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino);
      fs.rmSync(sourceFixture, { recursive: true });
    });
    assert.notEqual(fs.statSync(root, { bigint: true }).dev, identity.dev, 'fixture must use a different real volume');
  }
  const source = path.join(sourceFixture, '项目'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'input.txt'), '原项目', 'utf8');
  const plan = { version: 'cti-turn-workspace/v1' as const, createdAt: new Date().toISOString(), expiresAfterTurn: true as const,
    resolvedFrom: 'session_binding' as const,
    primaryWorkspace: { path: source, accessMode: 'read_write' as const, evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true as const },
    temporaryMounts: [], deniedRoots: [] };
  const registry = path.join(root, 'project-registry.json');
  const writeRegistry = (accessMode = 'read_write', workspaceRoot = source) => fs.writeFileSync(registry, JSON.stringify({
    schema: 'codex-im-suite/project-registry/v1', projects: [{ id: 'test-project', type: 'generic', displayName: '隔离验收', enabled: true, accessMode, workspaceRoot }],
  }));
  writeRegistry();
  const permissionsPath = path.join(root, 'permissions.json');
  fs.writeFileSync(permissionsPath, JSON.stringify({ Protocol: 'cti-permissions/v1', Subjects: [
    { ChannelType: 'feishu', UserId: 'ou_fixture', Role: 'owner' },
  ] }));
  const storageOptions = { scratchRoot: path.join(root, 'scratch'), uploadRoot: path.join(root, 'uploads'), artifactRoot: path.join(root, 'artifacts'),
    projectRegistryPath: registry, permissionsPath, writebackHost: hostDll && dotnetExecutable ? { hostDll, dotnetExecutable } : undefined };
  const storage = new RuntimeTurnStorage(storageOptions);
  const lease = storage.createWindowsIsolationLease({ sessionId: 'turn-session', turnId: 'turn-1', workspacePlan: plan, ttlMs });
  const owner = path.join(storage.getScratchDirectory(lease), 'isolation', lease.requestId);
  const tool = (sourcePath: string, relativePath: string) => ({ sourcePath, relativePath,
    expectedSha256: crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex') });
  const cmd = path.join(root, 'cmd.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot!, 'System32', 'cmd.exe'), cmd);
  const projection = { toolFiles: [tool(process.execPath, 'node.exe'), tool(cmd, 'cmd.exe')],
    executableRelativePath: 'node.exe', arguments: [] as string[] };
  return { root, source, plan, storage, storageOptions, lease, owner, projection, registry, permissionsPath, writeRegistry };
}

const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL, dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const fixtureDll = process.env.CTI_WINDOWS_ISOLATION_FIXTURE_DLL;
const native = { skip: process.platform !== 'win32' || !hostDll || !dotnetExecutable, timeout: 30000 };
const turnCases: Array<{ mode: string; passed: boolean; cleanupConfirmed: boolean }> = [];
const configForWriteback = (source: string): Config => ({ runtime: 'codex', defaultWorkDir: source, defaultMode: 'code', enabledChannels: [],
  toolIsolationHostDll: hostDll, toolIsolationDotnetExecutable: dotnetExecutable });

test('shared executor keeps isolation until the approved native transaction writes the selected changes', native, async t => {
  const proof = { mode: 'SharedExecutor', passed: false, cleanupConfirmed: false, writebackCommitted: false }; turnCases.push(proof);
  const f = fixture(t);
  fs.writeFileSync(path.join(f.source, 'delete.txt'), 'original to remove');
  fs.mkdirSync(path.join(f.source, 'old-empty'));
  fs.mkdirSync(path.join(f.source, 'unchanged'));
  const params = { sessionId: 'turn-session', turnId: 'turn-1', prompt: '生成并读取测试附件', workspacePlan: f.plan };
  const localTurn = new RuntimeIsolatedToolTurn({ params, storage: f.storage, hostDll: hostDll!, dotnetExecutable: dotnetExecutable! });
  const executor = new TurnToolExecutor(new McpBridge({ runtime: 'codex', defaultWorkDir: f.source, defaultMode: 'code', enabledChannels: [] }));
  const access = { workingDirectory: f.source, allowedRoots: [f.source], resolveExistingInProjection: true };
  const execute = (tool: JsonToolRequest['tool'], args: Record<string, unknown>) => executor.execute({ action: 'tool_request', tool, args }, { access, localTurn });
  try {
    const stale = await execute('shell_artifact', { command: 'node -e "process.exit(0)"', cwd: f.source, artifactPaths: ['input.txt'] });
    assert.equal(stale.ok, false, JSON.stringify(stale));
    assert.equal(stale.replayBlocked, true);
    const first = await execute('shell', { command: `node -e "require('fs').writeFileSync('new.txt','copy-state')"`, cwd: f.source });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(fs.existsSync(path.join(f.source, 'new.txt')), false);
    const read = await execute('read_file', { path: 'new.txt' });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal((read.data as { content: string }).content, 'copy-state');
    const artifact = await execute('shell_artifact', { command: `node -e "require('fs').appendFileSync('new.txt','-artifact')"`, cwd: f.source,
      artifactPaths: ['new.txt'] });
    assert.equal(artifact.ok, true, JSON.stringify(artifact));
    const files = (artifact.data as { artifacts: string[] }).artifacts;
    assert.equal(fs.readFileSync(files[0], 'utf8'), 'copy-state-artifact');
    const bypass = await executor.execute({ action: 'tool_request', tool: 'read_file', args: { path: 'input.txt' } }, { access });
    assert.equal(bypass.ok, false);
    const modify = await execute('shell', { command: "node -e \"const fs=require('node:fs');fs.writeFileSync('input.txt','modified');fs.unlinkSync('delete.txt');fs.rmdirSync('old-empty');fs.mkdirSync('new-empty');fs.mkdirSync('nested');fs.writeFileSync('unchanged/new.txt','modified')\"", cwd: f.source });
    assert.equal(modify.ok, true, JSON.stringify(modify));
    const nested = await execute('shell_artifact', { command: `node -e "require('fs').writeFileSync('second.txt','modified')"`, cwd: 'nested', artifactPaths: ['second.txt'] });
    assert.equal(nested.ok, true, JSON.stringify(nested));
    assert.equal(fs.readFileSync((nested.data as { artifacts: string[] }).artifacts[0], 'utf8'), 'modified');
    assert.equal(fs.existsSync(path.join(f.source, 'nested')), false);
  } finally { await localTurn.close(); }
  assert.equal(fs.existsSync(path.join(f.source, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '原项目');
  assert.equal(fs.readFileSync(path.join(f.source, 'delete.txt'), 'utf8'), 'original to remove');
  assert.equal(fs.existsSync(path.join(f.source, 'new-empty')), false);
  assert(fs.statSync(path.join(f.source, 'old-empty')).isDirectory());
  const turnRoot = path.dirname(f.owner), requestId = fs.readdirSync(turnRoot).find(name => name !== f.lease.requestId)!;
  const reviewRoot = path.join(turnRoot, requestId);
  const reviewBytes = fs.readFileSync(path.join(reviewRoot, 'workspace-review.json'));
  const review = JSON.parse(reviewBytes.toString('utf8'));
  const ledger = JSON.parse(fs.readFileSync(path.join(reviewRoot, 'execution.json'), 'utf8'));
  assert.equal(ledger.diskCleanup, 'removed');
  assert.equal(ledger.changeReviewSha256, crypto.createHash('sha256').update(reviewBytes).digest('hex'));
  assert.equal(ledger.changeReviewOwnerSha256, crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(reviewRoot, 'lease', 'review-owner.json'))).digest('hex'));
  assert.equal(review.projectionSha256, ledger.projectionSha256);
  assert.deepEqual(review.changes.map((item: { mountIndex: number; relativePath: string; before: {kind: string} | null; after: {kind: string} | null }) =>
    [item.mountIndex, item.relativePath, item.before?.kind ?? null, item.after?.kind ?? null]), [
    [0, 'delete.txt', 'file', null], [0, 'input.txt', 'file', 'file'], [0, 'nested', null, 'directory'],
    [0, 'nested/second.txt', null, 'file'], [0, 'new-empty', null, 'directory'], [0, 'new.txt', null, 'file'], [0, 'old-empty', 'directory', null],
    [0, 'unchanged/new.txt', null, 'file'],
  ]);
  const blobs = path.join(reviewRoot, 'lease', 'review-blobs');
  assert.equal(fs.readdirSync(blobs).length, 2, 'identical candidate bytes occupy one blob');
  const updated = review.changes[1];
  assert.equal(updated.before.sha256, crypto.createHash('sha256').update('原项目').digest('hex'));
  assert.equal(fs.readFileSync(path.join(blobs, updated.after.sha256 + '.bin'), 'utf8'), 'modified');
  assert.equal(fs.readFileSync(path.join(blobs, review.changes[5].after.sha256 + '.bin'), 'utf8'), 'copy-state-artifact');
  assert.match(fs.readFileSync(path.join(reviewRoot, 'workspace-review.md'), 'utf8'), /nested\/second\.txt/);
  assert.equal(fs.existsSync(path.join(reviewRoot, 'lease', 'projection')), false);
  const input = { sessionId: params.sessionId, turnId: params.turnId, requestId, reviewSha256: ledger.changeReviewSha256, projectId: 'test-project', selected: [3, 2, 1, 0] };
  const panelScope = { sessionId: input.sessionId, turnId: input.turnId, requestId: null, offset: 0 };
  const panelResult = readWorkspaceReviewPanel(f.storageOptions.scratchRoot, panelScope);
  assert.deepEqual(panelResult.requestIds, [requestId]);
  assert.equal(panelResult.review?.reviewSha256, input.reviewSha256);
  assert.equal(panelResult.review?.total, 8);
  assert.deepEqual(panelResult.review?.changes[2], { index: 3, mountIndex: 0, relativePath: 'nested', before: null, after: 'directory' });
  assert.equal(JSON.stringify(panelResult).includes(f.source), false);
  assert.equal(JSON.stringify(panelResult).includes(updated.after.sha256), false);
  assert.equal(readWorkspaceReviewPanel(f.storageOptions.scratchRoot, { ...panelScope, turnId: 'unrelated' }).review, null);
  const preview = f.storage.previewWorkspaceChanges(input);
  assert.deepEqual(preview.changes.map(change => change.relativePath), ['delete.txt', 'input.txt', 'nested', 'nested/second.txt']);
  assert.match(preview.previewSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(f.storage.previewWorkspaceChanges({ ...input, selected: [0, 1, 2, 3] }), preview);
  assert.notEqual(f.storage.previewWorkspaceChanges({ ...input, selected: [2, 3] }).previewSha256, preview.previewSha256);
  assert.throws(() => f.storage.previewWorkspaceChanges({ ...input, selected: [3] }), { code: 'selection_incomplete' });
  assert.throws(() => f.storage.previewWorkspaceChanges({ ...input, selected: [1, 1] }), { code: 'invalid_selection' });
  assert.throws(() => f.storage.previewWorkspaceChanges({ ...input, reviewSha256: '0'.repeat(64) }), { code: 'review_unavailable' });
  assert.throws(() => f.storage.previewWorkspaceChanges({ ...input, sessionId: 'different-session' }), { code: 'review_unavailable' });
  f.writeRegistry('read_only');
  assert.throws(() => f.storage.previewWorkspaceChanges(input), { code: 'project_unavailable' });
  f.writeRegistry('read_write', path.join(f.root, 'other-project'));
  assert.throws(() => f.storage.previewWorkspaceChanges(input), { code: 'project_unavailable' });
  f.writeRegistry();
  const host = f.storage.workspaceChangeApproval!;
  const actor = { channel: 'feishu' as const, chatId: 'oc_fixture', userId: 'ou_fixture', messageId: 'om_inspect' };
  const invitation = host.prepare(input, actor).text;
  assert.match(invitation, /预检 SHA-256：/u);
  assert.ok(invitation.includes(preview.previewSha256));
  const nonce = invitation.match(/ ([a-f0-9]{32})$/u)?.[1];
  assert.ok(nonce);
  const approve = (code: string, messageId = 'om_approve') => host.approve({ sessionId: input.sessionId, turnId: input.turnId, requestId, nonce: code },
    { ...actor, messageId }).text;
  fs.writeFileSync(path.join(f.source, 'input.txt'), '新项目'); // Same byte length, different before-image.
  assert.throws(() => f.storage.previewWorkspaceChanges(input), { code: 'source_conflict' });
  assert.match(approve(nonce), /请重新预览/u);
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '新项目');
  fs.writeFileSync(path.join(f.source, 'input.txt'), '原项目');
  fs.writeFileSync(path.join(f.source, 'old-empty', '.env'), 'unprojected fixture');
  assert.throws(() => f.storage.previewWorkspaceChanges({ ...input, selected: [6] }), { code: 'source_conflict' });
  assert.equal(fs.readFileSync(path.join(f.source, 'old-empty', '.env'), 'utf8'), 'unprojected fixture');
  fs.unlinkSync(path.join(f.source, 'old-empty', '.env'));
  assert.equal(f.storage.previewWorkspaceChanges({ ...input, selected: [7] }).changes[0].relativePath, 'unchanged/new.txt');
  fs.renameSync(path.join(f.source, 'unchanged'), path.join(f.source, 'moved-by-user'));
  assert.throws(() => f.storage.previewWorkspaceChanges({ ...input, selected: [7] }), { code: 'source_conflict' });
  fs.renameSync(path.join(f.source, 'moved-by-user'), path.join(f.source, 'unchanged'));
  assert.match(approve(nonce), /请重新预览/u);
  const fresh = host.prepare(input, { ...actor, messageId: 'om_inspect_again' }).text.match(/ ([a-f0-9]{32})$/u)?.[1];
  assert.ok(fresh);
  const approved = approve(fresh, 'om_approve_again');
  assert.match(approved, /已记录.*尚未写回/u);
  assert.ok(approved.endsWith(`/changes apply ${input.turnId} ${input.requestId} ${fresh}`));
  const approvalPath = path.join(reviewRoot, 'approval', 'workspace-approval.json');
  const approval = JSON.parse(fs.readFileSync(approvalPath, 'utf8'));
  assert.equal(approval.status, 'approved');
  assert.equal(approval.previewSha256, preview.previewSha256);
  const runtime = { scratchRoot: path.join(f.root, 'scratch'), registryPath: f.registry, deniedRoots: [] };
  const nativePlan = () => buildWorkspaceWritebackInputPlan(input, approval.previewSha256, runtime);
  assert.throws(() => buildWorkspaceWritebackInputPlan(input, '0'.repeat(64), runtime), { code: 'source_conflict' });
  assert.throws(() => buildWorkspaceWritebackInputPlan({ ...input, selected: [2, 3] }, approval.previewSha256, runtime), { code: 'source_conflict' });
  const claimActor = { ...actor, messageId: 'om_apply' };
  assert.equal(Object.hasOwn(host, 'claimForWriteback'), false, 'keep the private writeback claim out of the Core approval host');
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '原项目');
  fs.writeFileSync(path.join(blobs, updated.after.sha256 + '.bin'), 'tampered');
  assert.throws(() => readWorkspaceReviewPanel(f.storageOptions.scratchRoot, panelScope));
  assert.throws(() => f.storage.previewWorkspaceChanges(input), { code: 'review_unavailable' });
  assert.throws(nativePlan, { code: 'review_unavailable' });
  assert.equal(fs.existsSync(path.join(f.source, 'nested')), false);
  fs.writeFileSync(path.join(blobs, updated.after.sha256 + '.bin'), 'modified');
  const config = configForWriteback(f.source);
  const applyScope = { ...input, nonce: fresh };
  assert.match((await host.apply!(applyScope, claimActor)).text, /已写回 4 项/u);
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'modified');
  assert.equal(fs.readFileSync(path.join(f.source, 'nested', 'second.txt'), 'utf8'), 'modified');
  assert.equal(fs.existsSync(path.join(f.source, 'delete.txt')), false);
  assert.equal(fs.existsSync(path.join(f.source, 'new-empty')), false);
  assert.ok(fs.statSync(path.join(f.source, 'old-empty')).isDirectory());
  const claim = JSON.parse(fs.readFileSync(approvalPath, 'utf8')).claim;
  assert.equal(claim.journalVersion, 2);
  const journal = path.join(reviewRoot, 'lease', `writeback-${claim.claimId}`);
  assert.equal(fs.readFileSync(path.join(journal, 'before-01.bin'), 'utf8'), '原项目');
  assert.equal(fs.readFileSync(path.join(journal, 'original-00.bin'), 'utf8'), 'original to remove');
  const restarted = new RuntimeTurnStorage(f.storageOptions);
  const freshActor = { ...claimActor, messageId: 'om_apply_again' };
  assert.equal(JSON.parse(fs.readFileSync(path.join(journal, 'prepared.json'), 'utf8')).schema, 'cti-workspace-writeback/v2');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(journal, 'intent-plan.json'))).digest('hex'), claim.inputPlanSha256);
  assert.deepEqual(restarted.getWorkspaceWritebackStatus(input, freshActor), { status: 'committed', completed: 4 });
  assert.deepEqual(await restarted.applyWorkspaceWriteback(applyScope, freshActor, config), { status: 'already_claimed' });
  for (const name of ['step-02.json', 'attempt-03.json', 'object-02.json', 'intent-plan.json']) {
    const marker = path.join(journal, name);
    const bytes = fs.readFileSync(marker);
    fs.writeFileSync(marker, '{"unexpected":true}');
    assert.deepEqual(restarted.getWorkspaceWritebackStatus(input, freshActor), { status: 'recovery_required' }, name);
    fs.writeFileSync(marker, bytes);
  }
  const preparedPath = path.join(journal, 'prepared.json');
  const intentPath = path.join(journal, 'intent-plan.json');
  const preparedBytes = fs.readFileSync(preparedPath);
  const intentBytes = fs.readFileSync(intentPath);
  fs.writeFileSync(preparedPath, preparedBytes.toString('utf8').replace('writeback/v2', 'writeback/v1'));
  fs.unlinkSync(intentPath);
  assert.deepEqual(restarted.getWorkspaceWritebackStatus(input, freshActor), { status: 'recovery_required' });
  fs.writeFileSync(preparedPath, preparedBytes);
  fs.writeFileSync(intentPath, intentBytes);
  assert.deepEqual(restarted.getWorkspaceWritebackStatus(input, freshActor), { status: 'committed', completed: 4 });
  proof.writebackCommitted = true;
  proof.passed = true; proof.cleanupConfirmed = true;
});

for (const crossVolume of otherVolume ? [false, true] : [false])
test(`approved nested directory conversion preserves each native original (${crossVolume ? 'cross-volume' : 'same volume'})`, native, async t => {
  const proof = { mode: crossVolume ? 'DirectoryWritebackCrossVolume' : 'DirectoryWriteback', passed: false, cleanupConfirmed: false, writebackCommitted: false }; turnCases.push(proof);
  const f = fixture(t, undefined, crossVolume);
  const oldTree = path.join(f.source, 'old-tree'), oldInner = path.join(oldTree, 'inner'), oldLeaf = path.join(oldInner, 'keep.bin');
  fs.mkdirSync(oldInner, { recursive: true });
  fs.writeFileSync(oldLeaf, Buffer.from([255, 7, 0]));
  fs.writeFileSync(`${oldLeaf}:fixture`, 'retained-stream');
  const ids = [oldLeaf, oldInner, oldTree].map(file => fs.statSync(file, { bigint: true }).ino);
  await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['--preserve-symlinks', '-e',
      "const fs=require('node:fs');fs.unlinkSync('old-tree/inner/keep.bin');fs.rmdirSync('old-tree/inner');fs.rmdirSync('old-tree');fs.writeFileSync('old-tree','replacement')"], timeoutMs: 5000 });
    assert.equal(result.exitCode, 0, result.stderr);
    turn.requestWorkspaceChangeReview();
  } });
  const scope = { sessionId: f.lease.sessionId, turnId: f.lease.turnId, requestId: f.lease.requestId };
  const ledger = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
  const input = { ...scope, reviewSha256: ledger.changeReviewSha256, projectId: 'test-project', selected: [0, 1, 2] };
  assert.deepEqual(f.storage.previewWorkspaceChanges(input).changes.map(change => [change.relativePath, change.before?.kind, change.after?.kind]),
    [['old-tree', 'directory', 'file'], ['old-tree/inner', 'directory', undefined], ['old-tree/inner/keep.bin', 'file', undefined]]);
  assert.throws(() => f.storage.previewWorkspaceChanges({ ...input, selected: [0, 1] }), { code: 'selection_incomplete' });
  const actor = (messageId: string) => ({ channel: 'feishu' as const, chatId: 'oc_fixture', userId: 'ou_fixture', messageId });
  const api = f.storage.workspaceChangeApproval!;
  const nonce = api.prepare(input, actor('om_directory_preview')).text.match(/ ([a-f0-9]{32})$/u)?.[1];
  assert.ok(nonce);
  assert.match(api.approve({ ...scope, nonce }, actor('om_directory_approve')).text, /已记录.*尚未写回/u);
  assert.deepEqual(fs.readFileSync(oldLeaf), Buffer.from([255, 7, 0]));
  assert.match((await api.apply!({ ...scope, nonce }, actor('om_directory_apply'))).text, /已写回 3 项/u);
  assert.equal(fs.readFileSync(oldTree, 'utf8'), 'replacement');
  const approval = JSON.parse(fs.readFileSync(path.join(f.owner, 'approval', 'workspace-approval.json'), 'utf8'));
  const stage = path.join(f.owner, 'lease', `writeback-${approval.claim.claimId}`);
  const retainName = WORKSPACE_WRITEBACK_RETENTION_PREFIX + approval.claim.claimId;
  const retention = crossVolume ? path.join(f.source, retainName) : stage;
  const originals = ['original-00.bin', 'original-01.bin', 'original-02.bin'].map(name => path.join(retention, name));
  assert.deepEqual(originals.map(file => fs.statSync(file, { bigint: true }).ino), ids);
  assert.equal(fs.readFileSync(`${originals[0]}:fixture`, 'utf8'), 'retained-stream');
  assert.deepEqual(fs.readFileSync(originals[0]), Buffer.from([255, 7, 0]));
  assert.deepEqual(fs.readdirSync(originals[1]), []);
  assert.deepEqual(fs.readdirSync(originals[2]), []);
  if (crossVolume) {
    assert.equal(fs.existsSync(path.join(stage, 'original-00.bin')), false, 'original object must not be copied across volumes');
    assert.notEqual(fs.statSync(stage, { bigint: true }).dev, fs.statSync(retention, { bigint: true }).dev);
    assert.match(getWorkspacePathError(originals[0], { allowedRoots: [f.source] }) ?? '', /blocked/u);
    const lease = f.storage.createWindowsIsolationLease({ sessionId: 'turn-session', turnId: 'turn-2', workspacePlan: f.plan });
    await withWindowsIsolationTurn({ ...f, lease, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
      const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e',
        "if (require('node:fs').readdirSync('.').some(name => name.startsWith('.cti-writeback-retained-'))) process.exit(1)"], timeoutMs: 5000 });
      assert.equal(result.exitCode, 0, result.stderr);
    } });
  }
  const restarted = new RuntimeTurnStorage(f.storageOptions);
  assert.deepEqual(restarted.getWorkspaceWritebackStatus(scope, actor('om_directory_status')), { status: 'committed', completed: 3 });
  const stepFile = path.join(stage, 'attempt-00.json');
  const step = JSON.parse(fs.readFileSync(stepFile, 'utf8'));
  fs.writeFileSync(stepFile, JSON.stringify({ ...step, relativePath: 'old-tree' }));
  assert.deepEqual(restarted.getWorkspaceWritebackStatus(scope, actor('om_directory_status')), { status: 'recovery_required' });
  proof.passed = true; proof.cleanupConfirmed = true; proof.writebackCommitted = true;
});

test('native writeback host refuses changed authorization, registry and prepared plan before project mutation', native, async t => {
  const proof = { mode: 'WritebackPolicyDrift', passed: false, cleanupConfirmed: false }; turnCases.push(proof);
  const f = fixture(t);
  await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['--preserve-symlinks', '-e',
      "require('node:fs').writeFileSync('input.txt','changed')"], timeoutMs: 5000 });
    assert.equal(result.exitCode, 0, result.stderr);
    turn.requestWorkspaceChangeReview();
  } });
  const ledger = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
  const input = { sessionId: f.lease.sessionId, turnId: f.lease.turnId, requestId: f.lease.requestId,
    reviewSha256: ledger.changeReviewSha256, projectId: 'test-project', selected: [0] };
  const actor = { channel: 'feishu' as const, chatId: 'oc_fixture', userId: 'ou_fixture', messageId: 'om_before' };
  const host = f.storage.workspaceChangeApproval!;
  const nonce = host.prepare(input, actor).text.match(/ ([a-f0-9]{32})$/u)?.[1];
  assert.ok(nonce);
  assert.match(host.approve({ ...input, nonce }, { ...actor, messageId: 'om_ok' }).text, /已记录/u);
  const claimant = { ...actor, messageId: 'om_claim' };
  const applyScope = { ...input, nonce };
  const claim = f.storage.claimWorkspaceWriteback(applyScope, claimant);
  assert.equal(claim.status, 'claimed');
  const file = path.join(f.owner, 'approval', 'workspace-approval.json');
  const nativeRequest = { protocol: 'cti-workspace-writeback-host/v2', claimId: claim.claim.claimId,
    inputPlanSha256: claim.claim.inputPlanSha256, applyBefore: claim.applyBefore, planJson: JSON.stringify(claim.plan) };
  const refused = async (frame: string) => {
    const result = await runRuntimeProcess({ executable: dotnetExecutable!, args: [hostDll!, '--workspace-writeback'],
      cwd: claim.plan.candidateLease.directory, stdinBytes: Buffer.from(frame, 'utf8'), timeoutMs: 5000, maxOutputBytes: 16 * 1024 });
    assert.deepEqual(result, { exitCode: 64, stdout: '', stderr: '' });
    assert.equal(fs.existsSync(path.join(claim.plan.candidateLease.directory, `writeback-${claim.claim.claimId}`)), false);
    assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '原项目');
  };
  const frame = JSON.stringify(nativeRequest);
  await refused(JSON.stringify({ ...nativeRequest, protocol: 'cti-workspace-writeback-host/v1' }));
  await refused(`${frame.slice(0, -1)},"claimId":"${claim.claim.claimId}"}`);
  await refused(JSON.stringify({ ...nativeRequest, planJson: nativeRequest.planJson + ' ' }));
  const approval = fs.readFileSync(file);
  fs.writeFileSync(file, approval.toString('utf8').replace('"apply_claimed"', '"approved"'));
  await refused(frame);
  fs.writeFileSync(file, approval);
  fs.writeFileSync(file, approval.toString('utf8').replace('"journalVersion": 2', '"journalVersion": 1'));
  await refused(frame);
  fs.writeFileSync(file, approval);
  const permissions = fs.readFileSync(f.permissionsPath);
  fs.writeFileSync(f.permissionsPath, permissions.toString('utf8').replace('"owner"', '"viewer"'));
  await refused(frame);
  fs.writeFileSync(f.permissionsPath, permissions);
  const registry = fs.readFileSync(f.registry);
  fs.writeFileSync(f.registry, registry.toString('utf8').replace('"read_write"', '"read_only"'));
  await refused(frame);
  fs.writeFileSync(f.registry, registry);
  const restarted = new RuntimeTurnStorage(f.storageOptions);
  assert.deepEqual(restarted.getWorkspaceWritebackStatus(input, claimant), { status: 'recovery_required' });
  assert.deepEqual(await restarted.applyWorkspaceWriteback(applyScope, { ...claimant, messageId: 'om_retry' }, configForWriteback(f.source)), { status: 'already_claimed' });
  proof.passed = true; proof.cleanupConfirmed = true;
});

async function killAtWritebackCheckpoint(cwd: string, args: string[], frame: unknown, inspect: () => void | Promise<void>) {
  const child = spawn(dotnetExecutable!, [fixtureDll!, ...args], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  // Attach the rejection handler before waiting for either stdout or process exit.
  void exited.catch(() => {});
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-4000); });
  const checkpoint = new Promise<string>((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; if (output.includes('\n')) resolve(output.trim()); });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`writeback fixture exited before the checkpoint (${code}): ${diagnostics}`)));
  });
  try {
    child.stdin.end(JSON.stringify(frame));
    assert.equal(await Promise.race([checkpoint, delay(8000, 'checkpoint timeout', { ref: false })]), 'checkpoint');
    await inspect();
    assert.equal(child.exitCode, null);
    assert.equal(child.kill(), true);
    const [code, signal] = await exited;
    assert.ok(signal || code !== 0, 'fixture must be terminated without returning a success response');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

for (const [mode, conflict, crash, crossVolume] of [
  ['WritebackReversal', false, false, false], ['WritebackReversalConflict', true, false, false],
  ['WritebackReversalReconcile', false, true, false],
  ...(otherVolume ? [['WritebackReversalCrossVolume', false, true, true] as const] : []),
] as const) test(`Owner reversal preserves the original commit and checks the whole current batch (${mode})`,
  { ...native, skip: native.skip || (crash && !fixtureDll) }, async t => {
    const proof = { mode, passed: false, cleanupConfirmed: false, reversalVerified: false,
      triageVerified: false, manualClosureVerified: false, retentionArchiveVerified: false }; turnCases.push(proof);
    const f = fixture(t, undefined, crossVolume);
    const edited = path.join(f.source, 'input.txt'), deleted = path.join(f.source, 'old', 'data.bin'), added = path.join(f.source, 'z-new', 'created.txt');
    fs.mkdirSync(path.dirname(deleted));
    fs.writeFileSync(deleted, Buffer.from([255, 0, 9]));
    fs.writeFileSync(deleted + ':fixture', 'original stream');
    const ids = [edited, deleted, path.dirname(deleted)].map(file => fs.statSync(file, { bigint: true }).ino);
    await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
      const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e',
        "const fs=require('node:fs');fs.writeFileSync('input.txt','new');fs.rmSync('old',{recursive:true});fs.mkdirSync('z-new');fs.writeFileSync('z-new/created.txt','new bytes')"],
      timeoutMs: 5000 });
      assert.equal(result.exitCode, 0, result.stderr);
      turn.requestWorkspaceChangeReview();
    } });
    const scope = { sessionId: f.lease.sessionId, turnId: f.lease.turnId, requestId: f.lease.requestId };
    const execution = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
    const input = { ...scope, reviewSha256: execution.changeReviewSha256, projectId: 'test-project', selected: [0, 1, 2, 3, 4] };
    const actor = (messageId: string, userId = 'ou_fixture') => ({ channel: 'feishu' as const, chatId: 'oc_fixture', userId, messageId });
    const api = f.storage.workspaceChangeApproval!;
    const nonceFrom = (text: string) => text.match(/ ([a-f0-9]{32})$/u)?.[1];
    const nonce = nonceFrom(api.prepare(input, actor('om_preview')).text);
    assert.ok(nonce);
    assert.match(api.approve({ ...scope, nonce }, actor('om_approve')).text, /已记录/u);
    assert.match((await api.apply!({ ...scope, nonce }, actor('om_apply'))).text, /已写回 5 项/u);
    const cwd = path.join(f.owner, 'lease');
    const approvalFile = path.join(f.owner, 'approval', 'workspace-approval.json');
    const { claimId, inputPlanSha256 } = JSON.parse(fs.readFileSync(approvalFile, 'utf8')).claim;
    const stage = path.join(cwd, `writeback-${claimId}`);
    const journal = path.join(stage, 'reversal');
    const commit = path.join(stage, 'committed.json');
    const commitBytes = fs.readFileSync(commit);
    const retention = crossVolume ? path.join(f.source, WORKSPACE_WRITEBACK_RETENTION_PREFIX + claimId) : stage;
    const status = () => new RuntimeTurnStorage(f.storageOptions).getWorkspaceWritebackStatus(scope, actor('om_status'));
    assert.deepEqual(status(), { status: 'committed', completed: 5 });
    const archive = (messageId: string, userId?: string, chatId = 'oc_fixture') =>
      api.archiveWorkspaceRetention!(scope, { ...actor(messageId, userId), chatId });
    assert.doesNotMatch((await archive('om_unfinished_or_committed')).text, /已归档/u);
    assert.equal(fs.readFileSync(edited, 'utf8'), 'new');
    assert.equal(fs.existsSync(deleted), false);
    assert.equal(nonceFrom(api.prepareRecovery!(scope, actor('om_wrong_action')).text), undefined);
    assert.equal(nonceFrom(api.prepareReversal!(scope, actor('om_wrong_owner', 'ou_other')).text), undefined);
    const prompt = api.prepareReversal!(scope, actor('om_reversal_preview')).text;
    assert.match(prompt, /\/changes revert /u);
    const code = nonceFrom(prompt);
    assert.ok(code);
    assert.notEqual(code, nonce);
    assert.match((await api.revert!({ ...scope, nonce: code }, actor('om_reversal_preview'))).text, /未发起/u);
    assert.match((await api.revert!({ ...scope, nonce: code }, actor('om_wrong_owner_confirm', 'ou_other'))).text, /未发起/u);
    assert.match((await api.recover!({ ...scope, nonce: code }, actor('om_wrong_protocol'))).text, /未发起/u);
    fs.appendFileSync(commit, ' ');
    assert.match((await api.revert!({ ...scope, nonce: code }, actor('om_commit_drift'))).text, /未发起/u);
    fs.writeFileSync(commit, commitBytes);
    assert.equal(fs.existsSync(journal), false);
    if (conflict) fs.writeFileSync(added, 'later manual edit');
    const assertRestored = () => {
      assert.equal(fs.readFileSync(edited, 'utf8'), '原项目');
      assert.deepEqual(fs.readFileSync(deleted), Buffer.from([255, 0, 9]));
      assert.equal(fs.readFileSync(deleted + ':fixture', 'utf8'), 'original stream');
      assert.deepEqual([edited, deleted, path.dirname(deleted)].map(file => fs.statSync(file, { bigint: true }).ino), ids);
      assert.equal(fs.existsSync(path.dirname(added)), false);
      assert.equal(fs.readFileSync(path.join(retention, 'recovery-object-04.bin'), 'utf8'), 'new bytes');
      assert.deepEqual(fs.readFileSync(commit), commitBytes);
    };
    if (crash) {
      const store = createWorkspaceChangeApprovalHost({ ...f.storageOptions, permissionsPath: f.permissionsPath,
        preview: () => assert.fail('must use the original review'), buildInputPlan: () => assert.fail('must use the original plan') });
      const authorization = store.claimRecovery({ ...scope, nonce: code }, actor('om_revert'), (_, reference) => ({
        file: f.registry, sha256: crypto.createHash('sha256').update(fs.readFileSync(f.registry)).digest('hex'),
        committedSha256: readWorkspaceReversalIntent(cwd, reference).committedSha256,
      }), true);
      assert.ok(authorization);
      const frame = { protocol: 'cti-workspace-writeback-reversal-host/v1', claimId, inputPlanSha256, approvalSha256: authorization.approvalSha256 };
      const wrongCommand = await runRuntimeProcess({ executable: dotnetExecutable!, args: [hostDll!, '--workspace-writeback-recovery'], cwd,
        stdinBytes: Buffer.from(JSON.stringify({ ...frame, protocol: 'cti-workspace-writeback-recovery-host/v1' })), timeoutMs: 5000, maxOutputBytes: 4096 });
      assert.deepEqual(wrongCommand, { exitCode: 64, stderr: '', stdout: '' });
      assert.equal(fs.existsSync(journal), false);
      await killAtWritebackCheckpoint(cwd, ['--approved-reversal-crash', f.root, 'before_terminal', ...(crossVolume ? [path.dirname(f.source)] : [])], frame, async () => {
        assertRestored();
        assert.doesNotMatch((await api.reconcileRecovery!(scope, actor('om_locked'))).text, /已核验撤销/u);
        assert.match((await api.inspectRecovery!(scope, actor('om_locked_inspect'))).text, /暂不能核验/u);
      });
      assert.deepEqual(status(), { status: 'reversal_required', completed: 5,
        recovery: { confirmed: 4, total: 5, terminal: 'missing', reconciliationCandidate: true } });
      const pending = path.join(journal, 'rolled_back.json.pending');
      const pendingId = fs.statSync(pending, { bigint: true }).ino;
      const pendingBytes = fs.readFileSync(pending);
      assert.doesNotMatch((await api.inspectRecovery!(scope, actor('om_foreign_inspect', 'ou_other'))).text, /input\.txt/u);
      const inspected = await api.inspectRecovery!(scope, actor('om_inspect'));
      assert.equal(inspected.text.match(/与写回前一致/gu)?.length, 5);
      assert.equal(fs.existsSync(path.join(journal, 'rolled_back.json')), false, 'the observation does not publish pending evidence');
      fs.writeFileSync(edited, 'later manual edit');
      assert.match((await api.inspectRecovery!(scope, actor('om_changed_inspect'))).text, /input\.txt：与前后均不一致/u);
      assert.doesNotMatch((await api.reconcileRecovery!(scope, actor('om_source_drift'))).text, /已核验撤销/u);
      assert.equal(fs.readFileSync(edited, 'utf8'), 'later manual edit');
      assert.equal(fs.statSync(pending, { bigint: true }).ino, pendingId);
      assert.deepEqual(fs.readFileSync(pending), pendingBytes);
      fs.writeFileSync(edited, '原项目');
      assert.match((await api.reconcileRecovery!(scope, actor('om_publish'))).text, /已核验撤销/u);
      assert.equal(fs.statSync(path.join(journal, 'rolled_back.json'), { bigint: true }).ino, pendingId);
      assert.doesNotMatch((await api.inspectRecovery!(scope, actor('om_finished_inspect'))).text, /input\.txt/u);
      proof.triageVerified = true;
    } else {
      const result = await api.revert!({ ...scope, nonce: code }, actor('om_revert'));
      if (conflict) {
        assert.match(result.text, /撤销结果待核对/u);
        assert.equal(fs.existsSync(journal), false, 'the whole batch must be validated before starting reversal');
        assert.equal(fs.readFileSync(edited, 'utf8'), 'new');
        assert.equal(fs.readFileSync(added, 'utf8'), 'later manual edit');
        assert.equal(fs.existsSync(deleted), false);
        assert.deepEqual(fs.readFileSync(commit), commitBytes);
        assert.deepEqual(status(), { status: 'reversal_required', completed: 5 });
        const approvalSnapshot = fs.readFileSync(approvalFile);
        const privateRead = () => api.inspectRecovery!(scope, actor('om_conflict_inspect'));
        const { text } = await privateRead();
        assert.match(text, /input\.txt：与写回后一致/u);
        assert.match(text, /old\/data\.bin：与写回后一致/u);
        assert.match(text, /z-new\/created\.txt：与前后均不一致/u);
        assert.doesNotMatch(text, /later manual edit/u, 'the report does not expose file contents');
        fs.renameSync(path.dirname(added), path.join(f.source, 'manually-moved'));
        fs.mkdirSync(path.dirname(added));
        fs.writeFileSync(added, 'new bytes');
        const replaced = await privateRead();
        assert.match(replaced.text, /z-new：与前后均不一致/u);
        assert.match(replaced.text, /z-new\/created\.txt：无法核验/u);
        const permissions = fs.readFileSync(f.permissionsPath);
        fs.writeFileSync(f.permissionsPath, permissions.toString('utf8').replace('owner', 'viewer'));
        assert.doesNotMatch((await privateRead()).text, /input\.txt/u);
        fs.writeFileSync(f.permissionsPath, permissions);
        assert.equal(fs.readFileSync(added, 'utf8'), 'new bytes');
        assert.deepEqual(fs.readFileSync(approvalFile), approvalSnapshot);
        assert.deepEqual(fs.readFileSync(commit), commitBytes);
        assert.equal(fs.existsSync(journal), false);
        proof.triageVerified = true;
        const close = (messageId: string) => api.closeRestoredRecovery!(scope, actor(messageId));
        assert.doesNotMatch((await close('om_still_committed')).text, /已记录人工恢复结案/u);
        fs.renameSync(path.dirname(added), path.join(f.source, 'fixture-replacement'));
        fs.renameSync(path.join(retention, 'original-01.bin'), path.dirname(deleted));
        fs.renameSync(path.join(retention, 'original-00.bin'), deleted);
        fs.writeFileSync(edited, '原项目');
        const extra = path.join(path.dirname(deleted), 'extra.txt');
        fs.writeFileSync(extra, 'not approved');
        assert.doesNotMatch((await close('om_extra_child')).text, /已记录人工恢复结案/u);
        assert.equal(fs.readFileSync(extra, 'utf8'), 'not approved');
        fs.unlinkSync(extra);
        assert.match((await close('om_manual_reversal')).text, /已记录人工恢复结案.*原写回仍有提交记录/u);
        assert.deepEqual(status(), { status: 'manual_restored', verified: 5, originalCommitted: true });
        assert.deepEqual([edited, deleted, path.dirname(deleted)].map(file => fs.statSync(file, { bigint: true }).ino), ids);
        assert.equal(fs.readFileSync(deleted + ':fixture', 'utf8'), 'original stream');
        assert.equal(fs.readFileSync(path.join(f.source, 'manually-moved', 'created.txt'), 'utf8'), 'later manual edit');
        assert.equal(fs.existsSync(journal), false);
        assert.deepEqual(fs.readFileSync(commit), commitBytes);
        assert.deepEqual(fs.readFileSync(approvalFile), approvalSnapshot);
        proof.manualClosureVerified = true;
      } else assert.match(result.text, /已撤销原来写回的 5 项/u);
    }
    assert.match((await api.revert!({ ...scope, nonce: code }, actor('om_revert_again'))).text, /未发起/u);
    if (!conflict) {
      assertRestored();
      assert.deepEqual(status(), { status: 'reverted', completed: 5 });
      const sourceStep = path.join(journal, 'recovery-step-01.json');
      const step = fs.readFileSync(sourceStep);
      fs.writeFileSync(sourceStep, '{}');
      assert.deepEqual(status(), { status: 'reversal_required', completed: 5 });
      fs.writeFileSync(sourceStep, step);
      assert.deepEqual(status(), { status: 'reverted', completed: 5 });
      if (crossVolume) {
        const journalTerminal = path.join(journal, 'rolled_back.json');
        const closureBytes = fs.readFileSync(journalTerminal);
        const approvalBytes = fs.readFileSync(approvalFile);
        const receipt = path.join(stage, 'retention-archived.json'), pending = receipt + '.pending';
        const archived = retention + '-archived';
        const dirId = fs.statSync(retention, { bigint: true }).ino;
        const dataFile = path.join(retention, 'recovery-object-04.bin');
        const dataId = fs.statSync(dataFile, { bigint: true }).ino;
        const reject = async (id: string, userId?: string, chatId?: string) => {
          assert.doesNotMatch((await archive(id, userId, chatId)).text, /已归档/u);
          assert.equal(fs.existsSync(receipt), false);
        };
        await reject('om_other_chat', undefined, 'oc_other');
        await reject('om_other_role', 'ou_other');
        await reject('om_revert');
        const extra = path.join(retention, 'unrelated.txt');
        fs.writeFileSync(extra, 'user file');
        await reject('om_extra_file');
        assert.equal(fs.readFileSync(extra, 'utf8'), 'user file');
        fs.unlinkSync(extra);
        fs.renameSync(dataFile, path.join(f.source, 'temporarily-moved.bin'));
        await reject('om_missing_object');
        fs.renameSync(path.join(f.source, 'temporarily-moved.bin'), dataFile);
        fs.mkdirSync(archived);
        await reject('om_archive_collision');
        fs.rmdirSync(archived);
        assert.equal(fs.existsSync(pending), false);
        const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
        const frame = { protocol: 'cti-workspace-writeback-archive-host/v1', claimId, inputPlanSha256, approvalSha256: sha(approvalBytes),
          ownerMessageId: 'om_archive_killed', closureKind: 'reverted', closureSha256: sha(closureBytes) };
        await killAtWritebackCheckpoint(cwd, ['--approved-archive-crash', f.root, 'after_archive_move', path.dirname(f.source)],
          frame, async () => {
            assert.equal(fs.existsSync(retention), false);
            assert.equal(fs.existsSync(pending), true);
            await reject('om_archive_held_lock');
          });
        const archivedFile = path.join(archived, path.basename(dataFile));
        assert.equal(fs.statSync(archived, { bigint: true }).ino, dirId);
        assert.equal(fs.statSync(archivedFile, { bigint: true }).ino, dataId);
        assert.equal(fs.readFileSync(archivedFile, 'utf8'), 'new bytes');
        const pendingId = fs.statSync(pending, { bigint: true }).ino;
        const parkedReceipt = fs.readFileSync(pending);
        await reject('om_archive_killed');
        fs.writeFileSync(pending, '{}');
        await reject('om_tampered_archive_receipt');
        fs.writeFileSync(pending, parkedReceipt);
        assert.match((await archive('om_archive_publish')).text, /已归档.*保留 1 个对象/u);
        assert.equal(fs.statSync(receipt, { bigint: true }).ino, pendingId);
        assert.deepEqual(fs.readFileSync(receipt), parkedReceipt);
        assert.match((await archive('om_archive_existing')).text, /已归档/u);
        assert.deepEqual(fs.readFileSync(journalTerminal), closureBytes);
        assert.deepEqual(fs.readFileSync(approvalFile), approvalBytes);
        assert.deepEqual(fs.readFileSync(commit), commitBytes);
        assert.deepEqual(status(), { status: 'reverted', completed: 5 });
        proof.retentionArchiveVerified = true;
      }
    }
    proof.passed = true; proof.cleanupConfirmed = true; proof.reversalVerified = true;
  });

for (const [mode, crash] of [['WritebackInterruptedRecovery', undefined], ['WritebackRecoveryBeforeTerminal', 'before_terminal'],
  ['WritebackRecoveryAfterTerminal', 'after_terminal'], ['WritebackRecoveryReconcileTree', 'before_terminal'],
  ['WritebackRecoveryBeforeLastUndo', 'before_last_undo'], ['WritebackRecoveryBeforePendingTerminal', 'before_pending_terminal'],
  ...(otherVolume ? [['WritebackRecoveryCrossVolumeTree', 'before_terminal'], ['WritebackManualClosureCrossVolume', 'before_terminal']] as const : [])] as const)
test(`a new Runtime rolls back a real killed writer with fresh Owner approval (${mode})`, { ...native, skip: native.skip || !fixtureDll }, async t => {
  const proof = { mode, passed: false, cleanupConfirmed: false, recoveryReconciled: false, lastUndoGated: false,
    partialRecoveryPreserved: false, triageVerified: false, manualClosureVerified: false, retentionArchiveVerified: false }; turnCases.push(proof);
  const crossVolume = mode === 'WritebackRecoveryCrossVolumeTree' || mode === 'WritebackManualClosureCrossVolume';
  const f = fixture(t, undefined, crossVolume);
  const fixtureArgs = crossVolume ? [path.dirname(f.source)] : [];
  const withTree = mode === 'WritebackRecoveryReconcileTree' || crossVolume;
  const changeCount = withTree ? 6 : 2;
  const nested = path.join(f.source, 'old-tree', 'child.txt');
  const removed = path.join(f.source, 'removed.txt'), edited = path.join(f.source, 'input.txt');
  fs.writeFileSync(removed, 'original');
  fs.writeFileSync(`${removed}:fixture`, 'original-stream');
  if (withTree) {
    fs.mkdirSync(path.dirname(nested));
    fs.writeFileSync(nested, 'nested-original');
    fs.writeFileSync(`${nested}:fixture`, 'nested-stream');
  }
  const originalFiles = withTree ? [edited, removed, nested] : [edited, removed];
  const identities = originalFiles.map(file => fs.statSync(file, { bigint: true }).ino);
  await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['--preserve-symlinks', '-e',
      "const fs=require('node:fs');fs.writeFileSync('input.txt','changed');fs.unlinkSync('removed.txt')"
        + (withTree ? ";fs.rmSync('old-tree',{recursive:true});fs.mkdirSync('z-new');fs.writeFileSync('z-new/created.txt','retain me')" : '')], timeoutMs: 5000 });
    assert.equal(result.exitCode, 0, result.stderr);
    turn.requestWorkspaceChangeReview();
  } });
  const scope = { sessionId: f.lease.sessionId, turnId: f.lease.turnId, requestId: f.lease.requestId };
  const ledger = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
  const input = { ...scope, reviewSha256: ledger.changeReviewSha256, projectId: 'test-project',
    selected: Array.from({ length: changeCount }, (_, index) => index) };
  const actor = (messageId: string) => ({ channel: 'feishu' as const, chatId: 'oc_fixture', userId: 'ou_fixture', messageId });
  const api = f.storage.workspaceChangeApproval!;
  const extractNonce = (text: string) => text.match(/ ([a-f0-9]{32})$/u)?.[1];
  const nonce = extractNonce(api.prepare(input, actor('om_preview')).text);
  assert.ok(nonce);
  assert.match(api.approve({ ...scope, nonce }, actor('om_approve')).text, /已记录/u);
  const claim = f.storage.claimWorkspaceWriteback({ ...scope, nonce }, actor('om_apply'));
  assert.equal(claim.status, 'claimed');
  const { claimId, inputPlanSha256 } = claim.claim;
  const cwd = claim.plan.candidateLease.directory;
  await killAtWritebackCheckpoint(cwd, ['--approved-writeback-crash', f.root, ...(withTree ? ['step-05'] : []), ...fixtureArgs],
    { protocol: 'cti-workspace-writeback-host/v2', claimId, inputPlanSha256, applyBefore: claim.applyBefore, planJson: JSON.stringify(claim.plan) },
    () => assert.equal(fs.existsSync(removed), false));
  const stage = path.join(cwd, `writeback-${claimId}`);
  const retention = crossVolume ? path.join(f.source, WORKSPACE_WRITEBACK_RETENTION_PREFIX + claimId) : stage;
  const started = path.join(stage, 'recovery-started.json');
  const approvalPath = path.join(f.owner, 'approval', 'workspace-approval.json');
  assert.equal(fs.readFileSync(edited, 'utf8'), 'changed');
  const restarted = new RuntimeTurnStorage(f.storageOptions);
  const current = restarted.workspaceChangeApproval!;
  assert.deepEqual(restarted.getWorkspaceWritebackStatus(scope, actor('om_status')), { status: 'recovery_required' });
  assert.equal(fs.existsSync(started), false);
  assert.match((await current.recover!({ ...scope, nonce }, actor('om_old_code'))).text, /未发起/u);
  f.writeRegistry('read_only');
  assert.equal(extractNonce(current.prepareRecovery!(scope, actor('om_read_only')).text), undefined);
  f.writeRegistry();
  fs.appendFileSync(f.permissionsPath, '\n'); // Recovery uses a new snapshot, not the one consumed by apply.
  const code = extractNonce(current.prepareRecovery!(scope, actor('om_recovery_preview')).text);
  assert.ok(code);
  assert.notEqual(code, nonce);
  const pending = fs.readFileSync(approvalPath);
  const native = await runRuntimeProcess({ executable: dotnetExecutable!, args: [hostDll!, '--workspace-writeback-recovery'], cwd,
    stdinBytes: Buffer.from(JSON.stringify({ protocol: 'cti-workspace-writeback-recovery-host/v1', claimId, inputPlanSha256,
      approvalSha256: crypto.createHash('sha256').update(pending).digest('hex') })), timeoutMs: 5000, maxOutputBytes: 4096 });
  assert.deepEqual(native, { exitCode: 64, stdout: '', stderr: '' }, 'the original claim and a pending recovery cannot authorize native mutation');
  const permissions = fs.readFileSync(f.permissionsPath);
  fs.writeFileSync(f.permissionsPath, permissions.toString('utf8').replace('owner', 'viewer'));
  assert.match((await current.recover!({ ...scope, nonce: code }, actor('om_role_lost'))).text, /未发起/u);
  fs.writeFileSync(f.permissionsPath, permissions);
  assert.equal(fs.existsSync(started), false);
  assert.deepEqual(fs.readFileSync(approvalPath), pending);
  const terminal = path.join(stage, 'rolled_back.json');
  const unpublished = terminal + '.pending';
  const step = path.join(stage, 'recovery-step-00.json');
  const assertBeforeLastUndo = (hasPending: boolean) => {
    assert.equal(fs.readFileSync(edited, 'utf8'), 'changed');
    assert.equal(fs.readFileSync(removed, 'utf8'), 'original');
    assert.equal(fs.readFileSync(`${removed}:fixture`, 'utf8'), 'original-stream');
    assert.deepEqual(originalFiles.map(file => fs.statSync(file, { bigint: true }).ino), identities);
    assert.equal(fs.existsSync(terminal), false);
    assert.equal(fs.existsSync(step), false);
    assert.equal(fs.existsSync(unpublished), hasPending);
    if (hasPending) assert.equal(JSON.parse(fs.readFileSync(unpublished, 'utf8')).lastAction.kind, 'restore_bytes');
  };
  const assertRestored = () => {
    assert.equal(fs.readFileSync(edited, 'utf8'), '原项目');
    assert.equal(fs.readFileSync(removed, 'utf8'), 'original');
    assert.equal(fs.readFileSync(`${removed}:fixture`, 'utf8'), 'original-stream');
    assert.deepEqual(originalFiles.map(file => fs.statSync(file, { bigint: true }).ino), identities);
    if (withTree) {
      assert.equal(fs.readFileSync(nested, 'utf8'), 'nested-original');
      assert.equal(fs.readFileSync(`${nested}:fixture`, 'utf8'), 'nested-stream');
      assert.equal(fs.existsSync(path.join(f.source, 'z-new')), false);
      assert.equal(fs.readFileSync(path.join(retention, 'recovery-object-05.bin'), 'utf8'), 'retain me');
    }
  };
  const actorConfirm = actor('om_recovery_confirm');
  if (crash) {
    const store = createWorkspaceChangeApprovalHost({ ...f.storageOptions, permissionsPath: f.permissionsPath,
      preview: () => assert.fail('must use the original review'), buildInputPlan: () => assert.fail('must use the original plan') });
    const authorized = store.claimRecovery({ ...scope, nonce: code }, actorConfirm, (_, reference) => {
      readWorkspaceRecoveryIntent(cwd, reference);
      return { file: f.registry, sha256: crypto.createHash('sha256').update(fs.readFileSync(f.registry)).digest('hex') };
    });
    assert.ok(authorized);
    await killAtWritebackCheckpoint(cwd, ['--approved-recovery-crash', f.root, crash, ...fixtureArgs],
      { protocol: 'cti-workspace-writeback-recovery-host/v1', claimId, inputPlanSha256, approvalSha256: authorized.approvalSha256 }, async () => {
        if (crash === 'before_last_undo' || crash === 'before_pending_terminal') {
          assertBeforeLastUndo(crash === 'before_last_undo');
          return;
        }
        assertRestored();
        assert.equal(fs.existsSync(terminal), crash === 'after_terminal');
        assert.equal(fs.existsSync(step), false);
        if (crash === 'before_terminal') {
          assert.doesNotMatch((await current.reconcileRecovery!(scope, actor('om_owner_still_running'))).text, /已核验回滚/u);
          assert.equal(fs.existsSync(terminal), false, 'a live recovery process still holds exclusive ownership');
        }
      });
  } else {
    assert.match((await current.recover!({ ...scope, nonce: code }, actorConfirm)).text, /已回滚/u);
  }
  const afterKill = new RuntimeTurnStorage(f.storageOptions);
  const status = () => afterKill.getWorkspaceWritebackStatus(scope, actor('om_read_status'));
  if (crash === 'before_last_undo' || crash === 'before_pending_terminal') {
    const hasPending = crash === 'before_last_undo';
    assertBeforeLastUndo(hasPending);
    const pendingBytes = hasPending ? fs.readFileSync(unpublished) : null;
    const expected = { status: 'recovery_required', recovery: { confirmed: 1, total: 2, terminal: 'missing',
      ...(hasPending ? { reconciliationCandidate: true } : {}) } };
    assert.deepEqual(status(), expected);
    const visible = current.status!(scope, actor('om_partial_progress')).text;
    if (hasPending) assert.match(visible, /\/changes reconcile /u);
    else {
      assert.match(visible, /没有可用于对账的完整临时回执/u);
      assert.doesNotMatch(visible, /\/changes reconcile /u);
      assert.match(visible, /\/changes inspect /u);
    }
    const approvalBeforeInspect = fs.readFileSync(approvalPath);
    const inspected = await afterKill.workspaceChangeApproval!.inspectRecovery!(scope, actor('om_inspect_partial'));
    assert.match(inspected.text, /input\.txt：与写回后一致/u);
    assert.match(inspected.text, /removed\.txt：与写回前一致/u);
    assert.deepEqual(fs.readFileSync(approvalPath), approvalBeforeInspect);
    assertBeforeLastUndo(hasPending);
    proof.triageVerified = true;
    assert.doesNotMatch((await afterKill.workspaceChangeApproval!.reconcileRecovery!(scope, actor('om_reconcile_partial'))).text, /已核验回滚/u);
    assert.match((await afterKill.workspaceChangeApproval!.recover!({ ...scope, nonce: code }, actor('om_recovery_repeat'))).text, /未发起/u);
    assert.deepEqual(status(), expected);
    if (hasPending) assert.deepEqual(fs.readFileSync(unpublished), pendingBytes);
    assertBeforeLastUndo(hasPending);
    const closure = path.join(stage, 'manual-restored.json');
    const close = (messageId: string, override: Partial<ReturnType<typeof actor>> = {}) =>
      afterKill.workspaceChangeApproval!.closeRestoredRecovery!(scope, { ...actor(messageId), ...override });
    const assertDenied = async (messageId: string, override?: Partial<ReturnType<typeof actor>>) => {
      assert.doesNotMatch((await close(messageId, override)).text, /已记录人工恢复结案/u);
      assert.equal(fs.existsSync(closure), false);
      assert.deepEqual(status(), expected);
    };
    await assertDenied('om_unrestored');
    fs.writeFileSync(edited, '原项目');
    assertRestored();
    await assertDenied('om_wrong_chat', { chatId: 'oc_other' });
    await assertDenied('om_wrong_owner', { userId: 'ou_other' });
    await assertDenied(actorConfirm.messageId);
    fs.writeFileSync(f.permissionsPath, permissions.toString('utf8').replace('owner', 'viewer'));
    try {
      assert.doesNotMatch((await close('om_lost_role')).text, /已记录人工恢复结案/u);
      assert.equal(fs.existsSync(closure), false);
    } finally { fs.writeFileSync(f.permissionsPath, permissions); }
    assert.deepEqual(status(), expected);
    const startedBytes = fs.readFileSync(started);
    const inverseBytes = fs.readFileSync(path.join(stage, 'recovery-step-01.json'));
    const approvedBytes = fs.readFileSync(approvalPath);
    const claimHash = crypto.createHash('sha256').update(approvedBytes).digest('hex');
    if (hasPending) {
      const manualPending = closure + '.pending';
      await killAtWritebackCheckpoint(cwd, ['--approved-manual-closure-crash', f.root, 'before_manual_terminal', ...fixtureArgs],
        { protocol: 'cti-workspace-writeback-manual-closure-host/v1', claimId, inputPlanSha256, approvalSha256: claimHash,
          ownerMessageId: 'om_close_crash' }, async () => {
          assert.ok(fs.existsSync(manualPending));
          await assertDenied('om_while_lock_held');
        });
      assert.deepEqual(status(), expected);
      const parkedId = fs.statSync(manualPending, { bigint: true }).ino;
      const parkedBytes = fs.readFileSync(manualPending);
      await assertDenied('om_close_crash');
      fs.writeFileSync(edited, 'new edit after the interrupted closure');
      await assertDenied('om_drifted');
      fs.writeFileSync(edited, '原项目');
      fs.writeFileSync(manualPending, parkedBytes.subarray(0, -2));
      await assertDenied('om_bad_pending');
      fs.writeFileSync(manualPending, parkedBytes);
      assert.match((await close('om_resume_close')).text, /已记录人工恢复结案/u);
      assert.equal(fs.statSync(closure, { bigint: true }).ino, parkedId);
      assert.deepEqual(fs.readFileSync(closure), parkedBytes);
      assert.equal(fs.existsSync(manualPending), false);
      assert.deepEqual(fs.readFileSync(unpublished), pendingBytes);
    } else {
      assert.match((await close('om_close')).text, /已记录人工恢复结案/u);
      assert.equal(fs.existsSync(unpublished), false);
    }
    assertRestored();
    const refreshed = () => new RuntimeTurnStorage(f.storageOptions).getWorkspaceWritebackStatus(scope, actor('om_status_fresh'));
    const manual = { status: 'manual_restored', verified: 2, originalCommitted: false };
    assert.deepEqual(refreshed(), manual);
    const receiptBytes = fs.readFileSync(closure);
    fs.writeFileSync(closure, '{}');
    assert.notEqual(refreshed().status, 'manual_restored');
    fs.writeFileSync(closure, receiptBytes);
    assert.deepEqual(refreshed(), manual);
    assert.doesNotMatch((await current.reconcileRecovery!(scope, actor('om_after_manual_close'))).text, /已核验回滚/u);
    assert.equal(fs.existsSync(terminal), false);
    assert.deepEqual(fs.readFileSync(started), startedBytes);
    assert.deepEqual(fs.readFileSync(path.join(stage, 'recovery-step-01.json')), inverseBytes);
    assert.deepEqual(fs.readFileSync(approvalPath), approvedBytes);
    if (hasPending) assert.deepEqual(fs.readFileSync(unpublished), pendingBytes);
    proof.manualClosureVerified = true;
    proof.lastUndoGated = hasPending; proof.partialRecoveryPreserved = !hasPending; proof.passed = true; proof.cleanupConfirmed = true;
    return;
  }
  assertRestored();
  assert.deepEqual(status(), crash === 'before_terminal'
    ? { status: 'recovery_required', recovery: { confirmed: changeCount - 1, total: changeCount, terminal: 'missing', reconciliationCandidate: true } }
    : { status: 'rolled_back', completed: changeCount });
  assert.match((await afterKill.workspaceChangeApproval!.recover!({ ...scope, nonce: code }, actor('om_recovery_repeat'))).text, /未发起/u);
  assertRestored();
  if (crash) {
    assert.equal(fs.existsSync(terminal), crash === 'after_terminal');
    assert.equal(fs.existsSync(step), false);
    assert.equal(fs.existsSync(unpublished), crash === 'before_terminal');
    if (crash === 'before_terminal') {
      const pendingBytes = fs.readFileSync(unpublished);
      const pendingIdentity = fs.statSync(unpublished, { bigint: true }).ino;
      const uncommitted = JSON.parse(pendingBytes.toString('utf8'));
      assert.equal(uncommitted.schema, 'cti-workspace-writeback-result/v2');
      assert.equal(uncommitted.result.status, 'rolled_back', 'even a complete pending record cannot confirm recovery');
      const reconcile = (messageId: string, chatId = 'oc_fixture') =>
        afterKill.workspaceChangeApproval!.reconcileRecovery!(scope, { ...actor(messageId), chatId });
      const assertNotPublished = () => {
        assert.equal(fs.existsSync(terminal), false);
        assert.equal(fs.existsSync(unpublished), true);
      };
      if (mode === 'WritebackManualClosureCrossVolume') {
        const approval = fs.readFileSync(approvalPath);
        const savedStart = fs.readFileSync(started);
        const retained = path.join(retention, 'recovery-object-05.bin');
        const originalId = fs.statSync(retained, { bigint: true }).ino;
        const archive = afterKill.workspaceChangeApproval!.archiveWorkspaceRetention!;
        const closure = path.join(stage, 'manual-restored.json');
        assert.doesNotMatch((await archive(scope, actor('om_before_manual_close'))).text, /已归档/u);
        assert.equal(fs.existsSync(retention + '-archived'), false);
        assert.match((await afterKill.workspaceChangeApproval!.closeRestoredRecovery!(scope, actor('om_manual_close_cross_volume'))).text, /已记录人工恢复结案/u);
        const closed = { status: 'manual_restored', verified: changeCount, originalCommitted: false };
        assert.deepEqual(status(), closed);
        const receipt = fs.readFileSync(closure);
        assert.doesNotMatch((await archive(scope, actor('om_manual_close_cross_volume'))).text, /已归档/u);
        fs.writeFileSync(retained, 'modified retained candidate');
        assert.doesNotMatch((await archive(scope, actor('om_modified_candidate'))).text, /已归档/u);
        assert.equal(fs.readFileSync(retained, 'utf8'), 'modified retained candidate');
        fs.writeFileSync(retained, 'retain me');
        assert.match((await archive(scope, actor('om_archive_manual_closure'))).text, /已归档.*保留 1 个对象/u);
        const archived = path.join(retention + '-archived', path.basename(retained));
        assert.equal(fs.existsSync(retention), false);
        assert.equal(fs.statSync(archived, { bigint: true }).ino, originalId);
        assert.equal(fs.readFileSync(archived, 'utf8'), 'retain me');
        assertNotPublished();
        assert.deepEqual(fs.readFileSync(unpublished), pendingBytes);
        assert.deepEqual(fs.readFileSync(started), savedStart);
        assert.deepEqual(fs.readFileSync(approvalPath), approval);
        assert.deepEqual(fs.readFileSync(closure), receipt);
        assert.deepEqual(status(), closed);
        proof.manualClosureVerified = proof.retentionArchiveVerified = proof.passed = proof.cleanupConfirmed = true;
        return;
      }
      assert.doesNotMatch((await reconcile('om_wrong_chat', 'oc_other')).text, /已核验回滚/u);
      assert.doesNotMatch((await reconcile(actorConfirm.messageId)).text, /已核验回滚/u);
      f.writeRegistry('read_only');
      assert.doesNotMatch((await reconcile('om_wrong_role_project')).text, /已核验回滚/u);
      f.writeRegistry();
      fs.writeFileSync(edited, 'later user data');
      assert.doesNotMatch((await reconcile('om_source_drift')).text, /已核验回滚/u);
      assert.equal(fs.readFileSync(edited, 'utf8'), 'later user data');
      assertNotPublished();
      fs.writeFileSync(edited, '原项目');
      const prior = path.join(stage, 'recovery-step-01.json');
      const priorBytes = fs.readFileSync(prior);
      fs.unlinkSync(prior);
      assert.doesNotMatch(current.status!(scope, actor('om_status_missing_step')).text, /\/changes reconcile /u);
      assert.doesNotMatch((await reconcile('om_missing_step')).text, /已核验回滚/u);
      assertNotPublished();
      fs.writeFileSync(prior, priorBytes);
      fs.writeFileSync(unpublished, pendingBytes.subarray(0, -3));
      assert.doesNotMatch(current.status!(scope, actor('om_status_truncated')).text, /\/changes reconcile /u);
      assert.doesNotMatch((await reconcile('om_truncated_pending')).text, /已核验回滚/u);
      assertNotPublished();
      fs.writeFileSync(unpublished, pendingBytes);
      fs.writeFileSync(unpublished, JSON.stringify({ ...uncommitted, inputPlanSha256: '0'.repeat(64) }));
      assert.doesNotMatch(current.status!(scope, actor('om_status_wrong_hash')).text, /\/changes reconcile /u);
      assertNotPublished();
      fs.writeFileSync(unpublished, pendingBytes);
      const retained = path.join(retention, 'recovery-object-05.bin');
      if (crossVolume) {
        const retentionMarker = path.join(stage, 'retention.json');
        const markerBytes = fs.readFileSync(retentionMarker);
        const record = JSON.parse(markerBytes.toString('utf8'));
        fs.writeFileSync(retentionMarker, JSON.stringify({ ...record, identity: '00000000:0000000000000001' }));
        assert.doesNotMatch((await reconcile('om_changed_retention_identity')).text, /已核验回滚/u);
        assertNotPublished();
        fs.writeFileSync(retentionMarker, markerBytes);
        assert.equal(fs.existsSync(path.join(stage, 'recovery-object-05.bin')), false);
        assert.notEqual(fs.statSync(stage, { bigint: true }).dev, fs.statSync(retained, { bigint: true }).dev);
      }
      if (withTree) {
        fs.writeFileSync(retained, 'retained bytes changed');
        assert.doesNotMatch((await reconcile('om_bad_retained_candidate')).text, /已核验回滚/u);
        assertNotPublished();
        fs.writeFileSync(retained, 'retain me');
      }
      const state = () => [...originalFiles, `${removed}:fixture`, ...(withTree ? [`${nested}:fixture`, retained] : [])].map(file => {
        const stat = fs.statSync(file, { bigint: true });
        return { ino: stat.ino, mtime: stat.mtimeNs, bytes: fs.readFileSync(file) };
      });
      const beforeReconcile = state();
      const approvalBefore = fs.readFileSync(approvalPath);
      assert.match((await reconcile('om_publish_verified')).text, /已核验回滚结果并发布回执/u);
      assert.deepEqual(status(), { status: 'rolled_back', completed: changeCount });
      assert.equal(fs.existsSync(unpublished), false);
      assert.equal(fs.statSync(terminal, { bigint: true }).ino, pendingIdentity);
      assert.deepEqual(fs.readFileSync(terminal), pendingBytes);
      assert.deepEqual(fs.readFileSync(approvalPath), approvalBefore);
      assert.doesNotMatch((await reconcile('om_publish_repeat')).text, /已核验回滚/u);
      assert.deepEqual(state(), beforeReconcile);
      assertRestored();
      if (crossVolume) {
        const archive = afterKill.workspaceChangeApproval!.archiveWorkspaceRetention!;
        const archiveDir = retention + '-archived';
        const dirId = fs.statSync(retention, { bigint: true }).ino;
        assert.match((await archive(scope, actor('om_archive_recovered'))).text, /已归档.*保留 1 个对象/u);
        assert.equal(fs.existsSync(retention), false);
        assert.equal(fs.statSync(archiveDir, { bigint: true }).ino, dirId);
        assert.equal(fs.readFileSync(path.join(archiveDir, 'recovery-object-05.bin'), 'utf8'), 'retain me');
        assert.deepEqual(fs.readFileSync(terminal), pendingBytes);
        assert.deepEqual(status(), { status: 'rolled_back', completed: changeCount });
        proof.retentionArchiveVerified = true;
      }
      proof.recoveryReconciled = true;
    }
    proof.passed = true; proof.cleanupConfirmed = true;
    return;
  }

  // Verify the real combined checkpoint fails closed under conflicting evidence.
  const terminalBytes = fs.readFileSync(terminal);
  const laterStep = path.join(stage, 'recovery-step-01.json');
  const laterBytes = fs.readFileSync(laterStep);
  const startedBytes = fs.readFileSync(started);
  const terminalRecord = JSON.parse(terminalBytes.toString('utf8'));
  const startedRecord = JSON.parse(startedBytes.toString('utf8'));
  assert.equal(terminalRecord.schema, 'cti-workspace-writeback-result/v2');
  for (const patch of [{ lastAction: {} }, { recoveryStartedSha256: '0'.repeat(64) }, { result: { ...terminalRecord.result, completed: 1 } }]) {
    fs.writeFileSync(terminal, JSON.stringify({ ...terminalRecord, ...patch }));
    assert.deepEqual(status(), { status: 'recovery_required' });
  }
  fs.writeFileSync(terminal, terminalBytes);
  fs.writeFileSync(unpublished, terminalBytes);
  assert.deepEqual(status(), { status: 'recovery_required' }, 'a conflicting pending terminal cannot be ignored');
  fs.unlinkSync(unpublished);
  fs.unlinkSync(laterStep);
  assert.deepEqual(status(), { status: 'recovery_required' }, 'a terminal cannot substitute for preceding receipts');
  fs.writeFileSync(laterStep, laterBytes);
  const stepBytes = JSON.stringify({ claimId, inputPlanSha256, ...terminalRecord.lastAction });
  fs.writeFileSync(step, stepBytes);
  assert.deepEqual(status(), { status: 'recovery_required' }, 'v2 cannot have an independent final receipt');
  fs.unlinkSync(step);
  fs.writeFileSync(started, Buffer.concat([startedBytes, Buffer.from('\n')]));
  assert.deepEqual(status(), { status: 'recovery_required' }, 'terminal is bound to the exact start record');
  fs.writeFileSync(started, startedBytes);

  // Verify legacy v1 remains readable and requires its independent success marker.
  const { completed: _, ...legacyStarted } = startedRecord;
  fs.writeFileSync(started, JSON.stringify({ ...legacyStarted, schema: 'cti-workspace-writeback-rollback/v1' }));
  fs.writeFileSync(step, stepBytes);
  assert.deepEqual(status(), { status: 'recovery_required' }, 'mixed journal versions are invalid');
  const legacyTerminal = { schema: 'cti-workspace-writeback-result/v1', inputPlanSha256, result: terminalRecord.result };
  fs.writeFileSync(terminal, JSON.stringify(legacyTerminal));
  assert.deepEqual(status(), { status: 'rolled_back', completed: 2 });
  fs.unlinkSync(terminal);
  assert.deepEqual(status(), { status: 'recovery_required', recovery: { confirmed: 2, total: 2, terminal: 'missing' } });
  fs.unlinkSync(step);
  assert.deepEqual(status(), { status: 'recovery_required', recovery: { confirmed: 1, total: 2, terminal: 'missing' } });
  const visible = current.status!(scope, actor('om_progress')).text;
  assert.match(visible, /已核验回滚步骤回执 1\/2.*尚未收到恢复终态/u);
  assert.doesNotMatch(visible, /removed\.txt|input\.txt|已回滚|已完整恢复。$/u);
  assert.doesNotMatch(current.status!(scope, { ...actor('om_wrong_chat'), chatId: 'oc_other' }).text, /1\/2/u);
  assert.match((await current.recover!({ ...scope, nonce: code }, actor('om_recovery_retry'))).text, /未发起/u);
  assert.equal(fs.existsSync(terminal), false);
  assert.equal(fs.existsSync(step), false);

  const failedTerminal = path.join(stage, 'recovery_required.json');
  const failed = { ...legacyTerminal };
  failed.result = { ...failed.result, status: 'recovery_required', failure: 'writeback_recovery_conflict' };
  fs.writeFileSync(failedTerminal, JSON.stringify(failed));
  assert.deepEqual(status(), { status: 'recovery_required', completed: 2, recovery: { confirmed: 1, total: 2, terminal: 'failed' } });
  assert.match(current.status!(scope, actor('om_failure')).text, /恢复宿主已报告失败/u);
  fs.unlinkSync(failedTerminal);

  fs.unlinkSync(laterStep);
  assert.deepEqual(status(), { status: 'recovery_required', recovery: { confirmed: 0, total: 2, terminal: 'missing' } });
  fs.writeFileSync(step, stepBytes);
  assert.deepEqual(status(), { status: 'recovery_required' }, 'out-of-order receipts do not prove progress');
  fs.writeFileSync(laterStep, laterBytes);
  const forged = JSON.parse(fs.readFileSync(started, 'utf8'));
  forged.actions[0].objectIdentity = '12345678:0000000000001234';
  fs.writeFileSync(started, JSON.stringify(forged));
  assert.deepEqual(status(), { status: 'recovery_required' }, 'an action must match the original object identity');
  fs.unlinkSync(step);
  fs.writeFileSync(started, startedBytes);
  fs.writeFileSync(terminal, terminalBytes);
  assert.deepEqual(status(), { status: 'rolled_back', completed: 2 });
  assertRestored();
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('a protected name created by a real isolated command blocks review and retains the projection', native, async t => {
  const proof = { mode: 'ChangeReviewBlocked', passed: false, cleanupConfirmed: false }; turnCases.push(proof);
  const f = fixture(t);
  await assert.rejects(withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    turn.requestWorkspaceChangeReview();
    const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e', "require('fs').writeFileSync('.env','fixture-secret')"], timeoutMs: 5000 });
    assert.equal(result.exitCode, 0);
  } }), { code: 'change_review_failed', cleanupConfirmed: true, nativeFailureCode: 'change_review_unsafe_path' });
  const ledger = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
  assert.equal(ledger.diskCleanup, 'retained');
  assert.equal(ledger.changeReviewSha256, undefined);
  assert.equal(fs.existsSync(path.join(f.owner, 'workspace-review.json')), false);
  assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'review-owner.json')), false);
  assert.deepEqual(fs.readdirSync(path.join(f.owner, 'lease', 'review-blobs')), []);
  assert.equal(fs.readFileSync(path.join(f.owner, 'lease', 'projection', 'primary', '.env'), 'utf8'), 'fixture-secret');
  assert.equal(fs.existsSync(path.join(f.source, '.env')), false);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('real turn reuses one projection across Node and shell, preserves source and records every dispatch/receipt', native, async t => {
  const proof = { mode: 'Reuse', passed: false, cleanupConfirmed: false }; turnCases.push(proof);
  const f = fixture(t); let retained: WindowsIsolationTurn | undefined;
  const value = await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    retained = turn;
    const first = await turn.run({ executableRelativePath: 'node.exe', arguments: ['--preserve-symlinks', '-e',
      `require('node:fs').writeFileSync('created.txt','第一步');console.log(process.pid)`], timeoutMs: 5000 });
    assert.equal(first.exitCode, 0);
    const pid = Number(first.stdout.trim()); assert(pid > 0);
    assert.throws(() => process.kill(pid, 0));
    const shell = await turn.run({ executableRelativePath: 'cmd.exe', arguments: ['/d', '/s', '/c', 'echo second>shell.txt'], timeoutMs: 5000 });
    assert.equal(shell.exitCode, 0, shell.stderr);
    const second = await turn.run({ executableRelativePath: 'node.exe', arguments: ['--preserve-symlinks', '-e',
      `const fs=require('node:fs');console.log(JSON.stringify({first:fs.readFileSync('created.txt','utf8'),shell:fs.readFileSync('shell.txt','utf8').trim(),
        input:fs.readFileSync('input.txt','utf8'),source:fs.existsSync(${JSON.stringify(path.join(f.source, 'input.txt'))})}));`], timeoutMs: 5000 });
    assert.deepEqual(JSON.parse(second.stdout), { first: '第一步', shell: 'second', input: '原项目', source: false });
    return 'completed';
  } });
  assert.equal(value, 'completed');
  assert.equal(fs.existsSync(path.join(f.source, 'created.txt')), false);
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '原项目');
  const record = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
  assert.equal(record.phase, 'succeeded'); assert.equal(record.commands.length, 3);
  assert.equal(record.diskCleanup, 'removed');
  assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'projection')), false);
  assert(fs.existsSync(path.join(f.owner, 'projection.json')));
  assert(record.commands.every((item: { resultSha256: string }) => /^[a-f0-9]{64}$/u.test(item.resultSha256)));
  await assert.rejects(retained!.run({ executableRelativePath: 'node.exe', arguments: [], timeoutMs: 1000 }));
  proof.passed = true; proof.cleanupConfirmed = true;
});

for (const mode of ['cancel-running', 'cancel-idle', 'timeout', 'ledger-conflict', 'nonzero-then-continue', 'ttl-idle']) {
  test(`real turn lifecycle: ${mode}`, native, async t => {
    const proof = { mode, passed: false, cleanupConfirmed: false }; turnCases.push(proof);
    const f = fixture(t, mode === 'ttl-idle' ? 2500 : undefined); const abort = new AbortController(); let entered = false;
    const running = withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, signal: abort.signal, operation: async turn => {
      entered = true;
      if (mode === 'cancel-idle' || mode === 'ttl-idle') {
        await new Promise(resolve => { if (mode === 'cancel-idle') setTimeout(() => abort.abort(), 50); setTimeout(resolve, 500); });
        if (mode === 'ttl-idle') await new Promise(resolve => setTimeout(resolve, 3000));
        return;
      }
      if (mode === 'ledger-conflict') fs.appendFileSync(path.join(f.owner, 'execution.md'), 'preserve-user-content');
      if (mode === 'cancel-running') setTimeout(() => abort.abort(), 300);
      const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['--preserve-symlinks', '-e',
        mode === 'nonzero-then-continue' ? 'process.exit(7)' : "require('node:fs').writeFileSync('started.txt','yes');setInterval(()=>{},1000)"],
        timeoutMs: mode === 'timeout' ? 300 : 5000 });
      if (mode === 'nonzero-then-continue') {
        assert.equal(result.exitCode, 7);
        const next = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e', 'console.log(42)'], timeoutMs: 1000 });
        assert.equal(next.stdout.trim(), '42');
      }
    } });
    if (mode === 'nonzero-then-continue') await running;
    else if (mode === 'timeout') await assert.rejects(running, { code: 'execution_timeout', cleanupConfirmed: true, nativeFailureCode: 'timeout' });
    else await assert.rejects(running);
    assert.equal(entered, true, 'must reach the real execution/idle path rather than reject preparation');
    const record = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
    if (mode === 'ledger-conflict') {
      assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'projection', 'primary', 'started.txt')), false);
      assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'projection')), true);
      assert(fs.readFileSync(path.join(f.owner, 'execution.md'), 'utf8').endsWith('preserve-user-content'));
    } else {
      assert.equal(record.phase, mode === 'nonzero-then-continue' ? 'succeeded' : 'failed');
      if (mode === 'timeout') assert.equal(record.failureCode, 'timeout');
      assert.equal(record.diskCleanup, 'removed');
      assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'projection')), false);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
    proof.passed = true; proof.cleanupConfirmed = true;
  });
}

test('a redirected projection child is retained without following it or rerunning the operation', native, async t => {
  const proof = { mode: 'RetainRedirect', passed: false, cleanupConfirmed: false }; turnCases.push(proof);
  const f = fixture(t);
  const link = path.join(f.owner, 'lease', 'projection', 'primary', 'redirect');
  let calls = 0;
  try {
    await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
      calls++;
      assert.equal((await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e', 'console.log(1)'], timeoutMs: 5000 })).exitCode, 0);
      fs.symlinkSync(f.source, link, 'junction');
    } });
    const record = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
    assert.equal(record.phase, 'succeeded');
    assert.equal(record.diskCleanup, 'retained');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '原项目');
    assert.equal(calls, 1);
    proof.passed = proof.cleanupConfirmed = true;
  } finally { if (fs.existsSync(link)) fs.rmdirSync(link); }
});

test('native termination does not authorize reclamation while the trusted callback is still active', native, async t => {
  const proof = { mode: 'RetainActiveCallback', passed: false, cleanupConfirmed: false }; turnCases.push(proof);
  const f = fixture(t); const abort = new AbortController();
  let release!: () => void;
  const active = new Promise<void>(resolve => { release = resolve; });
  try {
    await assert.rejects(withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!,
      signal: abort.signal, operation: async () => { setTimeout(() => abort.abort(), 50); await active; } }),
    { code: 'cleanup_failed', cleanupConfirmed: false });
    const record = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
    assert.equal(record.phase, 'cleanup_required');
    assert.equal(record.diskCleanup, 'retained');
    assert.equal(fs.existsSync(path.join(f.owner, 'lease', 'projection', 'primary', 'input.txt')), true);
    proof.passed = true;
  } finally { release(); }
});

test('a replacement at the projection name is never reclaimed using the old file identity', native, async t => {
  const proof = { mode: 'RetainReplacedRoot', passed: false, cleanupConfirmed: false }; turnCases.push(proof);
  const f = fixture(t);
  const projection = path.join(f.owner, 'lease', 'projection');
  await withWindowsIsolationTurn({ ...f, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!, operation: async turn => {
    assert.equal(turn.snapshot.projectionDirectory, projection);
    fs.renameSync(projection, projection + '-original');
    fs.mkdirSync(projection);
    fs.writeFileSync(path.join(projection, 'replacement.txt'), '保留', 'utf8');
  } });
  const record = JSON.parse(fs.readFileSync(path.join(f.owner, 'execution.json'), 'utf8'));
  assert.equal(record.phase, 'succeeded');
  assert.equal(record.diskCleanup, 'retained');
  assert.equal(fs.readFileSync(path.join(projection, 'replacement.txt'), 'utf8'), '保留');
  assert.equal(fs.readFileSync(path.join(projection + '-original', 'primary', 'input.txt'), 'utf8'), '原项目');
  proof.passed = proof.cleanupConfirmed = true;
});

for (const mode of ['before', 'after'] as const) {
  test(`a new Runtime recovers a real owner crash ${mode} native disk removal`, native, async t => {
    const proof = { mode: mode === 'before' ? 'RecoverBeforeRemoval' : 'RecoverAfterRemoval', passed: false, cleanupConfirmed: false };
    turnCases.push(proof);
    const f = fixture(t);
    const marker = path.join(f.root, 'interrupted');
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/isolation-recovery-process.ts', import.meta.url))], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, CTI_TEST_ISOLATION_CRASH: JSON.stringify({ root: f.root, projection: f.projection, plan: f.plan,
        marker, mode, hostDll, dotnetExecutable }) },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-3000); });
    const closed = new Promise<{ code: number | null; signal: string | null }>(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); return closed; };
    try {
      for (let i = 0; i < 200 && !fs.existsSync(marker) && child.exitCode === null && child.signalCode === null; i++) await delay(50);
      assert.equal(fs.existsSync(marker), true, stderr || 'crash checkpoint did not run');
      const requestId = fs.readFileSync(marker, 'utf8');
      assert.match(requestId, /^[a-f0-9]{32}$/);
      const root = path.join(f.root, 'scratch', 'crash-session', 'crash-turn', 'isolation', requestId);
      const machine = path.join(root, 'execution.json');
      const human = path.join(root, 'execution.md');
      const projection = path.join(root, 'lease', 'projection');
      const terminalLedger = path.join(root, 'lease', 'profile-owner.json');
      const pending = JSON.parse(fs.readFileSync(machine, 'utf8'));
      assert.equal(pending.diskCleanup, 'pending');
      assert.equal(pending.phase, 'succeeded');
      assert.match(pending.changeReviewSha256, /^[a-f0-9]{64}$/);
      assert.match(pending.commands[0].resultSha256, /^[a-f0-9]{64}$/);
      assert.equal(JSON.parse(fs.readFileSync(terminalLedger, 'utf8')).profileDeleted, true);
      assert.equal(fs.existsSync(projection), mode === 'before');
      const recovery = () => f.storage.recoverInterruptedIsolation({ runtime: 'codex', enabledChannels: [], defaultMode: 'code',
        defaultWorkDir: f.source, toolIsolationHostDll: hostDll, toolIsolationDotnetExecutable: dotnetExecutable }, new AbortController().signal);
      assert.equal((await recovery()).removed, 0, 'a live owner must keep its lease');
      assert.equal((await stop()).signal, 'SIGKILL');
      if (mode === 'before') {
        const review = JSON.parse(fs.readFileSync(path.join(root, 'workspace-review.json'), 'utf8'));
        const ownerReview = path.join(root, 'lease', 'review-owner.json');
        const nativeReview = fs.readFileSync(ownerReview);
        fs.appendFileSync(ownerReview, ' ');
        assert.equal((await recovery()).removed, 0, 'even a byte-only change must not match the native review receipt');
        fs.writeFileSync(ownerReview, nativeReview);
        const blob = path.join(root, 'lease', 'review-blobs', review.changes[0].after.sha256 + '.bin');
        fs.writeFileSync(blob, 'tampered!');
        assert.equal((await recovery()).removed, 0, 'tampered candidate bytes keep the original projection');
        assert.equal(fs.existsSync(projection), true);
        fs.writeFileSync(blob, 'copy-only');
        const raw = fs.readFileSync(terminalLedger);
        fs.appendFileSync(terminalLedger, ' ');
        assert.equal((await recovery()).removed, 0, 'tampered terminal receipt does not authorize removal');
        assert.equal(fs.readFileSync(path.join(projection, 'primary', 'crash-proof.txt'), 'utf8'), 'copy-only');
        fs.writeFileSync(terminalLedger, raw);
      } else {
        const receiptFile = path.join(root, 'lease', 'projection-reclaim.receipt');
        const receipt = fs.readFileSync(receiptFile);
        fs.unlinkSync(receiptFile);
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 1, limited: false }, 'absent path without native receipt is unconfirmed');
        assert.equal(JSON.parse(fs.readFileSync(machine, 'utf8')).diskCleanup, 'pending');
        fs.writeFileSync(receiptFile, receipt, { flag: 'wx' });
        fs.mkdirSync(projection);
        fs.writeFileSync(path.join(projection, 'unrelated.txt'), 'preserve');
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 1, limited: false });
        assert.equal(fs.readFileSync(path.join(projection, 'unrelated.txt'), 'utf8'), 'preserve');
        fs.unlinkSync(path.join(projection, 'unrelated.txt'));
        fs.rmdirSync(projection);
      }
      assert.deepEqual(await recovery(), { removed: 1, retained: 0, unresolved: 0, limited: false });
      assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 0, limited: false });
      assert.equal(fs.existsSync(projection), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), { ...pending, diskCleanup: 'removed' });
      assert.match(fs.readFileSync(human, 'utf8'), /回收：removed/);
      assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '原项目');
      assert.equal(fs.existsSync(path.join(f.source, 'crash-proof.txt')), false);
      proof.passed = proof.cleanupConfirmed = true;
    } finally { await stop(); }
  });
}

test('recovers a real Runtime crash after native review but before the Runtime commit', native, async t => {
  const proof = { mode: 'RecoverNativeReviewBeforeCommit', passed: false, cleanupConfirmed: false };
  turnCases.push(proof);
  const f = fixture(t);
  const marker = path.join(f.root, 'interrupted');
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/isolation-recovery-process.ts', import.meta.url))], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, CTI_TEST_ISOLATION_CRASH: JSON.stringify({ root: f.root, projection: f.projection, plan: f.plan,
      marker, mode: 'after-native-review', hostDll, dotnetExecutable }) },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-3000); });
  const closed = new Promise<string | null>(resolve => child.once('close', (_code, signal) => resolve(signal)));
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); return closed; };
  try {
    for (let i = 0; i < 200 && !fs.existsSync(marker) && child.exitCode === null && child.signalCode === null; i++) await delay(50);
    assert.equal(fs.existsSync(marker), true, stderr || 'native review checkpoint did not run');
    const requestId = fs.readFileSync(marker, 'utf8');
    const root = path.join(f.root, 'scratch', 'crash-session', 'crash-turn', 'isolation', requestId);
    const ledgerPath = path.join(root, 'execution.json');
    const reviewPath = path.join(root, 'workspace-review.json');
    const lease = path.join(root, 'lease');
    const nativeReview = path.join(lease, 'review-owner.json');
    const ownerPath = path.join(lease, 'profile-owner.json');
    const bytes = fs.readFileSync(nativeReview);
    const candidate = JSON.parse(bytes.toString('utf8'));
    const blob = path.join(lease, 'review-blobs', candidate.changes[0].after.sha256 + '.bin');
    const prior = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    assert.equal(prior.phase, 'claimed');
    assert.equal(fs.existsSync(reviewPath), false);
    assert.equal(JSON.parse(fs.readFileSync(ownerPath, 'utf8')).profileDeleted, true);
    const recover = () => f.storage.recoverInterruptedIsolation({ runtime: 'codex', enabledChannels: [], defaultMode: 'code',
      defaultWorkDir: f.source, toolIsolationHostDll: hostDll, toolIsolationDotnetExecutable: dotnetExecutable }, new AbortController().signal);
    assert.equal((await recover()).removed, 0, 'a live Runtime still owns the review');
    assert.equal(await stop(), 'SIGKILL');
    const projected = path.join(lease, 'projection', 'primary', 'crash-proof.txt');
    const priorBytes = fs.readFileSync(ledgerPath);
    fs.writeFileSync(ledgerPath, `${JSON.stringify({ ...prior, reviewClosingSequence: prior.reviewClosingSequence + 1 }, null, 2)}\n`);
    assert.equal((await recover()).removed, 0);
    assert.equal(fs.existsSync(reviewPath), false);
    fs.writeFileSync(ledgerPath, priorBytes);
    fs.appendFileSync(nativeReview, ' ');
    assert.equal((await recover()).removed, 0);
    assert.equal(fs.existsSync(reviewPath), false);
    fs.writeFileSync(nativeReview, bytes);
    fs.writeFileSync(blob, 'wrong-byt');
    assert.equal((await recover()).removed, 0);
    assert.equal(fs.existsSync(reviewPath), false);
    assert.equal(fs.readFileSync(projected, 'utf8'), 'copy-only');
    fs.writeFileSync(blob, 'copy-only');
    assert.deepEqual(await recover(), { removed: 1, retained: 0, unresolved: 0, limited: false });
    const record = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    assert.equal(record.phase, 'failed');
    assert.equal(record.failureCode, 'runtime_disconnected_after_review');
    assert.equal(record.diskCleanup, 'removed');
    assert.deepEqual(record.commands, prior.commands);
    assert.deepEqual(JSON.parse(fs.readFileSync(reviewPath, 'utf8')), candidate);
    assert.equal(fs.existsSync(projected), false);
    assert.equal(fs.readFileSync(blob, 'utf8'), 'copy-only');
    assert.equal(fs.existsSync(path.join(f.source, 'crash-proof.txt')), false);
    const panelScope = {
      sessionId: 'crash-session', turnId: 'crash-turn', requestId: null, offset: 0,
    };
    const panel = readWorkspaceReviewPanel(f.storageOptions.scratchRoot, panelScope);
    assert.deepEqual(panel.requestIds, [requestId]);
    assert.equal(panel.review?.total, 1);
    assert.equal(panel.review?.changes[0].relativePath, 'crash-proof.txt');
    const selection = { ...panelScope, requestId, projectId: 'test-project', selected: [0], reviewSha256: record.changeReviewSha256 };
    assert.equal(f.storage.previewWorkspaceChanges(selection).changes[0].relativePath, 'crash-proof.txt');
    assert.equal(fs.existsSync(path.join(root, 'approval')), false);
    assert.equal(fs.existsSync(path.join(f.source, 'crash-proof.txt')), false);
    const removalReceipt = path.join(lease, 'projection-reclaim.receipt');
    const savedReceipt = fs.readFileSync(removalReceipt);
    fs.unlinkSync(removalReceipt);
    assert.throws(() => readWorkspaceReviewPanel(f.storageOptions.scratchRoot, { ...panelScope, requestId }));
    assert.throws(() => f.storage.previewWorkspaceChanges(selection), { code: 'review_unavailable' });
    fs.writeFileSync(removalReceipt, savedReceipt, { flag: 'wx' });
    assert.deepEqual(await recover(), { removed: 0, retained: 0, unresolved: 0, limited: false });
    proof.passed = proof.cleanupConfirmed = true;
  } finally { await stop(); }
});

for (const mode of ['during-preparation', 'before-dispatch', 'during-dispatch', 'after-dispatch'] as const) {
  test(`startup cleanup distinguishes a real Runtime crash ${mode}`, native, async t => {
    const proof = { mode: mode === 'during-preparation' ? 'RecoverInterruptedCopy' : mode === 'before-dispatch' ? 'RecoverBeforeDispatch'
      : mode === 'during-dispatch' ? 'RetainInterruptedCommand' : 'RetainAfterDispatch',
      passed: false, cleanupConfirmed: false };
    turnCases.push(proof);
    const f = fixture(t);
    const marker = path.join(f.root, 'abandoned');
    const length = 384 * 1024 ** 2;
    const sourceLarge = path.join(f.source, 'large.bin');
    if (mode === 'during-preparation') {
      const file = fs.openSync(sourceLarge, 'wx');
      try { fs.ftruncateSync(file, length); } finally { fs.closeSync(file); }
    }
    const command = mode === 'during-preparation' ? { ...f.projection,
      limits: { maxEntries: 10000, maxBytes: 512 * 1024 ** 2, maxFileBytes: length, maxDepth: 64 } } : f.projection;
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/isolation-recovery-process.ts', import.meta.url))], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, CTI_TEST_ISOLATION_CRASH: JSON.stringify({ root: f.root, projection: command, plan: f.plan,
        marker, mode, hostDll, dotnetExecutable }) },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-3000); });
    const closed = new Promise<{ code: number | null; signal: string | null }>(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); return closed; };
    try {
      for (let i = 0; i < 200 && !fs.existsSync(marker) && child.exitCode === null && child.signalCode === null; i++) await delay(50);
      assert.equal(fs.existsSync(marker), true, stderr || 'pre-terminal crash checkpoint did not run');
      const id = fs.readFileSync(marker, 'utf8');
      assert.match(id, /^[a-f0-9]{32}$/u);
      const root = path.join(f.root, 'scratch', 'crash-session', 'crash-turn', 'isolation', id);
      const machine = path.join(root, 'execution.json');
      const lease = path.join(root, 'lease');
      const projection = path.join(lease, 'projection');
      const ownerLedger = path.join(lease, 'profile-owner.json');
      const partialFile = path.join(projection, 'primary', 'large.bin');
      if (mode === 'during-preparation') {
        let bytes = 0;
        for (let i = 0; i < 4000 && child.exitCode === null && child.signalCode === null; i++) {
          bytes = fs.statSync(partialFile, { throwIfNoEntry: false })?.size ?? 0;
          if (bytes > 0) break;
          await delay(1);
        }
        assert(bytes > 0 && bytes < length, 'must observe the real native copy before it completes');
        assert.equal((await stop()).signal, 'SIGKILL');
      }
      const pending = JSON.parse(fs.readFileSync(machine, 'utf8'));
      assert.equal(pending.phase, 'claimed');
      assert.equal(pending.diskCleanup, undefined);
      assert.equal(pending.startupCleanupIdentity.runtimePid, child.pid);
      assert.equal(pending.startupCleanupIdentity.projectionFileId, fs.lstatSync(projection, { bigint: true }).ino.toString());
      const runningPid = mode === 'during-dispatch' ? Number(fs.readFileSync(path.join(projection, 'primary', 'running-pid.txt'), 'utf8')) : undefined;
      if (runningPid !== undefined) { assert(runningPid > 0); assert.doesNotThrow(() => process.kill(runningPid, 0)); }
      const recovery = (signal = new AbortController().signal) => f.storage.recoverInterruptedIsolation({ runtime: 'codex', enabledChannels: [], defaultMode: 'code',
        defaultWorkDir: f.source, toolIsolationHostDll: hostDll, toolIsolationDotnetExecutable: dotnetExecutable }, signal);
      const preterminalLedger = mode === 'during-preparation' ? undefined : fs.readFileSync(ownerLedger);
      if (mode !== 'during-preparation') {
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 0, limited: false });
        assert.equal((await stop()).signal, 'SIGKILL');
      }
      let owner = JSON.parse(fs.readFileSync(ownerLedger, 'utf8'));
      for (let i = 0; i < 240; i++) {
        owner = JSON.parse(fs.readFileSync(ownerLedger, 'utf8'));
        if (owner.phase === 'terminal') {
          try { process.kill(owner.ownerPid, 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') break; throw error; }
        }
        await delay(50);
      }
      assert.equal(owner.phase, 'terminal');
      assert.equal(owner.profileDeleted, true);
      if (mode === 'during-preparation') {
        assert.equal(pending.commands, undefined);
        assert.equal(pending.projectionSha256, undefined);
        assert.equal(fs.existsSync(path.join(root, 'projection.json')), false);
        assert.equal(owner.abandonedBeforeDispatch, child.pid);
        assert.equal(owner.abandonedDuringPreparation, true);
        const size = fs.statSync(partialFile).size;
        assert(size > 0 && size < length, 'the native copy must actually stop partway');
        const sentinel = path.join(f.root, 'external.txt');
        fs.writeFileSync(sentinel, 'unchanged');
        const hardlink = path.join(projection, 'primary', 'blocked.bin');
        fs.linkSync(sentinel, hardlink);
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 1, limited: false });
        assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unchanged');
        assert.equal(fs.statSync(partialFile).size, size, 'reclaim must check the tree before deleting anything');
        fs.unlinkSync(hardlink);
        assert.deepEqual(await recovery(), { removed: 1, retained: 0, unresolved: 0, limited: false });
        const settled = JSON.parse(fs.readFileSync(machine, 'utf8'));
        assert.equal(settled.failureCode, 'parent_disconnected');
        assert.equal(settled.phase, 'failed');
        assert.equal(settled.diskCleanup, 'removed');
        assert.equal(fs.existsSync(projection), false);
        assert.equal(fs.statSync(sourceLarge).size, length);
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 0, limited: false });
      } else if (mode === 'before-dispatch') {
        assert.equal(pending.commands, undefined);
        assert.equal(owner.abandonedBeforeDispatch, child.pid);
        const originalLedger = fs.readFileSync(ownerLedger);
        const { abandonedBeforeDispatch: _marker, ...unproven } = owner;
        fs.writeFileSync(ownerLedger, JSON.stringify(unproven));
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 0, limited: false });
        assert.equal(fs.existsSync(projection), true, 'old terminal owner records alone cannot authorize removal');
        fs.writeFileSync(ownerLedger, JSON.stringify({ ...owner, abandonedDuringPreparation: true }));
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 0, limited: false });
        assert.equal(fs.existsSync(projection), true, 'a partial-copy receipt must not contradict a committed snapshot');
        fs.writeFileSync(ownerLedger, originalLedger);
        // The native reclaim entry must independently reject an ordinary
        // directory placed at the original projection name.
        const original = projection + '-original';
        fs.renameSync(projection, original);
        fs.mkdirSync(projection);
        fs.writeFileSync(path.join(projection, 'unrelated.txt'), 'untouched');
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 1, limited: false });
        assert.equal(fs.readFileSync(path.join(projection, 'unrelated.txt'), 'utf8'), 'untouched');
        assert.equal(JSON.parse(fs.readFileSync(machine, 'utf8')).phase, 'claimed');
        fs.unlinkSync(path.join(projection, 'unrelated.txt')); fs.rmdirSync(projection); fs.renameSync(original, projection);
        // Replay only the two original ledger bytes around the native publish boundary.
        // The actual Runtime has been killed and the real native owner has already exited.
        assert.equal(JSON.parse(preterminalLedger!.toString('utf8')).phase, 'projected');
        fs.writeFileSync(ownerLedger, preterminalLedger!);
        const [rescan] = await Promise.all([recovery(), delay(650).then(() => {
          assert.equal(fs.existsSync(projection), true, 'a projected receipt cannot authorize deletion');
          assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), pending);
          fs.writeFileSync(ownerLedger, originalLedger);
        })]);
        assert.deepEqual(rescan, { removed: 1, retained: 0, unresolved: 0, limited: false });
        const settled = JSON.parse(fs.readFileSync(machine, 'utf8'));
        assert.equal(settled.phase, 'failed');
        assert.equal(settled.failureCode, 'parent_disconnected');
        assert.equal(settled.diskCleanup, 'removed');
        assert.equal(fs.existsSync(projection), false);
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 0, limited: false });
      } else {
        if (runningPid !== undefined) {
          assert.match(pending.commands[0].resultSha256, /^[a-f0-9]{64}$/u);
          assert.equal(pending.commands[1].resultSha256, undefined);
          assert.throws(() => process.kill(runningPid, 0), { code: 'ESRCH' });
          assert.equal(fs.existsSync(path.join(projection, 'primary', 'late.txt')), false);
        } else {
          assert.match(pending.commands[0].resultSha256, /^[a-f0-9]{64}$/u);
          assert.equal(fs.readFileSync(path.join(projection, 'primary', 'crash-proof.txt'), 'utf8'), 'copy-only');
        }
        assert.equal(owner.abandonedBeforeDispatch, undefined);
        assert.deepEqual(owner.interruptedAfterDispatch, { runtimePid: child.pid,
          lastDispatchedSequence: mode === 'during-dispatch' ? 2 : 1, lastSettledSequence: 1 });
        const originalLedger = fs.readFileSync(ownerLedger);
        const terminalOwnerSha256 = crypto.createHash('sha256').update(originalLedger).digest('hex');
        const { interruptedAfterDispatch: _marker, ...legacy } = owner;
        fs.writeFileSync(ownerLedger, JSON.stringify(legacy));
        assert.equal((await recovery()).removed, 0);
        assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), pending, 'an old terminal owner cannot settle a dispatched turn');
        fs.writeFileSync(ownerLedger, JSON.stringify({ ...owner, interruptedAfterDispatch: {
          ...owner.interruptedAfterDispatch, lastDispatchedSequence: 3, lastSettledSequence: 2 } }));
        assert.equal((await recovery()).removed, 0);
        assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), pending, 'an unbound sequence cannot settle the turn');
        fs.writeFileSync(ownerLedger, originalLedger);
        if (mode === 'during-dispatch') {
          const moved = projection + '-original';
          fs.renameSync(projection, moved);
          fs.mkdirSync(projection);
          fs.writeFileSync(path.join(projection, 'replacement.txt'), 'untouched');
          assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 1, limited: false });
          assert.equal(fs.readFileSync(path.join(projection, 'replacement.txt'), 'utf8'), 'untouched');
          assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), pending, 'a replacement projection cannot be recorded as retained');
          fs.unlinkSync(path.join(projection, 'replacement.txt')); fs.rmdirSync(projection); fs.renameSync(moved, projection);
        }
        assert.equal(await reclaimWindowsIsolationProjection({ requestId: id, leaseDirectory: lease, hostDll: hostDll!, dotnetExecutable: dotnetExecutable!,
          proof: { ...pending.startupCleanupIdentity, terminalOwnerSha256 } }), false, 'the native remover also refuses a post-dispatch marker');
        if (mode === 'after-dispatch') {
          assert.equal(JSON.parse(preterminalLedger!.toString('utf8')).phase, 'idle');
          fs.writeFileSync(ownerLedger, preterminalLedger!);
          const shutdown = new AbortController();
          const [aborted] = await Promise.all([recovery(shutdown.signal), delay(350).then(() => shutdown.abort())]);
          assert.deepEqual(aborted, { removed: 0, retained: 0, unresolved: 0, limited: true });
          assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), pending);
          const [rescan] = await Promise.all([recovery(), (async () => {
            await delay(350);
            fs.writeFileSync(ownerLedger, '{');
            await delay(600);
            assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), pending);
            fs.writeFileSync(ownerLedger, originalLedger);
          })()]);
          assert.deepEqual(rescan, { removed: 0, retained: 1, unresolved: 0, limited: false });
        } else {
          assert.equal(JSON.parse(preterminalLedger!.toString('utf8')).phase, 'running');
          fs.writeFileSync(ownerLedger, preterminalLedger!);
          const [rescan] = await Promise.all([recovery(), delay(600).then(() => fs.writeFileSync(ownerLedger, originalLedger))]);
          assert.deepEqual(rescan, { removed: 0, retained: 1, unresolved: 0, limited: false });
        }
        assert.deepEqual(await recovery(), { removed: 0, retained: 0, unresolved: 0, limited: false });
        assert.equal(fs.existsSync(projection), true);
        assert.deepEqual(JSON.parse(fs.readFileSync(machine, 'utf8')), { ...pending, phase: 'failed', diskCleanup: 'retained',
          failureCode: 'parent_disconnected', interruptionProof: {
            ...owner.interruptedAfterDispatch, terminalOwnerSha256,
          } });
        assert.match(fs.readFileSync(path.join(root, 'execution.md'), 'utf8'), /原生中断凭证/);
        assert.equal(fs.existsSync(path.join(lease, 'projection-reclaim.receipt')), false);
        assert.equal(fs.existsSync(path.join(root, 'workspace-review.json')), false);
        if (mode === 'after-dispatch') assert.equal(fs.readFileSync(path.join(projection, 'primary', 'crash-proof.txt'), 'utf8'), 'copy-only');
        if (mode === 'during-dispatch') assert.equal(fs.readFileSync(path.join(projection, 'primary', 'first-command.txt'), 'utf8'), 'already-completed');
      }
      assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), '原项目');
      assert.equal(fs.existsSync(path.join(f.source, 'crash-proof.txt')), false);
      proof.passed = proof.cleanupConfirmed = true;
    } finally { await stop(); }
  });
}

after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt) fs.writeFileSync(receipt, JSON.stringify({ protocol: WINDOWS_ISOLATION_TURN_PROTOCOL,
    passed: turnCases.length > 0 && turnCases.every(row => row.passed && row.cleanupConfirmed === (row.mode !== 'RetainActiveCallback')), results: turnCases }, null, 2), 'utf8');
});
