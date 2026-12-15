import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { TOOL_RUNTIME_SCHEMA, type ToolRuntimeManifest } from '@codex-im-suite/contracts/tool-runtimes';
import type { StreamChatParams } from 'claude-to-im/host';
import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import { loadConfig, saveConfig, type Config } from '../config.js';
import { loadToolRuntimeManifest, prepareToolRuntimes, selectToolRuntimeManifest } from '../isolated-tool-runtimes.js';
import { createIsolatedLocalToolTurn } from '../isolated-turn-tools.js';
import { collectJsonToolArtifacts } from '../local-agent-tool-protocol.js';
import { McpBridge } from '../mcp-bridge.js';
import { createRuntimeTurnStorage } from '../turn-storage.js';
import { TurnToolExecutor } from '../turn-tool-executor.js';

function fixture(t: TestContext) {
  const temp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'cti-tool-runtime-'));
  t.after(() => {
    assert.equal(path.dirname(root), temp);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const workspace = path.join(root, 'workspace'), manifestPath = path.join(root, 'tool-runtimes.json');
  fs.mkdirSync(workspace);
  return { root, workspace, manifestPath };
}

const manifest = (runtimes: ToolRuntimeManifest['runtimes'] = [], overrides = {}) =>
  ({ schema: TOOL_RUNTIME_SCHEMA, runtimes, ...overrides });
const python = (sourceDirectory: string) => ({ id: 'python', kind: 'python' as const,
  sourceDirectory, entryPoint: 'python.exe', pathDirectories: ['.'] });
const git = (sourceDirectory: string) => ({ id: 'git', kind: 'git' as const,
  sourceDirectory, entryPoint: 'cmd/git.exe', pathDirectories: ['cmd',
    fs.existsSync(path.join(sourceDirectory, 'ucrt64', 'bin')) ? 'ucrt64/bin' : 'mingw64/bin', 'usr/bin'] });
const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value), 'utf8');

test('trusted tool manifests reject malformed UTF-8, duplicate keys, links and oversized input', t => {
  const { root, manifestPath } = fixture(t);
  const invalid = /tool_runtime_manifest_unavailable_or_invalid/u;
  assert.deepEqual(loadToolRuntimeManifest().runtimes, []);
  assert.throws(() => loadToolRuntimeManifest('relative.json'), invalid);
  assert.throws(() => loadToolRuntimeManifest(manifestPath), invalid);
  for (const bytes of [Buffer.from([0x7b, 0xff, 0x7d]), Buffer.alloc(65537, 32),
    Buffer.from(JSON.stringify(manifest([python(root)])).replace('"id":"python"', '"id":"other","id":"python"'))]) {
    fs.writeFileSync(manifestPath, bytes);
    assert.throws(() => loadToolRuntimeManifest(manifestPath), invalid);
  }
  write(manifestPath, manifest());
  const linked = path.join(root, 'other.json');
  fs.linkSync(manifestPath, linked);
  assert.throws(() => loadToolRuntimeManifest(manifestPath), invalid);
  fs.unlinkSync(linked);
  assert.deepEqual(loadToolRuntimeManifest(manifestPath).runtimes, []);
});

test('runtime dependencies preserve real directories and fail closed on missing entry, missing PATH and budget', async t => {
  const { root, manifestPath } = fixture(t);
  const source = path.join(root, 'runtime');
  fs.mkdirSync(source);
  const definition = { ...python(source), kind: 'executable' as const, pathDirectories: ['.', 'support'] };
  write(manifestPath, manifest([definition]));
  const load = () => loadToolRuntimeManifest(manifestPath);
  await assert.rejects(prepareToolRuntimes(load()), /tool_runtime_entry_or_path_missing/u);
  fs.writeFileSync(path.join(source, 'python.exe'), 'exe');
  await assert.rejects(prepareToolRuntimes(load()), /tool_runtime_entry_or_path_missing/u);
  fs.mkdirSync(path.join(source, 'support'));
  const bundle = await prepareToolRuntimes(load());
  assert.deepEqual(bundle.toolDirectories.map(item => item.relativePath), ['runtimes/python/root', 'runtimes/python/root/support']);
  assert.equal(bundle.totalBytes, 3);
  await assert.rejects(prepareToolRuntimes({ ...load(), maxToolBytes: 2 }), /dependency_bundle_limit/u);
});

const pythonRoot = process.env.CTI_TEST_PYTHON_RUNTIME_ROOT;
const gitRoot = process.env.CTI_TEST_GIT_RUNTIME_ROOT;
const hostDll = process.env.CTI_WINDOWS_ISOLATION_HOST_DLL;
const dotnetExecutable = process.env.CTI_WINDOWS_ISOLATION_DOTNET;
const native = { skip: process.platform !== 'win32' || !pythonRoot || !hostDll || !dotnetExecutable, timeout: 240000 };
const nativeGit = { ...native, skip: native.skip || !gitRoot };
const proofs: Array<{ mode: string; passed: boolean; cleanupConfirmed: boolean; toolFiles?: number; toolBytes?: number; projectionReclaimed?: boolean }> = [];

function setup(t: TestContext) {
  const { root, workspace, manifestPath } = fixture(t);
  const config: Config = { runtime: 'codex', defaultWorkDir: workspace, allowedWorkspaceRoots: [workspace], defaultMode: 'code',
    enabledChannels: [], autoApprove: true, codexModelSource: 'local_api', localAiKind: 'custom',
    localAiModel: 'fixture', localAiTimeoutMs: 5000, toolIsolationMode: 'windows_appcontainer',
    toolIsolationHostDll: hostDll, toolIsolationDotnetExecutable: dotnetExecutable, toolRuntimeManifestPath: manifestPath };
  const turnId = path.basename(root), sessionId = 'tool-runtime-proof';
  const params: StreamChatParams = { sessionId, turnId, workingDirectory: workspace, prompt: 'Run the report and return its attachment',
    workspacePlan: { version: 'cti-turn-workspace/v1', resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
      primaryWorkspace: { path: workspace, accessMode: 'read_write', evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true },
      temporaryMounts: [], deniedRoots: [] },
    executionRequirement: { kind: 'artifact_required', reason: 'fixture report', requiredToolFamilies: ['shell'] } };
  const ownerRoot = path.join(createRuntimeTurnStorage(config).getScratchDirectory({ sessionId, turnId }), 'isolation');
  const owner = () => {
    const ids = fs.readdirSync(ownerRoot).filter(name => /^[a-f0-9]{32}$/u.test(name));
    assert.equal(ids.length, 1);
    return path.join(ownerRoot, ids[0]);
  };
  return { root, workspace, manifestPath, config, params, ownerRoot, owner };
}

test('trusted tool-runtime config path survives save and load', t => {
  const f = setup(t), saved = path.join(f.root, 'config.env');
  saveConfig(f.config, saved);
  assert.equal(loadConfig({ configPath: saved }).toolRuntimeManifestPath, f.manifestPath);
});

test('only trusted tool scope expands the supplemental runtime closure', t => {
  const { root, manifestPath } = fixture(t);
  const runtimes = [python(path.join(root, 'python')), { ...python(path.join(root, 'helper')), id: 'helper', kind: 'executable' as const }];
  write(manifestPath, manifest(runtimes));
  const loaded = loadToolRuntimeManifest(manifestPath);
  const selected = (shell: boolean, ids: ReadonlyArray<readonly string[] | undefined>) =>
    selectToolRuntimeManifest(loaded, shell, ids).runtimes.map(item => item.id);
  assert.deepEqual(selected(false, []), []);
  assert.deepEqual(selected(false, [[]]), []);
  assert.deepEqual(selected(false, [['helper'], ['helper']]), ['helper']);
  assert.deepEqual(selected(false, [['helper'], ['python']]), ['python', 'helper']);
  assert.deepEqual(selected(false, [undefined]), ['python', 'helper']);
  assert.deepEqual(selected(true, [[]]), ['python', 'helper']);
  for (const shell of [false, true]) assert.throws(() => selected(shell, [['unknown']]), /isolated_mcp_tool_runtime_unknown/u);
});

test('custom API planning receives declared shell commands without private installation paths', { skip: process.platform !== 'win32' }, async t => {
  const f = setup(t);
  const privateRoot = path.join(f.root, 'private-tool-install');
  write(f.manifestPath, manifest([python(privateRoot), git(path.join(privateRoot, 'git'))]));
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      requests.push(Buffer.concat(chunks).toString('utf8'));
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  f.config.localAiBaseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
  const provider = new CodexLocalCliProvider(f.config);
  for await (const _chunk of provider.streamChat(f.params)) { /* The fixture deliberately rejects the plan before dispatch. */ }
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.match(request, /declared optional shell runtimes.*python \(python\.exe\).*git \(git\.exe\)/iu);
    assert.match(request, /dependency and quota checks/u);
    assert.doesNotMatch(request, /private-tool-install|tool-runtimes\.json/u);
  }
  assert.equal(fs.existsSync(f.ownerRoot), false, 'prompt construction must not open a native owner');
});

test('formal file-only API reads from a Node-only projection without walking unrelated installations', native, async t => {
  const proof = { mode: 'CustomApiFileOnly', passed: false, cleanupConfirmed: false, projectionReclaimed: false }; proofs.push(proof);
  const f = setup(t);
  write(f.manifestPath, manifest([python(pythonRoot!), { ...python(path.join(f.root, 'absent')), id: 'unrelated', kind: 'executable' }]));
  const source = path.join(f.workspace, 'input.txt'), contents = '隔离读取校验';
  fs.writeFileSync(source, contents, 'utf8');
  let requests = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests++;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: contents } }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  f.config.localAiBaseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const params: StreamChatParams = { ...f.params, prompt: '读取 input.txt 的正文',
    executionRequirement: { kind: 'local_read_required', reason: 'fixture read', requiredToolFamilies: ['read'] } };
  const events: Array<{ type: string; data: string }> = [];
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat(params)) {
    for (const line of chunk.split('\n').filter(line => line.startsWith('data:'))) {
      const event = JSON.parse(line.slice(5)) as { type: string; data: string };
      events.push(event);
      if (event.type === 'result' && !JSON.parse(event.data).is_error) {
        const owner = f.owner();
        const snapshot = JSON.parse(fs.readFileSync(path.join(owner, 'projection.json'), 'utf8'));
        const files = (snapshot.files as Array<{ relativePath: string }>).map(file => file.relativePath.replaceAll('\\', '/'));
        assert.deepEqual(files.filter(file => file.startsWith('bin/')), ['bin/node.exe']);
        assert.equal(fs.existsSync(snapshot.projectionDirectory), false);
        assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8')).diskCleanup, 'removed');
        assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
        proof.passed = proof.cleanupConfirmed = proof.projectionReclaimed = true;
      }
    }
  }
  const read = events.filter(event => event.type === 'tool_result').map(event => JSON.parse(JSON.parse(event.data).content))
    .find(result => result.tool === 'read_file');
  assert(read?.ok && JSON.stringify(read).includes(contents), JSON.stringify(events));
  assert(proof.passed, JSON.stringify(events));
  assert.equal(requests, 1, 'the file target should be resolved before any inference request');
  assert.equal(fs.readFileSync(source, 'utf8'), contents);

  const wrongTarget = path.join(f.workspace, '不是 文件.txt');
  fs.mkdirSync(wrongTarget);
  const badTurn = { ...params, turnId: params.turnId + '-wrong-type', prompt: '读取 “' + wrongTarget + '” 的正文' };
  const failures: Array<{ type: string; data: string }> = [];
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat(badTurn)) {
    for (const line of chunk.split('\n').filter(line => line.startsWith('data:'))) failures.push(JSON.parse(line.slice(5)));
  }
  const failedTool = failures.find(event => event.type === 'tool_result');
  assert(failedTool, JSON.stringify(failures));
  assert.deepEqual(JSON.parse(JSON.parse(failedTool.data).content), { tool: 'read_file', ok: false, error: 'target is not a file' });
  assert(failures.some(event => event.type === 'result' && JSON.parse(event.data).is_error));
  const outward = failures.filter(event => ['progress', 'tool_result', 'text', 'error'].includes(event.type)).map(event => event.data).join('\n');
  assert.doesNotMatch(outward, /[\\/]lease[\\/]+projection\b/iu);
  assert.equal(requests, 1, 'an invalid file type must not invoke model finalization');
});

function temporaryEnvironment(t: TestContext, values: Record<string, string>) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

for (const withGit of [false, true]) test(
  withGit ? 'formal custom API runs real Git and Python together in a read-only tool projection'
    : 'formal custom API runs real Python in a read-only tool projection',
  withGit ? nativeGit : native, async t => {
  const proof = { mode: withGit ? 'CustomApiGitPython' : 'CustomApiPython', passed: false, cleanupConfirmed: false, toolFiles: 0, toolBytes: 0, projectionReclaimed: false };
  proofs.push(proof);
  const f = setup(t);
  write(f.manifestPath, manifest([python(pythonRoot!), ...(withGit ? [git(gitRoot!)] : [])]));
  const input = path.join(f.workspace, 'input.txt');
  fs.writeFileSync(input, '原始数据', 'utf8');
  const configPath = path.join(f.root, 'outside.gitconfig'), pythonModule = path.join(f.root, 'cti_outside.py');
  fs.writeFileSync(configPath, '[cti]\n    sentinel = outside\n');
  fs.writeFileSync(pythonModule, 'raise RuntimeError("outside import")\n');
  temporaryEnvironment(t, { GIT_CONFIG_SYSTEM: configPath, GIT_CONFIG_GLOBAL: configPath, GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'cti.sentinel', GIT_CONFIG_VALUE_0: 'outside', PYTHONPATH: f.root, PYTHONUSERBASE: f.root,
    CTI_HOST_SENTINEL: 'synthetic-test-value' });

  const realFiles = [path.join(pythonRoot!, 'python.exe'), ...(withGit ? [path.join(gitRoot!, 'cmd', 'git.exe')] : []), input];
  const systemIcacls = path.join(process.env.SystemRoot!, 'System32', 'icacls.exe');
  const checkSource = () => realFiles.map(file => [crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    execFileSync(systemIcacls, [file], { windowsHide: true, timeout: 10000 }).toString('base64')]);
  const sourceBefore = checkSource();
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      requests.push(request.url || '');
      if (requests.length === 1) {
        const payload = Buffer.concat(chunks).toString('utf8');
        if (!/declared optional shell runtimes.*python \(python\.exe\)/iu.test(payload)
          || (withGit && !/git \(git\.exe\)/iu.test(payload))) {
          response.writeHead(400).end();
          return;
        }
        if (withGit) fs.writeFileSync(f.manifestPath, '{}', 'utf8');
      }
      const command = { action: 'tool_request', tool: 'shell_artifact', args: {
        command: 'python proof.py', cwd: f.workspace, artifactPaths: ['report.json'], timeoutMs: 60000 } };
      const final = { action: 'final_response', text: '报告已生成。' };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(requests.length === 1 ? command : final) } }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const port = (server.address() as { port: number }).port;
  f.config.localAiBaseUrl = 'http://127.0.0.1:' + port + '/gateway/v1';
  let networkAttempts = 0;
  const listener = net.createServer(socket => { networkAttempts++; socket.end(); });
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const listenerPort = (listener.address() as { port: number }).port;
  fs.writeFileSync(path.join(f.workspace, 'proof.py'), [
    'import hashlib, importlib.util, json, os, pathlib, shutil, socket, sqlite3, ssl, subprocess, sys, zlib',
    'from pathlib import Path',
    'def git(*args, check=True):',
    '    result = subprocess.run(["git", *args], capture_output=True, text=True, encoding="utf-8")',
    '    assert not check or result.returncode == 0, (args, result.returncode, result.stderr[:768])',
    '    return result',
    'root = Path(sys.executable).resolve().parent',
    'assert root == Path(os.environ["PYTHONHOME"]).resolve()',
    'assert "runtimes" in root.parts and "projection" in root.parts',
    'assert all(Path(p).resolve().is_relative_to(root.parents[2]) for p in os.environ["PATH"].split(os.pathsep))',
    'assert not any(k in os.environ for k in ("CTI_HOST_SENTINEL", "PYTHONPATH", "PYTHONUSERBASE"))',
    'assert importlib.util.find_spec("cti_outside") is None',
    ...(withGit ? [
      'assert Path(shutil.which("git")).resolve().is_relative_to(root.parents[2])',
      'assert os.environ["GIT_CONFIG_GLOBAL"] != ' + JSON.stringify(configPath),
      'assert os.environ["GIT_CONFIG_COUNT"] == "1" and os.environ["GIT_CONFIG_KEY_0"] == "safe.directory"',
      'assert Path(os.environ["GIT_CONFIG_VALUE_0"]) == Path.cwd()',
    ] : [
      'assert shutil.which("git") is None',
      'assert not any(k.startswith("GIT_CONFIG_") for k in os.environ)',
    ]),
    'try:',
    '    Path(' + JSON.stringify(input) + ').read_bytes()',
    'except PermissionError:',
    '    pass',
    'else:',
    '    raise AssertionError("source project readable")',
    'try:',
    '    with socket.create_connection(("127.0.0.1", ' + listenerPort + '), timeout=1):',
    '        raise AssertionError("host listener reachable")',
    'except OSError:',
    '    pass',
    'try:',
    '    (root / "cti-readonly-probe.txt").write_text("probe")',
    'except PermissionError:',
    '    pass',
    'else:',
    '    raise AssertionError("runtime directory is writable")',
    ...(withGit ? [
      'git("init", "-q")',
      'sentinel = git("config", "--get", "cti.sentinel", check=False)',
      'assert sentinel.returncode == 1 and not sentinel.stdout, (sentinel.returncode, sentinel.stdout, sentinel.stderr)',
      'nested = Path("nested/fixture.txt")',
      'nested.parent.mkdir()',
      'nested.write_text("nested", encoding="utf-8")',
      'git("add", "--", "input.txt", nested.as_posix())',
      'git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture")',
      'assert git("status", "--short", "--", "input.txt").stdout == ""',
      'assert git("ls-files").stdout.splitlines() == ["input.txt", nested.as_posix()]',
      'assert git("log", "-1", "--format=%s").stdout.strip() == "fixture"',
      'assert git("show", "HEAD:input.txt").stdout == "原始数据"',
      'git("branch", "fixture-copy")',
      'git("switch", "-q", "fixture-copy")',
      'assert git("branch", "--show-current").stdout.strip() == "fixture-copy"',
    ] : []),
    'text = Path("input.txt").read_text(encoding="utf-8")',
    'Path("input.txt").write_text(text + "-copy", encoding="utf-8")',
    ...(withGit ? [
      'assert git("diff", "--name-only", "--", "input.txt").stdout.strip() == "input.txt"',
      'assert git("status", "--short", "--", "input.txt").stdout.strip() == "M input.txt"',
      'assert git("rev-parse", "HEAD").stdout.strip()',
    ] : []),
    'db = sqlite3.connect(":memory:")',
    'db.execute("create table report(value text)")',
    'db.execute("insert into report values (?)", (text,))',
    'assert zlib.decompress(zlib.compress(text.encode())).decode() == text',
    'assert ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)',
    'Path("report.json").write_text(json.dumps(dict(value=db.execute("select value from report").fetchone()[0], changed=True), ensure_ascii=False), encoding="utf-8")',
  ].join('\n'), 'utf8');

  const events: Array<{ type: string; data: string }> = [];
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat(f.params)) {
    for (const line of chunk.split('\n').filter(line => line.startsWith('data:'))) {
      const event = JSON.parse(line.slice(5)) as { type: string; data: string };
      events.push(event);
      if (event.type === 'result' && !JSON.parse(event.data).is_error) {
        const owner = JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8'));
        assert.equal(owner.phase, 'terminal');
        assert.equal(owner.profileDeleted, true);
        assert.equal(fs.existsSync(path.join(f.owner(), 'lease', 'projection')), false);
      }
    }
  }
  const result = events.find(event => event.type === 'result');
  const ownerLedger = fs.existsSync(f.ownerRoot) ? path.join(f.owner(), 'execution.json') : undefined;
  const nativeState = ownerLedger && fs.existsSync(ownerLedger) ? JSON.parse(fs.readFileSync(ownerLedger, 'utf8')) : {};
  assert(result && !JSON.parse(result.data).is_error, JSON.stringify(events).slice(-5000) + JSON.stringify({
    phase: nativeState.phase, failureCode: nativeState.failureCode,
  }));
  const tool = events.filter(event => event.type === 'tool_result').map(event => JSON.parse(JSON.parse(event.data).content))
    .find(value => value.tool === 'shell_artifact');
  assert(tool?.ok, JSON.stringify(events).slice(-5000));
  assert.equal(tool.data.isolation, 'windows_appcontainer');
  const artifacts = collectJsonToolArtifacts(tool);
  assert.equal(artifacts.files.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(artifacts.files[0], 'utf8')), { value: '原始数据', changed: true });
  assert(events.some(event => event.type === 'text' && event.data.includes('cti-final')
    && event.data.includes(JSON.stringify(artifacts.files[0]))));
  assert.deepEqual(requests, ['/gateway/v1/chat/completions', '/gateway/v1/chat/completions']);
  assert.equal(networkAttempts, 0);
  assert.deepEqual(checkSource(), sourceBefore);
  assert.equal(fs.existsSync(path.join(f.workspace, '.git')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, 'nested')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, 'report.json')), false);
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.owner(), 'projection.json'), 'utf8'));
  const files = snapshot.files as Array<{ relativePath: string; bytes: number; sha256: string; sourceIdentity: string; projectionIdentity: string }>;
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  for (const source of [path.join(system, 'cmd.exe'), ...['powershell.exe', 'powershell.exe.config'].map(name => path.join(system, 'WindowsPowerShell', 'v1.0', name))]) {
    const copy = files.find(file => file.relativePath === path.join('bin', path.basename(source)));
    assert(copy, 'the native session must have projected the declared system file');
    assert.equal(copy.sha256, crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'));
    assert.notEqual(copy.sourceIdentity, copy.projectionIdentity);
    assert.equal(BigInt('0x' + copy.sourceIdentity.split(':')[1]), fs.statSync(source, { bigint: true }).ino);
  }
  assert(!fs.readdirSync(path.dirname(f.ownerRoot)).some(name => name.startsWith('tools-')), 'a successful tool turn must not leave a second Scratch copy');
  const runtimeFiles = files.filter(file => file.relativePath.replaceAll('\\', '/').startsWith('bin/runtimes/'));
  proof.toolFiles = runtimeFiles.length; proof.toolBytes = runtimeFiles.reduce((sum, file) => sum + file.bytes, 0);
  assert(proof.toolFiles > 128 && proof.toolBytes > 50 * 1024 ** 2);
  // Job/profile closure and removal of private disk bytes have distinct evidence.
  assert.equal(nativeState.phase, 'succeeded');
  assert.equal(nativeState.diskCleanup, 'removed');
  assert.equal(fs.existsSync(snapshot.projectionDirectory), false);
  assert(fs.existsSync(path.join(f.owner(), 'projection.md')));
  assert(fs.existsSync(path.join(f.owner(), 'execution.md')));
  assert.equal(nativeState.commands.length, 1);
  assert.match(nativeState.commands[0].resultSha256, /^[a-f0-9]{64}$/u);
  proof.passed = proof.cleanupConfirmed = proof.projectionReclaimed = true;
});

test('Git-only production executor supports a fresh projected repository without Python', nativeGit, async t => {
  const proof = { mode: 'GitOnly', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = setup(t);
  write(f.manifestPath, manifest([git(gitRoot!)]));
  const bridge = new McpBridge(f.config), localTurn = createIsolatedLocalToolTurn(f.config, f.params, bridge, { shell: true, mcpManifestIds: [] })!;
  const executor = new TurnToolExecutor(bridge);
  const execute = (command: string) => executor.execute({ action: 'tool_request', tool: 'shell',
    args: { command, cwd: f.workspace } }, { localTurn, access: { workingDirectory: f.workspace, allowedRoots: [f.workspace] } });
  try {
    const init = await execute('git init -q');
    assert.equal(init.ok, true, JSON.stringify(init));
    const status = await execute('git status --porcelain');
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal((status.data as { stdout: string }).stdout.trim(), '');
  } finally { await localTurn.close(); }
  assert.equal(fs.existsSync(path.join(f.workspace, '.git')), false);
  const owner = JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8'));
  assert.equal(owner.phase, 'terminal');
  assert.equal(owner.profileDeleted, true);
  proof.passed = proof.cleanupConfirmed = true;
});

for (const mode of ['OverBudget', 'PreparationTimeout'] as const) {
  test('production tool preparation fails before host fallback: ' + mode, native, async t => {
    const proof = { mode, passed: false, cleanupConfirmed: false }; proofs.push(proof);
    const f = setup(t);
    write(f.manifestPath, manifest([python(pythonRoot!)], mode === 'OverBudget' ? { maxToolBytes: 64 } : { preparationTimeoutMs: 1000 }));
    const bridge = new McpBridge(f.config), localTurn = createIsolatedLocalToolTurn(f.config, f.params, bridge, { shell: true, mcpManifestIds: [] })!;
    try {
      const execution = new TurnToolExecutor(bridge).execute({ action: 'tool_request', tool: 'shell',
        args: { command: 'python -c "raise AssertionError()"', cwd: f.workspace } },
      { localTurn, access: { workingDirectory: f.workspace, allowedRoots: [f.workspace] } });
      if (mode === 'PreparationTimeout') await assert.rejects(execution, { code: 'preparation_timeout', cleanupConfirmed: true });
      else assert.deepEqual(await execution, { tool: 'shell', ok: false, error: 'isolated_turn_tool_failed' });
    } finally { await localTurn.close(); }
    assert.equal(fs.existsSync(f.ownerRoot), false);
    assert(!fs.readdirSync(path.dirname(f.ownerRoot)).some(name => name.startsWith('tools-')), 'failed preparation must not leave a second Scratch copy');
    proof.passed = proof.cleanupConfirmed = true;
  });
}

after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt) write(receipt, { protocol: 'cti-isolated-tool-runtimes-proof/v1',
    passed: proofs.length === (gitRoot ? 6 : 4) && proofs.every(row => row.passed && row.cleanupConfirmed), results: proofs });
});
