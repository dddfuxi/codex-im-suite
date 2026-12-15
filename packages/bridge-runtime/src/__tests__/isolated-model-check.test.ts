import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { saveConfig, type Config } from '../config.js';
import { checkIsolatedModel } from '../isolated-model-check.js';

const PLAN = '{"action":"tool_request","tool":"read_file","args":{"path":"marker.txt"}}';
const bundle = process.env.CTI_TEST_ISOLATED_MODEL_BUNDLE;

for (const [mode, wanted, count] of [
  ['json', 'passed', 2], ['sse', 'passed', 2], ['unsafe-plan', 'plan_rejected', 1],
  ['unfinished-plan', 'request_failed', 1], ['wrong-answer', 'answer_rejected', 2],
  ['unfinished-answer', 'answer_failed', 2], ['auto-failover', 'not_configured', 0],
  ['host-missing', 'isolation_unavailable', 0], ['bundled-saved-config', 'passed', 2],
  ['bundled-missing-address', 'not_configured', 0], ['bundled-missing-model', 'not_configured', 0],
  ['responses-json', 'passed', 2], ['bundled-responses-sse', 'passed', 2],
  ['duplicate-plan', 'plan_rejected', 1], ['broken-runtime-manifest', 'isolation_failed', 1],
  ['bundled-broken-runtime-manifest', 'isolation_failed', 1],
] as const) test(`model and native isolation diagnostic: ${mode}`, {
  skip: process.platform !== 'win32' || (mode.startsWith('bundled-') && !bundle), timeout: 25_000,
}, async t => {
  const responses = mode.includes('responses');
  type Messages = Array<{ role: string; content: string }>;
  const calls: Array<{ url?: string; auth?: string; body: { stream: boolean; model: string; messages?: Messages; input?: Messages; store?: boolean } }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof calls[number]['body'];
    calls.push({ url: request.url, auth: request.headers.authorization, body });
    const first = calls.length === 1;
    const content = first ? mode === 'unsafe-plan' ? PLAN.replace('marker.txt', '../other.txt')
      : mode === 'duplicate-plan' ? PLAN.replace('"path":', '"path":"../other.txt","path":') : PLAN
      : mode === 'wrong-answer' ? 'wrong-answer' : (body.input || body.messages)?.[0].content.match(/cti-[a-f0-9]{24}$/u)?.[0];
    if (responses) {
      const snapshot = { object: 'response', id: 'fixture', status: 'completed', output: [
        { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content }] },
      ] };
      const frames = [{ type: 'response.created', response: { ...snapshot, status: 'in_progress', output: [] } },
        { type: 'response.completed', response: snapshot }];
      response.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
      response.end(body.stream ? frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('') : JSON.stringify(snapshot));
      return;
    }
    if (body.stream) {
      const finished = first ? mode !== 'unfinished-plan' : mode !== 'unfinished-answer';
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finished ? 'stop' : null }] })}\n\ndata: [DONE]\n\n`);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address() as { port: number };
  const config: Config = {
    runtime: 'codex', enabledChannels: [], defaultWorkDir: 'do-not-expose-project', defaultMode: 'code',
    localAiKind: 'custom', localAiModel: 'fixture-model', localAiBaseUrl: `http://127.0.0.1:${address.port}/gateway/v1${responses ? '/responses' : ''}?tenant=fixture`,
    localAiApiKey: 'fixture-api-key', codexModelSource: 'local_api',
    codexRoutingMode: mode === 'auto-failover' ? 'auto_failover' : 'manual',
    toolIsolationMode: 'windows_appcontainer', localAiStream: mode.endsWith('sse') || mode.startsWith('unfinished-'),
    ...(mode === 'host-missing' ? { toolIsolationHostDll: path.join(os.tmpdir(), 'cti-no-such-diagnostic-host.dll') } : {}),
    ...(mode.endsWith('broken-runtime-manifest')
      ? { toolRuntimeManifestPath: path.join(os.tmpdir(), `cti-runtime-missing-${randomUUID()}.json`) } : {}),
  };
  let result: unknown;
  if (mode.startsWith('bundled-')) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-isolated-model-test-'));
    const configPath = path.join(home, 'config.env');
    const saved = { ...config };
    if (mode === 'bundled-missing-address') { saved.ollamaBaseUrl = saved.localAiBaseUrl; delete saved.localAiBaseUrl; }
    if (mode === 'bundled-missing-model') { saved.ollamaModel = saved.localAiModel; delete saved.localAiModel; }
    t.after(() => { fs.unlinkSync(configPath); fs.rmdirSync(home); });
    saveConfig(saved, configPath);
    const originalConfig = fs.readFileSync(configPath);
    const response = await promisify(execFileCallback)(process.execPath, [bundle!, 'check-model', '--json'], {
      env: { ...process.env, CTI_HOME: home }, timeout: 20_000, maxBuffer: 8192,
    });
    assert.equal(response.stderr, '');
    result = JSON.parse(response.stdout);
    assert.deepEqual(fs.readdirSync(home), ['config.env']);
    assert.deepEqual(fs.readFileSync(configPath), originalConfig);
  } else {
    result = await checkIsolatedModel(config, AbortSignal.timeout(20_000));
  }
  assert.deepEqual(result, { protocol: 'cti-isolated-model-check/v1', status: wanted });
  assert.equal(calls.length, count);
  for (const call of calls) {
    assert.equal(call.url, `/gateway/v1/${responses ? 'responses' : 'chat/completions'}?tenant=fixture`);
    assert.equal(call.auth, 'Bearer fixture-api-key');
    assert.equal(call.body.model, 'fixture-model');
    assert.deepEqual((call.body.input || call.body.messages)?.map(message => message.role), ['user']);
    if (responses) assert.equal(call.body.store, false);
    assert.doesNotMatch(JSON.stringify(call.body), /do-not-expose-project|fixture-api-key|cti-local-isolation-check-/u);
  }
  const prompt = (index: number) => (calls[index].body.input || calls[index].body.messages)![0].content;
  if (count > 0) assert.doesNotMatch(prompt(0), /cti-[a-f0-9]{24}/u);
  if (count === 2) assert.match(prompt(1), /cti-[a-f0-9]{24}$/u);
});
