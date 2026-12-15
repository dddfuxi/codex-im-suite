import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Config } from '../config.js';
import type { DshGrant } from '../deepseek.js';
import { completeDeepSeekHarness, deepSeekHarnessAvailable, deepSeekHarnessProfile, parseDeepSeekHarnessReply } from '../deepseek-harness.js';
import { buildRuntimeProcessEnvironment, runDeepSeekDesktopCli } from '../runtime-process.js';

const cwd = 'fixture';
const sessionId = 'session-' + randomUUID();
const reason = { kind: 'completed' };
function frames(): Record<string, unknown>[] {
  return [
    { type: 'session', sessionId, cwd },
    { type: 'status', phase: 'turn_start', turn: 1 },
    { type: 'status', phase: 'step_start', turn: 1, step: 1 },
    { type: 'thinking', text: 'private' },
    { type: 'text', text: '已收到' },
    { type: 'status', phase: 'step_end', turn: 1, step: 1 },
    { type: 'status', phase: 'turn_end', turn: 1, reason },
    { type: 'final', sessionId, reason, text: '已收到' },
  ];
}
const jsonl = (events: Record<string, unknown>[]) => events.map(row => JSON.stringify(row)).join('\r\n') + '\r\n';

test('DSH accepts only a complete, correlated single text turn; missing usage stays unknown', () => {
  const rows = frames();
  assert.deepEqual(parseDeepSeekHarnessReply(jsonl(rows), cwd), { text: '已收到', usage: undefined });
  rows[5].usage = { inputTokens: 7, outputTokens: 4, totalTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 1 };
  assert.deepEqual(parseDeepSeekHarnessReply(jsonl(rows), cwd).usage, {
    input_tokens: 7, output_tokens: 4, total_tokens: 11, cache_read_input_tokens: 0, cache_creation_input_tokens: 1,
  });
  rows[4] = { type: 'text', text: '长'.repeat(2730), truncated: true };
  rows[7].text = '长'.repeat(3000);
  assert.equal(parseDeepSeekHarnessReply(jsonl(rows), cwd).text, rows[7].text);
  for (const [i, patch] of [
    [0, { cwd: 'elsewhere' }], [1, { turn: 2 }], [2, { step: 2 }], [3, { type: 'tool_call' }],
    [4, { toolUse: {} }], [4, { text: 'mismatch', truncated: true }], [5, { usage: { outputTokens: -1 } }],
    [6, { reason: { kind: 'failed' } }], [7, { sessionId: 'session-' + randomUUID() }],
    [7, { reason: { kind: 'cancelled' } }], [7, { text: 'different' }], [7, { truncated: true }],
  ] as const) {
    const changed = frames();
    Object.assign(changed[i], patch);
    assert.throws(() => parseDeepSeekHarnessReply(jsonl(changed), cwd));
  }
  assert.throws(() => parseDeepSeekHarnessReply(jsonl(frames().slice(0, -1)), cwd));
  assert.throws(() => parseDeepSeekHarnessReply(jsonl(frames()) + '{}', cwd));
  assert.throws(() => parseDeepSeekHarnessReply(jsonl(frames()).replace('"kind":', '"kind":"failed","kind":'), cwd));
});

test('DSH refuses cancellation, offline-only, invalid input and profile injection before using a key', async () => {
  const config = { localLlmRouterMode: 'hybrid' } as Config;
  let reads = 0;
  const grant: DshGrant = {
    model: 'deepseek-flash', authorize() { reads++; throw new Error('should not run'); }, containsKey() { return false; },
  };
  const input = { prompt: 'fixture', timeoutMs: 5000 };
  await assert.rejects(completeDeepSeekHarness(config, grant, { ...input, signal: AbortSignal.abort() }), { code: 'cancelled' });
  await assert.rejects(completeDeepSeekHarness({ ...config, localLlmRouterMode: 'local_only' }, grant, input), /仅本机/);
  await assert.rejects(completeDeepSeekHarness(config, grant, { ...input, prompt: 'x'.repeat(524289) }), /512 KiB/);
  await assert.rejects(completeDeepSeekHarness(config, grant, { ...input, timeoutMs: 0 }), { code: 'timeout' });
  assert.equal(reads, 0);
  assert.throws(() => deepSeekHarnessProfile('deepseek-flash\n- insert: {}'));
  assert.throws(() => buildRuntimeProcessEnvironment({}, { Electron_Run_As_Node: '1' }), { code: 'environment_invalid' });
});

function messagesResponse(model: string, text: string) {
  const frames = [
    { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ];
  return frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join('');
}

test('installed DSH runs two independent profiles concurrently against only a loopback Messages fixture',
  { skip: !deepSeekHarnessAvailable() && 'official Windows DeepSeek Harness not installed' }, async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cti-dsh-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const jobs = ['deepseek-flash', 'deepseek-v4-pro'].map((model, i) => ({
      model, cwd: path.join(root, String(i)), key: 'sk-' + randomUUID(), prompt: '并发测试 ' + randomUUID(), reply: randomUUID(),
    }));
    const requests: { url?: string; key?: string | string[]; data: string; response: http.ServerResponse }[] = [];
    const server = http.createServer(async (request, response) => {
      let data = '';
      for await (const chunk of request) data += chunk;
      requests.push({ url: request.url, key: request.headers['x-api-key'], data, response });
      // No request gets a response before both processes are in flight.
      if (requests.length === jobs.length) {
        for (const item of requests) {
          const job = jobs.find(j => j.key === item.key);
          if (!job) { item.response.writeHead(401).end(); continue; }
          item.response.writeHead(200, { 'content-type': 'text/event-stream' });
          item.response.end(messagesResponse(job.model, job.reply));
        }
      } else if (requests.length > jobs.length) response.writeHead(400).end();
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = 'http://127.0.0.1:' + address.port;
    for (const job of jobs) {
      const profile = path.join(job.cwd, 'profiles', 'cti');
      fs.mkdirSync(profile, { recursive: true });
      const patch = deepSeekHarnessProfile(job.model).replace('https://api.deepseek.com/anthropic', base);
      assert.ok(patch.includes('"baseURL":"' + base + '"') && !patch.includes('api.deepseek.com') && !patch.includes(job.key));
      fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-cti', private: true, dsh: { profile: { bundles: [] } } }));
      fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), patch);
    }
    const results = await Promise.allSettled(jobs.map(job => runDeepSeekDesktopCli({
      cwd: job.cwd, timeoutMs: 20_000, stdinBytes: Buffer.from(job.prompt), apiKey: job.key,
    })));
    const sessions = new Set<string>();
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      const job = jobs[i];
      const { exitCode, stdout, stderr } = result.value;
      assert.ok(jobs.every(j => !(stdout + stderr).includes(j.key)));
      assert.equal(exitCode, 0);
      sessions.add(JSON.parse(stdout.split('\n')[0]).sessionId);
      assert.deepEqual(parseDeepSeekHarnessReply(stdout, job.cwd), {
        text: job.reply, usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 },
      });
      const request = requests.find(r => r.key === job.key);
      assert.equal(request?.url, '/v1/messages');
      const body = JSON.parse(request!.data);
      assert.equal(body.model, job.model);
      assert.equal(body.max_tokens, 8192);
      assert.ok(body.tools === undefined || (Array.isArray(body.tools) && body.tools.length === 0));
      assert.ok(request!.data.includes(job.prompt) && !request!.data.includes(jobs[1 - i].prompt));
    }
    assert.equal(sessions.size, 2);
    assert.equal(requests.length, 2);
  });
