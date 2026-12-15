import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatWorkspaceChangePreviewCommand, formatWorkspaceChangeQueryCommand, parseWorkspaceChangeDisplayIndices } from '../control-api.js';

import type {
  ExtensionTrustPolicy,
  NodeAgentHeartbeat,
  WorkflowPanelRunContract,
  WorkflowRunContract,
} from '../index.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const schemaDir = path.join(packageRoot, 'schemas');

test('workspace review drafts a preview for exact scope and sparse selections across pages', () => {
  const selection = {
    turnId: 'om_current',
    requestId: 'a'.repeat(32),
    reviewSha256: 'b'.repeat(64),
    projectId: 'primary-project',
    displayIndices: [2048, 33, 1],
  };
  const command = formatWorkspaceChangePreviewCommand(selection);
  assert.equal(command, `/changes preview om_current ${selection.requestId} ${selection.reviewSha256} primary-project 1,33,2048`);
  assert.deepEqual(parseWorkspaceChangeDisplayIndices(command!.split(' ').at(-1)!), [1, 33, 2048]);
  for (const displayIndices of [[], [1, 1], [2049], [0], [1.5], Array.from({ length: 13 }, (_, index) => index + 1)]) {
    assert.equal(formatWorkspaceChangePreviewCommand({ ...selection, displayIndices }), null);
  }
  assert.equal(formatWorkspaceChangePreviewCommand({ ...selection, projectId: 'project /changes apply' }), null);
  assert.equal(formatWorkspaceChangePreviewCommand({ ...selection, turnId: 'om_current\n/changes' }), null);
  assert.equal(formatWorkspaceChangePreviewCommand({ ...selection, reviewSha256: 'bad' }), null);
  for (const value of ['01,2', '1,,2', '1,2,', '1, 2']) assert.equal(parseWorkspaceChangeDisplayIndices(value), null);
});

function readSchema(fileName: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(schemaDir, fileName), 'utf8')) as Record<string, unknown>;
}

test('desktop workspace query drafts are restricted to status and inspection of one review', () => {
  const scope = { turnId: 'om_source', requestId: 'a'.repeat(32) };
  assert.equal(formatWorkspaceChangeQueryCommand('status', scope), `/changes status om_source ${scope.requestId}`);
  assert.equal(formatWorkspaceChangeQueryCommand('inspect', scope), `/changes inspect om_source ${scope.requestId}`);
  for (const action of ['apply', 'approve', 'reconcile', 'close-restored', 'status\n/changes apply']) {
    assert.equal(formatWorkspaceChangeQueryCommand(action as 'status', scope), null);
  }
  assert.equal(formatWorkspaceChangeQueryCommand('status', { ...scope, turnId: 'om_source /changes apply' }), null);
  assert.equal(formatWorkspaceChangeQueryCommand('inspect', { ...scope, requestId: scope.requestId + ' ' }), null);
});

test('workflow delivery summary schema exposes the artifact-only kind without paths', () => {
  const schema = readSchema('workflow-panel-state.schema.json') as any;
  const properties = schema.properties.runs.items.properties;
  assert.deepEqual(Object.keys(properties.delivery.properties).sort(), ['attempts', 'kind', 'resultHash', 'sentParts', 'status', 'totalParts']);
  assert.equal(properties.delivery.properties.kind.const, 'partial_artifacts');
  assert.equal(properties.delivery.required.includes('kind'), false);
  assert.equal(properties.delivery.additionalProperties, false);
  assert.deepEqual(properties.retry.properties.mode.enum, ['execution', 'delivery']);
});

test('node heartbeat contract keeps stable schema id', () => {
  const schema = readSchema('node-agent-heartbeat.schema.json');
  const heartbeat: NodeAgentHeartbeat = {
    schema: 'codex-im-suite/node-agent-heartbeat/v1',
    nodeId: 'local',
    displayName: 'Local runtime',
    kind: 'local',
    status: 'online',
    version: '0.2.0',
    lastSeenAt: '2026-05-16T00:00:00.000Z',
    capabilities: [
      { id: 'bridge', displayName: 'Bridge', category: 'bridge', status: 'online', risk: 'medium' },
    ],
  };

  assert.equal((schema.properties as Record<string, { const?: string }>).schema.const, heartbeat.schema);
  assert.equal(heartbeat.capabilities[0].category, 'bridge');
});

test('workflow run contract includes checkpoints and events', () => {
  const schema = readSchema('workflow-run.schema.json');
  const run: WorkflowRunContract = {
    schema: 'codex-im-suite/workflow-run/v1',
    id: 'run_1',
    nodeId: 'local',
    status: 'running',
    stage: 'executing',
    createdAt: '2026-05-16T00:00:00.000Z',
    updatedAt: '2026-05-16T00:00:01.000Z',
    checkpoints: [
      {
        id: 'cp_1',
        kind: 'provider',
        stage: 'executing',
        createdAt: '2026-05-16T00:00:01.000Z',
        summary: 'provider started',
        recoverable: true,
      },
    ],
    events: [
      {
        id: 'evt_1',
        stage: 'executing',
        type: 'executor.executing',
        createdAt: '2026-05-16T00:00:01.000Z',
        summary: 'executor started',
        checkpointId: 'cp_1',
      },
    ],
  };

  assert.equal((schema.properties as Record<string, { const?: string }>).schema.const, run.schema);
  assert.equal(run.checkpoints[0].kind, 'provider');
});

test('workflow panel run records Codex SDK parameter evidence', () => {
  const run: WorkflowPanelRunContract = {
    id: 'run-codex-profile',
    sessionId: 'session-codex-profile',
    promptPreview: 'hello',
    stage: 'executing',
    status: 'running',
    startedAt: '2026-07-21T00:00:00.000Z',
    updatedAt: '2026-07-21T00:00:01.000Z',
    execution: {
      provider: 'codex',
      modelSource: 'official',
      requestedModel: 'gpt-5.4',
      submittedModel: 'gpt-5.4',
      modelMode: 'explicit',
      requestedReasoningEffort: 'xhigh',
      submittedReasoningEffort: 'xhigh',
      threadMode: 'fresh_profile_changed',
      parameterEvidence: 'sdk_thread_options',
    },
    events: [],
  };

  assert.equal(run.execution?.submittedModel, 'gpt-5.4');
  assert.equal(run.execution?.parameterEvidence, 'sdk_thread_options');
});

test('extension trust policy exposes capability risk and credential scope', () => {
  const schema = readSchema('extension-trust-policy.schema.json');
  const policy: ExtensionTrustPolicy = {
    schema: 'codex-im-suite/extension-trust-policy/v1',
    extensionId: 'example-mcp',
    trustLevel: 'community',
    capabilities: [
      {
        id: 'filesystem-read',
        category: 'mcp',
        risk: 'medium',
        description: 'Reads configured workspace files.',
        requiresCredential: false,
      },
    ],
  };

  assert.equal((schema.properties as Record<string, { const?: string }>).schema.const, policy.schema);
  assert.equal(policy.capabilities[0].risk, 'medium');
});
