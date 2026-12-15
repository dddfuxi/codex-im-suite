import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { StreamChatParams } from 'claude-to-im/host';
import type { Config } from '../config.js';
import type { DshGrant } from '../deepseek.js';
import type { completeDeepSeekHarness } from '../deepseek-harness.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-dsh-tools-'));
const workspace = path.join(root, 'workspace');
const originalHome = process.env.CTI_HOME;
const originalFetch = globalThis.fetch;
let requests = 0;
process.env.CTI_HOME = path.join(root, 'state');
fs.mkdirSync(process.env.CTI_HOME);
fs.mkdirSync(workspace);
globalThis.fetch = async () => { requests++; throw new Error('unexpected_transport'); };
after(() => {
  if (originalHome === undefined) delete process.env.CTI_HOME; else process.env.CTI_HOME = originalHome;
  globalThis.fetch = originalFetch;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  assert.equal(requests, 0, 'DSH must never fall through to another model transport');
});
const { CodexLocalCliProvider } = await import('../codex-local-cli-provider.js');
const { deepSeekToolSettings } = await import('../deepseek.js');
const { RuntimeProcessError } = await import('../runtime-process.js');

const grant: DshGrant = {
  model: 'deepseek-v4-pro', authorize() { throw new Error('model secrets belong to the headless process only'); },
  containsKey() { return false; },
};
const config = deepSeekToolSettings({
  pinnedHarness: true, defaultExecutorId: 'deepseek-harness', runtime: 'codex',
  allowedWorkspaceRoots: [workspace], defaultWorkDir: workspace, enabledChannels: ['feishu'],
  defaultMode: 'code', localLlmRouterMode: 'hybrid', dshApiKeyDpapi: 'private-dsh',
  localAiApiKey: 'private-local', codexApiKey: 'private-codex', deepseekApiKeyDpapi: 'private-legacy',
} as Config, grant);
const turn: StreamChatParams = {
  sessionId: 'dsh-session', turnId: 'dsh-turn', prompt: '请找出本项目的测试标记', interactionMode: 'agent',
  sourceChannelType: 'feishu', sourceUserId: 'ou_owner', sourceMessageId: 'om_test', sourceChatId: 'oc_test',
  workingDirectory: workspace, sdkSessionId: 'stale-sdk-id',
  workspacePlan: {
    version: 'cti-turn-workspace/v1', resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
    primaryWorkspace: { path: workspace, accessMode: 'read_only', reason: 'fixture', evidenceIds: [], expiresAfterTurn: true },
    temporaryMounts: [], deniedRoots: [],
  },
  executionRequirement: { kind: 'local_read_required', requiredToolFamilies: ['filesystem'], reason: 'fixture' },
};
const read = (file = 'sample.txt') => JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: file } });
const finish = (text: string) => JSON.stringify({ action: 'final_response', text });
const probe = 'fixture-' + randomUUID();
const outside = 'protected-' + randomUUID();
fs.writeFileSync(path.join(workspace, 'sample.txt'), probe);
fs.writeFileSync(path.join(root, 'outside.txt'), outside);

async function chat(reply: (prompt: string) => string, extra: Partial<StreamChatParams> = {}) {
  const prompts: string[] = [];
  const failures: unknown[] = [];
  const complete: typeof completeDeepSeekHarness = async (settings, received, input) => {
    assert.equal(received, grant);
    assert.doesNotMatch(JSON.stringify(settings), /private-/);
    assert.ok(input.timeoutMs > 0 && input.signal && !input.signal.aborted);
    prompts.push(input.prompt);
    return { text: reply(input.prompt), usage: { input_tokens: 7, output_tokens: 4 } };
  };
  const instance = new CodexLocalCliProvider(config, undefined, grant, complete);
  let output = '';
  for await (const chunk of instance.streamChat({ ...turn, ...extra, onProviderTerminalFailure: f => failures.push(f) })) output += chunk;
  assert.doesNotMatch(output + prompts.join('\n'), /private-|stale-sdk-id|unexpected_transport|MODEL_ERROR_BODY/);
  assert.ok(!output.includes(outside) && !prompts.some(p => p.includes(outside)));
  const events = output.trimEnd().split('\n').map(line => JSON.parse(line.slice(6)) as { type: string; data: string });
  const frames = (type: string) => events.filter(e => e.type === type).map(e => JSON.parse(e.data));
  return { prompts, failures, output, frames };
}

test('DSH plans a real scoped read and receives only the paired tool result before publishing the answer', async () => {
  const result = await chat(prompt => prompt.includes(probe) ? finish('DSH_READ_OK') : read());
  assert.equal(result.prompts.length, 2);
  assert.ok(!result.prompts[0].includes(probe) && result.prompts[1].includes(probe));
  assert.deepEqual(result.failures, []);
  const [source] = result.frames('status');
  assert.deepEqual([source.provider, source.executorKind, source.modelSource, source.model],
    ['deepseek-harness', 'cli', 'dsh_headless', grant.model]);
  const tools = result.frames('tool_use');
  const receipts = result.frames('tool_result');
  assert.equal(tools.length, 1);
  assert.equal(receipts.length, 1);
  assert.equal(tools[0].name, 'JsonTool:read_file');
  assert.equal(receipts[0].tool_use_id, tools[0].id);
  assert.equal(receipts[0].is_error, false);
  assert.ok(receipts[0].content.includes(probe));
  assert.match(result.output, /DSH_READ_OK/);
  assert.deepEqual(result.frames('result'), [{ usage: { input_tokens: 14, output_tokens: 8 } }]);
});

test('DSH keeps each bot’s own rules through planning and completion without carrying unrelated memory', async () => {
  const chats = ['甲', '乙'].map(async bot => {
    const botBehavior = { displayName: bot + '助手', identity: bot + '的身份', safety: bot + '的准则', tools: bot + '的工具规则' };
    const result = await chat(prompt => prompt.includes(probe) ? finish(bot + '完成') : read(), {
      sessionId: 'bot-' + bot, turnId: 'turn-' + bot, botBehavior,
      systemPrompt: '非本轮行为的私有资料\n\n' + Object.values(botBehavior).join('\n\n'),
      conversationHistory: [{ role: 'user', content: '旧会话的私有消息' }],
    });
    assert.equal(result.prompts.length, 2);
    for (const prompt of result.prompts) {
      for (const text of Object.values(botBehavior)) assert.equal(prompt.split(text).length, 2);
      assert.doesNotMatch(prompt, /私有资料|私有消息/);
      assert.ok(!prompt.includes(bot === '甲' ? '乙助手' : '甲助手'));
    }
    assert.ok(result.output.includes(bot + '完成'));
  });
  await Promise.all(chats);
});

test('DSH cannot read out of bounds, use a text-only turn for dispatch or edit a read-only workspace', async () => {
  const blocked = await chat(() => read('../outside.txt'));
  assert.equal(blocked.prompts.length, 1);
  assert.equal(blocked.frames('tool_result')[0].is_error, true);
  assert.equal(blocked.frames('result')[0].is_error, true);
  assert.ok(!blocked.frames('status').some(s => s.executedTool || s.evidenceSatisfied));
  const explain = await chat(() => read(), { interactionMode: 'response_only', executionRequirement: undefined });
  assert.equal(explain.prompts.length, 1);
  assert.deepEqual(explain.frames('tool_use'), []);
  assert.ok(!explain.output.includes(probe));
  const forbidden = await chat(() => read(), { prompt: '修改项目文件',
    executionRequirement: { kind: 'tool_required', requiredToolFamilies: ['text-edit'], reason: 'fixture' } });
  assert.deepEqual(forbidden.prompts, []);
  assert.equal(forbidden.frames('result')[0].is_error, true);
  assert.equal(fs.readFileSync(path.join(workspace, 'sample.txt'), 'utf8'), probe);
});

test('DSH failure stops the selected turn without disclosing details, replaying the read or fabricating a final answer', async () => {
  const cases = [
    { reason: 'timeout', phase: 'planning', afterRead: false },
    { reason: 'cleanup_failed', phase: 'planning', afterRead: true },
    { reason: 'process_failed', phase: 'answering', afterRead: false },
  ] as const;
  for (const { phase, afterRead, reason } of cases) {
    const result = await chat(prompt => {
      if (afterRead && !prompt.includes(probe)) return read();
      throw reason === 'process_failed' ? new Error('MODEL_ERROR_BODY') : new RuntimeProcessError(reason);
    }, phase === 'answering' ? { executionRequirement: undefined } : {});
    assert.equal(result.prompts.length, afterRead ? 2 : 1);
    assert.equal(result.frames('tool_use').length, afterRead ? 1 : 0);
    assert.equal(result.frames('tool_result').length, afterRead ? 1 : 0);
    assert.deepEqual(result.failures, [{ kind: 'dsh_headless', phase, reason }]);
    assert.ok(result.frames('status').some(s => s.replayBlocked));
    assert.deepEqual(result.frames('result'), []);
    assert.match(result.output, /"type":"error"/);
  }
});
