import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import type { StreamChatParams } from 'claude-to-im/host';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-deepseek-'));
const home = path.join(tmp, 'state');
const work = path.join(tmp, 'project');
for (const dir of [home, work]) fs.mkdirSync(dir);
process.env.CTI_HOME = home;
const originalFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => { calls++; throw new Error('unexpected_request'); };
after(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});
const { resolveProvider } = await import('../main.js');
const key = 'sk-' + randomBytes(24).toString('hex');
const app = 'cli_mock';
const bot = 'c'.repeat(32);
const config = {
  pinnedHarness: true, defaultExecutorId: 'deepseek', runtime: 'codex', managedBotId: bot, feishuAppId: app,
  defaultWorkDir: work, allowedWorkspaceRoots: [work], enabledChannels: ['feishu'], defaultMode: 'code',
  localAiKind: 'ollama', localAiBaseUrl: 'https://local.invalid', codexBaseUrl: 'https://other.invalid',
  localAiApiKey: 'unrelated-local-key', codexApiKey: 'unrelated-cloud-key', localAiStream: true,
  localAiImageInput: true, localAiTextFileInput: true, localAiPdfInput: true, codexRoutingMode: 'auto_failover',
  localLlmRouterMode: 'hybrid', codexModelSource: 'external_api', ollamaEnabled: true,
} as Config;
const turn: StreamChatParams = {
  sessionId: 'fixture-session', turnId: 'fixture-turn', interactionMode: 'agent', prompt: '你好',
  model: 'stale-codex-model', sdkSessionId: 'stale-codex-session', sourceChannelType: 'feishu', sourceChatId: 'oc_fixture',
  sourceMessageId: 'om_fixture', sourceUserId: 'ou_owner', workingDirectory: work,
  workspacePlan: { primaryWorkspace: { path: work, accessMode: 'read_only' }, deniedRoots: [], temporaryMounts: [] } as unknown as StreamChatParams['workspacePlan'],
  executionRequirement: { kind: 'none', requiredToolFamilies: [], reason: 'text' },
};
const read = { kind: 'local_read_required', reason: 'fixture', requiredToolFamilies: ['filesystem'] } as const;
function resolve(extra: Partial<Config> = {}) {
  return resolveProvider({ ...config, ...extra }, {} as never, { listChannelBindings: () => [] } as never, undefined as never);
}
async function chat(provider: Awaited<ReturnType<typeof resolve>>, extra: Partial<StreamChatParams> = {}) {
  let text = '';
  for await (const line of provider.streamChat({ ...turn, ...extra })) text += line;
  assert.ok(!text.includes(key) && !text.includes('unrelated-') && !text.includes('SECRET_ERROR_BODY'));
  return text;
}
function protect(value: string, id: string) {
  const script = [
    "$ErrorActionPreference = 'Stop'", '$utf8=[Text.UTF8Encoding]::new($false,$true)', '$OutputEncoding=$utf8',
    '[Console]::InputEncoding=$utf8', '[Console]::OutputEncoding=$utf8', 'Add-Type -AssemblyName System.Security',
    '$r=[Console]::In.ReadToEnd() | ConvertFrom-Json',
    '$sealed=[Security.Cryptography.ProtectedData]::Protect($utf8.GetBytes($r.key),$utf8.GetBytes($r.entropy),[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($sealed))',
  ].join('\n');
  const result = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 10000, encoding: 'utf8', input: Buffer.from(JSON.stringify({ key: value,
      entropy: 'codex-im-suite/deepseek/v1\n' + id + '\n' + app })) });
  assert.equal(result.status, 0);
  return result.stdout;
}
function completion(content: string, end = 'stop') {
  return Response.json({ choices: [{ index: 0, finish_reason: end, message: { role: 'assistant', content,
    reasoning_content: 'SECRET_ERROR_BODY' } }], usage: { prompt_tokens: 12, completion_tokens: 6, prompt_cache_hit_tokens: 3 } });
}
type Payload = { model: string; stream: boolean; messages: Array<{ role: string; content: string }> };
function mock(handler: (body: Payload, signal: AbortSignal) => Response | Promise<Response>, expected = 'deepseek-flash') {
  globalThis.fetch = async (url, options) => {
    calls++;
    const body = JSON.parse(String(options?.body));
    const auth = new Headers(options?.headers).get('Authorization');
    assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.ok(auth === 'Bearer ' + key);
    assert.ok(!String(options?.body).includes(key) && !/unrelated-|stale-codex-|SECRET_ERROR_BODY/.test(String(options?.body)));
    assert.equal(body.model, expected);
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.equal(body.stream, false);
    assert.ok(body.messages.every((m: { content: unknown }) => typeof m.content === 'string'));
    return handler(body, options!.signal!);
  };
}

test('pinned DeepSeek rejects missing credentials and local-only mode before any HTTP or fallback', async () => {
  const before = calls;
  assert.match(await chat(await resolve()), /DeepSeek API Key/);
  assert.match(await chat(await resolve({ localLlmRouterMode: 'local_only', deepseekApiKeyDpapi: 'AA==' })), /仅本地模式/);
  assert.equal(calls, before);
});

test('official transport, Windows DPAPI isolation, real workspace read and no cross-provider replay', { skip: process.platform !== 'win32' }, async () => {
  const cipher = protect(key, bot);
  const valid = { deepseekApiKeyDpapi: cipher };
  const before = calls;
  for (const bad of [{ ...valid, managedBotId: 'd'.repeat(32) }, { ...valid, feishuAppId: 'cli_wrong' },
    { deepseekApiKeyDpapi: protect('invalid-key', bot) }]) assert.match(await chat(await resolve(bad)), /重新保存/);
  const provider = await resolve(valid);
  for (const denied of [{ prompt: '@codex cross' }, { prompt: '@minimax wrong' }, { files: [{ type: 'image/png' }] },
    { files: [{ type: 'application/pdf' }] }, { executionRequirement: read, workspacePlan: undefined }]) {
    assert.match(await chat(provider, denied as unknown as Partial<StreamChatParams>), /未执行/);
  }
  assert.equal(calls, before);
  mock(() => completion('DS_OK'));
  const answer = await chat(provider, { onDeliveryLifecycle() {} });
  assert.match(answer, /DS_OK/);
  assert.match(answer, /deepseek-flash/);
  assert.match(answer, /cache_read_input_tokens/);
  assert.doesNotMatch(answer, /local_api|stale-codex|tool_use/);
  assert.equal(calls, before + 1);
  const first = JSON.parse(fs.readFileSync(path.join(home, 'runtime/model-usage.json'), 'utf8')).records.at(-1);
  assert.deepEqual([first.provider, first.model, first.inputTokens, first.outputTokens, first.cacheReadInputTokens],
    ['deepseek', 'deepseek-flash', 12, 6, 3]);
  const probe = 'fixture_' + randomBytes(10).toString('hex');
  fs.writeFileSync(path.join(work, 'sample.txt'), probe);
  const requests: string[] = [];
  mock(body => {
    const context = JSON.stringify(body.messages);
    requests.push(context);
    return completion(context.includes(probe)
      ? JSON.stringify({ action: 'final_response', text: 'READ_OK' })
      : JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: 'sample.txt' } }));
  });
  const readParams = { prompt: '请找出本项目的测试标记', executionRequirement: { ...read, requiredToolFamilies: ['filesystem'] } };
  const result = await chat(provider, readParams);
  assert.match(result, /JsonTool:read_file/);
  assert.match(result, /tool_result/);
  assert.match(result, /READ_OK/);
  assert.ok(requests.length === 2 && !requests[0].includes(probe) && requests[1].includes(probe));
  const outside = 'deny_' + randomBytes(10).toString('hex');
  fs.writeFileSync(path.join(tmp, 'outside.txt'), outside);
  mock(() => completion(JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: '../outside.txt' } })));
  const denied = await chat(provider, readParams);
  assert.ok(!denied.includes(outside));
  assert.match(denied, /is_error|未完成/);
  const noWrite = calls;
  const edit = await chat(provider, { prompt: '修改项目文件', executionRequirement: {
    kind: 'tool_required', reason: 'project edit', requiredToolFamilies: ['text-edit'] } });
  assert.match(edit, /未完成/);
  assert.equal(calls, noWrite);
  assert.equal(fs.readFileSync(path.join(work, 'sample.txt'), 'utf8'), probe);
  mock(() => new Response('SECRET_ERROR_BODY', { status: 503 }));
  const planning: unknown[] = [];
  const blocked = await chat(provider, { ...readParams, onProviderTerminalFailure: failure => planning.push(failure) });
  assert.equal(calls, noWrite + 1);
  assert.deepEqual(planning, [{ kind: 'compatible_api', reason: 'http', status: 503, phase: 'planning' }]);
  assert.doesNotMatch(blocked, /tool_use|tool_result/);
  mock(() => completion('PRO_OK'), 'deepseek-v4-pro');
  const pro = await resolve({ managedBotId: undefined, deepseekApiKeyDpapi: protect(key, 'default'), deepseekModel: 'deepseek-v4-pro' });
  assert.match(await chat(pro, { interactionMode: 'response_only' }), /PRO_OK/);
  for (const [status, expected] of [[401, /API Key/], [402, /余额/], [429, /频繁/], [503, /稍后/]] as const) {
    const count = calls;
    mock(() => new Response('SECRET_ERROR_BODY', { status }));
    const failures: unknown[] = [];
    const error = await chat(provider, { onProviderTerminalFailure: failure => failures.push(failure) });
    assert.match(error, expected);
    assert.equal(calls, count + 1);
    assert.deepEqual(failures, [{ kind: 'compatible_api', reason: 'http', status, phase: 'answering' }]);
  }
  for (const malformed of [() => completion(key), () => completion('partial', 'length'),
    () => Response.json({ choices: [{ message: { content: 'no finish' } }] }),
    () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'bad', server_tool_calls: [] } }] })]) {
    const count = calls;
    mock(malformed);
    assert.match(await chat(provider), /error/);
    assert.equal(calls, count + 1);
  }
  const abort = new AbortController();
  const count = calls;
  mock((_body, signal) => new Promise<Response>((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('SECRET_ERROR_BODY')), { once: true });
    abort.abort();
  }));
  assert.match(await chat(provider, { abortController: abort }), /取消/);
  assert.equal(calls, count + 1);
  const ledger = fs.readFileSync(path.join(home, 'runtime/model-usage.json'), 'utf8');
  assert.equal(JSON.parse(ledger).records.at(-1).status, 'cancelled');
  assert.ok(!ledger.includes(key) && !ledger.includes(cipher) && !ledger.includes(probe));
});
