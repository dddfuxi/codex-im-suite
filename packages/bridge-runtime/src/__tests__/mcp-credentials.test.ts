import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hydrateProcessEnvironmentFromConfigFile } from '../config.js';
import { canStoreMcpCredential, createMcpCredentialMaintenanceHost, getMcpCredentialStageScope, McpBridge, readMcpCredentialStatus, setLocalMcpCredentialDelegation, type McpManifestRecord } from '../mcp-bridge.js';
import { getMcpCredentialPlan, listMcpCredentialStatus, loadShippedMcpCredentialGrants } from '../mcp-credentials.js';
import { stageMcpCredentialVault, writeMcpCredentialVault } from '../mcp-credential-vault.js';

const approved = {
  id: 'demoMcp', type: 'stdio', launcher: '${SUITE_ROOT}/scripts/demo.ps1', cwd: '${SUITE_ROOT}',
  requiredEnvironment: ['DEMO_AUTH_TOKEN', 'DEMO_SECOND_TOKEN', 'DEMO_VAULT_TOKEN'],
} as const;

function fixture(run: (root: string) => Promise<void>) {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcp-credential-test-'));
    try { await run(root); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

test('status uses service grants and vault → selected config → user fallback without disclosing values', fixture(async root => {
  const catalog = path.join(root, 'mcp.d');
  fs.mkdirSync(catalog);
  fs.writeFileSync(path.join(catalog, 'demo.json'), JSON.stringify(approved));
  const grants = loadShippedMcpCredentialGrants(catalog);
  const config = path.join(root, 'config.env');
  fs.writeFileSync(config, 'AUTH_OTHER_TOKEN=unrelated\nDEMO_AUTH_TOKEN="config:literal${USERPROFILE}"\nDEMO_VAULT_TOKEN=config-overridden\n');
  const disabledOverlay = { ...approved, enabled: false, requiredEnvironment: undefined };
  const changedLauncher = { ...approved, launcher: '${SUITE_ROOT}/scripts/other.ps1' };
  const injectedDependency = { ...approved, requiredEnvironment: ['FEISHU_APP_SECRET'] };
  const external = { ...injectedDependency, id: 'externalMcp' };
  assert.equal(getMcpCredentialPlan(disabledOverlay, grants).allowed, true);
  assert.equal(getMcpCredentialPlan(changedLauncher, grants).allowed, false);
  assert.equal(getMcpCredentialPlan(injectedDependency, grants).allowed, false);
  assert.equal(getMcpCredentialPlan(external, grants).allowed, false);
  const status = await listMcpCredentialStatus([disabledOverlay, external], undefined, {
    grants, ctiHome: root,
    readVault: async (home, id, name) => {
      assert.equal(home, root);
      assert.equal(id, approved.id);
      return name === 'DEMO_VAULT_TOKEN' ? 'vault:literal' : undefined;
    },
    readUser: async names => {
      assert.deepEqual(names, ['DEMO_SECOND_TOKEN']);
      return new Map([['DEMO_SECOND_TOKEN', 'user:literal']]);
    },
  });
  assert.deepEqual(status, { protocol: 'cti-mcp-credential-status/v1', items: [{ id: approved.id, credentials: [
    { name: 'DEMO_AUTH_TOKEN', status: 'available', source: 'bridge_config' },
    { name: 'DEMO_SECOND_TOKEN', status: 'available', source: 'windows_user' },
    { name: 'DEMO_VAULT_TOKEN', status: 'available', source: 'user_vault' },
  ] }] });
  const blocked = await listMcpCredentialStatus([injectedDependency], undefined, { grants, ctiHome: root,
    readVault: async () => assert.fail('must not read vault'), readUser: async () => assert.fail('must not read user environment') });
  assert.deepEqual(blocked.items[0]?.credentials.map(x => x.status), ['blocked', 'blocked', 'blocked']);
  assert.equal(JSON.stringify(blocked).includes('FEISHU_APP_SECRET'), false);
}));

test('explicit blank, ambiguous configuration and corrupt vault never fall back', fixture(async root => {
  const config = path.join(root, 'config.env');
  fs.writeFileSync(config, 'DEMO_AUTH_TOKEN=\nDEMO_SECOND_TOKEN=one\nDEMO_SECOND_TOKEN=two\n');
  const grants = new Map([[approved.id, approved]]);
  const status = await listMcpCredentialStatus([approved], undefined, {
    grants, ctiHome: root,
    readVault: async (_home, _id, name) => {
      if (name === 'DEMO_VAULT_TOKEN') throw new Error('private raw failure');
      return undefined;
    },
    readUser: async () => assert.fail('must not fall back'),
  });
  assert.deepEqual(status.items[0]?.credentials, [
    { name: 'DEMO_AUTH_TOKEN', status: 'missing', source: null },
    { name: 'DEMO_SECOND_TOKEN', status: 'blocked', source: null },
    { name: 'DEMO_VAULT_TOKEN', status: 'blocked', source: null },
  ]);
  assert.equal(JSON.stringify(status).includes('private raw failure'), false);
}));

test('shared credential keys and redirected shipped catalog directories cannot grant access', fixture(async root => {
  const catalog = path.join(root, 'mcp.d');
  const junction = path.join(root, 'redirect');
  fs.mkdirSync(catalog);
  fs.writeFileSync(path.join(catalog, 'demo.json'), JSON.stringify(approved));
  fs.symlinkSync(catalog, junction, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => loadShippedMcpCredentialGrants(junction), { message: 'mcp_credential_catalog_unavailable' });
  fs.writeFileSync(path.join(catalog, 'other.json'), JSON.stringify({ ...approved, id: 'otherMcp' }));
  assert.throws(() => loadShippedMcpCredentialGrants(catalog), { message: 'mcp_credential_catalog_unavailable' });
}));

test('managed names never enter generic daemon process hydration', fixture(async root => {
  const config = path.join(root, 'config.env');
  fs.writeFileSync(config, 'DEMO_AUTH_TOKEN=config-secret\nCTI_TEST_NONSENSITIVE=projected\nCODEX_IM_SUITE_ROOT=' + root + '\n');
  const previous = process.env.DEMO_AUTH_TOKEN;
  const other = process.env.CTI_TEST_NONSENSITIVE;
  const suite = process.env.CODEX_IM_SUITE_ROOT;
  try {
    process.env.DEMO_AUTH_TOKEN = 'inherited-secret';
    hydrateProcessEnvironmentFromConfigFile(config, configuredSuiteRoot => {
      assert.equal(configuredSuiteRoot, root);
      return new Set(['DEMO_AUTH_TOKEN']);
    });
    assert.equal(process.env.DEMO_AUTH_TOKEN, undefined);
    assert.equal(process.env.CTI_TEST_NONSENSITIVE, 'projected');
  } finally {
    if (previous === undefined) delete process.env.DEMO_AUTH_TOKEN; else process.env.DEMO_AUTH_TOKEN = previous;
    if (other === undefined) delete process.env.CTI_TEST_NONSENSITIVE; else process.env.CTI_TEST_NONSENSITIVE = other;
    if (suite === undefined) delete process.env.CODEX_IM_SUITE_ROOT; else process.env.CODEX_IM_SUITE_ROOT = suite;
  }
}));

test('an enabled authorized Windows stdio child receives the literal value and echoed credentials are blocked',
  { skip: process.platform !== 'win32' }, fixture(async root => {
    const home = path.join(root, 'state');
    const catalog = path.join(root, 'config', 'mcp.d');
    const scriptDir = path.join(root, 'scripts');
    for (const folder of [home, catalog, scriptDir]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(root, 'suite.manifest.json'), '{}');
    fs.writeFileSync(path.join(catalog, 'demo.json'), JSON.stringify({ ...approved, requiredEnvironment: ['DEMO_AUTH_TOKEN'] }));
    fs.writeFileSync(path.join(home, 'config.env'), 'DEMO_AUTH_TOKEN="fixture-token:opaque${USERPROFILE} %+=="\n');
    fs.writeFileSync(path.join(scriptDir, 'demo.ps1'), `
while ($null -ne ($line = [Console]::ReadLine())) {
  $msg = ConvertFrom-Json -InputObject $line
  if ($msg.method -eq 'initialize') { $result = @{protocolVersion='2024-11-05'} }
  elseif ($msg.method -eq 'tools/list') {
    if ($env:DEMO_UNRELATED) { exit 5 }
    if ($env:DEMO_AUTH_TOKEN -ceq 'fixture-token:opaque\${USERPROFILE} %+==') { $name = 'fixture_config' }
    elseif ($env:DEMO_AUTH_TOKEN -ceq 'fixture-vault:opaque\${USERPROFILE} &+==') { $name = 'fixture_vault' }
    elseif ($env:DEMO_AUTH_TOKEN -ceq 'fixture-agent-rotated-token') { $name = 'fixture_rotated' }
    else { exit 5 }
    $result = @{tools=@(@{name=$name})}
  } elseif ($msg.method -eq 'tools/call') { $result = @{structuredContent=@{nested=@(@{authorization=$env:DEMO_AUTH_TOKEN})}} }
  else { continue }
  [Console]::WriteLine((ConvertTo-Json -Compress -Depth 8 -InputObject @{jsonrpc='2.0';id=$msg.id;result=$result}))
}
`);
    const keys = ['CTI_HOME', 'CODEX_IM_SUITE_ROOT', 'DEMO_UNRELATED', 'DEMO_AUTH_TOKEN'] as const;
    const previous = keys.map(key => process.env[key]);
    try {
      process.env.CTI_HOME = home;
      process.env.CODEX_IM_SUITE_ROOT = root;
      process.env.DEMO_UNRELATED = 'unrelated';
      process.env.DEMO_AUTH_TOKEN = 'inherited-wrong-value';
      const conf = { runtime: 'codex', enabledChannels: [], defaultWorkDir: root, defaultMode: 'code' } as const;
      const bridge = new McpBridge({ ...conf, enabledChannels: [] });
      const manifest: McpManifestRecord = bridge.listManifests()[0]!;
      assert.equal(canStoreMcpCredential(approved.id, 'DEMO_AUTH_TOKEN'), true);
      assert.equal(canStoreMcpCredential(approved.id, 'CTI_FEISHU_APP_SECRET'), false);
      assert.deepEqual(await bridge.listTools(manifest), ['fixture_config']);
      assert.deepEqual((await readMcpCredentialStatus()).items[0]?.credentials, [{ name: 'DEMO_AUTH_TOKEN', status: 'available', source: 'bridge_config' }]);
      await writeMcpCredentialVault(home, approved.id, 'DEMO_AUTH_TOKEN', 'fixture-vault:opaque${USERPROFILE} &+==');
      assert.deepEqual(await bridge.listTools(manifest), ['fixture_vault']);
      assert.deepEqual((await readMcpCredentialStatus()).items[0]?.credentials, [{ name: 'DEMO_AUTH_TOKEN', status: 'available', source: 'user_vault' }]);
      await assert.rejects(bridge.callTool(manifest, 'fixture_vault', {}), { message: 'mcp_credential_echo_blocked' });
      await assert.rejects(bridge.listTools({ ...manifest, enabled: false }), { message: 'mcp_service_disabled' });
      await assert.rejects(bridge.listTools({ ...manifest, env: { UNRELATED_OVERRIDE: 'different launch binding' } }),
        { message: 'mcp_credentials_not_authorized' });
      const isolated = new McpBridge({ ...conf, enabledChannels: [], toolIsolationMode: 'windows_appcontainer' });
      await assert.rejects(isolated.listTools(manifest), { message: 'isolated_mcp_turn_owner_required' });
      assert.equal((await bridge.startService(manifest)).ok, false);
      assert.equal(process.env.DEMO_AUTH_TOKEN, 'inherited-wrong-value');

      const overrideDir = path.join(home, 'extensions', 'manifests', 'mcp.d');
      fs.mkdirSync(overrideDir, { recursive: true });
      const overridePath = path.join(overrideDir, 'disabled.json');
      const original = JSON.stringify({ ...approved, enabled: false, launcher: '${SUITE_ROOT}/scripts/other.ps1' });
      fs.writeFileSync(overridePath, original);
      const host = createMcpCredentialMaintenanceHost();
      const actor = { channelType: 'feishu', userId: 'owner-fixture', chatId: 'private-fixture' };
      const maintain = (action: 'delegate' | 'revoke' | 'repair' | 'rotate' | 'status') => host.maintain({ action, service: 'DEMOmcp', requestedBy: actor });
      assert.equal((await readMcpCredentialStatus()).items[0]?.credentials[0]?.status, 'blocked');
      assert.equal(getMcpCredentialStageScope(approved.id, 'DEMO_AUTH_TOKEN'), undefined);
      assert.deepEqual(await maintain('repair'), { status: 'delegation_required' });
      assert.deepEqual(await maintain('delegate'), { status: 'delegation_granted' });
      const scope = getMcpCredentialStageScope(approved.id, 'DEMO_AUTH_TOKEN');
      assert.ok(scope);
      await stageMcpCredentialVault(home, approved.id, 'DEMO_AUTH_TOKEN', 'fixture-agent-rotated-token', undefined, scope);
      assert.deepEqual(await maintain('rotate'), { status: 'delegated' });
      assert.deepEqual(await maintain('repair'), { status: 'binding_restored' });
      assert.deepEqual(await maintain('repair'), { status: 'already_restored' });
      assert.deepEqual(await bridge.listTools(bridge.listManifests()[0]!), ['fixture_vault']);
      assert.deepEqual(await maintain('rotate'), { status: 'rotated' });
      assert.deepEqual(await maintain('rotate'), { status: 'no_staged_credential' });
      assert.deepEqual(await bridge.listTools(bridge.listManifests()[0]!), ['fixture_rotated']);
      assert.equal(fs.readFileSync(overridePath, 'utf8'), original);

      // Revocation also denies a stale manifest captured before revoking. No overlay is written into the user's original file.
      const stale = bridge.listManifests()[0]!;
      assert.deepEqual(await maintain('revoke'), { status: 'delegation_revoked' });
      assert.equal(bridge.listManifests()[0]?.enabled, false);
      await assert.rejects(bridge.listTools(stale), { message: 'mcp_credentials_not_authorized' });
      assert.equal(setLocalMcpCredentialDelegation(approved.id, 'delegate'), true);
      assert.notEqual(getMcpCredentialStageScope(approved.id, 'DEMO_AUTH_TOKEN'), scope);
      fs.appendFileSync(overridePath, '\n');
      assert.deepEqual(await maintain('repair'), { status: 'delegation_required' });
      assert.equal(setLocalMcpCredentialDelegation(approved.id, 'revoke'), true);
      fs.unlinkSync(overridePath);
      const scriptsReal = path.join(root, 'scripts-redirect-target');
      fs.renameSync(scriptDir, scriptsReal);
      fs.symlinkSync(scriptsReal, scriptDir, 'junction');
      await assert.rejects(bridge.listTools(manifest), { message: 'mcp_credential_launcher_unavailable' });
    } finally {
      keys.forEach((key, index) => { const value = previous[index]; if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    }
  }));
