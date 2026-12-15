import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const sourceDir = path.resolve(import.meta.dirname, '..');
const options = { skip: process.platform !== 'win32', timeout: 120_000 };
const daemon = 'dist/daemon.mjs';
const panel = 'dist/control-panel/CodexImSuiteControlPanel.exe';

async function put(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data, 'utf8');
}

// No daemon, watcher, platform API, service query or real user directory is involved.
// Files represent service ownership and permit a failure only for the requested image.
const service = String.raw`
$serviceFile = Join-Path $PSScriptRoot 'service.pid'
$serviceTrace = Join-Path $PSScriptRoot 'lifecycle.log'
function Get-UpdateBusyReason([bool]$includesPanel) {
    $other = Get-FleetBusyReason
    if ($other) { return $other }
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'busy')) { return '有任务正在执行。' }
    return ''
}
function Get-BridgeProof {
    $number = [int][IO.File]::ReadAllText($serviceFile)
    if ($number -lt 1) { throw 'fixture service is stopped' }
    return @{ healthy=$true; pid=$number; supervisor=$number+1; ws='connected'; scheduledReady=$true; loaded=$true }
}
function Assert-BridgeStopped {
    if ([int][IO.File]::ReadAllText($serviceFile)) { throw 'fixture service is running' }
}
function Invoke-BridgeLifecycle([string]$operation) {
    $image = [IO.File]::ReadAllText($daemonFile)
    [IO.File]::AppendAllText($serviceTrace, $operation + ':' + $image + [Environment]::NewLine)
    if ($operation -eq 'stop') {
        $null = Get-BridgeProof
        [IO.File]::WriteAllText($serviceFile, '0')
    } elseif ($operation -eq 'start') {
        Assert-BridgeStopped
        $failure = Join-Path $PSScriptRoot 'reject-image'
        if ((Test-Path -LiteralPath $failure) -and [IO.File]::ReadAllText($failure) -ceq $image) { throw 'fixture new service startup failed' }
        [IO.File]::WriteAllText($serviceFile, [string](100 + [IO.File]::ReadAllLines($serviceTrace).Length))
    } else { throw 'unknown fixture operation' }
}
function Wait-UpdateHealth($old) {
    $now = Get-BridgeProof
    if ($old.pid -eq $now.pid) { throw 'fixture instance was not replaced' }
    return $now
}
function Get-UpdateProtection { return Get-SafeHash (Join-Path $stateRoot 'config.env') }
`;

async function fixture(t) {
  const base = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(base, 'cti-lifecycle-'));
  assert.equal(path.dirname(await realpath(root)), base);
  assert.match(path.basename(root), /^cti-lifecycle-[a-zA-Z0-9]+$/u);
  t.after(async () => {
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  const profile = path.join(root, 'profile');
  const state = path.join(profile, '.claude-to-im');
  const runtime = path.join(profile, '.codex', 'skills', 'claude-to-im');
  const local = path.join(root, 'local');
  const store = path.join(local, 'CodexImSuite', 'updates');
  const entry = path.join(root, 'suite-update.ps1');
  for (const target of [profile, state, runtime, local, store, entry]) {
    assert.ok(path.isAbsolute(target) && target.startsWith(root + path.sep));
  }
  await mkdir(local);
  await put(path.join(state, 'config.env'), 'fixture-preserved');
  await put(path.join(runtime, daemon), 'previous');
  await put(path.join(runtime, panel), 'panel-previous');
  await put(path.join(runtime, 'node_modules/@openai/codex-sdk/package.json'), '{"version":"0.1.0"}');
  await put(path.join(runtime, 'node_modules/@openai/codex-win32-x64/package.json'), '{"version":"0.2.0-win32-x64"}');
  await put(path.join(root, 'service.pid'), '100');
  for (const name of ['suite-update-engine.ps1', 'live-reviewed-deployment.ps1']) {
    await copyFile(path.join(sourceDir, name), path.join(root, name));
  }
  const lifecycle = await readFile(path.join(sourceDir, 'suite-update-lifecycle.ps1'), 'utf8');
  await put(path.join(root, 'suite-update-lifecycle.ps1'), lifecycle + '\n' + service);
  const ps = value => "'" + value.replaceAll("'", "''") + "'";
  let source = await readFile(path.join(sourceDir, 'suite-update.ps1'), 'utf8');
  const nonce = randomUUID();
  const replaceOnce = (before, after) => {
    assert.equal(source.split(before).length, 2, 'Test adapter lost its fixed anchor: ' + before);
    source = source.replace(before, () => after);
  };
  replaceOnce("$profileDir=[Environment]::GetFolderPath('UserProfile')", '$profileDir=' + ps(profile));
  source = source.replaceAll("[Environment]::GetFolderPath('LocalApplicationData')", () => ps(local));
  replaceOnce('Local\\CodexImSuiteExecutionRecovery', 'Local\\SuiteFixtureRecovery-' + nonce);
  replaceOnce('Local\\CodexImSuiteUpdateWatcher', 'Local\\SuiteFixtureWatcher-' + nonce);
  // Drive the real Watch command deterministically below, without orphaning a child at test exit.
  const waiter = source.match(/function Start-Waiter\s*\{[\s\S]*?\n\}/u)?.[0];
  assert.ok(waiter?.includes('Watch'));
  replaceOnce(waiter, "function Start-Waiter { [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'wake'), 'Watch') }");
  replaceOnce('$env:CTI_HOME=$stateRoot', [
    'if ($PSScriptRoot -ine ' + ps(root) + ' -or $stateRoot -ine ' + ps(state) + ' -or $runtimeRoot -ine ' + ps(runtime) + ' -or',
    '    $storeRoot -ine ' + ps(store) + ' -or $env:CTI_HOME -ine $stateRoot) { throw "test target mismatch" }',
    '$env:CTI_HOME=$stateRoot',
  ].join('\n'));
  assert.doesNotMatch(source, /GetFolderPath|Start-Process|Diagnostics\.Process\]::Start|Get-CimInstance|env:USERPROFILE|env:LOCALAPPDATA/iu);
  await put(entry, source);
  assert.equal(await realpath(entry), entry);
  assert.equal(await readFile(entry, 'utf8'), source);
  const run = async (action, args = []) => {
    const { stdout } = await execute('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', entry, '-Action', action, ...args], {
      windowsHide: true, cwd: root, encoding: 'utf8', timeout: 90_000, maxBuffer: 256 * 1024,
      env: { ...process.env, CTI_HOME: state, CODEX_HOME: path.join(profile, '.codex') },
    });
    return stdout.trim() ? JSON.parse(stdout) : undefined;
  };
  const publish = async (version, channel, image, panelOnly = false) => {
    const pkg = path.join(root, 'inputs', version);
    const entries = [[daemon, 'previous', image], [panel, 'panel-previous', 'panel-' + image]];
    if (panelOnly) entries.shift();
    const manifest = JSON.stringify({ schema: 'suite-update/v1', channel, version, notes: '已核验的离线更新 ' + image,
      files: entries.map(([file, before, after]) => ({ path: file, before: digest(before), after: digest(after) })) });
    await put(path.join(pkg, 'manifest.json'), manifest);
    for (const [name, , content] of entries) await put(path.join(pkg, 'payload', name), content);
    const hash = digest(manifest);
    await run('Publish', ['-PackageRoot', pkg, '-ExpectedManifestHash', hash]);
    assert.equal(await readFile(path.join(store, 'packages', hash, 'manifest.json'), 'utf8'), manifest);
    const protectedCatalog = await readFile(path.join(store, 'catalog.dpapi'), 'utf8');
    assert.match(protectedCatalog, /^[A-Za-z0-9+/]+=*$/u);
    assert.ok(!Buffer.from(protectedCatalog, 'base64').includes(Buffer.from(hash)));
    return hash;
  };
  const assertInstallation = async image => {
    assert.equal(await readFile(path.join(runtime, daemon), 'utf8'), image);
    assert.equal(await readFile(path.join(runtime, panel), 'utf8'), 'panel-' + image);
    assert.equal(await readFile(path.join(state, 'config.env'), 'utf8'), 'fixture-preserved');
    assert.ok(Number(await readFile(path.join(root, 'service.pid'), 'utf8')) > 0);
  };
  return { root, runtime, store, run, publish, assertInstallation };
}

const reviewedCli = process.env.CTI_TEST_CLI_BUNDLE;
test('a running or unverifiable sibling blocks the switch before the primary is stopped', options, async t => {
  const { root, run, publish, assertInstallation } = await fixture(t);
  const hash = await publish('2.0.6', 'preview', 'candidate');
  const pin = ['-ExpectedManifestHash', hash];
  const folder = path.join(root, 'profile', '.claude-to-im', 'bot-instances');
  await put(path.join(folder, '1'.repeat(32), 'runtime', 'status.json'), '{"pid":2147483647,"running":true}');
  const live = path.join(folder, '2'.repeat(32), 'runtime');
  for (const [name, data, error] of [
    ['bridge.pid', String(process.pid), /其他机器人仍在运行/u],
    ['bridge-supervisor.pid', String(process.pid), /其他机器人仍在运行/u],
    ['scheduled-task-control/ready.json', JSON.stringify({ pid:process.pid }), /其他机器人仍在运行/u],
    ['status.json', JSON.stringify({ pid:process.pid, running:true }), /其他机器人仍在运行/u],
    ['bridge-runtime-audit.json', '{"pid":1,"pid":2147483647}', /状态无法核实/u],
    ['bridge.pid', 'not-a-pid', /状态无法核实/u],
    ['status.json', '{"running":true}', /状态无法核实/u],
  ]) {
    const file = path.join(live, name);
    await put(file, data);
    await assert.rejects(run('Apply', pin), error);
    await assertInstallation('previous');
    assert.ok(!(await readdir(root)).includes('lifecycle.log'));
    await rm(file);
  }
  assert.equal((await run('Apply', pin)).action, 'Apply');
  await put(path.join(live, 'bridge.pid'), String(process.pid));
  await assert.rejects(run('Rollback', pin), /其他机器人仍在运行/u);
  await assertInstallation('candidate');
});

test('3.1 upgrades a legacy CLI in place, detects helper drift and rolls back to a single exe', {
  skip: options.skip || !reviewedCli, timeout: 270_000,
}, async t => {
  const { root, runtime, run, publish, assertInstallation } = await fixture(t);
  const vendor = 'desktop-cli/0.177.4/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/';
  const primary = vendor + 'bin/codex.exe';
  const helper = vendor + 'bin/codex-code-mode-host.exe';
  const names = [primary, helper, vendor+'codex-package.json', vendor+'codex-path/rg.exe',
    vendor+'codex-resources/codex-command-runner.exe', vendor+'codex-resources/codex-windows-sandbox-setup.exe'];
  const copy = async (target, name) => {
    await mkdir(path.dirname(path.join(target, name)), { recursive: true });
    await copyFile(path.join(reviewedCli, name), path.join(target, name));
  };
  await put(path.join(runtime, 'node_modules/@openai/codex-sdk/package.json'), '{"name":"@openai/codex-sdk","version":"0.132.0"}');
  await copy(runtime, primary);
  const old = await publish('3.0.1', 'preview', 'old');
  await run('Apply', ['-ExpectedManifestHash', old]);
  const candidate = path.join(root, 'candidate');
  const pkg = path.join(root, 'new-package');
  await put(path.join(candidate, daemon), 'new');
  await put(path.join(candidate, panel), 'panel-new');
  await put(path.join(candidate, 'dist/control-panel/wwwroot/index.html'), 'new-index');
  for (const name of names) await copy(candidate, name);
  const { stdout } = await execute('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(sourceDir, 'new-suite-update.ps1'),
    '-Channel','preview','-Version','3.1.0','-Notes','fixture','-BaselineRoot',runtime,'-CandidateRoot',candidate,'-OutputRoot',pkg],
  { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 90_000 });
  const bytes = await readFile(path.join(pkg, 'manifest.json'));
  const files = JSON.parse(bytes).files.filter(f => f.path.startsWith('desktop-cli/'));
  assert.deepEqual(files.map(f => f.path).sort(), names.sort());
  const exe = files.find(f => f.path === primary);
  assert.equal(exe.before, exe.after);
  assert.equal(files.filter(f => f.before === null).length, 5);
  assert.ok(stdout);
  const pin = ['-ExpectedManifestHash', digest(bytes)];
  await run('Publish', ['-PackageRoot', pkg, ...pin]);
  assert.equal((await run('Check', pin)).available, '3.1.0');
  await run('Apply', pin);
  await assertInstallation('new');
  assert.equal((await run('Verify', pin)).healthy, true);
  await put(path.join(runtime, helper), 'drift');
  assert.equal((await run('Status')).canRollback, false);
  await assert.rejects(run('Verify', pin), /Unexpected after/u);
  await copy(runtime, helper);
  assert.equal((await run('Status')).cli, '0.177.4');
  await run('Rollback', pin);
  await assertInstallation('old');
  assert.equal((await run('Verify', ['-ExpectedManifestHash', old])).healthy, true);
  for (const name of names.filter(n => n !== primary)) {
    await assert.rejects(readFile(path.join(runtime, name)), { code: 'ENOENT' });
  }
  assert.equal((await run('Status')).current, '3.0.1');
});

test('group ceilings block downgrading to a daemon which cannot enforce them', options, async t => {
  const { root, run, publish, assertInstallation } = await fixture(t);
  const hash = await publish('3.0.0', 'preview', 'group-capable');
  const pin = ['-ExpectedManifestHash', hash];
  await run('Apply', pin);
  const limits = path.join(root, 'profile', '.claude-to-im', 'data', 'feishu-group-permissions.json');
  await put(limits, JSON.stringify({ protocol: 'cti-feishu-group-permissions/v1', groups: [{ chatId: 'oc_group', denied: ['tools'], members: [] }] }));
  await assert.rejects(run('Rollback', pin), /目标版本不能执行群聊限制/u);
  await assertInstallation('group-capable');
  await put(limits, JSON.stringify({ protocol: 'cti-feishu-group-permissions/v1', groups: [] }));
  assert.equal((await run('Rollback', pin)).action, 'Rollback');
});

test('panel-only switch and rollback keep the original daemon and supervisor running', options, async t => {
  const { root, run, publish, assertInstallation } = await fixture(t);
  const hash = await publish('2.0.2', 'preview', 'ui', true);
  for (const op of ['Apply', 'Rollback']) {
    const change = await run(op, ['-ExpectedManifestHash', hash]);
    assert.equal(change.previous.pid, change.active.pid);
    assert.equal(change.active.pid, 100);
    assert.equal(change.before, change.after);
  }
  assert.ok(!(await readdir(root)).includes('lifecycle.log'));
  await assertInstallation('previous');
});

test('local catalog publishes, checks, applies, verifies and rolls back a pinned release', options, async t => {
  const { run, store, publish, assertInstallation } = await fixture(t);
  const hash = await publish('2.0.1', 'preview', 'candidate');
  const offer = await run('Check');
  assert.equal(offer.available, '2.0.1');
  assert.equal(offer.availableHash, hash);
  assert.equal(offer.currentHash, '');
  assert.equal(offer.transition, false);
  assert.deepEqual(offer.components.sort(), ['Bridge', '控制面板'].sort());
  await assertInstallation('previous');
  await assert.rejects(run('Apply', ['-ExpectedManifestHash', '0'.repeat(64)]), /版本已变化/u);
  await assert.rejects(run('Idle', ['-ExpectedManifestHash', '0'.repeat(64)]), /版本已变化/u);
  const change = await run('Apply', ['-ExpectedManifestHash', hash]);
  assert.equal(change.action, 'Apply');
  assert.equal(change.hash, hash);
  assert.notEqual(change.previous.pid, change.active.pid);
  assert.equal(change.after, digest('candidate'));
  await assertInstallation('candidate');
  assert.equal((await run('Verify')).healthy, true);
  const active = await run('Status');
  assert.equal(active.current, '2.0.1');
  assert.equal(active.currentHash, hash);
  assert.equal(active.available, '');
  assert.equal(active.availableHash, '');
  assert.equal(active.canRollback, true);
  await assert.rejects(run('Rollback', ['-ExpectedManifestHash', '0'.repeat(64)]), /版本已变化/u);
  await assertInstallation('candidate');
  assert.equal((await run('Rollback', ['-ExpectedManifestHash', hash])).action, 'Rollback');
  await assertInstallation('previous');
  const restored = await run('Status');
  assert.equal(restored.canRollback, false);
  assert.equal(restored.automatic, false);
  assert.equal(restored.available, '2.0.1');
  assert.equal((await readdir(store)).filter(name => /^health-.*\.json$/u.test(name)).length, 2);
});

test('a failed new service start restores both images and the old service without advancing history', options, async t => {
  const { root, store, run, publish, assertInstallation } = await fixture(t);
  const hash = await publish('2.0.2', 'preview', 'faulty');
  await put(path.join(root, 'reject-image'), 'faulty');
  await assert.rejects(run('Apply', ['-ExpectedManifestHash', hash]), /fixture new service startup failed/u);
  await assertInstallation('previous');
  assert.deepEqual((await readFile(path.join(root, 'lifecycle.log'), 'utf8')).trim().split(/\r?\n/u),
    ['stop:previous', 'start:faulty', 'start:previous']);
  const status = await run('Status');
  assert.equal(status.canRollback, false);
  assert.equal(status.automatic, false);
  assert.equal(status.available, '2.0.2');
  assert.match(status.message, /已确认原版本仍在运行/u);
  const receipt = JSON.parse(await readFile(path.join(store, 'backups', hash, 'attempt-000001', 'rolled-back.json'), 'utf8'));
  assert.equal(receipt.manifestHash, hash);
  assert.equal(receipt.phase, 'rolled-back');
});

test('a failed rollback start recovers the running release from its offline backup', options, async t => {
  const { root, store, run, publish, assertInstallation } = await fixture(t);
  const hash = await publish('2.0.5', 'preview', 'current');
  const pin = ['-ExpectedManifestHash', hash];
  await run('Apply', pin);
  // Recovery must use the saved working image even if the publication is now unusable.
  await put(path.join(store, 'packages', hash, 'payload', daemon), 'invalid publication');
  await put(path.join(root, 'reject-image'), 'previous');
  await assert.rejects(run('Rollback', pin), /fixture new service startup failed/u);
  await assertInstallation('current');
  const status = await run('Status');
  assert.equal(status.current, '2.0.5');
  assert.equal(status.transition, false);
  assert.equal(status.currentHash, hash);
  assert.equal(status.canRollback, true);
  assert.equal(status.automatic, false);
  assert.match(status.message, /已确认原版本仍在运行/u);
  assert.equal((await run('Verify', pin)).healthy, true);
  assert.deepEqual((await readFile(path.join(root, 'lifecycle.log'), 'utf8')).trim().split(/\r?\n/u),
    ['stop:previous', 'start:current', 'stop:current', 'start:previous', 'start:current']);
  await rm(path.join(root, 'reject-image'));
  assert.equal((await run('Rollback', pin)).action, 'Rollback');
  await assertInstallation('previous');
});

test('busy work blocks switching; cancelling pending work prevents a late wake, and channels keep separate offers', options, async t => {
  const { root, run, publish, assertInstallation } = await fixture(t);
  const stable = await publish('2.0.3', 'stable', 'stable-image');
  assert.equal((await run('Status')).available, '');
  await publish('2.0.4', 'preview', 'preview-image');
  assert.equal((await run('Status')).available, '2.0.4');
  await run('Stable');
  assert.equal((await run('Status')).available, '2.0.3');
  await put(path.join(root, 'busy'), '1');
  await assert.rejects(run('Apply', ['-ExpectedManifestHash', stable]), /有任务正在执行/u);
  await run('Idle', ['-ExpectedManifestHash', stable]);
  const pending = await run('Status');
  assert.ok(pending.busy && pending.pending);
  assert.equal(await readFile(path.join(root, 'wake'), 'utf8'), 'Watch');
  await run('Cancel');
  await rm(path.join(root, 'busy'));
  await run('Watch');
  assert.equal((await run('Status')).pending, '');
  await assertInstallation('previous');
  await run('Preview');
  await run('AutoOn');
  const automatic = await run('Status');
  assert.ok(automatic.automatic && automatic.pending);
  await run('Watch');
  await assertInstallation('preview-image');
  const done = await run('Status');
  assert.equal(done.current, '2.0.4');
  assert.equal(done.pending, '');
  await run('Stable');
  assert.equal((await run('Status')).available, '');
});
