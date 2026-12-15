import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { BridgeStore, LLMProvider } from 'claude-to-im/host';

import { ObservedLLMProvider } from '../main.js';
import { readWorkflowStatus } from '../workflow-status.js';
import { sseEvent } from '../sse-utils.js';

let home = '';
const originalHome = process.env.CTI_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-workflow-observation-'));
  process.env.CTI_HOME = home;
});
afterEach(() => {
  if (originalHome === undefined) delete process.env.CTI_HOME;
  else process.env.CTI_HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

test('the real stream observer persists tool start before forwarding and blocks side-effect replay', async () => {
  const provider: LLMProvider = {
    streamChat: () => new ReadableStream({
      start(controller) {
        controller.enqueue(sseEvent('status', { provider: 'codex' }));
        controller.enqueue(sseEvent('tool_use', { name: 'apply_patch', input: {} }));
        controller.enqueue(sseEvent('tool_result', { is_error: false, content: 'done' }));
      },
      pull(controller) { controller.error(new Error('ECONNRESET')); },
    }),
  };
  const store = { listChannelBindings: () => [], getSetting: () => undefined } as unknown as BridgeStore;
  const observed = new ObservedLLMProvider({ runtime: 'codex', enabledChannels: [], defaultWorkDir: home, defaultMode: 'code' }, store, provider, 'codex');
  const reader = observed.streamChat({ prompt: 'create a file', sessionId: 'test', turnId: 'turn-1' }).getReader();
  while (!(await reader.read()).done) { /* consume the actual observer */ }
  const run = readWorkflowStatus().runs[0];
  assert.equal(run.status, 'failed');
  assert.equal(run.execution?.replaySafety, 'unsafe_side_effects');
  assert.equal(run.retry?.status, 'unavailable');
  assert.equal(run.recovery?.input?.turnId, 'turn-1');
  assert.ok(run.events.some((entry) => entry.type === 'execution.tool.started'));
});

test('unrelated telemetry cannot erase a durable unsafe replay decision', async () => {
  const { startWorkflowRun, appendWorkflowEvent } = await import('../workflow-status.js');
  const run = startWorkflowRun({ sessionId: 'telemetry', prompt: 'task' });
  appendWorkflowEvent(run.id, 'executing', 'execution.tool.started', 'started', { replaySafety: 'unsafe_unknown' });
  appendWorkflowEvent(run.id, 'executing', 'provider.status', 'status', { provider: 'codex' });
  assert.equal(readWorkflowStatus().runs[0].execution?.replaySafety, 'unsafe_unknown');
});
