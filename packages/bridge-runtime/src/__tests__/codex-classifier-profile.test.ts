import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { StreamChatParams } from 'claude-to-im/host';
import { getAgentPolicyPromptLines } from 'claude-to-im/architecture';
import { buildRestrictedCodexRuntimeProfile } from '../codex-provider.js';
import { createRestrictedSdkHome } from '../codex-restricted-home.js';
import { ProviderMemoryIntentHost } from '../main.js';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-classifier-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'restricted');
  const global = path.join(dir, 'global');
  fs.mkdirSync(global);
  fs.writeFileSync(path.join(global, 'config.toml'), [
    'model_provider = "fixture"', '[model_providers.fixture]', 'name = "fixture-provider"',
    'base_url = "http://127.0.0.1:1234/v1"', 'wire_api = "responses"',
    'requires_openai_auth = false', 'experimental_bearer_token = "fixture-private"',
  ].join('\n'));
  return { root, create: () => createRestrictedSdkHome(root, 'official', global) };
}

test('real memory classifier and fixed-label plan use one static policy without promoting any request data', async t => {
  const f = fixture(t);
  const turns: StreamChatParams[] = [];
  const host = new ProviderMemoryIntentHost({
    streamChat(params) {
      turns.push(params);
      return new ReadableStream<string>({ start(controller) {
        controller.enqueue('data: ' + JSON.stringify({ type: 'text', data: '{"action":"ignore","scope":"temporary","confidence":1}' }) + '\n');
        controller.close();
      } });
    },
  });
  await host.classifyMemoryWrite({
    sessionId: 'fixture-session', channelType: 'feishu', chatId: 'fixture-chat',
    text: 'fixture-question', recentMessages: [{ role: 'user', content: 'fixture-history' }],
  });
  assert.equal(turns.length, 1);
  assert.match(turns[0].prompt, /fixture-history[\s\S]*fixture-question/u);
  assert.ok(turns[0].responseSchema);
  turns.push({
    interactionMode: 'classifier', forceFreshThread: true, permissionMode: 'plan',
    prompt: 'fixture-other', systemPrompt: 'Return PULL or OTHER.', sessionId: 'fixture-plan',
  });
  for (const turn of turns) {
    const lease = f.create();
    const { config } = buildRestrictedCodexRuntimeProfile('official', lease.home, lease, turn);
    const file = path.join(lease.home, 'classifier.md');
    assert.equal(config.model_instructions_file, file);
    const instructions = fs.readFileSync(file, 'utf8');
    assert.equal(instructions, getAgentPolicyPromptLines(['capability_router.classifier_sdk']).join('\n'));
    assert.doesNotMatch(instructions, /fixture|memory-write|PULL|cti-final|candidates/u);
    assert.equal(config.sandbox_mode, 'read-only');
    assert.equal(config.approval_policy, 'never');
    assert.equal(config.web_search, 'disabled');
    assert.equal(config.project_doc_max_bytes, 0);
    assert.deepEqual(config.skills, { bundled: { enabled: false } });
    for (const key of ['shell_tool', 'plugins', 'goals', 'sleep_tool', 'view_image']) {
      assert.equal((config.features as Record<string, boolean>)[key], false);
    }
    lease.cleanup();
    assert.equal(fs.existsSync(lease.home), false);
  }
});

test('no compact classifier instructions for unpinned, shared, mixed or execution-bearing turns', t => {
  const f = fixture(t);
  const requirement: NonNullable<StreamChatParams['executionRequirement']> = {
    kind: 'none', reason: 'fixture', requiredToolFamilies: [],
  };
  const base: StreamChatParams = {
    sessionId: 'fixture', prompt: 'question', systemPrompt: 'Return JSON only.', responseSchema: { type: 'object' },
    forceFreshThread: true, interactionMode: 'classifier', executionRequirement: requirement,
  };
  const mixed: Array<Partial<StreamChatParams> | undefined> = [
    undefined, { interactionMode: 'agent' }, { interactionMode: 'response_only' }, { standaloneAdvice: true },
    { groupTextOnly: true }, { forceFreshThread: false }, { sdkSessionId: 'old' }, { permissionMode: 'acceptEdits' },
    { systemPrompt: '' }, { workingDirectory: f.root }, { additionalDirectories: ['extra'] },
    { conversationHistory: [{ role: 'assistant', content: 'prior' }] }, { priorityTurnContext: 'prior' },
    { scratchDirectory: 'scratch' }, { artifactDirectory: 'out' }, { cloudDocumentEvidence: true },
    { files: [{ id: '1', name: 'a', size: 1, type: 'text/plain', data: 'YQ==' }] },
    { executionRequirement: { ...requirement, kind: 'tool_required', requiredToolFamilies: ['shell'] } },
    { executionRequirement: { ...requirement, requiredInputEvidenceIds: ['input'] } },
  ];
  for (const patch of mixed) {
    const lease = f.create();
    const { config } = buildRestrictedCodexRuntimeProfile('official', lease.home, lease, patch && { ...base, ...patch });
    assert.equal(config.model_instructions_file, undefined);
    assert.deepEqual(fs.readdirSync(lease.home), ['config.toml']);
    lease.cleanup();
  }
  const shared = buildRestrictedCodexRuntimeProfile('external', path.join(f.root, 'shared'), undefined, base);
  assert.equal(shared.config.model_instructions_file, undefined);
  const lease = f.create();
  const file = path.join(lease.home, 'classifier.md');
  fs.writeFileSync(file, 'occupied');
  assert.throws(() => buildRestrictedCodexRuntimeProfile('official', lease.home, lease, base), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'occupied');
  lease.cleanup();
});
