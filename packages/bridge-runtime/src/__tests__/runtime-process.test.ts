import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { buildRuntimeProcessEnvironment, runRuntimeProcess, runRuntimePowerShellFile, RuntimeProcessError } from '../runtime-process.js';
import { executeJsonToolRequest, executeJsonToolRequestAsync, validateJsonToolRequest } from '../local-agent-tool-protocol.js';

test('runtime process environment keeps runtime paths and excludes application and provider credentials', () => {
  assert.deepEqual(buildRuntimeProcessEnvironment({ PATH: 'tool-path', CTI_HOME: 'runtime-home', OPENAI_API_KEY: 'secret',
    CTI_CODEX_API_KEY: 'secret', CTI_FEISHU_APP_SECRET: 'secret', NODE_OPTIONS: '--require malicious.js', UNKNOWN_TOKEN: 'secret' }),
  { PATH: 'tool-path', CTI_HOME: 'runtime-home', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
});

test('runtime process decodes split UTF-8 and does not inherit provider credentials', async () => {
  const previous = process.env.CTI_PROCESS_FIXTURE_SECRET;
  process.env.CTI_PROCESS_FIXTURE_SECRET = 'fixture-secret';
  try {
    const result = await runRuntimeProcess({ executable: process.execPath, cwd: os.tmpdir(), timeoutMs: 3000, args: ['-e',
      "const b=Buffer.from('\\u4e2d\\u6587');process.stdout.write(b.subarray(0,1));setTimeout(()=>{process.stdout.write(b.subarray(1));process.stderr.write(String(process.env.CTI_PROCESS_FIXTURE_SECRET));},10)",
    ] });
    assert.equal(result.stdout, '中文');
    assert.equal(result.stderr, 'undefined');
    assert.equal(result.exitCode, 0);
  } finally {
    if (previous === undefined) delete process.env.CTI_PROCESS_FIXTURE_SECRET; else process.env.CTI_PROCESS_FIXTURE_SECRET = previous;
  }
});

test('runtime explicit environment grants reject ambiguous names, loader injection, NUL and oversized data', () => {
  assert.equal(buildRuntimeProcessEnvironment({}, { SERVICE_TOKEN: 'explicit' }).SERVICE_TOKEN, 'explicit');
  const invalidEnvironments: Record<string, string>[] = [{ Demo: 'a', DEMO: 'b' }, { NODE_OPTIONS: '--require private' }, { DOTNET_STARTUP_HOOKS: 'private' },
    { BAD: 'a\0b' }, { LARGE: 'x'.repeat(65536) }];
  for (const env of invalidEnvironments) {
    assert.throws(() => buildRuntimeProcessEnvironment({}, env), { code: 'environment_invalid' });
  }
});

for (const pipe of ['stdout', 'stderr']) {
  test(`runtime process rejects invalid and truncated UTF-8 on ${pipe}`, async () => {
    for (const bytes of ['0xff,0xfe', '0xe4,0xb8']) {
      await assert.rejects(runRuntimeProcess({ executable: process.execPath, cwd: os.tmpdir(), timeoutMs: 4000,
        args: ['-e', `process.${pipe}.write(Buffer.from([${bytes}]));setTimeout(()=>{},1000)`],
      }), (error: unknown) => error instanceof RuntimeProcessError && ['invalid_utf8', 'cleanup_failed'].includes(error.code));
    }
  });
}

test('runtime process charges combined stdout/stderr raw multibyte output to one budget', async () => {
  await assert.rejects(runRuntimeProcess({ executable: process.execPath, cwd: os.tmpdir(), timeoutMs: 4000, maxOutputBytes: 50,
    args: ['-e', "process.stdout.write('\\u4e2d'.repeat(10));process.stderr.write('\\u6587'.repeat(10));setInterval(()=>{},1000)"],
  }), { code: 'output_limit' });
});

test('trusted native diagnostic mode discards all bytes without decoding them as protocol text', async () => {
  const result = await runRuntimeProcess({ executable: process.execPath, cwd: os.tmpdir(), timeoutMs: 4000, discardOutput: true,
    args: ['-e', "process.stdout.write(Buffer.from([0xff,0xfe]));process.stderr.write(Buffer.from([0xe4,0xb8]));"],
  });
  assert.deepEqual(result, { exitCode: 0, stdout: '', stderr: '' });
});

test('discarded native diagnostics still count toward the raw output budget and terminate on overflow', async () => {
  await assert.rejects(runRuntimeProcess({ executable: process.execPath, cwd: os.tmpdir(), timeoutMs: 4000, maxOutputBytes: 128, discardOutput: true,
    args: ['-e', "process.stdout.write(Buffer.alloc(256,0xff));setInterval(()=>{},1000)"],
  }), { code: 'output_limit' });
});

test('pre-cancelled runtime commands never spawn and spawn failures have fixed diagnostics', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runRuntimeProcess({ executable: 'must-not-run', args: [], cwd: os.tmpdir(), signal: controller.signal, timeoutMs: 1000 }), { code: 'cancelled' });
  await assert.rejects(runRuntimeProcess({ executable: path.join(os.tmpdir(), 'cti-nonexistent-command.exe'), args: [], cwd: os.tmpdir(), timeoutMs: 1000 }), {
    code: 'spawn_failed', message: 'runtime_process_spawn_failed',
  });
});

test('runtime process timeout and output limits terminate actual children', async () => {
  for (const outputLimit of [false, true]) {
    await assert.rejects(runRuntimeProcess({ executable: process.execPath, cwd: os.tmpdir(), args: ['-e', outputLimit
      ? "process.stdout.write('x'.repeat(8192));setInterval(()=>{},1000)" : 'setInterval(()=>{},1000)'],
      timeoutMs: outputLimit ? 3000 : 200, maxOutputBytes: 1000,
    }), { code: outputLimit ? 'output_limit' : 'timeout' });
  }
});

test('runtime cancellation remains responsive and terminates a live parent with its Node descendant', { timeout: 12000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-process-tree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'pids.json');
  const controller = new AbortController();
  const running = runRuntimeProcess({ executable: process.execPath, cwd: root, timeoutMs: 8000, signal: controller.signal, args: ['-e',
    "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});require('fs').writeFileSync(process.argv[1],JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000)", marker,
  ] });
  void running.catch(() => {});
  t.after(() => { controller.abort(); });
  for (let i = 0; i < 200 && !fs.existsSync(marker); i++) await delay(20);
  assert.equal(fs.existsSync(marker), true, 'the asynchronous event loop must observe the running process');
  const pids = JSON.parse(fs.readFileSync(marker, 'utf8')) as number[];
  controller.abort();
  await assert.rejects(running, { code: 'cancelled' });
  for (const pid of pids) {
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); await delay(20); } catch { break; }
    }
    assert.throws(() => process.kill(pid, 0), `fixture PID ${pid} must exit`);
  }
});

test('JSON Shell has no synchronous execution bypass, requires a scope and rejects read-only workspaces', async () => {
  const request = { action: 'tool_request' as const, tool: 'shell' as const, args: { command: 'echo forbidden', cwd: os.tmpdir() } };
  assert.equal(executeJsonToolRequest(request).ok, false);
  assert.equal((await executeJsonToolRequestAsync(request)).ok, false);
  const validation = validateJsonToolRequest(request, { workingDirectory: os.tmpdir(), allowedRoots: [os.tmpdir()], readOnly: true });
  assert.equal(validation.ok, false);
  assert.match(validation.error || '', /writable turn workspace/);
});

test('JSON Shell cancellation throws rather than publishing a successful artifact', async () => {
  const controller = new AbortController();
  const validation = validateJsonToolRequest({ action: 'tool_request', tool: 'shell_artifact', args: {
    command: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, cwd: os.tmpdir(), artifactPaths: [path.join(os.tmpdir(), 'unused-artifact.txt')],
  } }, { workingDirectory: os.tmpdir(), allowedRoots: [os.tmpdir()] });
  assert.equal(validation.ok, true);
  const running = executeJsonToolRequestAsync(validation.request!, undefined, controller.signal);
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(running, (error: unknown) => error instanceof RuntimeProcessError && error.code === 'cancelled');
});

test('PowerShell files bind named parameters literally, use UTF-8 and omit provider credentials', { skip: process.platform !== 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-script-params-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, "quoted ' script.ps1");
  fs.writeFileSync(script, `param([string]$SourceGlb,[string]$OutputRoot,[switch]$PackageZip)
[ordered]@{source=$SourceGlb;output=$OutputRoot;package=[bool]$PackageZip;secret=$env:CTI_PROCESS_FIXTURE_SECRET;encoding=[Console]::OutputEncoding.WebName} | ConvertTo-Json -Compress`, 'utf8');
  const previous = process.env.CTI_PROCESS_FIXTURE_SECRET;
  process.env.CTI_PROCESS_FIXTURE_SECRET = 'must-not-inherit';
  try {
    const source = "中文 '$env:CTI_PROCESS_FIXTURE_SECRET; $(Write-Output injected) `file.glb";
    const result = await runRuntimePowerShellFile(script, { SourceGlb: source, OutputRoot: root, PackageZip: true }, { cwd: root, timeoutMs: 4000 });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { source, output: root, package: true, secret: null, encoding: 'utf-8' });
    await assert.rejects(runRuntimePowerShellFile(script, { 'Bad;Parameter': 'value' }, { cwd: root, timeoutMs: 4000 }), { code: 'spawn_failed' });
  } finally {
    if (previous === undefined) delete process.env.CTI_PROCESS_FIXTURE_SECRET; else process.env.CTI_PROCESS_FIXTURE_SECRET = previous;
  }
});
test('private stdin transports exact bytes and rejects oversized input before launching', async () => {
  const stdinBytes = Buffer.from('私有帧\u0000\n', 'utf8');
  const result = await runRuntimeProcess({ executable: process.execPath, cwd: os.tmpdir(), timeoutMs: 4000, stdinBytes,
    args: ['-e', "process.stdin.on('data',b=>process.stdout.write(b.toString('hex')))"] });
  assert.equal(result.stdout, stdinBytes.toString('hex'));
  await assert.rejects(runRuntimeProcess({ executable: 'must-not-run', args: [], cwd: os.tmpdir(), timeoutMs: 1000,
    stdinBytes: Buffer.alloc(512 * 1024 + 1) }), { code: 'input_limit' });
});
