import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';

const roots = [];
const validator = fileURLToPath(new URL('../validate-extension-manifests.ps1', import.meta.url));
const manifest = {
  id: 'sampleMCP', displayName: 'sample', type: 'stdio', version: '1.0.0',
  compatibility: { protocol: 'extension-manifest/v1', suite: '>=0.2.0 <1.0.0' },
  category: 'mcp.test', optional: true, installState: 'external', source: 'npm:fixture', enabled: true,
  description: 'fixture', launcher: 'fixture-launcher', cwd: 'fixture-directory',
};
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-manifest-validation-'));
  roots.push(root);
  const config = path.join(root, 'config');
  const home = path.join(root, 'home');
  const overlay = path.join(home, 'extensions', 'manifests');
  for (const dir of ['mcp.d', 'skills.d', 'plugins.d', 'runtime.d', 'action-manifests.d']) fs.mkdirSync(path.join(config, dir), { recursive: true });
  fs.mkdirSync(path.join(overlay, 'mcp.d'), { recursive: true });
  const put = (directory, name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value), 'utf8');
  put(path.join(config, 'mcp.d'), 'sample.json', manifest);
  return { config, home, overlay, put };
}
function validate(f, strict = false) {
  const command = '$OutputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); & $env:CTI_TEST_VALIDATOR -ManifestRoot $env:CTI_TEST_MANIFEST_ROOT' + (strict ? ' -Strict' : '');
  return spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
    env: { ...process.env, CTI_HOME: f.home, CTI_TEST_VALIDATOR: validator, CTI_TEST_MANIFEST_ROOT: f.config },
  });
}
afterEach(() => { while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true }); });

test('package gate verifies the bundled files resolved from enabled built-in MCP manifests', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const root = path.dirname(f.config);
  const dir = path.join(f.config, 'mcp.d');
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts);
  const builtIn = { ...manifest, launcher: '${SUITE_ROOT}/scripts/launch.ps1',
    stopLauncher: '${SUITE_ROOT}\\scripts\\stop.ps1', installer: '../../scripts/install.ps1',
    source: '${SUITE_ROOT}/packages/local-tool' };
  f.put(dir, 'sample.json', builtIn);
  f.put(dir, 'disabled.json', { ...builtIn, enabled: false, launcher: '${SUITE_ROOT}/not-shipped.ps1' });
  f.put(dir, 'external.json', { ...manifest, launcher: '${USERPROFILE}/external.ps1' });
  fs.writeFileSync(path.join(scripts, 'launch.ps1'), '# fixture');
  fs.writeFileSync(path.join(scripts, 'install.ps1'), '# fixture');
  const check = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    '$ErrorActionPreference="Stop";[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=[Console]::OutputEncoding;$OutputEncoding=[Console]::OutputEncoding;. $env:CTI_TEST_SHARED;Assert-SuitePackagedMcpResources -PackageRoot $env:CTI_TEST_PACKAGE -Target fixture'], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true, env: { ...process.env, CTI_TEST_PACKAGE: root,
      CTI_TEST_SHARED: fileURLToPath(new URL('../shared.ps1', import.meta.url)) },
  });
  const missing = check();
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /sample\.json: source/u);
  assert.match(missing.stderr, /sample\.json: stopLauncher/u);
  assert.doesNotMatch(missing.stderr, /disabled\.json|external\.json/u);
  fs.mkdirSync(path.join(root, 'packages', 'local-tool'), { recursive: true });
  fs.writeFileSync(path.join(scripts, 'stop.ps1'), '# fixture');
  const complete = check();
  assert.equal(complete.status, 0, complete.stderr);
});

test('allows a launcher-free MCP only with a valid primary-projection stdio declaration', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const directory = path.join(f.config, 'mcp.d');
  const { launcher: _omitted, ...withoutLauncher } = manifest;
  const isolation = { schema: 'cti-mcp-isolation/v1', runtime: 'node', cwdMode: 'turn_primary',
    entryPoint: 'server/entry.cjs', roots: [{ sourceDirectory: 'fixture', targetDirectory: 'server' }] };
  f.put(directory, 'sample.json', { ...withoutLauncher, isolation });
  const isolated = validate(f);
  assert.equal(isolated.status, 0, isolated.stderr);
  for (const value of [
    { ...withoutLauncher, isolation: { ...isolation, cwdMode: undefined } },
    { ...withoutLauncher, type: 'http', isolation, healthCheck: { url: 'http://127.0.0.1' } },
  ]) {
    f.put(directory, 'sample.json', value);
    const requiresLauncher = validate(f);
    assert.equal(requiresLauncher.status, 1);
    assert.match(requiresLauncher.stderr, /MCP manifest must declare launcher/u);
  }
});

test('validates an exact-ID installed override without modifying either manifest', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const directory = path.join(f.overlay, 'mcp.d');
  f.put(directory, 'sample.json', { ...manifest, enabled: false });
  const before = fs.readFileSync(path.join(directory, 'sample.json'));
  const result = validate(f);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /installed overlay overrides suite definition/);
  assert.deepEqual(fs.readFileSync(path.join(directory, 'sample.json')), before);
});

test('global registration skips managed credentials across an override and does not expand secrets into argv', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const root = path.dirname(f.config);
  const scripts = path.join(root, 'scripts');
  const userProfile = path.join(root, 'user');
  fs.mkdirSync(scripts);
  fs.mkdirSync(path.join(userProfile, '.claude-to-im'), { recursive: true });
  fs.writeFileSync(path.join(userProfile, '.claude-to-im', 'config.env'), 'FIXTURE_TOKEN=legacy-fixture-private\n');
  fs.writeFileSync(path.join(root, 'suite.manifest.json'), '{}');
  for (const name of ['register-external-mcps.ps1', 'shared.ps1']) {
    fs.copyFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), path.join(scripts, name));
  }
  fs.writeFileSync(path.join(scripts, 'validate-extension-manifests.ps1'), '# validation is covered separately');
  fs.writeFileSync(path.join(scripts, 'fixture.ps1'), '# registration must not launch the service');
  const launcher = '${SUITE_ROOT}/scripts/fixture.ps1';
  f.put(path.join(f.config, 'mcp.d'), 'sample.json', { ...manifest, launcher, requiredEnvironment: ['FIXTURE_TOKEN'] });
  f.put(path.join(f.overlay, 'mcp.d'), 'older.json', { ...manifest, launcher });
  f.put(path.join(f.config, 'mcp.d'), 'ordinary.json', { ...manifest, id: 'ordinaryMCP', launcher,
    env: { QUERY: '${FIXTURE_TOKEN}:%FIXTURE_TOKEN%' } });
  const output = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    '$OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::InputEncoding=$OutputEncoding;[Console]::OutputEncoding=$OutputEncoding;' +
    'function codex { if ($args[1] -eq "add") { Write-Output ($args -join " ") } }; & $env:CTI_TEST_REGISTER'], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true, env: { ...process.env, CTI_HOME: f.home, USERPROFILE: userProfile,
      CTI_TEST_REGISTER: path.join(scripts, 'register-external-mcps.ps1'), FIXTURE_TOKEN: 'user-fixture-private' },
  });
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /skip sampleMCP because its credentials are managed by Bridge Runtime/u);
  assert.match(output.stdout, /mcp add ordinaryMCP --env QUERY=\$\{FIXTURE_TOKEN\}:%FIXTURE_TOKEN%/u);
  assert.doesNotMatch(output.stdout + output.stderr, /mcp add sampleMCP|fixture-private/u);
});

test('continues rejecting duplicate IDs inside a single source directory', { skip: process.platform !== 'win32' }, () => {
  const f = fixture(); f.put(path.join(f.config, 'mcp.d'), 'duplicate.json', manifest);
  const result = validate(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /duplicate id/);
});

test('rejects case-ambiguous installed IDs and duplicate overlay definitions', { skip: process.platform !== 'win32' }, () => {
  for (const scenario of ['case', 'duplicate']) {
    const f = fixture(); const directory = path.join(f.overlay, 'mcp.d');
    f.put(directory, 'sample.json', { ...manifest, id: scenario === 'case' ? 'SAMPLEmcp' : manifest.id });
    if (scenario === 'duplicate') f.put(directory, 'other.json', manifest);
    const result = validate(f);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /duplicate id/);
  }
});

test('still validates the schema of the selected installed override', { skip: process.platform !== 'win32' }, () => {
  const f = fixture(); f.put(path.join(f.overlay, 'mcp.d'), 'sample.json', { ...manifest, type: 'unknown' });
  const result = validate(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /type 'unknown' is invalid/);
});

test('validates disabled overlay protocols without requiring their local installation', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const directory = path.join(f.overlay, 'mcp.d');
  f.put(directory, 'sample.json', { ...manifest, enabled: false, compatibility: { protocol: 'invalid', suite: '*' } });
  const result = validate(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /compatibility.protocol/);
  f.put(directory, 'sample.json', { ...manifest, enabled: false, installState: 'bundled', source: 'Z:/missing-fixture' });
  const disabled = validate(f);
  assert.equal(disabled.status, 0, disabled.stderr);
});

test('strict validation continues treating override warnings as failures', { skip: process.platform !== 'win32' }, () => {
  const f = fixture(); f.put(path.join(f.overlay, 'mcp.d'), 'sample.json', manifest);
  const result = validate(f, true);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Strict manifest validation failed/);
});

test('rejects duplicate IDs across extension families', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const directory = path.join(f.overlay, 'plugins.d'); fs.mkdirSync(directory, { recursive: true });
  f.put(directory, 'sample.json', { ...manifest, type: 'plugin' });
  const result = validate(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /duplicate id/);
});

test('validates optional isolation metadata with the shared Runtime contract', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const isolation = { schema: 'cti-mcp-isolation/v1', runtime: 'node', entryPoint: 'server/server.cjs',
    roots: [{ sourceDirectory: '${SUITE_ROOT}/server-bundle', targetDirectory: 'server' }],
    arguments: ['literal/token\\value', { bundlePath: 'server/config.json' }, { workspacePath: 'input/file.txt' }] };
  const file = path.join(f.config, 'mcp.d', 'sample.json');
  fs.writeFileSync(file, JSON.stringify({ ...manifest, isolation }), 'utf8');
  const before = fs.readFileSync(file);
  const result = validate(f);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(file), before);
  for (const invalid of [
    { ...isolation, runtime: 'host' },
    { ...isolation, owner: true },
    { ...isolation, roots: [...isolation.roots, { sourceDirectory: 'other', targetDirectory: 'server/nested' }] },
    { ...isolation, arguments: [{ bundlePath: '../escape' }] },
  ]) {
    // Disabled installed definitions still cannot smuggle invalid isolation metadata.
    f.put(path.join(f.overlay, 'mcp.d'), 'sample.json', { ...manifest, enabled: false, isolation: invalid });
    const failure = validate(f);
    assert.equal(failure.status, 1, failure.stderr);
    assert.match(failure.stderr, /invalid isolation metadata/);
  }
});
