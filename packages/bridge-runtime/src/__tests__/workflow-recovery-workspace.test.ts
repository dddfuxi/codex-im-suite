import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { BridgeStore } from 'claude-to-im/host';
import type { Config } from '../config.js';
import type { WorkflowRun } from '../workflow-status.js';
import { resolveWorkflowRecoveryWorkspace } from '../workflow-recovery-workspace.js';
import { loadRegisteredProjectRegistry } from '../projects/project-registry.js';

let root = '';
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-recovery-workspace-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function setup() {
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  fs.mkdirSync(project); fs.mkdirSync(other);
  const config = {
    runtime: 'codex', enabledChannels: [], defaultWorkDir: other, defaultMode: 'code',
    allowedWorkspaceRoots: [root], codexAdditionalDirectories: [other],
    registeredProjects: [project, other].map((workspaceRoot, index) => ({
      id: `project-${index}`, displayName: `Project ${index}`, type: 'generic',
      workspaceRoot, accessMode: 'read_write', enabled: true,
    })),
  } as Config;
  const run = {
    id: 'run', sessionId: 'session', recovery: { input: {
      prompt: `Inspect ${other}`, workingDirectory: project,
      executionRequirement: { kind: 'local_read_required', requiredToolFamilies: ['read'], reason: 'read' },
    } },
  } as WorkflowRun;
  let bound = project;
  const store = { getSession: () => ({ id: 'session', working_directory: bound, model: '' }) } as Pick<BridgeStore, 'getSession'>;
  return { project, other, config, run, store, bind(value: string) { bound = value; } };
}

test('recovery mounts only the current registered project and reloads state on every admission', () => {
  const fixture = setup();
  let reads = 0;
  const resolve = () => resolveWorkflowRecoveryWorkspace({ ...fixture, loadCurrentConfig: () => { reads++; return fixture.config; } });
  const first = resolve();
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.workspacePlan.primaryWorkspace.path, fixture.project);
  assert.equal(first.workspacePlan.primaryWorkspace.accessMode, 'read_only');
  assert.deepEqual(first.workspacePlan.temporaryMounts, []);
  fixture.config.registeredProjects![0].enabled = false;
  assert.equal(resolve().ok, false);
  assert.equal(reads, 2);
});

test('missing, changed, relative and unregistered bindings never fall back to another project or cwd', () => {
  const fixture = setup();
  const resolve = () => resolveWorkflowRecoveryWorkspace({ ...fixture, loadCurrentConfig: () => fixture.config });
  for (const binding of ['', fixture.other, 'relative', path.join(root, 'unregistered')]) {
    fixture.bind(binding);
    assert.equal(resolve().ok, false, binding);
  }
  fixture.bind(fixture.project);
  fs.rmdirSync(fixture.project);
  assert.equal(resolve().ok, false);
});

test('current read-only projects admit reads but reject write-capable and legacy recovery', () => {
  const fixture = setup();
  fixture.config.registeredProjects![0].accessMode = 'read_only';
  const resolve = () => resolveWorkflowRecoveryWorkspace({ ...fixture, loadCurrentConfig: () => fixture.config });
  assert.equal(resolve().ok, true);
  fixture.run.recovery!.input!.executionRequirement!.kind = 'artifact_required';
  assert.equal(resolve().ok, false);
  delete fixture.run.recovery!.input!.executionRequirement;
  assert.equal(resolve().ok, false);
});

test('denied roots and links into denied directories are rejected without exposing paths', () => {
  const fixture = setup();
  fixture.config.memoryRepoDir = fixture.project;
  const blocked = resolveWorkflowRecoveryWorkspace({ ...fixture, loadCurrentConfig: () => fixture.config });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.error.includes(root), false);
  fixture.config.memoryRepoDir = fixture.other;
  fs.rmdirSync(fixture.project);
  fs.symlinkSync(fixture.other, fixture.project, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(resolveWorkflowRecoveryWorkspace({ ...fixture, loadCurrentConfig: () => fixture.config }).ok, false);
});

test('disabled nested projects and removed canonical roots cannot widen recovery to a parent project', () => {
  const fixture = setup();
  fixture.config.registeredProjects!.push({ id: 'parent', displayName: 'Parent', type: 'generic', workspaceRoot: root, accessMode: 'read_write', enabled: true });
  fixture.config.registeredProjects![0].enabled = false;
  const resolve = () => resolveWorkflowRecoveryWorkspace({ ...fixture, loadCurrentConfig: () => fixture.config });
  assert.equal(resolve().ok, false);
  fixture.config.registeredProjects!.shift();
  assert.equal(resolve().ok, false);
});

test('on-disk registry edits and corrupt state are respected by the next recovery attempt', () => {
  const fixture = setup();
  const registry = path.join(root, 'registry.json');
  const save = () => fs.writeFileSync(registry, JSON.stringify({ schema: 'codex-im-suite/project-registry/v1', projects: fixture.config.registeredProjects }));
  save();
  const resolve = () => resolveWorkflowRecoveryWorkspace({ ...fixture, loadCurrentConfig: () => ({
    ...fixture.config, registeredProjects: loadRegisteredProjectRegistry({ registryPath: registry }).projects,
  }) });
  assert.equal(resolve().ok, true);
  fixture.config.registeredProjects![0].enabled = false;
  save();
  assert.equal(resolve().ok, false);
  fs.writeFileSync(registry, '{corrupt');
  assert.equal(resolve().ok, false);
});
