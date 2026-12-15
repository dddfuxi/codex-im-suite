import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { McpBridge, type McpOperationOptions } from '../mcp-bridge.js';
import { buildMcpStdioEnvironment, exchangeMcpStdio } from '../mcp-stdio-transport.js';

function fixture(t: TestContext, action: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcp-bounded-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const launcher = path.join(root, "fixture ' server.ps1");
  const marker = path.join(root, 'calls.json');
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  fs.writeFileSync(launcher, [
    "$ErrorActionPreference='Stop'",
    '$OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
    '[Console]::InputEncoding=$OutputEncoding;[Console]::OutputEncoding=$OutputEncoding',
    'while ($null -ne ($line=[Console]::In.ReadLine())) {',
    ' $m=$line | ConvertFrom-Json',
    " if ($m.method -eq 'notifications/initialized') { continue }",
    " if ($m.method -eq 'initialize') {",
    "  [Console]::Out.WriteLine((@{jsonrpc='2.0';id=$m.id;result=@{capabilities=@{}}} | ConvertTo-Json -Depth 20 -Compress));[Console]::Out.Flush();continue",
    ' }',
    ` [IO.File]::AppendAllText(${quote(marker)}, ([string]$PID + [Environment]::NewLine))`,
    action,
    '}',
  ].join('\r\n'), 'utf8');
  const bridge = new McpBridge({ runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root, allowedWorkspaceRoots: [root] });
  const manifest = { id: 'bounded-fixture', type: 'stdio' as const, cwd: root, launcher, manifestPath: path.join(root, 'fixture.json') };
  return { root, marker, manifest, bridge,
    call: (options: McpOperationOptions = {}) => bridge.callTool(manifest, 'fixture', {}, { timeoutMs: 4000, ...options }),
    calls: () => fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/u) : [],
  };
}

const reply = (expression: string) => `[Console]::Out.WriteLine((@{jsonrpc='2.0';id=$m.id;result=@{content=@(@{type='text';text=(${expression})})}} | ConvertTo-Json -Depth 20 -Compress));[Console]::Out.Flush()`;
const bounded: McpOperationOptions = { maxOutputBytes: 2048 };
const windows = { skip: process.platform !== 'win32' };

test('stdio MCP omits unrelated host credentials and retains only explicitly declared service variables', windows, async t => {
  const secret = 'CTI_STDIO_FIXTURE_PRIVATE';
  const previous = process.env[secret]; process.env[secret] = 'must-not-inherit';
  t.after(() => { if (previous === undefined) delete process.env[secret]; else process.env[secret] = previous; });
  const f = fixture(t, reply("(@{private=$env:CTI_STDIO_FIXTURE_PRIVATE;declared=$env:FIXTURE_API_TOKEN;encoding=[Console]::OutputEncoding.WebName} | ConvertTo-Json -Compress)"));
  const result = await f.bridge.callTool({ ...f.manifest, env: { FIXTURE_API_TOKEN: 'explicit-service-token' } }, 'fixture', {}, { timeoutMs: 4000 });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.content), { private: null, declared: 'explicit-service-token', encoding: 'utf-8' });
  assert.equal(f.calls().length, 1);
});

for (const stream of ['Out', 'Error']) {
  test(`stdio MCP terminates ${stream} output flooding by actual bytes without replay`, windows, async t => {
    const f = fixture(t, `[Console]::${stream}.Write(('x'*8192));[Console]::${stream}.Flush();Start-Sleep -Seconds 20`);
    await assert.rejects(f.call(bounded), { code: 'output_limit' });
    const pids = f.calls(); assert.equal(pids.length, 1);
    assert.throws(() => process.kill(Number(pids[0]), 0), /ESRCH/u);
  });

  test(`stdio MCP rejects malformed UTF-8 on ${stream} before accepting a success result`, windows, async t => {
    const output = stream === 'Out' ? 'Output' : 'Error';
    const f = fixture(t, `$s=[Console]::OpenStandard${output}();$b=[byte[]]@(195,40,10);$s.Write($b,0,$b.Length);$s.Flush();${reply("'must-not-succeed'")}`);
    await assert.rejects(f.call(), { code: 'invalid_utf8' });
    assert.equal(f.calls().length, 1);
  });
}

test('stdio MCP uses a combined stdout/stderr budget', windows, async t => {
  const f = fixture(t, `[Console]::Out.Write(('x'*1200));[Console]::Out.Flush();[Console]::Error.Write(('y'*1200));[Console]::Error.Flush();Start-Sleep -Seconds 20`);
  await assert.rejects(f.call(bounded), { code: 'output_limit' });
  assert.equal(f.calls().length, 1);
});

test('stdio MCP applies its production default budget without a caller override', windows, async t => {
  const f = fixture(t, `[Console]::Out.Write(('x'*(4*1024*1024+1)));[Console]::Out.Flush();Start-Sleep -Seconds 20`);
  await assert.rejects(f.call(), { code: 'output_limit' });
  assert.equal(f.calls().length, 1);
});

test('stdio MCP charges multibyte text by wire bytes rather than characters', windows, async t => {
  const f = fixture(t, `[Console]::Out.Write((([string][char]0x4E2D)*700));[Console]::Out.Flush();Start-Sleep -Seconds 20`);
  await assert.rejects(f.call(bounded), { code: 'output_limit' });
  assert.equal(f.calls().length, 1);
});

test('stdio MCP decodes real split UTF-8 frames and binds the response to its current request', windows, async t => {
  const f = fixture(t, `$s=[Console]::OpenStandardOutput();$r=@{jsonrpc='2.0';id=$m.id;result=@{content=@(@{type='text';text=([string][char]0x4E2D+[char]0x6587)})}} | ConvertTo-Json -Depth 20 -Compress;$b=[Text.Encoding]::UTF8.GetBytes($r+[Environment]::NewLine);foreach($v in $b){$s.WriteByte($v);$s.Flush();Start-Sleep -Milliseconds 1}`);
  const result = await f.call();
  assert.deepEqual(result, { ok: true, content: '中文' });
  assert.equal(f.calls().length, 1);
});

test('stdio MCP fails closed on malformed response envelopes without exposing server diagnostics', windows, async t => {
  const f = fixture(t, `[Console]::Out.WriteLine((@{jsonrpc='2.0';id=$m.id;result=@{content=@(@{type='text';text='fake-success'})};error=@{message='private-token-and-path'}} | ConvertTo-Json -Depth 20 -Compress));[Console]::Out.Flush()`);
  await assert.rejects(f.call(), { code: 'protocol_error' });
  assert.equal(f.calls().length, 1);
});

test('stdio environment rejects ambiguous names, loader injection, NULs and excessive data before spawn', () => {
  assert.deepEqual(buildMcpStdioEnvironment({ Path: 'declared-path', FIXTURE_TOKEN: 'declared' }, { PATH: 'old', UNRELATED_KEY: 'private' }),
    { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', Path: 'declared-path', FIXTURE_TOKEN: 'declared' });
  const invalid: Record<string, string>[] = [{ Path: 'one', PATH: 'two' }, { NODE_OPTIONS: '--require secret' }, { BAD: 'value\0suffix' },
    { 'BAD=NAME': 'x' }, { HUGE: 'x'.repeat(65537) }];
  for (const overrides of invalid) {
    assert.throws(() => buildMcpStdioEnvironment(overrides, {}), { code: 'environment_invalid' });
  }
});

test('stdio oversized inputs are rejected before attempting to start an executor', async () => {
  await assert.rejects(exchangeMcpStdio({ executable: 'must-not-execute', args: [], cwd: os.tmpdir(), method: 'tools/call',
    params: { value: 'x'.repeat(1024 * 1024) }, signal: new AbortController().signal }), { code: 'input_limit' });
});

for (const stream of ['Output', 'Error']) {
  test(`stdio MCP rejects a truncated UTF-8 sequence at ${stream} EOF`, windows, async t => {
    const f = fixture(t, `$s=[Console]::OpenStandard${stream}();$s.WriteByte(195);$s.Flush();exit 0`);
    await assert.rejects(f.call(), (error: unknown) => {
      const failure = error as { code: string; primaryCode?: string };
      if (failure.code === 'cleanup_failed') assert.equal(failure.primaryCode, 'invalid_utf8', 'cleanup uncertainty must retain the original encoding failure');
      else assert.equal(failure.code, 'invalid_utf8');
      return true;
    });
    assert.equal(f.calls().length, 1);
  });
}

test('stdio MCP accepts protocol notifications but refuses responses bound to another request', windows, async t => {
  const f = fixture(t, `[Console]::Out.WriteLine('{"jsonrpc":"2.0","method":"notifications/message","params":{"message":"private log"}}');${reply("'done'")}`);
  assert.deepEqual(await f.call(), { ok: true, content: 'done' });
  const wrong = fixture(t, `[Console]::Out.WriteLine('{"jsonrpc":"2.0","id":999,"result":{"content":[]}}');[Console]::Out.Flush()`);
  await assert.rejects(wrong.call(), { code: 'protocol_error' });
  assert.equal(wrong.calls().length, 1);
});

test('stdio MCP keeps JSON-RPC errors private and never repeats the side-effecting call', windows, async t => {
  const f = fixture(t, `[Console]::Out.WriteLine((@{jsonrpc='2.0';id=$m.id;error=@{code=-32603;message='private-token-and-path'}} | ConvertTo-Json -Depth 20 -Compress));[Console]::Out.Flush()`);
  await assert.rejects(f.call(), { code: 'rpc_error', message: 'MCP stdio rpc_error; tool outcome may be unknown, do not replay automatically' });
  assert.equal(f.calls().length, 1);
});
