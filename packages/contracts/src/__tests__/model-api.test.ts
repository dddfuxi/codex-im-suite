import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  MODEL_API_PROBE_PROTOCOL, MODEL_API_REPLY_STYLE_DRAFT_LIMIT, MODEL_API_REPLY_STYLE_INPUT_LIMIT, MODEL_API_REPLY_STYLE_PROTOCOL,
  type ModelApiProbeRequest, type ModelApiProbeResult,
} from '../model-api.js';

test('model API shared input and result match the published schema and keep credentials out of results', () => {
  const definitions = JSON.parse(fs.readFileSync(new URL('../../schemas/model-api.schema.json', import.meta.url), 'utf8')).$defs;
  const input: ModelApiProbeRequest = { kind: 'custom', baseUrl: 'https://fixture.invalid/v1', model: 'fixture', apiKeyAction: 'keep', apiKey: '', timeoutMs: 5000 };
  const result: ModelApiProbeResult = { protocol: MODEL_API_PROBE_PROTOCOL, action: 'tools', ok: true, state: 'passed', recommendedMode: 'agent_verified',
    message: 'ok', kind: 'custom', baseUrl: input.baseUrl, model: input.model, toolCallCount: 1, toolNames: ['cti_probe_echo'], persisted: false };
  for (const [name, value] of [['ModelApiProbeRequest', input], ['ModelApiProbeResult', result]] as const) {
    assert.deepEqual(Object.keys(value).sort(), Object.keys(definitions[name].properties).sort());
    assert.equal(definitions[name].additionalProperties, false);
  }
  assert.equal(definitions.ModelApiProbeResult.properties.apiKey, undefined);
  assert.equal(definitions.ModelApiProbeResult.properties.protocol.const, MODEL_API_PROBE_PROTOCOL);
});

test('reply style protocol accepts text only and keeps a failed result free of model output', () => {
  const { ModelApiReplyStyleRequest: input, ModelApiReplyStyleResult: output } =
    JSON.parse(fs.readFileSync(new URL('../../schemas/model-api.schema.json', import.meta.url), 'utf8')).$defs;
  assert.deepEqual(Object.keys(input.properties), ['text']);
  assert.equal(input.additionalProperties, false);
  assert.equal(input.properties.text.maxLength, MODEL_API_REPLY_STYLE_INPUT_LIMIT);
  assert.equal(output.properties.protocol.const, MODEL_API_REPLY_STYLE_PROTOCOL);
  assert.equal(output.properties.draft.maxLength, MODEL_API_REPLY_STYLE_DRAFT_LIMIT);
  const draft = new RegExp(output.then.properties.draft.pattern, 'u');
  assert.equal(draft.test('回复时先说结果。'), true);
  assert.equal(draft.test('回复时先说结果。\n下一行'), false);
  assert.equal(output.else.properties.draft.const, '');
});
