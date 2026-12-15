import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it, type TestContext } from 'node:test';
import { McpBridge, type McpManifestRecord, type McpOperationOptions } from '../mcp-bridge.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcp-service-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bridge = new McpBridge({ runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root, allowedWorkspaceRoots: [root] });
  const manifest: McpManifestRecord = { id: 'fixture-service', type: 'http', cwd: root, manifestPath: path.join(root, 'manifest.json') };
  return { root, bridge, manifest };
}

async function server(t: TestContext, handler: http.RequestListener) {
  const instance = http.createServer(handler);
  await new Promise<void>(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(async () => { instance.closeAllConnections(); await new Promise<void>(resolve => instance.close(() => resolve())); });
  return `http://127.0.0.1:${(instance.address() as { port: number }).port}`;
}

// The observation guard also closes the old implementation's hung request during RED.
async function observed<T>(operation: Promise<T>, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('fixture_observation_timeout')), ms); })]); }
  finally { clearTimeout(timer!); }
}

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
function script(root: string, content: string): string {
  const target = path.join(root, "control ' 中文.ps1");
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

describe('MCP service control lifecycle', () => {
  it('refuses pre-cancelled health/start/stop before network or process dispatch', async t => {
    const f = fixture(t); let requests = 0;
    const url = await server(t, (_req, res) => { requests++; res.end('ok'); });
    const parent = new AbortController(); parent.abort();
    const manifest = { ...f.manifest, healthCheck: { kind: 'http', url } };
    const options: McpOperationOptions = { signal: parent.signal };
    await assert.rejects(f.bridge.checkHealth(manifest, options), { code: 'cancelled' });
    await assert.rejects(f.bridge.startService(manifest, options), { code: 'cancelled' });
    await assert.rejects(f.bridge.stopService(manifest, options), { code: 'cancelled' });
    assert.equal(requests, 0);
  });

  it('times out an actual stalled HTTP health request and disconnects it', async t => {
    const f = fixture(t); let closed = false;
    const url = await server(t, (_req, res) => { res.on('close', () => { closed = true; }); });
    await assert.rejects(observed(f.bridge.checkHealth({ ...f.manifest, healthCheck: { kind: 'http', url } }, { timeoutMs: 150 })), { code: 'timeout' });
    for (let i = 0; i < 50 && !closed; i++) await delay(10);
    assert.equal(closed, true);
  });

  it('does not follow a health redirect or disclose a private endpoint', async t => {
    const f = fixture(t); let targetRequests = 0;
    const target = await server(t, (_req, res) => { targetRequests++; res.end('ok'); });
    const url = await server(t, (_req, res) => { res.writeHead(302, { Location: target + '/private?token=fixture-private' }); res.end(); });
    const result = await f.bridge.checkHealth({ ...f.manifest, healthCheck: { kind: 'http', url: url + '/?token=fixture-secret' } });
    assert.equal(result.ok, false);
    assert.equal(targetRequests, 0);
    assert.doesNotMatch(JSON.stringify(result), /fixture-secret|fixture-private|127\.0\.0\.1/);
  });

  it('treats HTTP reachability separately from protocol/tool evidence and closes an unbounded body', async t => {
    const f = fixture(t); let closed = false;
    const url = await server(t, (_req, res) => { res.writeHead(401, 'fixture-private-status'); res.write('fixture-body'); res.on('close', () => { closed = true; }); });
    const result = await observed(f.bridge.checkHealth({ ...f.manifest, healthCheck: { kind: 'http', url } }));
    assert.equal(result.ok, true);
    assert.match(result.message, /可达.*401.*未验证/);
    assert.doesNotMatch(JSON.stringify(result), /fixture-private|fixture-body|127\.0\.0\.1/);
    for (let i = 0; i < 50 && !closed; i++) await delay(10);
    assert.equal(closed, true);
  });

  it('runs a bounded HTTP launcher to completion with UTF-8 and only explicit service grants', { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t); const marker = path.join(f.root, 'result.json');
    const before = process.env.CTI_SERVICE_FIXTURE_SECRET; process.env.CTI_SERVICE_FIXTURE_SECRET = 'daemon-secret';
    t.after(() => { if (before === undefined) delete process.env.CTI_SERVICE_FIXTURE_SECRET; else process.env.CTI_SERVICE_FIXTURE_SECRET = before; });
    const launcher = script(f.root, `[ordered]@{secret=$env:CTI_SERVICE_FIXTURE_SECRET;grant=$env:CTI_SERVICE_GRANT;encoding=[Console]::OutputEncoding.WebName;label=[char]0x4e2d} | ConvertTo-Json -Compress | Set-Content -LiteralPath ${quote(marker)} -Encoding UTF8\nWrite-Output 'private-script-output'\n`);
    const grant = 'literal/a//b/../c $value';
    const result = await f.bridge.startService({ ...f.manifest, launcher, env: { CTI_SERVICE_GRANT: grant } });
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(marker), true, 'launcher result must precede the successful control receipt');
    const captured = JSON.parse(fs.readFileSync(marker, 'utf8').replace(/^\uFEFF/u, ''));
    assert.deepEqual(captured, { secret: null, grant, encoding: 'utf-8', label: '中' });
    assert.doesNotMatch(JSON.stringify(result), /private-script-output|daemon-secret|literal/);
    assert.match(result.message, /脚本.*完成/);
  });

  it('rejects loader injection before a control script is dispatched', { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t); const marker = path.join(f.root, 'must-not-exist');
    const launcher = script(f.root, `Set-Content -LiteralPath ${quote(marker)} -Value yes`);
    const result = await f.bridge.stopService({ ...f.manifest, stopLauncher: launcher, env: { NODE_OPTIONS: '--require private-loader' } });
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(marker), false);
    assert.doesNotMatch(JSON.stringify(result), /private-loader/);
  });

  it('limits combined control-script output without forwarding it', { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t);
    const launcher = script(f.root, "[Console]::Out.Write(('private-output-' * 1000)); Start-Sleep -Seconds 20");
    const result = await observed(f.bridge.stopService({ ...f.manifest, stopLauncher: launcher }, { maxOutputBytes: 256, timeoutMs: 5000 }), 8000);
    assert.equal(result.ok, false);
    assert.match(result.message, /output_limit|cleanup_failed/);
    assert.doesNotMatch(JSON.stringify(result), /private-output/);
  });

  it('cancels an actual control script and its Node descendant before returning', { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t); const marker = path.join(f.root, 'pid.txt');
    const nodeScript = path.join(f.root, 'child.cjs');
    fs.writeFileSync(nodeScript, `require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(()=>{},1000);`, 'utf8');
    const launcher = script(f.root, `& ${quote(process.execPath)} ${quote(nodeScript)} ${quote(marker)}`);
    const parent = new AbortController(); t.after(() => parent.abort());
    const running = f.bridge.stopService({ ...f.manifest, stopLauncher: launcher }, { signal: parent.signal, timeoutMs: 8000 });
    const rejected = assert.rejects(running, { code: 'cancelled' });
    for (let i = 0; i < 250 && !fs.existsSync(marker); i++) await delay(20);
    assert.equal(fs.existsSync(marker), true);
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    parent.abort(); await rejected;
    assert.throws(() => process.kill(pid, 0));
  });
});
