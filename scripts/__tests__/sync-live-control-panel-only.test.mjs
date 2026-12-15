import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const suiteRoot = path.resolve(import.meta.dirname, '..', '..');
const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const source = await readFile(path.join(suiteRoot, 'scripts', 'sync-live-skill.ps1'), 'utf8');

async function put(root, relative, content) {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cti-panel-only-test-'));
  const home = path.join(root, 'home');
  const runtime = path.join(home, '.codex', 'skills', 'claude-to-im');
  const core = path.join(home, '.codex', 'skills', 'claude-to-im-core');
  const panel = path.join(runtime, 'dist', 'control-panel');
  // Only substitute the user-home lookup in the disposable copy. All branch,
  // publish, copy, verification and rollback logic is the production script.
  assert.match(source, /\$userHome = \[Environment\]::GetFolderPath\([^\r\n]+/);
  await put(root, 'scripts/sync-live-skill.ps1', source.replace(/\$userHome = \[Environment\]::GetFolderPath\([^\r\n]+/, '$userHome = $env:CTI_TEST_HOME'));
  await put(root, 'scripts/distribution-checks.ps1', await readFile(path.join(suiteRoot, 'scripts/shared.ps1'), 'utf8'));
  await put(root, 'scripts/shared.ps1', String.raw`
. (Join-Path $PSScriptRoot 'distribution-checks.ps1')
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Add-TestLog($Type, $Value) {
    @{ type = $Type; value = $Value } | ConvertTo-Json -Compress | Add-Content -LiteralPath (Join-Path $env:CTI_TEST_ROOT 'calls.jsonl') -Encoding UTF8
}
function Get-SuiteRoot { return $env:CTI_TEST_ROOT }
function Get-FileHash {
    param($LiteralPath, $Algorithm)
    $bytes = [System.IO.File]::ReadAllBytes($LiteralPath)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return @{ Hash = [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') } }
    finally { $sha.Dispose() }
}
function Clear-RunningProcessInPathForUpdate {
    param($Roots, $Purpose, [switch]$NoForceUpdate)
    Add-TestLog 'clear' @{ roots = @($Roots); purpose = $Purpose }
}
function Remove-PathForUpdate {
    param($Path, $Purpose)
    if (-not ([System.IO.Path]::GetFullPath($Path)).StartsWith($env:CTI_TEST_ROOT + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "test cleanup escaped fixture: $Path"
    }
    Add-TestLog 'remove' $Path
    Remove-Item -LiteralPath $Path -Recurse -Force
}
function npm {
    Add-TestLog 'npm' @($args)
    $global:LASTEXITCODE = 0
    if ($env:CTI_TEST_FAILURE -eq 'web') { $global:LASTEXITCODE = 1 }
}
function dotnet {
    Add-TestLog 'dotnet' @($args)
    if ($env:CTI_TEST_FAILURE -eq 'publish') { $global:LASTEXITCODE = 1; return }
    $publishArgs = @($args)
    $output = $publishArgs[[Array]::IndexOf($publishArgs, '-o') + 1]
    New-Item -ItemType Directory -Path (Join-Path $output 'wwwroot') -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $output 'CodexImSuiteControlPanel.exe') -Value 'new-panel' -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $output 'wwwroot\index.html') -Value 'new-web' -Encoding UTF8
    $global:LASTEXITCODE = 0
}
function robocopy {
    $copyArgs = @($args)
    Add-TestLog 'copy' @{ source = $copyArgs[0]; target = $copyArgs[1] }
    if ($env:CTI_TEST_FAILURE -eq 'copy' -and $copyArgs[1] -eq $env:CTI_TEST_PANEL -and -not $script:FailedCopy) {
        $script:FailedCopy = $true
        Set-Content -LiteralPath (Join-Path $env:CTI_TEST_PANEL 'CodexImSuiteControlPanel.exe') -Value 'partial-copy' -Encoding UTF8
        $global:LASTEXITCODE = 8
        return
    }
    & (Join-Path $env:SystemRoot 'System32\robocopy.exe') @copyArgs
    $global:LASTEXITCODE = $LASTEXITCODE
}
function Get-ReleasePanelSummary {
    param($Path)
    if (-not (Test-Path -LiteralPath $Path)) { return @{ path = $Path; hash = '<missing>' } }
    return @{ path = $Path; hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
}
function Get-SuiteReleaseActualContentMap { Add-TestLog 'fingerprint' 'content'; return @{} }
function Get-ReleaseManifestSummary { return @{} }
function New-SuiteReleaseFingerprint { Add-TestLog 'fingerprint' 'new'; return @{} }
function Write-SuiteReleaseFingerprint { Add-TestLog 'fingerprint' 'write' }
`);
  await put(root, 'apps/control-panel/web/package.json', '{}');
  await put(root, 'suite.manifest.json', '{"name":"codex-im-suite","version":"0.2.0","extensionProtocol":{"id":"test"}}');
  await mkdir(path.join(root, 'apps/control-panel/web/node_modules'), { recursive: true });
  await put(root, 'apps/control-panel/CodexImSuite.ControlPanel.csproj', '<Project />');
  await put(root, 'packages/bridge-runtime/package.json', '{}');
  await put(panel, 'CodexImSuiteControlPanel.exe', 'old-panel');
  await put(panel, 'wwwroot/index.html', 'old-web');
  await put(panel, 'CodexImSuiteControlPanel.exe.WebView2/profile', 'user-webview-data');
  await put(panel, 'control-panel-deployment-receipt.json', '{"old":true}');
  await put(runtime, 'package.json', 'runtime-sentinel');
  await put(runtime, 'dist/daemon.mjs', 'daemon-sentinel');
  await put(runtime, '.suite-release.json', 'runtime-release-sentinel');
  await put(core, 'package.json', 'core-sentinel');
  await put(core, '.suite-release.json', 'core-release-sentinel');
  return { root, home, runtime, core, panel };
}

function run(f, { failure = '', output, panelOnly = true, extra = [] } = {}) {
  return spawnSync(powershell, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(f.root, 'scripts/sync-live-skill.ps1'), ...(panelOnly ? ['-ControlPanelOnly'] : []), ...extra], {
    encoding: 'utf8',
    env: { ...process.env, CTI_TEST_ROOT: f.root, CTI_TEST_HOME: f.home, CTI_TEST_PANEL: f.panel, CTI_TEST_FAILURE: failure, CTI_RELEASE_CONTROL_PANEL_DIR: output ?? '', CTI_RELEASE_RUN_ID: '' },
  });
}

async function calls(f) {
  const text = await readFile(path.join(f.root, 'calls.jsonl'), 'utf8').catch(() => '');
  return text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

async function unchangedRuntime(f) {
  assert.equal(await readFile(path.join(f.runtime, 'package.json'), 'utf8'), 'runtime-sentinel');
  assert.equal(await readFile(path.join(f.runtime, 'dist/daemon.mjs'), 'utf8'), 'daemon-sentinel');
  assert.equal(await readFile(path.join(f.runtime, '.suite-release.json'), 'utf8'), 'runtime-release-sentinel');
  assert.equal(await readFile(path.join(f.core, 'package.json'), 'utf8'), 'core-sentinel');
  assert.equal(await readFile(path.join(f.core, '.suite-release.json'), 'utf8'), 'core-release-sentinel');
  assert.equal(await readFile(path.join(f.panel, 'CodexImSuiteControlPanel.exe.WebView2/profile'), 'utf8'), 'user-webview-data');
}

async function cleanup(f) {
  const events = await calls(f);
  for (const item of events.filter(item => item.type === 'copy')) {
    if (path.dirname(item.value.target) === os.tmpdir() && path.basename(item.value.target).startsWith('codex-im-suite-panel-backup-')) {
      await rm(item.value.target, { recursive: true, force: true });
    }
  }
  await rm(f.root, { recursive: true, force: true });
}

test('panel-only deploys after publishing, keeps runtime and WebView state, and records rollback backup and matching hashes', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture();
  try {
    const result = run(f);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    await unchangedRuntime(f);
    const events = await calls(f);
    assert.deepEqual(events.filter(item => item.type === 'npm').map(item => item.value), [['run', 'build']]);
    assert.equal(events.some(item => item.type === 'fingerprint'), false);
    const publishIndex = events.findIndex(item => item.type === 'dotnet');
    const deployClear = events.findIndex(item => item.type === 'clear' && item.value.roots.includes(f.panel));
    assert.ok(deployClear > publishIndex);
    assert.ok(events.filter(item => item.type === 'clear').every(item => item.value.roots.every(root => root === f.panel || root === path.join(f.root, 'release/artifacts/control-panel'))));
    const receipt = JSON.parse((await readFile(path.join(f.panel, 'control-panel-deployment-receipt.json'), 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(receipt.mode, 'control-panel-only');
    assert.equal(receipt.sourceHash, receipt.deployedHash);
    assert.match(receipt.sourceHash, /^[a-f0-9]{64}$/);
    assert.equal(path.dirname(receipt.backupPath), os.tmpdir());
    assert.equal(await readFile(path.join(receipt.backupPath, 'CodexImSuiteControlPanel.exe'), 'utf8'), 'old-panel');
    assert.equal(await readFile(path.join(receipt.backupPath, 'control-panel-deployment-receipt.json'), 'utf8'), '{"old":true}');
  } finally { await cleanup(f); }
});

for (const failure of ['web', 'publish']) {
  test(`panel-only ${failure} failure never stops or overwrites live panel`, { skip: process.platform !== 'win32' }, async () => {
    const f = await fixture();
    try {
      const result = run(f, { failure });
      assert.notEqual(result.status, 0);
      await unchangedRuntime(f);
      assert.equal(await readFile(path.join(f.panel, 'CodexImSuiteControlPanel.exe'), 'utf8'), 'old-panel');
      assert.equal((await calls(f)).some(item => item.type === 'clear' && item.value.roots.includes(f.panel)), false);
    } finally { await cleanup(f); }
  });
}

test('panel-only restores previous panel and receipt when live copy fails partway through', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture();
  try {
    const result = run(f, { failure: 'copy' });
    assert.notEqual(result.status, 0);
    await unchangedRuntime(f);
    assert.equal(await readFile(path.join(f.panel, 'CodexImSuiteControlPanel.exe'), 'utf8'), 'old-panel');
    assert.equal(await readFile(path.join(f.panel, 'wwwroot/index.html'), 'utf8'), 'old-web');
    assert.equal(await readFile(path.join(f.panel, 'control-panel-deployment-receipt.json'), 'utf8'), '{"old":true}');
  } finally { await cleanup(f); }
});

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fixturePanelHash = (executable, html) => sha256([
  `CodexImSuiteControlPanel.exe\n${sha256(executable).toUpperCase()}`,
  `wwwroot/index.html\n${sha256(html).toUpperCase()}`,
].join('\n'));

for (const variant of ['new', 'already-installed', 'copy-fails', 'different-existing']) {
  test(`prepared panel credential status companion: ${variant}`, { skip: process.platform !== 'win32' }, async () => {
    const f = await fixture();
    try {
      const candidate = path.join(f.root, 'tmp/reviewed/panel');
      const cli = 'mcp-credential-status-cli.mjs';
      const companionPath = path.join(f.root, 'tmp/reviewed', cli);
      const companionTarget = path.join(f.runtime, 'dist', cli);
      const companionBytes = 'export {}; // status fixture';
      await put(candidate, 'CodexImSuiteControlPanel.exe', 'prepared-panel');
      await put(candidate, 'wwwroot/index.html', 'prepared-web');
      await put(f.root, `tmp/reviewed/${cli}`, companionBytes);
      if (variant === 'already-installed' || variant === 'different-existing') {
        await put(f.runtime, `dist/${cli}`, variant === 'already-installed' ? companionBytes : 'unexpected-existing');
      }
      const result = run(f, {
        failure: variant === 'copy-fails' ? 'copy' : '',
        extra: [
          '-PreparedControlPanel', candidate,
          '-ExpectedControlPanelHash', fixturePanelHash('prepared-panel', 'prepared-web'),
          '-ExpectedPreviousControlPanelHash', fixturePanelHash('old-panel', 'old-web'),
          '-PreparedPanelCredentialStatus', companionPath,
          '-ExpectedPanelCredentialStatusHash', sha256(companionBytes),
        ],
      });
      await unchangedRuntime(f);
      const receipt = JSON.parse((await readFile(path.join(f.panel, 'control-panel-deployment-receipt.json'), 'utf8')).replace(/^\uFEFF/, ''));
      if (variant === 'copy-fails' || variant === 'different-existing') {
        assert.notEqual(result.status, 0);
        assert.deepEqual(receipt, { old: true });
        assert.equal(await readFile(path.join(f.panel, 'CodexImSuiteControlPanel.exe'), 'utf8'), 'old-panel');
        if (variant === 'copy-fails') await assert.rejects(readFile(companionTarget), { code: 'ENOENT' });
        else {
          assert.match(result.stderr, /refusing replacement/);
          assert.equal(await readFile(companionTarget, 'utf8'), 'unexpected-existing');
          assert.deepEqual(await calls(f), []);
        }
      } else {
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.equal(await readFile(companionTarget, 'utf8'), companionBytes);
        assert.equal(await readFile(path.join(f.panel, 'CodexImSuiteControlPanel.exe'), 'utf8'), 'prepared-panel');
        assert.deepEqual(receipt.credentialStatusCompanion, { path: companionTarget, sha256: sha256(companionBytes), created: variant === 'new' });
      }
      await assert.rejects(readFile(path.join(f.runtime, 'dist/mcp-credential-set-cli.mjs')), { code: 'ENOENT' });
    } finally { await cleanup(f); }
  });
}

test('panel-only rejects unsafe publish output before stopping or building anything', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture();
  try {
    const result = run(f, { output: f.runtime });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /publish output must be a child/);
    assert.deepEqual(await calls(f), []);
    await unchangedRuntime(f);
  } finally { await cleanup(f); }
});

test('default full sync retains runtime-wide gate, package builds and release fingerprints', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture();
  try {
    for (const entry of ['daemon.mjs', 'local-isolation-check-cli.mjs', 'model-api-control-cli.mjs',
      'mcp-credential-status-cli.mjs', 'mcp-credential-set-cli.mjs', 'isolated-mcp-worker.cjs',
      ...['CodexImSuite.WindowsIsolation.dll', 'CodexImSuite.WindowsIsolationHost.dll',
        'CodexImSuite.WindowsIsolationHost.deps.json', 'CodexImSuite.WindowsIsolationHost.runtimeconfig.json'].map(name => 'windows-isolation/' + name)]) {
      await put(f.root, 'packages/bridge-runtime/dist/' + entry, 'fixture');
    }
    const result = run(f, { panelOnly: false });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const events = await calls(f);
    const stop = events.findIndex(item => item.type === 'clear' && item.value.roots.includes(f.runtime));
    assert.ok(stop > events.findIndex(item => item.type === 'dotnet'));
    assert.deepEqual(events[stop].value.roots, [f.runtime, f.core, path.join(f.root, 'release/portable')]);
    assert.deepEqual(events.filter(item => item.type === 'npm').map(item => item.value), [['--workspace', 'packages/bridge-core', 'run', 'build'], ['--workspace', 'packages/bridge-runtime', 'run', 'build'], ['run', 'build']]);
    assert.equal(events.filter(item => item.type === 'fingerprint' && item.value === 'write').length, 2);
  } finally { await cleanup(f); }
});

test('default full sync refuses missing distribution files before stopping live processes', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture();
  try {
    const result = run(f, { panelOnly: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Incomplete Windows Runtime distribution/u);
    assert.equal((await calls(f)).some(item => item.type === 'clear' || item.type === 'copy'), false);
    await unchangedRuntime(f);
  } finally { await cleanup(f); }
});
