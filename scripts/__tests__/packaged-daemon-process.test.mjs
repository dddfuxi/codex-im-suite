import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const distribution = process.env.CTI_TEST_RUNTIME_DISTRIBUTION
  || fileURLToPath(new URL('../../packages/bridge-runtime/dist/', import.meta.url));
const panelDistribution = process.env.CTI_TEST_PANEL_DISTRIBUTION;
const installedReplica = process.env.CTI_TEST_INSTALLED_RUNTIME_REPLICA;
const canStageInstalledLayout = Boolean(installedReplica || panelDistribution);
const panelExecutable = 'CodexImSuiteControlPanel.exe';

function stagePackagedPanel(target) {
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(path.join(panelDistribution, panelExecutable), path.join(target, panelExecutable));
  fs.cpSync(path.join(panelDistribution, 'wwwroot'), path.join(target, 'wwwroot'), { recursive: true });
}

function makeFixture(t, { installed = false } = {}) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'cti-daemon-process-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), temp);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const home = path.join(root, 'bridge');
  const runtime = path.join(home, 'runtime');
  const workspace = path.join(root, 'project');
  const config = path.join(home, 'config.env');
  const profile = path.join(root, 'user');
  const payload = installed
    ? path.join(profile, '.codex', 'skills', 'claude-to-im') : path.join(root, 'portable package');
  const dist = installed ? path.join(payload, 'dist') : path.join(payload, 'packages', 'bridge-runtime', 'dist');
  for (const dir of [home, runtime, workspace]) fs.mkdirSync(dir, { recursive: true });
  if (installed && installedReplica) {
    const replica = fs.realpathSync.native(installedReplica);
    assert.equal(path.basename(replica), 'installed-runtime-fixture');
    assert.equal(fs.existsSync(path.join(replica, 'suite.manifest.json')), false, 'the installed skill is not a source checkout');
    fs.cpSync(replica, payload, { recursive: true });
  } else {
    fs.cpSync(distribution, dist, { recursive: true });
    if (installed) {
      // Exercise the installed origin using the bytes of the candidate under test.
      fs.cpSync(path.resolve(distribution, '..', 'scripts'), path.join(payload, 'scripts'), { recursive: true });
      stagePackagedPanel(path.join(dist, 'control-panel'));
      writeJson(path.join(payload, '.suite-release.json'), {
        schema: 'codex-im-suite/release-fingerprint/v1', targetName: 'live runtime skill',
        targetRole: 'runtime copy generated from suite', suite: { name: 'codex-im-suite' },
      });
    } else {
      writeJson(path.join(payload, 'suite.manifest.json'), { name: 'isolated-process-fixture' });
    }
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|TEMP|TMP|TMPDIR|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|PROGRAMDATA)$/iu.test(key)));
  Object.assign(env, {
    CTI_HOME: home, CODEX_HOME: path.join(root, 'codex'),
    USERPROFILE: profile, HOME: profile,
    APPDATA: path.join(profile, 'Roaming'), LOCALAPPDATA: path.join(profile, 'Local'),
  });
  if (!installed) env.CODEX_IM_SUITE_ROOT = payload;
  const startExecutable = (executable, args, extraEnv = {}) => {
    const child = spawn(executable, args, {
      cwd: workspace, env: { ...env, ...extraEnv }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-16_000); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16_000); });
    let result;
    child.once('error', () => { result = { code: -1, signal: null }; });
    child.once('close', (code, signal) => { result ??= { code, signal }; });
    const wait = async (ms = 6_000) => {
      await awaitValue(() => result, ms, () => 'fixture child did not exit\n' + stdout + stderr);
      return { ...result, stdout, stderr };
    };
    const stop = async () => {
      if (!result && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      try { return await wait(); }
      catch (error) { child.kill('SIGKILL'); await wait(); throw error; }
    };
    const logs = () => {
      let runtimeLog = '';
      try { runtimeLog = fs.readFileSync(path.join(home, 'logs', 'bridge.log'), 'utf8').slice(-16_000); } catch { /* before logger startup */ }
      return stdout + stderr + runtimeLog;
    };
    return { child, wait, stop, logs, get exited() { return !!result; } };
  };
  const start = (entry, args = [], extraEnv = {}) => startExecutable(process.execPath, [path.join(dist, entry), ...args], extraEnv);
  const startPanel = (extraEnv = {}) => {
    if (installed) {
      return startExecutable(path.join(dist, 'control-panel', panelExecutable), ['--api-only'], {
        DOTNET_BUNDLE_EXTRACT_BASE_DIR: path.join(root, 'dotnet-bundle'),
        ...extraEnv,
      });
    }
    stagePackagedPanel(payload);
    const scripts = path.join(payload, 'packages', 'bridge-runtime', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    for (const name of ['daemon.ps1', 'supervisor-windows.ps1', 'workflow-drain.ps1']) {
      fs.copyFileSync(path.resolve(distribution, '..', 'scripts', name), path.join(scripts, name));
    }
    for (const dir of ['mcp.d', 'skills.d', 'plugins.d']) fs.mkdirSync(path.join(payload, 'config', dir), { recursive: true });
    return startExecutable(path.join(payload, panelExecutable), ['--api-only'], { DOTNET_BUNDLE_EXTRACT_BASE_DIR: path.join(root, 'dotnet-bundle') });
  };
  const writeConfig = (endpoint, extra = []) => fs.writeFileSync(config, [
    'CTI_RUNTIME=codex', 'CTI_ENABLED_CHANNELS=', 'CTI_CODEX_MODEL_SOURCE=local_api', 'CTI_CODEX_ROUTING_MODE=manual',
    'CTI_LOCAL_AI_KIND=custom', 'CTI_LOCAL_AI_MODEL=fixture-agent', 'CTI_LOCAL_AI_API_KEY=fixture-saved-key',
    'CTI_LOCAL_AI_STREAM=false', 'CTI_LOCAL_AI_TIMEOUT_MS=3000', 'CTI_LOCAL_LLM_ENABLED=true',
    'CTI_LOCAL_LLM_ROUTER_ENABLED=true', 'CTI_LOCAL_LLM_ROUTER_MODE=hybrid',
    'CTI_SCHEDULED_TASKS_ENABLED=false', 'CTI_MEMORY_OPTIMIZER_ENABLED=false',
    'CTI_DIRECT_REMINDER_ENABLED=false', 'CTI_TODO_PUSH_ENABLED=false', 'CTI_FEISHU_OAUTH_MODE=callback',
    'CTI_TOOL_ISOLATION_MODE=windows_appcontainer',
    'CTI_LOCAL_AI_BASE_URL=' + endpoint, 'CTI_DEFAULT_WORKDIR=' + workspace,
    'CTI_MEMORY_REPO_DIR=' + path.join(root, 'memory'), 'CTI_UPLOAD_CACHE_DIR=' + path.join(root, 'uploads'),
    ...extra, '',
  ].join('\n'), 'utf8');
  return { home, runtime, workspace, root, payload, config, writeConfig, start, startPanel };
}

function writeJson(file, object) {
  fs.writeFileSync(file, JSON.stringify(object), 'utf8');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

async function awaitValue(check, ms, describe) {
  const deadline = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(35);
  } while (Date.now() < deadline);
  assert.fail(describe());
}

test('relocated daemon refuses a second runtime home in config.env before starting services', { timeout: 15_000 }, async t => {
  const f = makeFixture(t);
  const secondHome = path.join(f.root, 'unexpected-state');
  f.writeConfig('http://127.0.0.1:1/v1', ['CTI_HOME=' + secondHome]);
  const daemon = f.start('daemon.mjs');
  try {
    await awaitValue(() => daemon.exited || fs.existsSync(path.join(secondHome, 'runtime', 'workflow-control')),
      4_000, daemon.logs);
    assert.equal(fs.existsSync(secondHome), false, 'config.env redirected part of startup to a different home');
    const result = await daemon.wait();
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /runtime_home_conflict/u);
    assert.equal(fs.existsSync(path.join(f.runtime, 'workflow-control')), false);
  } finally { await daemon.stop(); }
});

for (const { throughPanel, installed = false, installedMcp = false, installedArtifact = false, mcpArtifacts, manifestDeadline = false, finalizationFailure, label } of [
  { throughPanel: false, label: 'relocated daemon executes a saved custom API turn and preserves the no-replay barrier across restart' },
  ...(panelDistribution ? [{ throughPanel: true, label: 'packaged panel saves a custom API into the isolated state used by the packaged daemon' }] : []),
  ...(canStageInstalledLayout ? [
    { throughPanel: true, installed: true, label: 'installed panel and daemon use the copied live layout through a custom API turn and restart' },
    { throughPanel: true, installed: true, installedMcp: true, label: 'installed daemon uses its own MCP catalog for a multi-step custom API turn' },
    { throughPanel: true, installed: true, installedMcp: true, mcpArtifacts: 'complete',
      label: 'installed custom API preserves both same-named MCP artifacts across restart' },
    { throughPanel: true, installed: true, installedMcp: true, mcpArtifacts: 'incomplete',
      label: 'installed custom API retains a partial MCP artifact for delivery after restart' },
    { throughPanel: false, installed: true, installedMcp: true, manifestDeadline: true,
      label: 'installed configured MCP action preserves an unknown result and blocks replay after restart' },
    { throughPanel: true, installed: true, installedArtifact: true, label: 'installed Responses API completes two dependent Shell outputs in one copy and retains them across restart' },
    { throughPanel: true, installed: true, installedArtifact: true, finalizationFailure: 'http',
      label: 'installed Responses retry retains isolated Shell output after final API failure and restart' },
    { throughPanel: true, installed: true, installedArtifact: true, finalizationFailure: 'duplicate_envelope',
      label: 'installed Responses rejects a conflicting final JSON status and retains only the original artifact across restart' },
    { throughPanel: true, installed: true, installedArtifact: true, finalizationFailure: 'turn_deadline',
      label: 'installed Responses retry retains only confirmed output after the whole-turn deadline and restart' },
  ] : []),
]) test(label, {
  skip: process.platform !== 'win32', timeout: 45_000,
}, async t => {
  const f = makeFixture(t, { installed });
  const calls = [];
  const mcpRequests = [];
  const turnDeadline = finalizationFailure === 'turn_deadline';
  const duplicateEnvelope = finalizationFailure === 'duplicate_envelope';
  const partialDelivery = Boolean(finalizationFailure || mcpArtifacts === 'incomplete');
  const multipleShellOutputs = installedArtifact && !finalizationFailure;
  let pendingResponseClosed = false;
  let pendingMcpClosed = false;
  const manifestTimeoutMs = 2500;
  const actionKeyword = 'fixture-configured-action';
  const decoySuite = path.join(f.root, 'decoy checkout');
  const marker = `private project note ${randomUUID()}`;
  const mcpId = `fixture-${randomUUID()}`;
  const mcpResult = `verified-catalog-result-${randomUUID()}`;
  const artifactName = 'fixture-output-' + randomUUID() + '.json';
  const shellDetailsName = 'fixture-details-' + randomUUID() + '.json';
  const mcpOutputs = new Map();
  const mcpSnapshots = [];
  const mcpFiles = mcpArtifacts === 'incomplete' ? ['report.json'] : ['report.json', 'details.json'];
  const final = mcpArtifacts ? 'Generated both requested files from the verified fixture ID.'
    : installedMcp ? `Verified remote tool result: ${mcpResult}`
    : installedArtifact ? multipleShellOutputs ? 'The JSON report and details are ready.' : 'The JSON report is ready.' : 'Verified project note: ' + marker;
  const mcpTool = (tool, args) => JSON.stringify({ action: 'tool_request', tool: 'mcp_call', args: { manifestHint: mcpId, tool, arguments: args } });
  const modelReply = manifestDeadline ? [mcpTool('apply_fixture_action', { id: 'fixture-target' })] : mcpArtifacts ? [
    mcpTool('lookup_fixture', {}),
    ...mcpFiles.map(file => mcpTool('write_fixture', { id: 'actual-item-12', file, artifact_root: 'untrusted-placeholder' })),
    JSON.stringify(mcpArtifacts === 'incomplete' ? { action: 'incomplete' } : { action: 'final_response', text: final }),
  ] : installedMcp ? [
    mcpTool('lookup_fixture', {}), mcpTool('read_fixture', { id: 'actual-item-12' }),
    final,
  ] : installedArtifact ? [
    JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
      command: 'node write-fixture.cjs', cwd: f.workspace, artifactPaths: [artifactName],
    } }),
    ...(multipleShellOutputs ? [JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: {
      command: 'node write-details.cjs', cwd: f.workspace, artifactPaths: [shellDetailsName],
    } })] : []),
    JSON.stringify({ action: 'final_response', text: final }),
  ] : [
    '{"action":"tool_request","tool":"read_file","args":{"path":"marker.txt"}}',
    JSON.stringify({ action: 'final_response', text: final }),
  ];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/owned-mcp' || req.url === '/decoy-mcp') {
        mcpRequests.push({ url: req.url, method: body.method, auth: req.headers.authorization, params: body.params });
        if (req.url !== '/owned-mcp' || req.headers.authorization) { res.writeHead(403).end(); return; }
        const result = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: value }));
        if (body.method === 'initialize') {
          res.setHeader('mcp-session-id', 'fixture-owned-catalog');
          result({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
        } else if (body.method === 'notifications/initialized') res.writeHead(202).end();
        else if (body.method === 'tools/list') result({ tools: [
          { name: 'lookup_fixture', inputSchema: { type: 'object', properties: {} } },
          { name: 'read_fixture', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
          ...(mcpArtifacts ? [{ name: 'write_fixture', inputSchema: { type: 'object',
            properties: { id: { type: 'string' }, file: { enum: ['report.json', 'details.json'] } }, required: ['id', 'file'] } }] : []),
        ] });
        else if (manifestDeadline && body.method === 'tools/call' && body.params?.name === 'apply_fixture_action') {
          // Record the accepted request, then withhold the receipt past the whole-turn deadline.
          const lateReceipt = setTimeout(() => result({ content: [{ type: 'text', text: 'late private fixture receipt' }] }), 5000);
          res.once('close', () => { pendingMcpClosed = !res.writableEnded; clearTimeout(lateReceipt); });
        }
        else if (body.method === 'tools/call' && body.params?.name === 'lookup_fixture') {
          result({ content: [{ type: 'text', text: '{"id":"actual-item-12"}' }] });
        } else if (body.method === 'tools/call' && body.params?.name === 'read_fixture' && body.params.arguments?.id === 'actual-item-12') {
          result({ content: [{ type: 'text', text: mcpResult }] });
        } else if (mcpArtifacts && body.method === 'tools/call' && body.params?.name === 'write_fixture') {
          const { id, file, artifact_root: outputRoot } = body.params.arguments;
          assert.equal(id, 'actual-item-12');
          assert.ok(mcpFiles.includes(file));
          assert.equal(mcpOutputs.has(file), false, 'a successful tool effect must not be repeated');
          const managedRoot = path.join(f.runtime, 'artifacts');
          const scope = path.relative(fs.realpathSync.native(managedRoot), fs.realpathSync.native(outputRoot)).split(path.sep);
          assert.equal(scope.length, 3);
          assert.equal(scope[0], 'fixture-session');
          assert.match(scope[1], /^retry-[\da-f-]+$/u);
          assert.match(scope[2], /^mcp-output-/u);
          const output = path.join(outputRoot, 'report.json');
          if (mcpOutputs.size) {
            writeJson(mcpOutputs.get(mcpFiles[0]), { replaced: true });
          }
          writeJson(output, { file, id, receipt: mcpResult });
          mcpOutputs.set(file, output);
          result({ content: [{ type: 'text', text: JSON.stringify({ success: true, files: [output] }) }] });
        } else res.writeHead(400).end();
        return;
      }
      calls.push({ url: req.url, auth: req.headers.authorization, body });
      if ((turnDeadline || finalizationFailure === 'http') && calls.length === 2) {
        if (turnDeadline) {
          res.once('close', () => { pendingResponseClosed = !res.writableEnded; });
        } else {
          res.writeHead(503).end('fixture private upstream diagnostic');
        }
        return;
      }
      const content = modelReply[calls.length - 1];
      if (!content) { res.writeHead(409).end(); return; }
      const reply = installedArtifact ? { object: 'response', id: 'fixture-response', status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }] },
      ] } : { choices: [{ message: { content }, finish_reason: 'stop' }] };
      const json = JSON.stringify(reply);
      res.writeHead(200, { 'content-type': 'application/json' }).end(duplicateEnvelope && calls.length === 2
        ? json.replace('"status":"completed"', '"status":"incomplete","status":"completed"') : json);
    } catch { res.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const serverBase = 'http://127.0.0.1:' + server.address().port;
    const endpoint = serverBase + '/private-gateway/v1' + (installedArtifact ? '/responses' : '');
    if (installedMcp) {
      const installedDir = path.join(f.payload, 'mcp.d');
      const decoyDir = path.join(decoySuite, 'config', 'mcp.d');
      if (fs.existsSync(installedDir)) fs.renameSync(installedDir, path.join(f.root, 'unused-installed-manifests'));
      for (const [dir, endpointPath] of [[installedDir, '/owned-mcp'], [decoyDir, '/decoy-mcp']]) {
        fs.mkdirSync(dir, { recursive: true });
        writeJson(path.join(dir, 'fixture.json'), { id: mcpId, displayName: mcpId, enabled: true, type: 'http',
          cwd: f.workspace, source: endpointPath, healthCheck: { url: serverBase + endpointPath } });
      }
      writeJson(path.join(decoyDir, 'decoy-only.json'), { id: 'decoy-only', type: 'stdio', enabled: false });
      writeJson(path.join(decoySuite, 'suite.manifest.json'), { name: 'decoy-suite' });
      fs.mkdirSync(path.join(decoySuite, 'scripts'));
      fs.writeFileSync(path.join(decoySuite, 'scripts', 'publish-backup.ps1'), '# fixture');
    }
    if (manifestDeadline) {
      for (const [root, tool] of [[f.payload, 'apply_fixture_action'], [decoySuite, 'wrong_checkout_action']]) {
        const actions = path.join(root, 'config', 'action-manifests.d');
        fs.mkdirSync(actions, { recursive: true });
        writeJson(path.join(actions, 'configured-mcp-fixture.json'), {
          id: 'fixture.configured-mcp', displayName: 'Configured MCP fixture', type: 'mcp_tool_call', enabled: true,
          compatibility: { protocol: 'action-manifest/v1', suite: '>=0.2.0' }, match: { keywords: [actionKeyword] },
          mcp: { manifestHint: mcpId, tool, arguments: { id: 'fixture-target' } },
        });
      }
    }
    if (throughPanel) await saveSettingsFromPanel(f, endpoint, {
      ...(installedMcp ? { catalogFixture: { decoySuite, mcpId } } : {}), turnDeadline,
    });
    else f.writeConfig(endpoint, ['CTI_HOME=' + f.home, ...(manifestDeadline
      ? ['CTI_BRIDGE_PROCESSING_TIMEOUT_MS=' + manifestTimeoutMs, 'CTI_LOCAL_AI_TIMEOUT_MS=14000'] : [])]);
    const projectFile = path.join(f.workspace, 'marker.txt');
    fs.writeFileSync(projectFile, marker);
    const outputBody = { note: marker, fixture: true };
    const shellDetails = { ...outputBody, detail: true };
    if (installedArtifact) fs.writeFileSync(path.join(f.workspace, 'write-fixture.cjs'), [
      "const fs = require('node:fs');",
      "if (process.env.CTI_LOCAL_AI_API_KEY) throw new Error('model key escaped into tool process');",
      `fs.writeFileSync(${JSON.stringify(artifactName)}, JSON.stringify({ note: fs.readFileSync('marker.txt', 'utf8'), fixture: true }));`,
    ].join('\n'));
    if (multipleShellOutputs) fs.writeFileSync(path.join(f.workspace, 'write-details.cjs'), [
      "const fs = require('node:fs');",
      `const first = JSON.parse(fs.readFileSync(${JSON.stringify(artifactName)}, 'utf8'));`,
      `fs.writeFileSync(${JSON.stringify(shellDetailsName)}, JSON.stringify({ ...first, detail: true }));`,
    ].join('\n'));
    writeJson(path.join(f.home, 'project-registry.json'), {
      schema: 'codex-im-suite/project-registry/v1', projects: [{
        id: 'project', displayName: 'Fixture Project', type: 'generic', workspaceRoot: f.workspace, enabled: true, accessMode: 'read_write',
      }],
    });
    fs.mkdirSync(path.join(f.home, 'data'));
    const runId = 'fixture-run', sessionId = 'fixture-session', turnId = 'fixture-turn';
    const prompt = manifestDeadline ? `Run ${actionKeyword} for fixture-target.`
      : mcpArtifacts ? `Use ${mcpId} to look up the fixture ID, then generate report.json and details.json as files.`
      : installedMcp ? `Use ${mcpId} to look up the fixture ID, then read its exact result.`
      : multipleShellOutputs ? 'Run the fixture script to create the report, then read the report and generate the details file. Return both as attachments.'
      : installedArtifact ? 'Run the fixture script in the isolated workspace and return the JSON report as a file.'
      : 'What is the current project note? Give its exact contents.';
    writeJson(path.join(f.home, 'data', 'sessions.json'), { [sessionId]: { id: sessionId, working_directory: f.workspace } });
    const at = new Date().toISOString();
    const ledger = path.join(f.runtime, 'workflow-runs.json');
    const outbox = path.join(f.runtime, 'workflow-delivery', `${createHash('sha256').update(runId).digest('hex')}.json`);
    writeJson(ledger, { protocol: 'workflow-runtime/v1', updatedAt: at, runs: [{
      id: runId, sessionId, status: 'failed', stage: 'authorized', promptPreview: prompt, startedAt: at, updatedAt: at,
      ...(partialDelivery ? { channelType: 'feishu', chatId: 'fixture-chat' } : {}),
      events: [], recovery: { kind: 'recoverable', markedAt: at, input: {
        prompt, turnId, workingDirectory: f.workspace, inputComplete: true,
        ...(partialDelivery ? { channelType: 'feishu', chatId: 'fixture-chat', userId: 'fixture-owner', messageId: 'fixture-original-message' } : {}),
        executionRequirement: mcpArtifacts ? { kind: 'artifact_required', reason: 'fixture files', requiredToolFamilies: ['artifact', 'mcp'] }
          : installedMcp ? { kind: 'tool_required', reason: 'fixture', requiredToolFamilies: ['mcp'] }
          : installedArtifact ? { kind: 'artifact_required', reason: 'fixture report', requiredToolFamilies: ['artifact'] }
          : { kind: 'local_read_required', reason: 'fixture', requiredToolFamilies: ['read'] },
      } },
      retry: { status: 'none', attempts: 0, maxAttempts: 3 },
    }] });
    const audit = path.join(f.runtime, 'bridge-runtime-audit.json');
    const run = () => readJson(ledger)?.runs?.find(row => row.id === runId);
    const ready = async daemon => {
      await awaitValue(() => {
        if (daemon.exited) assert.fail('fixture daemon exited early: ' + daemon.logs());
        return readJson(audit)?.pid === daemon.child.pid && fs.existsSync(path.join(f.runtime, 'workflow-control', 'requests'));
      }, 7_000, daemon.logs);
      assert.equal(readJson(path.join(f.runtime, 'status.json'))?.running === true, false,
        'headless service readiness is not a running channel');
      return readJson(audit).runId;
    };
    const request = async () => {
      const cli = f.start('workflow-control-cli.mjs', ['retry_execution', runId, '--json']);
      try {
        const response = await cli.wait();
        return { code: response.code, reply: JSON.parse(response.stdout) };
      } finally { await cli.stop(); }
    };
    const startEnv = installedMcp ? { CODEX_IM_SUITE_ROOT: decoySuite } : {};
    const first = f.start('daemon.mjs', [], { ...startEnv, CTI_RUNTIME: 'claude', CTI_LOCAL_AI_API_KEY: 'stale-parent-key' });
    let firstInstance, artifactPath, shellDetailsPath;
    try {
      firstInstance = await ready(first);
      assert.equal((await request()).reply.disposition, 'accepted');
      const finished = await awaitValue(() => {
        const row = run();
        return row?.status === 'failed' && row.retry?.attempts === 1 && row.endedAt && row;
      }, turnDeadline ? 22_000 : 11_000, () => first.logs() + '\n' + JSON.stringify(run()));
      if (installedMcp) assert.equal(mcpRequests.some(request => request.url === '/decoy-mcp'), false,
        'the installed daemon queried an unrelated checkout catalog');
      if (manifestDeadline) {
        assert.equal(finished.delivery, undefined);
        assert.equal(fs.existsSync(outbox), false);
        assert.match(finished.error, /配置动作.*执行工具时达到整轮运行时限（2500 毫秒）.*MCP 动作已提交，执行结果未确认/u);
        assert.equal(finished.execution?.replaySafety, 'unsafe_unknown');
        assert.equal(finished.retry.attempts, 1);
        assert.equal(finished.retry.status, 'unavailable', 'unknown execution blocks replay before the attempt limit');
        assert.equal(finished.events.at(-1)?.type, 'workflow.retry.blocked');
        assert.equal(finished.events.at(-1)?.data?.reason, 'unsafe_unknown');
        assert.deepEqual(calls.map(({ url, auth }) => [url, auth]), [['/private-gateway/v1/chat/completions', 'Bearer fixture-saved-key']]);
        assert.match(JSON.stringify(calls[0].body), /Manifest-constrained Codex task.*apply_fixture_action/u);
        assert.doesNotMatch(JSON.stringify(calls[0].body), /wrong_checkout_action/u);
        assert.ok(mcpRequests.every(row => row.url === '/owned-mcp' && row.auth === undefined));
        assert.deepEqual(mcpRequests.filter(row => row.method === 'tools/call').map(row => row.params), [
          { name: 'apply_fixture_action', arguments: { id: 'fixture-target' } },
        ]);
        await awaitValue(() => pendingMcpClosed, 2000, () => 'the daemon kept waiting for the late MCP response');
        assert.equal(fs.readFileSync(projectFile, 'utf8'), marker);
      } else {
        if (!finished.delivery) {
          const native = fs.readdirSync(f.runtime, { recursive: true }).map(String)
            .filter(name => ['execution.json', 'profile-owner.json'].includes(path.basename(name)))
            .map(name => {
              const value = readJson(path.join(f.runtime, name));
              return { name, phase: value?.phase, failureCode: value?.failureCode, profileDeleted: value?.profileDeleted,
                commands: value?.commands?.map(({ exitCode, status }) => ({ exitCode, status })) };
            });
          assert.fail(first.logs() + '\n' + JSON.stringify({ finished, requestCount: calls.length, native }));
        }
        assert.equal(finished.status, 'failed', 'the fixture has no active channel; generation is not delivery');
        assert.equal(finished.retry.mode, 'delivery');
        const record = readJson(outbox);
        assert.equal(record?.runId, runId);
        assert.equal(record?.sessionId, sessionId);
        if (partialDelivery) {
          assert.equal(finished.delivery.kind, 'partial_artifacts');
          assert.equal(finished.delivery.sentParts, 0);
          assert.match(finished.error, mcpArtifacts ? /MCP 已返回部分产物，但未确认请求全部完成/u
            : turnDeadline ? /整理最终回复.*整轮运行时限（7000 毫秒）/u
            : duplicateEnvelope ? /整理最终回复.*响应不符合协议/u : /整理最终回复.*503/u);
          assert.equal(record.plan.replyToMessageId, 'fixture-original-message');
          assert.match(record.plan.text, /原任务仍未完成/u);
          assert.doesNotMatch(record.result, /fixture private upstream diagnostic/u);
          if (turnDeadline) {
            await awaitValue(() => pendingResponseClosed, 2000, () => 'the whole-turn deadline did not cancel the final HTTP request');
          }
        } else {
          assert.equal(finished.error, 'workflow_delivery_target_missing');
          assert.ok(record?.result.includes(final), JSON.stringify(record));
        }
        assert.equal(record.resultHash, createHash('sha256').update(record.result).digest('hex'));
        assert.equal(finished.delivery.resultHash, record.resultHash);
        assert.equal(finished.retry.attempts, 1);
        const requestPath = '/private-gateway/v1/' + (installedArtifact ? 'responses' : 'chat/completions');
        assert.deepEqual(calls.map(({ url, auth }) => [url, auth]),
          Array(modelReply.length).fill([requestPath, 'Bearer fixture-saved-key']));
        assert.equal(calls[0].body.model, 'fixture-agent');
        assert.equal(JSON.stringify(calls[0].body).includes(marker), false);
        assert.equal(fs.readFileSync(projectFile, 'utf8'), marker);
        if (installedMcp) {
          assert.match(JSON.stringify(calls[0].body), /lookup_fixture/u);
          assert.match(JSON.stringify(calls[1].body), /actual-item-12/u);
          assert.ok(mcpRequests.every(row => row.url === '/owned-mcp' && row.auth === undefined));
          const mcpCalls = mcpRequests.filter(row => row.method === 'tools/call').map(row => row.params.name);
          if (mcpArtifacts) {
            assert.deepEqual(mcpCalls, ['lookup_fixture', ...mcpFiles.map(() => 'write_fixture')]);
            assert.deepEqual([...mcpOutputs.keys()], mcpFiles);
            assert.match(JSON.stringify(calls[2].body), /report\.json/u);
            if (mcpArtifacts === 'complete') assert.match(JSON.stringify(calls[3].body), /details\.json/u);
            if (partialDelivery) {
              mcpSnapshots.push(...record.plan.files);
            } else {
              const envelope = /^\x60\x60\x60cti-final\n(.+)\n\x60\x60\x60$/u.exec(record.result);
              assert.ok(envelope, 'the complete result must contain a structured reply');
              mcpSnapshots.push(...JSON.parse(envelope[1]).files);
              assert.deepEqual(readJson(mcpOutputs.get(mcpFiles[0])), { replaced: true });
            }
            assert.equal(mcpSnapshots.length, mcpFiles.length);
            assert.equal(new Set(mcpSnapshots).size, mcpFiles.length);
            for (const [i, name] of mcpFiles.entries()) {
              const output = mcpSnapshots[i];
              assert.equal(path.basename(output), 'report.json');
              assert.match(path.basename(path.dirname(output)), /^mcp-result-/u);
              assert.notEqual(output, mcpOutputs.get(name));
              assert.deepEqual(readJson(output), { file: name, id: 'actual-item-12', receipt: mcpResult });
              assert.ok(record.result.includes(JSON.stringify(output)));
              if (partialDelivery) assert.deepEqual(record.parts[`file:${i}`], {
                status: 'pending', sha256: createHash('sha256').update(fs.readFileSync(output)).digest('hex'),
              });
            }
          } else {
            assert.ok(JSON.stringify(calls[2].body).includes(mcpResult));
            assert.deepEqual(mcpCalls, ['lookup_fixture', 'read_fixture']);
          }
        } else {
          if (installedArtifact) {
            assert.match(JSON.stringify(calls[1].body), /windows_appcontainer/u);
            if (!finalizationFailure) assert.match(record.result, /cti-final/u);
            const candidates = fs.readdirSync(f.home, { recursive: true }).map(String)
              .filter(name => path.basename(name).endsWith(artifactName));
            const output = candidates.find(name => record.result.includes(JSON.stringify(path.join(f.home, name))));
            assert.ok(output, 'frozen delivery must bind the persisted tool output');
            artifactPath = path.join(f.home, output);
            assert.deepEqual(readJson(artifactPath), outputBody);
            if (multipleShellOutputs) {
              const envelope = /^\x60\x60\x60cti-final\n(.+)\n\x60\x60\x60$/u.exec(record.result);
              assert.ok(envelope);
              const { files } = JSON.parse(envelope[1]);
              assert.equal(files.length, 2);
              assert.ok(files.includes(artifactPath));
              shellDetailsPath = files.find(file => path.basename(file).endsWith(shellDetailsName));
              assert.ok(shellDetailsPath);
              assert.equal(path.dirname(shellDetailsPath), path.dirname(artifactPath));
              assert.deepEqual(readJson(shellDetailsPath), shellDetails);
              assert.equal(fs.existsSync(path.join(f.workspace, shellDetailsName)), false);
            }
            if (finalizationFailure) {
              assert.equal(record.protocol, 'workflow-delivery/v3');
              assert.deepEqual(record.plan.files, [artifactPath]);
              assert.deepEqual(record.parts['file:0'], {
                status: 'pending', sha256: createHash('sha256').update(fs.readFileSync(artifactPath)).digest('hex'),
              });
            }
            assert.equal(fs.existsSync(path.join(f.workspace, artifactName)), false, 'tool output must not write to the original project');
          } else assert.ok(JSON.stringify(calls[1].body).includes(marker));
          const files = fs.readdirSync(f.runtime, { recursive: true }).map(String);
          const actualTurnId = finished.recovery.input.turnId;
          if (installedArtifact) assert.match(actualTurnId, /^retry-/u);
          else assert.equal(actualTurnId, turnId);
          const owner = files.find(name => name.split(path.sep).includes(actualTurnId) && path.basename(name) === 'profile-owner.json');
          assert.ok(owner, 'Windows appcontainer owner receipt missing');
          const ownerPath = path.join(f.runtime, owner);
          assert.equal(readJson(ownerPath)?.profileDeleted, true);
          assert.equal(fs.existsSync(path.join(path.dirname(ownerPath), 'projection')), false);
        }
      }
    } finally { await first.stop(); }
    const snapshot = () => [ledger, outbox, ...[artifactPath, shellDetailsPath].filter(Boolean), ...mcpOutputs.values(), ...mcpSnapshots]
      .map(file => file === outbox && manifestDeadline && !fs.existsSync(file) ? null
        : createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    const before = snapshot();
    const beforeMcpCount = mcpRequests.length;
    const second = f.start('daemon.mjs', [], startEnv);
    try {
      assert.notEqual(await ready(second), firstInstance);
      const rejected = await request();
      assert.equal(rejected.code, 2);
      assert.equal(rejected.reply.disposition, 'rejected');
      assert.equal(rejected.reply.detail, manifestDeadline
        ? '当前任务无法安全重放；请检查执行记录、附件和恢复条件。'
        : '任务操作或投递结果已变化，请刷新运行历程。');
      assert.equal(calls.length, modelReply.length);
      assert.equal(mcpRequests.length, beforeMcpCount);
      assert.deepEqual(snapshot(), before);
      assert.equal(run().retry.attempts, 1);
    } finally { await second.stop(); }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

async function saveSettingsFromPanel(f, endpoint, { catalogFixture, turnDeadline } = {}) {
  const lease = http.createServer();
  await new Promise((resolve, reject) => lease.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = lease.address().port;
  await new Promise(resolve => lease.close(resolve));
  const control = `http://127.0.0.1:${port}`;
  const previous = `old-panel-model-${randomUUID()}`;
  f.writeConfig('http://127.0.0.1:1/v1', [
    'CTI_HOME=' + f.home,
    'CTI_CONTROL_API_HOST=127.0.0.1', 'CTI_CONTROL_API_PORT=' + port,
    'CTI_CONTROL_API_PUBLIC_BASE_URL=' + control,
    'CTI_RUNTIME = claude', 'CTI_LOCAL_AI_MODEL = ' + previous,
    'CTI_LOCAL_AI_API_KEY = fixture-old-panel-key',
    'CTI_CODEX_MODEL_SOURCE = official', 'CTI_CODEX_ROUTING_MODE = auto_failover',
    ...(turnDeadline ? ['CTI_BRIDGE_PROCESSING_TIMEOUT_MS=9000', 'CTI_CODEX_TURN_TIMEOUT_MS=300000'] : []),
    '# keep this line', 'CTI_TEST_UNRELATED=preserved',
  ]);
  const panel = f.startPanel(catalogFixture ? { CODEX_IM_SUITE_ROOT: catalogFixture.decoySuite } : {});
  const command = async (name, payload = {}, status = 200) => {
    const response = await fetch(control + '/api/commands', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4_000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: randomUUID(), command: name, payload }),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    assert.equal(data.ok, status === 200, JSON.stringify(data));
    return data;
  };
  try {
    await awaitValue(async () => {
      if (panel.exited) assert.fail('fixture panel exited early: ' + panel.logs());
      const response = await fetch(control + '/healthz', { redirect: 'error', signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (!response) return false;
      const health = await response.json();
      return response.ok && health.protocol === 'cti-control-api/v1';
    }, 10_000, panel.logs);
    const { data: before } = await command('settings.read');
    assert.equal(before.localAiModel, previous, 'refuse to submit any write unless the panel reads this fixture');
    if (turnDeadline) assert.equal(before.bridgeProcessingTimeoutMs, 9000);
    if (catalogFixture) {
      const { data: items } = await command('mcp.list');
      assert.equal(items.length, 1);
      assert.equal(items[0].id, catalogFixture.mcpId);
      assert.equal(items[0].source, '/owned-mcp');

      const folderPath = path.join(f.root, 'private-fixture-skill');
      fs.mkdirSync(folderPath);
      fs.writeFileSync(path.join(folderPath, 'SKILL.md'), '# Local fixture');
      const userManifest = path.join(f.home, 'extensions', 'manifests', 'skills.d', 'private-fixture-skill.json');
      const { data: preview } = await command('extension.detectImport', { folderPath });
      assert.equal(preview.canImport, true);
      assert.equal(preview.manifestPath, userManifest);
      await command('extension.importFromFolder', { folderPath, kind: 'skill' });
      const original = fs.readFileSync(userManifest);
      assert.equal(JSON.parse(original).source, folderPath);
      const { data: duplicate } = await command('extension.detectImport', { folderPath });
      assert.equal(duplicate.canImport, false);
      await command('extension.importFromFolder', { folderPath, kind: 'skill' }, 500);
      assert.deepEqual(fs.readFileSync(userManifest), original);
    }
    const pidFile = path.join(f.runtime, 'bridge.pid');
    fs.writeFileSync(pidFile, String(panel.child.pid));
    await command('bridge.status');
    assert.equal(fs.readFileSync(pidFile, 'utf8'), String(panel.child.pid), 'status must not clear a PID owned by another process');
    fs.unlinkSync(pidFile);
    const choices = {
      runtimeBackend: 'codex', codexModelSource: 'local_api', codexRoutingMode: 'manual',
      localAiKind: 'custom', localAiBaseUrl: endpoint, localAiModel: 'fixture-agent',
      ...(turnDeadline ? { localAiTimeoutMs: '14000' } : {}),
    };
    const beforeBytes = fs.readFileSync(f.config);
    const rejected = await command('settings.save', { ...choices, localAiApiKeyAction: 'keep' }, 500);
    assert.match(rejected.error, /请填写新服务的密钥/u);
    assert.deepEqual(fs.readFileSync(f.config), beforeBytes);
    const { data: saved } = await command('settings.save', {
      ...choices, localAiApiKeyAction: 'set', localAiApiKeyValue: 'fixture-saved-key',
    });
    assert.equal(saved.runtimeBackend, 'codex');
    assert.equal(saved.codexModelSource, 'local_api');
    assert.equal(saved.codexRoutingMode, 'manual');
    assert.equal(saved.localAiModel, 'fixture-agent');
    assert.equal(saved.localAiBaseUrl, endpoint);
    const config = fs.readFileSync(f.config, 'utf8');
    for (const key of ['CTI_RUNTIME', 'CTI_LOCAL_AI_BASE_URL', 'CTI_LOCAL_AI_API_KEY', 'CTI_LOCAL_AI_MODEL', 'CTI_CODEX_MODEL_SOURCE', 'CTI_CODEX_ROUTING_MODE']) {
      const entries = config.split(/\r?\n/u).filter(line => line.split('=')[0].trim().toUpperCase() === key);
      assert.equal(entries.length, 1, key);
    }
    assert.match(config, /^# keep this line\r?$/mu);
    assert.match(config, /^CTI_TEST_UNRELATED=preserved\r?$/mu);
    if (turnDeadline) {
      assert.equal(saved.localAiTimeoutMs, '14000');
      assert.equal(saved.bridgeProcessingTimeoutMs, 9000, 'saving an API without an explicit turn deadline preserves it');
      assert.match(config, /^CTI_BRIDGE_PROCESSING_TIMEOUT_MS=9000\r?$/mu);
      assert.match(config, /^CTI_LOCAL_AI_TIMEOUT_MS=14000\r?$/mu);
      const { data: cleared } = await command('settings.save', { bridgeProcessingTimeoutMs: null });
      assert.equal(cleared.bridgeProcessingTimeoutMs, null);
      assert.doesNotMatch(fs.readFileSync(f.config, 'utf8'), /^CTI_BRIDGE_PROCESSING_TIMEOUT_MS=/mu);
      const { data: configured } = await command('settings.save', { bridgeProcessingTimeoutMs: 7000 });
      const finalConfig = fs.readFileSync(f.config, 'utf8');
      assert.equal(configured.bridgeProcessingTimeoutMs, 7000);
      assert.equal(configured.localAiTimeoutMs, '14000');
      assert.match(finalConfig, /^CTI_BRIDGE_PROCESSING_TIMEOUT_MS=7000\r?$/mu);
      assert.match(finalConfig, /^CTI_CODEX_TURN_TIMEOUT_MS=300000\r?$/mu);
    }
    assert.ok(!JSON.stringify(saved).includes('fixture-saved-key'));
  } finally { await panel.stop(); }
}
