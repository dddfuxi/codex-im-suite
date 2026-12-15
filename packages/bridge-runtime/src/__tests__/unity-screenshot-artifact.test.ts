import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CompatibleApiFailure, ProviderTerminalFailure, StreamChatParams } from 'claude-to-im/host';
import type { Config } from '../config.js';
import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import { collectJsonToolArtifacts, type JsonToolRequest } from '../local-agent-tool-protocol.js';
import { ManifestSlimCodexProvider } from '../manifest-codex-provider.js';
import { McpBridge } from '../mcp-bridge.js';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { TurnToolExecutor } from '../turn-tool-executor.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=', 'base64');
const toolRequest: JsonToolRequest = { action: 'tool_request', tool: 'mcp_call', args: {
  manifestHint: 'unitymcp', tool: 'manage_camera', arguments: { action: 'screenshot', capture_source: 'game_view', include_image: false },
} };
const prefab = 'Assets/Prefabs/Room.prefab';
const previewRequest: JsonToolRequest = { action: 'tool_request', tool: 'mcp_call', args: {
  manifestHint: 'unitymcp', tool: 'manage_asset', arguments: { action: 'get_info', path: prefab, generate_preview: true },
} };

async function fixture(t: TestContext, scenario: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-unity-screenshot-'));
  const workspace = path.join(root, 'project');
  const configRoot = path.join(root, 'config');
  for (const dir of [path.join(workspace, 'Temp'), path.join(workspace, 'Assets/Prefabs'), path.join(configRoot, 'mcp.d'), path.join(configRoot, 'action-manifests.d')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(workspace, prefab), '%YAML 1.1\n');
  const oldFile = path.join(workspace, 'old.png');
  fs.writeFileSync(oldFile, png);
  const previousRoot = process.env.CODEX_IM_SUITE_ROOT;
  process.env.CODEX_IM_SUITE_ROOT = root;
  const tools: string[] = [];
  const argumentsSeen: Array<Record<string, unknown>> = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  let modelCalls = 0;
  const modelRequests: string[] = [];
  const parent = new AbortController();
  let resolveLate!: () => void;
  const lateCapture = new Promise<void>(resolve => { resolveLate = resolve; });
  const server = http.createServer((incoming, response) => {
    let raw = '';
    incoming.setEncoding('utf8');
    incoming.on('data', chunk => { raw += chunk; });
    incoming.on('end', () => {
      const body = JSON.parse(raw);
      response.setHeader('content-type', 'application/json');
      const send = (payload: unknown) => response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: payload }));
      const tool = (payload: unknown) => send({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
      if (incoming.url === '/v1/chat/completions') {
        modelRequests.push(raw);
        modelCalls++;
        if (['composer-failed', 'preview-composer-failed'].includes(scenario) && modelCalls === 2) {
          response.statusCode = 503;
          response.end('fixture-private-error');
        } else response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
          content: JSON.stringify(scenario === 'preview-success' && modelCalls > 1
            ? { action: 'final_response', text: 'Prefab preview ready.' } : scenario.startsWith('preview-') ? previewRequest : toolRequest),
        } }] }));
      } else if (body.method === 'initialize') {
        response.setHeader('mcp-session-id', 'test-session'); send({ protocolVersion: '2025-06-18', capabilities: {} });
      } else if (body.method === 'notifications/initialized') {
        response.statusCode = 202; response.end();
      } else if (body.method === 'resources/read' && body.params.uri === 'mcpforunity://instances') {
        const instances = scenario === 'no-editor' ? [] : [{ name: 'fixture-editor' }];
        send({ contents: [{ uri: body.params.uri, text: JSON.stringify({ instance_count: instances.length, instances }) }] });
      } else if (body.method === 'tools/list') {
        send({ tools: [{ name: 'manage_camera', inputSchema: { type: 'object' } }, { name: 'manage_asset', inputSchema: {
          type: 'object', properties: { action: { enum: ['get_info', 'search'] }, path: { type: 'string' }, generate_preview: { type: 'boolean' } },
        } }] });
      } else if (body.method === 'tools/call') {
        const { name, arguments: args } = body.params;
        tools.push(name);
        if (name === 'execute_code') {
          const actual = ['wrong-editor', 'preview-wrong-editor'].includes(scenario) ? path.join(root, 'other-project') : workspace;
          tool({ success: true, data: { result: path.join(actual, 'Assets') } });
          return;
        }
        argumentsSeen.push(args);
        if (name === 'manage_asset') {
          if (scenario === 'preview-metadata') { tool({ success: true, data: { path: prefab, previewBase64: null } }); return; }
          assert.deepEqual(args, previewRequest.args.arguments);
          if (scenario === 'preview-changed-asset') fs.writeFileSync(path.join(workspace, prefab), 'changed while awaiting the Editor');
          if (scenario === 'preview-replaced-directory') {
            fs.renameSync(artifactDirectory, `${artifactDirectory}-original`);
            fs.mkdirSync(artifactDirectory);
          }
          const bytes = Buffer.from(png);
          if (scenario === 'preview-bad-crc') bytes[44] ^= 1;
          const payload = { success: true, message: 'fixture-private-editor', data: {
            path: scenario === 'preview-wrong-asset' ? 'Assets/Other.prefab' : prefab, isFolder: false,
            previewWidth: scenario === 'preview-wrong-size' ? 12 : 2, previewHeight: 2,
            previewBase64: scenario === 'preview-empty' ? null : bytes.toString('base64') + (scenario === 'preview-invalid-base64' ? '\n' : ''),
            artifacts: [oldFile],
          } };
          if (scenario === 'preview-cancelled') {
            parent.abort();
            timers.push(setTimeout(() => { tool(payload); resolveLate(); }, 40));
            return;
          }
          const structured = scenario === 'preview-conflict' ? { ...payload, success: false } : payload;
          send({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: structured });
          return;
        }
        if (scenario === 'explicit') { tool({ success: true }); return; }
        const filename = String(args.screenshot_file_name);
        assert.match(filename, /^cti-game-view-[a-f0-9-]{36}\.png$/u);
        assert.equal(args.output_folder, 'Temp');
        assert.equal(args.include_image, false);
        assert.equal(Object.hasOwn(args, 'artifact_root'), false);
        const relative = `Temp/${filename}`;
        const fresh = path.join(workspace, relative);
        assert.equal(fs.existsSync(fresh), false);
        if (scenario === 'success' || scenario === 'composer-failed') {
          fs.writeFileSync(fresh, png.subarray(0, png.length - 12));
          timers.push(setTimeout(() => fs.appendFileSync(fresh, png.subarray(-12)), 80));
        } else if (scenario === 'partial' || scenario === 'bad-crc') {
          const bytes = Buffer.from(png);
          if (scenario === 'bad-crc') bytes[44] ^= 1;
          fs.writeFileSync(fresh, scenario === 'partial' ? bytes.subarray(0, -12) : bytes);
        } else if (scenario === 'hardlink') {
          fs.linkSync(oldFile, fresh);
        } else if (scenario === 'cancelled') {
          timers.push(setTimeout(() => parent.abort(), 80));
          timers.push(setTimeout(() => { fs.writeFileSync(fresh, png); resolveLate(); }, 160));
        }
        tool({ success: scenario !== 'rejected', message: oldFile, data: {
          path: relative, fullPath: scenario === 'wrong-file' ? oldFile : fresh.replaceAll(path.sep, '/'),
          captureSource: 'game_view', isAsync: true, artifacts: [oldFile],
        } });
      } else { response.statusCode = 400; response.end(); }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (previousRoot === undefined) delete process.env.CODEX_IM_SUITE_ROOT; else process.env.CODEX_IM_SUITE_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  fs.writeFileSync(path.join(root, 'suite.manifest.json'), '{"name":"fixture-suite"}');
  fs.writeFileSync(path.join(configRoot, 'mcp.d', 'unity.json'), JSON.stringify({ id: 'unitymcp', type: 'http', cwd: workspace,
    healthCheck: { kind: 'mcp-http-resource', url: `${base}/mcp`, resourceUri: 'mcpforunity://instances' } }));
  fs.writeFileSync(path.join(configRoot, 'action-manifests.d', 'screenshot.json'), JSON.stringify({
    id: 'fixture.screenshot', displayName: 'Unity screenshot', enabled: true, type: 'mcp_tool_call',
    compatibility: { protocol: 'action-manifest/v1', suite: '>=0.2.0' }, match: { keywords: ['fixture-screenshot'] },
    mcp: { ...toolRequest.args, tool: 'manage_camera' },
  }));
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: workspace,
    allowedWorkspaceRoots: [workspace], codexModelSource: 'local_api', localAiKind: 'custom', localAiBaseUrl: `${base}/v1`, localAiModel: 'fixture-model' };
  const scope = { sessionId: 'session', turnId: 'turn' };
  const storage = new RuntimeTurnStorage({ artifactRoot: path.join(root, 'artifacts'), uploadRoot: path.join(root, 'uploads'), scratchRoot: path.join(root, 'scratch') });
  const artifactDirectory = storage.getArtifactDirectory(scope);
  const access = { workingDirectory: workspace, allowedRoots: [workspace], readOnly: false };
  const workspacePlan: NonNullable<StreamChatParams['workspacePlan']> = { version: 'cti-turn-workspace/v1', resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
    primaryWorkspace: { path: workspace, accessMode: 'read_write', evidenceIds: [], reason: 'fixture', expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [] };
  const executor = new TurnToolExecutor(new McpBridge(config));
  return { tools, argumentsSeen, parent, scope, storage, artifactDirectory, access, workspacePlan, executor, oldFile, config, lateCapture, modelRequests, modelCalls: () => modelCalls };
}

test('the production manifest route waits for the asynchronous PNG and registers the original bytes for turn recovery', async t => {
  const f = await fixture(t, 'success');
  const provider = new ManifestSlimCodexProvider(f.config, new CodexLocalCliProvider(f.config));
  const events = [];
  for await (const chunk of provider.streamChat({ ...f.scope, workspacePlan: f.workspacePlan, artifactDirectory: f.artifactDirectory,
    prompt: 'fixture-screenshot', executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['unity-mcp', 'artifact'] } })) {
    for (const line of chunk.split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
  }
  assert.equal(f.modelCalls(), 1);
  assert.deepEqual(f.tools, ['execute_code', 'manage_camera']);
  const toolUse = JSON.parse(events.find(event => event.type === 'tool_use')!.data);
  const completed = JSON.parse(events.find(event => event.type === 'tool_result')!.data);
  assert.equal(completed.tool_use_id, toolUse.id);
  assert.equal(completed.is_error, false);
  assert.doesNotMatch(completed.content, /old\.png|fullPath/u);
  const [registered, ...extra] = f.storage.registerToolResultArtifacts({ ...f.scope, workspacePlan: f.workspacePlan,
    toolUseId: toolUse.id, toolName: toolUse.name, isError: false, content: completed.content });
  assert.deepEqual(extra, []);
  assert.equal(registered.recoverableManagedOutput, true);
  assert.equal(path.dirname(registered.filePath), f.artifactDirectory);
  assert.deepEqual(fs.readFileSync(registered.filePath), png);
  assert.equal(f.storage.resolveTimeoutArtifacts(f.scope, [registered.id]).length, 1);
  const final = events.find(event => event.type === 'text')?.data as string;
  assert.match(final, /```cti-final/u);
  assert.ok(final.includes(path.basename(registered.filePath)));
});

test('the compatible API keeps the Unity PNG eligible for explicit delivery when final composition fails', async t => {
  const f = await fixture(t, 'composer-failed');
  const provider = new CodexLocalCliProvider({ ...f.config, localAiImageInput: true });
  const failures: CompatibleApiFailure[] = [];
  const events = [];
  for await (const chunk of provider.streamChat({ ...f.scope, workspacePlan: f.workspacePlan, artifactDirectory: f.artifactDirectory,
    prompt: 'Compare this with a new Unity Game View capture', files: [{ id: 'reference', type: 'image/png', name: 'reference.png', size: png.length, data: png.toString('base64') }],
    executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['unity-mcp', 'artifact'] },
    onProviderTerminalFailure: failure => { if (failure.kind === 'compatible_api') failures.push(failure); },
  })) {
    for (const line of chunk.split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
  }
  assert.equal(f.modelCalls(), 2);
  assert.equal(f.tools.filter(tool => tool === 'manage_camera').length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].phase, 'finalizing');
  assert.ok(!events.some(event => event.type === 'result' || event.type === 'text'));
  assert.doesNotMatch(JSON.stringify(events), /fixture-private-error/u);
  const toolUse = JSON.parse(events.find(event => event.type === 'tool_use')!.data);
  const toolResult = JSON.parse(events.find(event => event.type === 'tool_result')!.data);
  assert.equal(toolResult.tool_use_id, toolUse.id);
  assert.equal(toolResult.is_error, false);
  const [artifact] = f.storage.registerToolResultArtifacts({ ...f.scope, workspacePlan: f.workspacePlan, toolUseId: toolUse.id,
    toolName: toolUse.name, isError: false, content: toolResult.content });
  assert.equal(artifact.recoverableManagedOutput, true);
  assert.equal(f.storage.resolveTimeoutArtifacts(f.scope, [artifact.id]).length, 1);
  assert.deepEqual(fs.readFileSync(artifact.filePath), png);
});

for (const route of ['api', 'manifest'] as const) {
  test(`the ${route} screenshot path reports an unconnected Unity Editor without dispatch or replanning`, async t => {
    const f = await fixture(t, 'no-editor');
    const before = fs.readdirSync(f.artifactDirectory).sort();
    const api = new CodexLocalCliProvider(f.config);
    const provider = route === 'manifest' ? new ManifestSlimCodexProvider(f.config, api) : api;
    const failures: ProviderTerminalFailure[] = [];
    const events: Array<{ type: string; data: string }> = [];
    for await (const chunk of provider.streamChat({ ...f.scope, workspacePlan: f.workspacePlan, artifactDirectory: f.artifactDirectory,
      prompt: route === 'manifest' ? 'fixture-screenshot' : '用 Unity MCP 截一张 Game View 图',
      executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['unity-mcp', 'artifact'] },
      onProviderTerminalFailure: failure => failures.push(failure),
    })) {
      for (const line of chunk.split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
    }
    assert.deepEqual(failures, [{ kind: 'runtime_mcp', phase: 'execution', reason: 'editor_disconnected' }]);
    assert.deepEqual(f.tools, []);
    assert.equal(f.modelCalls(), 1);
    assert.match(events.find(event => event.type === 'text')?.data ?? '', /没有连接 Unity Editor，本次未派发工具/u);
    assert.equal(JSON.parse(events.find(event => event.type === 'result')!.data).is_error, true);
    assert.deepEqual(fs.readdirSync(f.artifactDirectory).sort(), before);
  });
}

for (const scenario of ['wrong-editor', 'wrong-file', 'partial', 'bad-crc', 'hardlink', 'rejected', 'missing', 'cancelled', 'explicit']) {
  test(`HTTP Unity screenshot: ${scenario}`, async t => {
    const f = await fixture(t, scenario);
    const before = fs.readdirSync(f.artifactDirectory).sort();
    let dispatches = 0;
    const request = scenario === 'explicit' ? { ...toolRequest, args: { ...toolRequest.args,
      arguments: { action: 'screenshot', output_folder: 'Assets/Requested', screenshot_file_name: 'requested.png' } } } : toolRequest;
    const result = f.executor.execute(request, { access: f.access, signal: f.parent.signal, onMcpDispatch: () => { dispatches++; },
      artifactDirectory: f.artifactDirectory, timeoutMs: 450 });
    if (scenario === 'cancelled') {
      await assert.rejects(result, { code: 'cancelled' });
      await f.lateCapture;
    }
    else {
      const outcome = await result;
      if (scenario === 'explicit') {
        assert.equal(outcome.ok, true);
        assert.equal(f.argumentsSeen[0]?.output_folder, 'Assets/Requested');
        assert.equal(f.argumentsSeen[0]?.screenshot_file_name, 'requested.png');
      } else {
        assert.equal(outcome.ok, false);
        assert.equal(outcome.replayBlocked, true);
        assert.doesNotMatch(JSON.stringify(outcome), /old\.png|other-project/u);
      }
      assert.deepEqual(collectJsonToolArtifacts(outcome), { images: [], files: [] });
    }
    assert.equal(dispatches, scenario === 'wrong-editor' ? 0 : 1);
    assert.deepEqual(f.tools, scenario === 'wrong-editor' ? ['execute_code'] : ['execute_code', 'manage_camera']);
    assert.deepEqual(fs.readdirSync(f.artifactDirectory).sort(), before);
    assert.deepEqual(fs.readFileSync(f.oldFile), png);
  });
}

for (const scenario of ['preview-success', 'preview-composer-failed']) {
  test(`compatible API receives only the managed Unity Prefab preview evidence: ${scenario}`, async t => {
    const f = await fixture(t, scenario);
    const provider = new CodexLocalCliProvider(f.config);
    const failures: CompatibleApiFailure[] = [];
    const events = [];
    for await (const chunk of provider.streamChat({ ...f.scope, workspacePlan: f.workspacePlan, artifactDirectory: f.artifactDirectory,
      prompt: `Generate a PNG thumbnail for the Unity Prefab ${prefab}`,
      executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['unity-mcp', 'artifact'] },
      onProviderTerminalFailure: failure => { if (failure.kind === 'compatible_api') failures.push(failure); },
    })) {
      for (const line of chunk.split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
    }
    assert.equal(f.tools.filter(tool => tool === 'manage_asset').length, 1);
    assert.equal(f.modelCalls(), 2);
    assert.match(f.modelRequests[0], /manifestHint=unitymcp; tool=manage_asset/u);
    assert.doesNotMatch(JSON.stringify([events, f.modelRequests]), /previewBase64|fixture-private-editor|old\.png|iVBORw0KGgo/u);
    assert.match(f.modelRequests[1], /artifactNames/u);
    assert.ok(!f.modelRequests[1].replace(/\\+/gu, '/').includes(f.artifactDirectory.replaceAll('\\', '/')));
    const toolUse = JSON.parse(events.find(event => event.type === 'tool_use')!.data);
    const toolResult = JSON.parse(events.find(event => event.type === 'tool_result')!.data);
    assert.equal(toolResult.tool_use_id, toolUse.id);
    assert.equal(toolResult.is_error, false);
    const [artifact, ...extra] = f.storage.registerToolResultArtifacts({ ...f.scope, workspacePlan: f.workspacePlan, toolUseId: toolUse.id,
      toolName: toolUse.name, isError: false, content: toolResult.content });
    assert.deepEqual(extra, []);
    assert.equal(artifact.recoverableManagedOutput, true);
    assert.equal(path.dirname(artifact.filePath), f.artifactDirectory);
    assert.deepEqual(fs.readFileSync(artifact.filePath), png);
    if (scenario === 'preview-composer-failed') {
      assert.deepEqual(failures.map(failure => failure.phase), ['finalizing']);
      assert.ok(!events.some(event => event.type === 'result' || event.type === 'text'));
      assert.equal(f.storage.resolveTimeoutArtifacts(f.scope, [artifact.id]).length, 1);
    } else {
      assert.deepEqual(failures, []);
      const final = events.find(event => event.type === 'text')?.data as string;
      assert.match(final, /```cti-final/u);
      assert.ok(final.includes(path.basename(artifact.filePath)));
    }
  });
}

for (const scenario of ['wrong-editor', 'wrong-asset', 'empty', 'bad-crc', 'wrong-size', 'invalid-base64', 'conflict', 'cancelled', 'traversal', 'destination', 'missing-directory', 'read-only', 'changed-asset', 'replaced-directory', 'metadata']) {
  test(`HTTP Unity Prefab preview: ${scenario}`, async t => {
    const f = await fixture(t, `preview-${scenario}`);
    const noDispatch = ['wrong-editor', 'traversal', 'destination', 'missing-directory', 'read-only'].includes(scenario);
    const before = fs.readdirSync(f.artifactDirectory);
    const args = { ...previewRequest.args.arguments as Record<string, unknown> };
    if (scenario === 'traversal') args.path = 'Assets/../Room.prefab';
    if (scenario === 'destination') args.output_folder = 'Assets';
    if (scenario === 'metadata') args.generate_preview = false;
    let dispatches = 0;
    const operation = f.executor.execute({ ...previewRequest, args: { ...previewRequest.args, arguments: args } },
      { access: { ...f.access, readOnly: scenario === 'read-only' },
        artifactDirectory: scenario === 'missing-directory' ? undefined : f.artifactDirectory,
        signal: f.parent.signal, onMcpDispatch: () => { dispatches++; } });
    if (scenario === 'cancelled') {
      await assert.rejects(operation, { code: 'cancelled' });
      await f.lateCapture;
    } else {
      const result = await operation;
      assert.equal(result.ok, scenario === 'metadata');
      assert.deepEqual(collectJsonToolArtifacts(result), { images: [], files: [] });
      assert.doesNotMatch(JSON.stringify(result), /fixture-private-editor|old\.png|other-project|iVBORw0KGgo/u);
    }
    assert.equal(dispatches, noDispatch ? 0 : 1);
    assert.deepEqual(f.tools, scenario === 'wrong-editor' ? ['execute_code'] : noDispatch ? [] : ['execute_code', 'manage_asset']);
    if (scenario === 'replaced-directory') {
      assert.deepEqual(fs.readdirSync(f.artifactDirectory), []);
      assert.deepEqual(fs.readdirSync(`${f.artifactDirectory}-original`), before);
    } else assert.deepEqual(fs.readdirSync(f.artifactDirectory), before);
  });
}
