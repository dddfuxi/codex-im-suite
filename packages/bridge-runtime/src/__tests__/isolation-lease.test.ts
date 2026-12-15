import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { TurnWorkspacePlan } from 'claude-to-im/workspace';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { claimRuntimeIsolationLease, revalidateRuntimeIsolationLease, settleRuntimeIsolationLease } from '../artifacts/isolation-lease.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-isolation-lease-'));
  t.after(() => { assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(root, { recursive: true, force: true }); });
  const workspace = path.join(root, 'project'); fs.mkdirSync(workspace);
  const plan: TurnWorkspacePlan = { version: 'cti-turn-workspace/v1', expiresAfterTurn: true, createdAt: new Date().toISOString(), resolvedFrom: 'session_binding',
    primaryWorkspace: { path: workspace, accessMode: 'read_only', evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [] };
  const storage = new RuntimeTurnStorage({ scratchRoot: path.join(root, 'scratch'), uploadRoot: path.join(root, 'uploads'), artifactRoot: path.join(root, 'artifacts') });
  const issue = (ttlMs?: number) => storage.createWindowsIsolationLease({ sessionId: 'session-1', turnId: 'turn-1', workspacePlan: plan, ttlMs });
  return { root, storage, plan, issue, workspace };
}

test('Runtime TurnStorage issues one-use opaque leases under its own session/turn scratch with transactional human projection', t => {
  const f = fixture(t), token = f.issue();
  assert.throws(() => claimRuntimeIsolationLease(JSON.parse(JSON.stringify(token))), { code: 'invalid_lease' });
  f.plan.primaryWorkspace.path = path.join(f.root, 'must-not-be-consumed');
  const owned = claimRuntimeIsolationLease(token);
  assert.equal(owned.workspacePlan.primaryWorkspace.path, f.workspace);
  assert.equal(owned.workspacePlan.primaryWorkspace.accessMode, 'read_only');
  assert(owned.leaseDirectory.startsWith(path.join(f.root, 'scratch', 'session-1', 'turn-1') + path.sep));
  assert.deepEqual(fs.readdirSync(owned.leaseDirectory), []);
  const owner = path.dirname(owned.leaseDirectory);
  const record = JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8'));
  assert.equal(record.phase, 'claimed'); assert.match(record.workspacePlanSha256, /^[a-f0-9]{64}$/u);
  assert.match(record.workspaceRootsSha256, /^[a-f0-9]{64}$/u); assert.equal(record.expiresAfterTurn, true);
  const human = fs.readFileSync(path.join(owner, 'execution.md'), 'utf8'); assert(human.includes(record.workspacePlanSha256));
  assert.throws(() => claimRuntimeIsolationLease(token), { code: 'lease_used' });
  revalidateRuntimeIsolationLease(token);
  settleRuntimeIsolationLease(token, { succeeded: false, cleanupConfirmed: false, failureCode: 'cleanup_failed' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8')).phase, 'cleanup_required');
  assert(fs.readFileSync(path.join(owner, 'execution.md'), 'utf8').includes('cleanup_required'));
  assert.deepEqual(fs.readdirSync(f.workspace), []);
});

test('leases expire and reject replaced workspace directories, denied roots and redirected scratch', async t => {
  const f = fixture(t), expired = f.issue(1);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.throws(() => claimRuntimeIsolationLease(expired), { code: 'lease_expired' });
  const token = f.issue(); claimRuntimeIsolationLease(token);
  const replacement = path.join(f.root, 'replacement'); fs.mkdirSync(replacement);
  fs.renameSync(f.workspace, path.join(f.root, 'previous')); fs.renameSync(replacement, f.workspace);
  assert.throws(() => revalidateRuntimeIsolationLease(token), { code: 'workspace_unavailable' });
  f.plan.deniedRoots = [{ path: f.workspace, reason: 'fixture denial' }];
  assert.throws(() => f.issue(), { code: 'workspace_unavailable' });
  f.plan.deniedRoots = [];
  const scratch = f.storage.getScratchDirectory({ sessionId: 'redirected', turnId: 'turn' });
  const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(scratch, 'isolation'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.storage.createWindowsIsolationLease({ sessionId: 'redirected', turnId: 'turn', workspacePlan: f.plan }), { code: 'invalid_lease' });
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('lease machine and human document conflicts are preserved and block settlement', t => {
  const f = fixture(t), token = f.issue(), owned = claimRuntimeIsolationLease(token);
  const human = path.join(path.dirname(owned.leaseDirectory), 'execution.md');
  fs.appendFileSync(human, '用户保留内容\n', 'utf8');
  const before = fs.readFileSync(human);
  assert.throws(() => revalidateRuntimeIsolationLease(token), { code: 'lease_conflict' });
  assert.throws(() => settleRuntimeIsolationLease(token, { succeeded: true, cleanupConfirmed: true, failureCode: null }), { code: 'lease_conflict' });
  assert.deepEqual(fs.readFileSync(human), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(human), 'execution.json'), 'utf8')).phase, 'claimed');
});
