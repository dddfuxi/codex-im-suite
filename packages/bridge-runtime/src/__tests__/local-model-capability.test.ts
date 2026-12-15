import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { CTI_HOME, type Config } from '../config.js';
import {
  probeLocalModelCapabilities,
  readLocalModelCapabilityProfile,
  shouldTrustLocalApiForExecution,
} from '../local-model-capability.js';

const originalFetch = globalThis.fetch;
const capabilityPath = path.join(CTI_HOME, 'runtime', 'local-model-capabilities.json');
const statusPath = path.join(CTI_HOME, 'runtime', 'local-llm-status.json');

const baseConfig: Config = {
  runtime: 'codex',
  enabledChannels: [],
  defaultWorkDir: process.cwd(),
  defaultMode: 'code',
  localAiKind: 'ollama',
  localAiBaseUrl: 'http://127.0.0.1:11434',
  localAiModel: 'qwen3:14b',
  localAiTimeoutMs: 10000,
};

describe('local model capability probing', () => {
  beforeEach(() => {
    fs.rmSync(capabilityPath, { force: true });
    fs.rmSync(statusPath, { force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(capabilityPath, { force: true });
    fs.rmSync(statusPath, { force: true });
  });

  it('trusts a local API for execution only after structured tool calls pass', async () => {
    let requestedUrl = '';
    globalThis.fetch = (async (url, init) => {
      requestedUrl = String(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: unknown[] };
      assert.equal(Array.isArray(body.tools), true);
      return new Response(JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                {
                  type: 'function',
                  function: { name: 'cti_probe_echo', arguments: '{"marker":"cti-tool-probe"}' },
                },
              ],
            },
          },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const address = 'http://127.0.0.1:11434/private-service/v1/chat/completions?token=fixture-query-credential';
    const settings = { ...baseConfig, localAiBaseUrl: address, localAiApiKey: 'fixture-probe-key' };
    const profile = await probeLocalModelCapabilities(settings);

    assert.equal(requestedUrl, address);
    assert.equal(profile.toolCallingState, 'passed');
    assert.equal(profile.recommendedMode, 'agent_verified');
    assert.equal(shouldTrustLocalApiForExecution(settings), true);
    assert.equal(profile.baseUrl, 'http://127.0.0.1:11434');
    for (const endpoint of [capabilityPath, statusPath]) {
      assert.doesNotMatch(fs.readFileSync(endpoint, 'utf8'), /private-service|fixture-query-credential|fixture-probe-key/u);
    }
    for (const changed of [{ localAiBaseUrl: address.replace('token=fixture-query-credential', 'token=replaced') },
      { localAiApiKey: 'replaced' }, { localAiKind: 'custom' as const }, { localAiModel: 'different-model' }]) {
      const next = { ...settings, ...changed };
      assert.equal(readLocalModelCapabilityProfile(next).toolCallingState, 'untested');
      assert.equal(shouldTrustLocalApiForExecution(next), false);
    }
    const saved = JSON.parse(fs.readFileSync(capabilityPath, 'utf8'));
    fs.writeFileSync(capabilityPath, JSON.stringify({ ...saved, evidence: { ...saved.evidence, toolNames: [] } }), 'utf8');
    assert.equal(readLocalModelCapabilityProfile(settings).toolCallingState, 'untested');
  });

  it('keeps text-only local APIs away from execution tasks', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [
        {
          finish_reason: 'stop',
          message: { content: 'I would call a tool here.' },
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

    const profile = await probeLocalModelCapabilities(baseConfig);

    assert.equal(profile.toolCallingState, 'text_only');
    assert.equal(profile.recommendedMode, 'text_only');
    assert.equal(shouldTrustLocalApiForExecution(baseConfig), false);
  });

  it('does not trust local execution without a passed capability probe', () => {
    assert.equal(shouldTrustLocalApiForExecution(baseConfig), false);
  });

  it('requires a fresh probe for legacy capability records without rewriting them on read', () => {
    const legacy = JSON.stringify({ schema: 'codex-im-suite/local-model-capabilities/v1', toolCallingState: 'passed',
      model: baseConfig.localAiModel, baseUrl: 'http://127.0.0.1:11434/v1?token=old-query-fixture' });
    fs.mkdirSync(path.dirname(capabilityPath), { recursive: true });
    fs.writeFileSync(capabilityPath, legacy, 'utf8');

    const profile = readLocalModelCapabilityProfile(baseConfig);
    assert.equal(profile.toolCallingState, 'untested');
    assert.doesNotMatch(JSON.stringify(profile), /old-query-fixture/u);
    assert.equal(fs.readFileSync(capabilityPath, 'utf8'), legacy);
  });
});
