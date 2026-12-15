import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = process.env.CTI_TEST_RUNTIME_DISTRIBUTION
  || fileURLToPath(new URL('../../packages/bridge-runtime/dist/', import.meta.url));

test('relocated credential CLIs use the installed catalog and never print the credential', () => {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'cti-credential-distribution-'));
  try {
    const installed = path.join(root, '.codex', 'skills', 'claude-to-im');
    const companion = path.join(root, 'companion');
    const state = path.join(root, 'state');
    const programDir = path.join(installed, 'dist');
    const manifestDir = path.join(installed, 'mcp.d');
    const companionManifestDir = path.join(companion, 'config', 'mcp.d');
    for (const directory of [programDir, manifestDir, companionManifestDir, state]) fs.mkdirSync(directory, { recursive: true });
    const cliNames = ['mcp-credential-status-cli.mjs', 'mcp-credential-set-cli.mjs'];
    for (const name of cliNames) fs.copyFileSync(path.join(dist, name), path.join(programDir, name));
    const definition = { id: 'fixtureMcp', type: 'stdio', launcher: '${SUITE_ROOT}/fixture.ps1', cwd: '${SUITE_ROOT}',
      requiredEnvironment: ['FIXTURE_CREDENTIAL'] };
    fs.writeFileSync(path.join(manifestDir, 'fixture.json'), JSON.stringify(definition));
    fs.writeFileSync(path.join(companion, 'suite.manifest.json'), '{}');
    fs.writeFileSync(path.join(companionManifestDir, 'wrong.json'), JSON.stringify({ ...definition, id: 'wrongMcp' }));
    const credential = `fixture-only-${randomUUID()}`;
    fs.writeFileSync(path.join(state, 'config.env'), `FIXTURE_CREDENTIAL=${credential}\n`);
    const call = (name, ...args) => spawnSync(process.execPath, [path.join(programDir, name), ...args], {
      cwd: root, encoding: 'utf8', timeout: 15_000, windowsHide: true,
      env: { ...process.env, CTI_HOME: state, CODEX_IM_SUITE_ROOT: companion, NODE_OPTIONS: '', NODE_PATH: '' },
    });
    const status = call(cliNames[0]);
    assert.equal(status.status, 0);
    assert.ok(!(status.stdout + status.stderr).includes(credential));
    assert.deepEqual(JSON.parse(status.stdout), { protocol: 'cti-mcp-credential-status/v1', items: [
      { id: 'fixtureMcp', credentials: [{ name: 'FIXTURE_CREDENTIAL', status: 'available', source: 'bridge_config' }] },
    ] });
    const setOutsideTerminal = call(cliNames[1], 'fixtureMcp', 'FIXTURE_CREDENTIAL');
    assert.equal(setOutsideTerminal.status, 1);
    assert.ok(!(setOutsideTerminal.stdout + setOutsideTerminal.stderr).includes(credential));
    assert.deepEqual(fs.readdirSync(state), ['config.env']);
  } finally {
    assert.equal(path.dirname(fs.realpathSync.native(root)), temp);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('relocated daemon runs compatible API tools without either vendor SDK', { timeout: 45_000 }, async t => {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'cti-runtime-distribution-'));
  const workspace = path.join(root, 'project');
  const payload = path.join(root, 'payload');
  const home = path.join(root, 'state');
  const isolated = process.platform === 'win32';
  const env = { CTI_HOME: home, CODEX_HOME: path.join(root, 'codex'), CODEX_IM_SUITE_ROOT: payload,
    CTI_MEMORY_REPO_DIR: path.join(root, 'memory'), CTI_UPLOAD_CACHE_DIR: path.join(root, 'uploads') };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    assert.equal(path.dirname(fs.realpathSync.native(root)), temp);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  fs.mkdirSync(workspace);
  const marker = `file-value-${randomUUID()}`;
  const source = path.join(workspace, 'marker.txt');
  fs.writeFileSync(source, marker);
  const copy = path.join(payload, 'packages', 'bridge-runtime', 'dist');
  fs.cpSync(dist, copy, { recursive: true });
  fs.writeFileSync(path.join(payload, 'suite.manifest.json'), '{"name":"runtime-bundle-test"}');
  const daemon = pathToFileURL(path.join(copy, 'daemon.mjs'));
  for (const sdk of ['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk'])
    assert.throws(() => createRequire(daemon).resolve(`${sdk}/package.json`), { code: 'MODULE_NOT_FOUND' });
  const { resolveProvider } = await import(daemon.href);

  for (const mode of ['chat-completions', 'responses']) await t.test(mode, async () => {
    const calls = [];
    const server = http.createServer(async (request, response) => {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        calls.push({ url: request.url, authorization: request.headers.authorization, body });
        const content = calls.length === 1
          ? JSON.stringify({ action: 'tool_request', tool: 'read_file', args: { path: 'marker.txt' } })
          : JSON.stringify({ action: 'final_response', text: `Verified ${marker}` });
        const reply = mode === 'responses' ? { object: 'response', id: 'fixture', status: 'completed', output: [
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content }] },
        ] } : { choices: [{ message: { content }, finish_reason: 'stop' }] };
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
      } catch { response.writeHead(400).end(); }
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const endpoint = `http://127.0.0.1:${server.address().port}/gateway/v1`;
      const expectedPath = `/gateway/v1/${mode === 'responses' ? 'responses' : 'chat/completions'}`;
      const config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: workspace,
        codexModelSource: 'local_api', codexRoutingMode: 'manual', localAiKind: 'custom',
        localAiBaseUrl: mode === 'responses' ? endpoint + '/responses' : endpoint, localAiModel: 'fixture-model',
        localAiApiKey: 'fixture-only', localAiStream: false, localAiTimeoutMs: 5000,
        ...(isolated ? { toolIsolationMode: 'windows_appcontainer' } : {}) };
      const provider = await resolveProvider(config, {}, { getSetting: () => undefined }, {});
      const abortController = new AbortController();
      const deadline = setTimeout(() => abortController.abort(), 20_000);
      const events = [];
      try {
        const stream = provider.streamChat({ prompt: '检查实际项目说明，告诉我文件里的编号', sessionId: 'portable', turnId: mode,
          workingDirectory: workspace, abortController,
          workspacePlan: { version: 'cti-turn-workspace/v1', createdAt: new Date().toISOString(), expiresAfterTurn: true,
            resolvedFrom: 'session_binding', primaryWorkspace: { path: workspace, accessMode: 'read_write',
              evidenceIds: ['session_binding'], reason: 'package smoke', expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [] },
          executionRequirement: { kind: 'local_read_required', reason: 'package smoke', requiredToolFamilies: ['read'] } });
        for await (const chunk of stream) for (const line of chunk.split('\n')) {
          if (line.startsWith('data:')) events.push(JSON.parse(line.slice(5)));
        }
      } finally { clearTimeout(deadline); }
      assert.ok(!events.some(event => event.type === 'error'), JSON.stringify(events));
      assert.equal(events.filter(event => event.type === 'tool_use').length, 1);
      const results = events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data));
      assert.equal(results.length, 1);
      const tool = JSON.parse(results[0].content);
      assert.equal(tool.ok, true, JSON.stringify(tool));
      assert.ok(JSON.stringify(tool).includes(marker));
      assert.equal(JSON.parse(events.find(event => event.type === 'result')?.data ?? '{"is_error":true}').is_error, undefined);
      assert.ok(events.filter(event => event.type === 'text').map(event => String(event.data)).join('').includes(marker),
        JSON.stringify({ events, requests: calls.length }));
      assert.deepEqual(calls.map(call => [call.url, call.authorization]), Array(2).fill([expectedPath, 'Bearer fixture-only']));
      assert.ok(!JSON.stringify(calls[0].body).includes(marker));
      assert.ok(JSON.stringify(calls[1].body).includes(marker));
      assert.equal(fs.readFileSync(source, 'utf8'), marker);
      if (isolated) {
        const records = fs.readdirSync(home, { recursive: true }).map(String);
        const owners = records.filter(name => path.basename(name) === 'profile-owner.json');
        const ownTurn = owners.find(name => name.split(path.sep).includes(mode));
        assert.ok(ownTurn, JSON.stringify(records));
        const ownerFile = path.join(home, ownTurn);
        assert.equal(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).profileDeleted, true);
        assert.equal(fs.existsSync(path.join(path.dirname(ownerFile), 'projection')), false);
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
});
