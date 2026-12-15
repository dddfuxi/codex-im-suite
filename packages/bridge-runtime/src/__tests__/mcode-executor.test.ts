import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { parseMcodeReply, resolveMcodeEntry, runMcodeText } from '../mcode-executor.js';
import type { Config } from '../config.js';
import type { BridgeStore, StreamChatParams } from 'claude-to-im/host';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcode-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 2 }));
function install(folder: string, version = '0.8.8') {
  const pkg = path.join(folder, 'node_modules', '@minimax-ai', 'code');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@minimax-ai/code', version, bin: { mcode: './cli.js' } }));
  const entry = path.join(pkg, 'cli.js');
  fs.writeFileSync(entry, 'process.exit(42);');
  return entry;
}
test('MCode resolves npm and official releases without executing a cmd stub or falling back from a bad marker', () => {
  const dir = path.join(root, 'layout');
  const npm = install(dir);
  const release = install(path.join(dir, 'releases', 'v0.8.8'));
  const stub = path.join(dir, 'mcode.cmd');
  const marker = path.join(dir, 'current');
  fs.writeFileSync(stub, 'not executable');
  assert.equal(resolveMcodeEntry(stub), npm);
  assert.equal(resolveMcodeEntry(npm), npm);
  fs.writeFileSync(marker, 'v0.8.8\n');
  assert.equal(resolveMcodeEntry(stub), release);
  for (const invalid of ['..', 'v0.8.8.', 'sub/path', '../node_modules', 'a'.repeat(500)]) {
    fs.writeFileSync(marker, invalid);
    assert.throws(() => resolveMcodeEntry(stub));
  }
  assert.throws(() => resolveMcodeEntry(install(path.join(root, 'unverified'), '0.9.0')));
  const linked = path.join(root, 'alias');
  fs.symlinkSync(dir, linked, 'junction');
  assert.throws(() => resolveMcodeEntry(path.join(linked, path.relative(dir, npm))));
  fs.unlinkSync(linked);
});

const common = { schemaVersion: 1, runId: 'run', sessionId: 'session', turnId: 'turn' };
const exec = { ...common, type: 'exec.result', status: 'succeeded', output: '安全结果' };
function frames() {
  return [
    { type: 'exec.started' }, { type: 'session.started' }, { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'a', type: 'reasoning', content: 'private' } },
    { type: 'turn.completed', durationMs: 100 }, { type: 'exec.completed', result: exec },
  ].map((row, i): Record<string, unknown> => ({ ...common, timestampMs: 1, sequence: i + 1, ...row }));
}
const jsonl = (events: Record<string, unknown>[]) => events.map(row => JSON.stringify(row)).join('\n');

test('MCode requires a coherent complete JSONL run, refuses actions, and preserves unknown usage', () => {
  assert.deepEqual(parseMcodeReply(jsonl(frames())), { text: exec.output, usage: undefined });
  const metered = frames();
  metered[5].result = { ...exec, usage: { inputTokens: 9, cacheReadTokens: 0 } };
  assert.deepEqual(parseMcodeReply(jsonl(metered)).usage, { input_tokens: 9, cache_read_input_tokens: 0 });
  for (const [i, patch] of [
    [1, { type: 'session.resumed' }], [2, { turnId: 'other' }], [3, { sequence: 8 }],
    [3, { item: { type: 'tool_call', id: 't' } }], [3, { item: { type: 'agent_message', id: 't', toolCall: {} } }],
    [4, { type: 'turn.failed' }], [5, { result: { ...exec, runId: 'other' } }],
    [5, { result: { ...exec, status: 'timeout' } }], [5, { result: { ...exec, output: 'cti-final' } }],
  ] as const) {
    const rows = frames();
    Object.assign(rows[i], patch);
    assert.throws(() => parseMcodeReply(jsonl(rows)));
  }
  assert.throws(() => parseMcodeReply(jsonl(frames().slice(0, -1))));
  assert.throws(() => parseMcodeReply(jsonl(frames()).replace('"status":', '"status":"failed","status":')));
  assert.throws(() => parseMcodeReply(jsonl(frames()) + '\n{}'));
});

test('MCode hands only this user text to a fresh, unmounted CLI and refuses requests that need tools', async t => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (!(major === 22 && minor >= 19 || major >= 24 && major < 27)) return t.skip('unsupported upstream Node version');
  const dir = path.join(root, 'dispatch');
  const cli = install(dir);
  fs.writeFileSync(cli, [
    'const fs = require("node:fs");',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const args = ["exec","--mode","lightweight","--input","-","--output-format","stream-json","--cwd",process.cwd(),"--max-steps","1"];',
    'if(prompt!=="你好" || fs.readdirSync(process.cwd()).length || JSON.stringify(process.argv.slice(2))!==JSON.stringify(args))process.exit(44);',
    'if(Object.keys(process.env).some(k=>/^(CTI_|CODEX_|LARKSUITE_|OPENAI_)/i.test(k)))process.exit(45);',
    'console.log(' + JSON.stringify(jsonl(frames())) + ');',
  ].join('\n'));
  const config = { pinnedHarness: true, defaultExecutorId: 'mavis-agent', mavisEnabled: true, mavisCliPath: cli } as Config;
  const store: Pick<BridgeStore, 'getChannelBinding'> = { getChannelBinding: () => ({
    active: true, channelType: 'feishu', chatId: 'oc_1', chatType: 'p2p', codepilotSessionId: 's1',
    id: 'binding1', sdkSessionId: '', workingDirectory: dir, model: '', mode: 'code', createdAt: '', updatedAt: '',
  }) };
  const params: StreamChatParams = {
    sessionId: 's1', sourceChannelType: 'feishu', sourceChatId: 'oc_1', sourceMessageId: 'om_1', sourceUserId: 'ou_1',
    prompt: '你好', systemPrompt: 'private', priorityTurnContext: 'sensitive', sdkSessionId: 'private', workingDirectory: dir,
    executionRequirement: { kind: 'none', requiredToolFamilies: [], reason: 'text' },
    workspacePlan: { primaryWorkspace: { accessMode: 'read_only', path: dir }, temporaryMounts: [] } as unknown as StreamChatParams['workspacePlan'],
  };
  let submissions = 0;
  async function run(extra: Partial<StreamChatParams>) {
    let events = '';
    await runMcodeText(config, store, { ...params, ...extra }, () => { submissions++; }, { enqueue(e) { events += e; } });
    return events;
  }
  for (const denied of [
    { sessionId: 'other' }, { sourceMessageId: undefined }, { cloudDocumentEvidence: true }, { groupTextOnly: true },
    { interactionMode: 'classifier' as const }, { interactionMode: 'response_only' as const }, { noEvidenceRetryAttempted: true },
    { executionRequirement: { kind: 'tool_required' as const, reason: 'read', requiredToolFamilies: [] } },
  ] satisfies Partial<StreamChatParams>[]) assert.match(await run(denied), /未执行/);
  assert.equal(submissions, 0);
  const reply = await run({});
  assert.match(reply, /安全结果/);
  assert.doesNotMatch(reply, /private|sensitive|session_id|tool_use/);
  assert.equal(submissions, 1);
});
