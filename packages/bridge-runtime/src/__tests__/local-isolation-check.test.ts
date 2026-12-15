import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { checkLocalIsolation } from '../local-isolation-check.js';
import type { Config } from '../config.js';

const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: os.tmpdir(),
  toolIsolationMode: 'windows_appcontainer', localAiBaseUrl: 'http://127.0.0.1:1', localAiModel: 'not-needed' };

test('the check does not turn a missing native host into a pass', async () => {
  const result = await checkLocalIsolation({ ...config, toolIsolationHostDll: path.join(os.tmpdir(), 'invalid-cti-test-host.dll') }, new AbortController().signal);
  assert.deepEqual(result, { protocol: 'cti-local-isolation-check/v1', status: 'unavailable' });
});

test('the local isolation check runs a real native command without a model endpoint', { skip: process.platform !== 'win32', timeout: 70_000 }, async () => {
  const result = await checkLocalIsolation(config, AbortSignal.timeout(50_000));
  assert.deepEqual(result, { protocol: 'cti-local-isolation-check/v1', status: 'passed' });
});
