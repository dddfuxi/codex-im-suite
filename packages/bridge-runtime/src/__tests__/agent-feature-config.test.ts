import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadAgentFeatureConfig } from '../agent-feature-config.js';
import { loadConfig, saveConfig } from '../config.js';

test('optional agent features stay disabled and normalize invalid or unbounded limits', () => {
  const defaults = loadAgentFeatureConfig(new Map());
  assert.equal(defaults.agentCollaborationMode, 'off');
  assert.equal(defaults.decisionProvider, 'off');
  assert.equal(defaults.lightChatRouterMode, 'off');
  assert.equal(defaults.speech?.inputEnabled, false);
  assert.equal(defaults.speech?.outputEnabled, false);
  const invalid = loadAgentFeatureConfig(new Map([
    ['CTI_AGENT_COLLABORATION_MODE', 'invalid'], ['CTI_AGENT_WORKER_POOL_SIZE', '999'],
    ['CTI_AGENT_MAX_SPECIALISTS', '-2'], ['CTI_DECISION_TIMEOUT_MS', 'NaN'],
  ]));
  assert.equal(invalid.agentCollaborationMode, 'off');
  assert.equal(invalid.agentWorkerPoolSize, 4);
  assert.equal(invalid.agentMaxSpecialists, 0);
  assert.equal(invalid.decisionTimeoutMs, defaults.decisionTimeoutMs);
});

test('real config load/save round trip preserves speech and agent feature settings at the selected path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-agent-config-'));
  const configPath = path.join(root, 'config.env');
  try {
    fs.writeFileSync(configPath, [
      'CTI_RUNTIME=codex', `CTI_DEFAULT_WORKDIR=${root}`, 'CTI_ENABLED_CHANNELS=feishu',
      'CTI_AGENT_COLLABORATION_MODE=shadow', 'CTI_AGENT_WORKER_POOL_SIZE=3',
      'CTI_DECISION_PROVIDER=jev', 'CTI_DECISION_MODE=shadow', 'CTI_DECISION_RESPONSE_MODE=explicit',
      'CTI_DECISION_BASE_URL=https://example.invalid/decisions', 'CTI_DECISION_MODEL=custom-model',
      'CTI_DECISION_API_KEY=test-only-key', 'CTI_LIGHT_CHAT_ROUTER_MODE=shadow',
      'CTI_SPEECH_INPUT_ENABLED=true', 'CTI_SPEECH_OUTPUT_ENABLED=false',
      'CTI_SPEECH_MAX_TEXT_CHARS=1234', 'CTI_SINGING_ENABLED=false',
    ].join('\n'), 'utf8');
    const before = loadConfig({ configPath });
    assert.equal(before.agentCollaborationMode, 'shadow');
    assert.equal(before.speech?.inputEnabled, true);
    saveConfig(before, configPath);
    const after = loadConfig(configPath);
    for (const key of ['agentCollaborationMode', 'agentWorkerPoolSize', 'decisionProvider', 'decisionMode',
      'decisionResponseMode', 'decisionBaseUrl', 'decisionModel', 'decisionApiKey', 'lightChatRouterMode', 'speech'] as const) {
      assert.deepEqual(after[key], before[key], key);
    }
    assert.equal(after.speech?.maxTextChars, 1234);
    assert.throws(() => loadConfig(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
