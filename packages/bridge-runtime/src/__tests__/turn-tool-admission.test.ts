import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it, type TestContext } from 'node:test';
import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';
import type { Config } from '../config.js';
import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import { ManifestSlimCodexProvider } from '../manifest-codex-provider.js';
import { LocalAgentProvider } from '../local-agent-provider.js';
import { OllamaProvider } from '../local-llm-provider.js';
import { PendingPermissions } from '../permission-gateway.js';
import { RuntimeTurnStorage } from '../turn-storage.js';
import { McpBridge } from '../mcp-bridge.js';
import { TurnToolExecutor } from '../turn-tool-executor.js';
import type { JsonToolRequest, JsonToolResult, JsonToolValidationOptions } from '../local-agent-tool-protocol.js';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-turn-tool-'));
  const workspace = path.join(root, 'workspace'), outside = path.join(root, 'other-project'), artifacts = path.join(root, 'artifacts');
  for (const dir of [workspace, outside, artifacts, path.join(root, 'config', 'mcp.d'), path.join(root, 'config', 'action-manifests.d')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'suite.manifest.json'), '{"name":"turn-tool-fixture"}', 'utf8');
  const previous = process.env.CODEX_IM_SUITE_ROOT;
  process.env.CODEX_IM_SUITE_ROOT = root;
  let server: http.Server | undefined;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_IM_SUITE_ROOT; else process.env.CODEX_IM_SUITE_ROOT = previous;
    try {
      if (server) {
        const owned = server;
        owned.closeAllConnections();
        await new Promise<void>((resolve, reject) => owned.close(error => error ? reject(error) : resolve()));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
  const calls: string[] = [];
  const toolNames: string[] = [];
  const modelRequests: unknown[] = [];
  let outcome: unknown = { success: true, message: 'fixture completed' };
  let repeatModelTool = false;
  let misbindToolReceipt = false;
  let healthHandler: http.RequestListener | undefined;
  server = http.createServer((incoming, response) => {
    if (incoming.method === 'GET') { calls.push('health'); if (healthHandler) healthHandler(incoming, response); else response.end('{}'); return; }
    let raw = '';
    incoming.setEncoding('utf8'); incoming.on('data', chunk => { raw += chunk; });
    incoming.on('end', () => {
      const message = JSON.parse(raw);
      response.setHeader('content-type', 'application/json');
      if (incoming.url === '/v1/chat/completions') {
        modelRequests.push(message);
        response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(modelRequests.length === 1 || repeatModelTool
          ? { action: 'tool_request', tool: 'mcp_call', args: { manifestHint: 'turn-tool-fixture', tool: 'create_report', arguments: { id: 'real-42' } } }
          : { action: 'final_response', text: '报告已生成，详情见附件。' }) } }] }));
        return;
      }
      calls.push(message.method);
      if (message.method === 'tools/call') toolNames.push(message.params.name);
      if (message.method === 'notifications/initialized') { response.statusCode = 202; response.end(); return; }
      if (message.method === 'initialize') response.setHeader('mcp-session-id', 'turn-tool-fixture');
      const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} }
        : message.method === 'tools/list' ? { tools: [{ name: 'create_report', inputSchema: { type: 'object' } }] }
          : { content: [{ type: 'text', text: JSON.stringify(outcome) }] };
      const id = misbindToolReceipt && message.method === 'tools/call' ? 'unrelated-request' : message.id;
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const manifest = { id: 'turn-tool-fixture', displayName: 'Fixture MCP', type: 'http', enabled: true, cwd: workspace, healthCheck: { url: `http://127.0.0.1:${address.port}` } };
  fs.writeFileSync(path.join(root, 'config', 'mcp.d', 'fixture.json'), JSON.stringify(manifest), 'utf8');
  fs.writeFileSync(path.join(root, 'config', 'action-manifests.d', 'fixture.json'), JSON.stringify({
    id: 'turn-tool.report', displayName: 'Report fixture', enabled: true, type: 'mcp_tool_call',
    compatibility: { protocol: 'action-manifest/v1', suite: '>=0.2.0' }, match: { keywords: ['fixture-report'] },
    mcp: { manifestHint: manifest.id, tool: 'create_report', arguments: { id: 'real-42' } },
  }), 'utf8');
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: outside, allowedWorkspaceRoots: [root],
    codexModelSource: 'local_api', localAiKind: 'custom', localAiBaseUrl: `http://127.0.0.1:${address.port}/v1`, localAiModel: 'fixture-model' };
  const request: JsonToolRequest = { action: 'tool_request', tool: 'mcp_call', args: { manifestHint: manifest.id, tool: 'create_report', arguments: {} } };
  const access: JsonToolValidationOptions = { workingDirectory: workspace, allowedRoots: [workspace], deniedRoots: [] };
  const params: StreamChatParams = { sessionId: 'turn-tool-fixture', prompt: '调用 Fixture MCP 工具 create_report 参数 {}', workingDirectory: workspace, artifactDirectory: artifacts };
  const local = new LocalAgentProvider(config, new PendingPermissions(), new OllamaProvider(config), {} as never);
  return { root, workspace, outside, artifacts, config, request, access, params, local, calls, toolNames, modelRequests,
    repeatModelTool() { repeatModelTool = true; },
    misbindToolReceipt() { misbindToolReceipt = true; },
    onHealth(handler: http.RequestListener) { healthHandler = handler; },
    setOutcome(value: unknown) { outcome = value; },
    setManifest(value: Record<string, unknown>) { fs.writeFileSync(path.join(root, 'config', 'mcp.d', 'fixture.json'), JSON.stringify({ ...manifest, ...value }), 'utf8'); },
    addManifest(file: string, value: Record<string, unknown>) { fs.writeFileSync(path.join(root, 'config', 'mcp.d', file + '.json'), JSON.stringify({ ...manifest, ...value }), 'utf8'); },
  };
}

function stdioFixture(f: Awaited<ReturnType<typeof fixture>>, malformed = false) {
  const script = path.join(f.root, 'mcp-server.mjs'), launcher = path.join(f.root, 'mcp-launcher.ps1');
  const log = path.join(f.root, 'stdio-calls.jsonl'), marker = path.join(f.root, 'pending.json');
  fs.writeFileSync(script, `import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
  if (msg.method === 'initialize') reply(msg.id, { capabilities: { tools: {} } });
  if (msg.method === 'tools/list') reply(msg.id, { tools: [{ name: 'create_report', inputSchema: { type: 'object' } }] });
  if (msg.method === 'tools/call') {
    if (${malformed}) { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {}, error: { message: 'private-error-details' } })); return; }
    if (msg.params.arguments.wait) { fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid })); setInterval(() => {}, 1000); return; }
    if (msg.params.arguments.fail) { reply(msg.id, { isError: true, content: [{ type: 'text', text: 'fixture platform refusal' }] }); return; }
    const file = path.join(msg.params.arguments.artifact_root, 'report.txt');
    fs.writeFileSync(file, '真实工具报告：42', 'utf8');
    reply(msg.id, { content: [{ type: 'text', text: JSON.stringify({ success: true, files: [file], message: 'report created' }) }] });
  }
});`, 'utf8');
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  fs.writeFileSync(launcher, [
    '$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `& ${quote(process.execPath)} ${quote(script)}`,
  ].join('\r\n'), 'utf8');
  f.setManifest({ type: 'stdio', launcher, healthCheck: undefined });
  return { marker, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] };
}

async function parseEvents(stream: ReadableStream<string>) {
  const events: Array<{ type: string; data: any }> = [];
  for await (const chunk of stream) for (const line of chunk.split('\n').filter(value => value.startsWith('data:'))) {
    const event = JSON.parse(line.slice(5));
    try { event.data = JSON.parse(event.data); } catch { /* Visible text. */ }
    events.push(event);
  }
  return events;
}

interface DispatchEntry {
  executeValidatedJsonToolRequest(request: JsonToolRequest, families: string[], artifacts?: string, access?: JsonToolValidationOptions, signal?: AbortSignal): Promise<JsonToolResult>;
}

async function runLocal(provider: LocalAgentProvider, params: StreamChatParams): Promise<string[]> {
  const events: string[] = [];
  const stream = localStream(provider, params);
  for await (const event of stream) events.push(event);
  return events;
}

function localStream(provider: LocalAgentProvider, params: StreamChatParams): ReadableStream<string> {
  return new ReadableStream<string>({ start: async controller => { await provider.handleMcpBridgeFastPath(controller, params, 'local_only'); } });
}

describe('production tool execution admission', () => {
  it('LocalAgent marks failed health after a completed startup script as a failed terminal result', { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t);
    const launcher = path.join(f.root, 'control.ps1');
    fs.writeFileSync(launcher, 'exit 0', 'utf8');
    f.setManifest({ launcher });
    f.onHealth((_req, response) => { response.statusCode = 500; response.end('private-health-error'); });
    const events = await parseEvents(localStream(f.local, { ...f.params, prompt: '启动 Fixture MCP' }));
    assert.equal(events.find(event => event.type === 'result')!.data.is_error, true);
    assert.deepEqual(f.calls, ['health']);
    assert.doesNotMatch(JSON.stringify(events), /private-health-error/);
  });

  for (const specialist of [false, true]) {
    it(`LocalAgent ${specialist ? 'Ignis preflight' : 'MCP status'} cancels a real pending health request without tools or success`, async t => {
      const f = await fixture(t);
      if (specialist) f.setManifest({ id: 'ignis-fixture', displayName: 'Ignis MCP' });
      let reached!: () => void;
      const pending = new Promise<void>(resolve => { reached = resolve; });
      f.onHealth(() => { reached(); });
      const parent = new AbortController(); t.after(() => parent.abort());
      const params = { ...f.params, abortController: parent, prompt: specialist ? '检查 Ignis 状态' : '检查 Fixture MCP 状态' };
      const stream = specialist ? new ReadableStream<string>({ start: async controller => { await f.local.handleIgnisFastPath(controller, params, 'local_only'); } }) : localStream(f.local, params);
      const rejected = assert.rejects(parseEvents(stream), { code: 'cancelled' });
      await pending; parent.abort(); await rejected;
      assert.deepEqual(f.calls, ['health']);
      assert.deepEqual(f.toolNames, []);
    });
  }

  for (const kind of ['api', 'manifest'] as const) {
    for (const invalid of ['missing_scope', 'missing_cwd', 'read_only', 'unmounted', 'denied'] as const) {
      it(`${kind} rejects ${invalid} before MCP discovery or execution`, async t => {
        const f = await fixture(t);
        const provider = new CodexLocalCliProvider(f.config);
        const entry = (kind === 'api' ? provider : new ManifestSlimCodexProvider(f.config, provider)) as unknown as DispatchEntry;
        const scope = invalid === 'missing_scope' ? undefined : { ...f.access,
          ...(invalid === 'missing_cwd' ? { workingDirectory: undefined } : {}),
          ...(invalid === 'read_only' ? { readOnly: true } : {}),
          ...(invalid === 'unmounted' ? { allowedRoots: [f.outside] } : {}),
          ...(invalid === 'denied' ? { deniedRoots: [f.workspace] } : {}),
        };
        const result = await entry.executeValidatedJsonToolRequest(f.request, [], undefined, scope);
        assert.equal(result.ok, false);
        assert.deepEqual(f.calls, [], 'refusal must precede every real HTTP request');
      });
    }
  }

  for (const intent of ['call', 'list'] as const) {
    it(`LocalAgent rejects unmounted ${intent} despite broader configured roots`, async t => {
      const f = await fixture(t);
      const events = await runLocal(f.local, {
        ...f.params, workingDirectory: f.outside,
        prompt: intent === 'list' ? 'Fixture MCP 有哪些工具' : f.params.prompt,
      });
      assert.deepEqual(f.calls, []);
      assert.match(events.join(''), /未完成|未挂载|工作区/u);
    });
  }

  it('the compatible API gets the runnable MCP schema even when earlier manifests cannot run in this turn', async t => {
    const f = await fixture(t);
    f.addManifest('00-host', { id: 'host-only', type: 'stdio', healthCheck: undefined });
    f.addManifest('01-unmounted', { id: 'outside-fixture', cwd: f.outside });
    f.addManifest('02-disabled', { id: 'disabled-fixture', enabled: false });
    f.addManifest('03-file', { id: 'file-fixture', cwd: path.join(f.workspace, 'not-a-directory') });
    fs.writeFileSync(path.join(f.workspace, 'not-a-directory'), 'fixture');
    const provider = new CodexLocalCliProvider({ ...f.config, toolIsolationMode: 'windows_appcontainer' });
    const events = await parseEvents(provider.streamChat({ ...f.params, prompt: '请用受控工具产出项目报告',
      executionRequirement: { kind: 'tool_required', reason: 'fixture', requiredToolFamilies: ['mcp'] },
    }));
    assert.match(JSON.stringify(f.modelRequests[0]), /Available MCP tool schemas.*turn-tool-fixture.*create_report/u);
    assert.doesNotMatch(JSON.stringify(f.modelRequests[0]), /host-only|outside-fixture|disabled-fixture|file-fixture/u);
    assert.equal(f.calls.filter(method => method === 'tools/list').length, 1);
    assert.deepEqual(f.toolNames, ['create_report']);
    assert.notEqual(events.find(event => event.type === 'result')?.data.is_error, true);
  });

  it('binds the exact manifest ID before aliases and refuses ambiguous or disabled selections without a real call', async t => {
    const f = await fixture(t);
    f.addManifest('00-shadow', { id: 'turn-tool-fixture-shadow', aliases: ['turn-tool-fixture', 'shared'] });
    f.setManifest({ aliases: ['shared'] });
    const executor = new TurnToolExecutor(new McpBridge(f.config));
    const request = (manifestHint: string): JsonToolRequest => ({ ...f.request, args: { ...f.request.args, manifestHint } });
    const result = await executor.execute(request('turn-tool-fixture'), { access: f.access });
    assert.equal(result.ok, true);
    assert.equal((result.data as { server: string }).server, 'turn-tool-fixture');
    assert.equal((await executor.execute(request('shared'), { access: f.access })).ok, false);
    assert.equal((await executor.execute(request('turn-tool'), { access: f.access })).ok, false);
    f.setManifest({ enabled: false });
    assert.equal((await executor.execute(request('turn-tool-fixture'), { access: f.access })).ok, false);
    assert.deepEqual(f.toolNames, ['create_report']);
  });

  it('uses the Unity prefab service without a fake Editor preflight and never routes Editor code to it', async t => {
    const f = await fixture(t);
    f.setManifest({ id: 'unityPrefabMCP', displayName: 'Unity Prefab MCP', aliases: ['unity prefab mcp', 'unity'] });
    const executor = new TurnToolExecutor(new McpBridge(f.config));
    const request: JsonToolRequest = { ...f.request, args: { ...f.request.args, manifestHint: 'unityPrefabMCP' } };
    assert.equal((await executor.execute(request, { access: f.access })).ok, true);
    assert.equal((await executor.execute({ action: 'tool_request', tool: 'unity_mcp_execute_code', args: { code: 'return 1;' } }, { access: f.access })).ok, false);
    assert.deepEqual(f.toolNames, ['create_report']);
  });

  for (const invalid of ['unmounted', 'read_only', 'cancelled'] as const) {
    it(`Ignis specialist refuses ${invalid} before health checks, service startup or tool execution`, async t => {
      const f = await fixture(t);
      f.setManifest({ id: 'ignis-fixture', displayName: 'Ignis MCP' });
      const parent = new AbortController();
      if (invalid === 'cancelled') parent.abort();
      const params: StreamChatParams = { ...f.params, prompt: '用 Ignis 生成一张猫图片', abortController: parent,
        workingDirectory: invalid === 'unmounted' ? f.outside : f.workspace,
        ...(invalid === 'read_only' ? { workspacePlan: {
          version: 'cti-turn-workspace/v1', primaryWorkspace: { path: f.workspace, accessMode: 'read_only', evidenceIds: [], reason: 'fixture', expiresAfterTurn: true },
          temporaryMounts: [], deniedRoots: [], resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
        } as const } : {}),
      };
      const run = parseEvents(new ReadableStream<string>({ start: async controller => { await f.local.handleIgnisFastPath(controller, params, 'local_only'); } }));
      if (invalid === 'cancelled') await assert.rejects(run, { code: 'cancelled' });
      else assert.equal((await run).find(event => event.type === 'result')!.data.is_error, true);
      assert.deepEqual(f.calls, []);
    });
  }

  it('Ignis specialist status uses admitted schema discovery and one actual tool call', async t => {
    const f = await fixture(t); f.setManifest({ id: 'ignis-fixture', displayName: 'Ignis MCP' });
    const events = await parseEvents(new ReadableStream<string>({ start: async controller => {
      await f.local.handleIgnisFastPath(controller, { ...f.params, prompt: '检查 Ignis 状态' }, 'local_only');
    } }));
    assert.equal(events.find(event => event.type === 'result')!.data.is_error, false);
    assert.ok(f.calls.includes('tools/list'));
    assert.deepEqual(f.toolNames, ['ignis_skills']);
  });

  it('Ignis retains the managed GLB and reports incomplete FBX in isolated mode without launching a host exporter', async t => {
    const f = await fixture(t); f.setManifest({ id: 'ignis-fixture', displayName: 'Ignis MCP' });
    const original = 'fixture-unmodified-GLB';
    const assetId = 'fixture-glb.glb';
    f.setOutcome({ data: { status: 'completed', file_ids: [assetId] } });
    f.onHealth((req, response) => response.end(req.url === `/ultra/${assetId}` ? original : '{}'));
    const realFetch = fetch;
    const cdn = t.mock.method(globalThis, 'fetch', (url: string | URL | Request, options?: RequestInit) => {
      const target = new URL(String(url));
      return target.hostname === 'cdn-asia.funplus-marketing.ai'
        ? realFetch(new URL(target.pathname, f.config.localAiBaseUrl), options) : realFetch(url, options);
    });
    const provider = new LocalAgentProvider({ ...f.config, toolIsolationMode: 'windows_appcontainer' },
      new PendingPermissions(), new OllamaProvider(f.config), new RuntimeTurnStorage({ uploadRoot: path.join(f.root, 'uploads'),
        artifactRoot: f.artifacts, scratchRoot: path.join(f.root, 'scratch') }));
    const params = { ...f.params, turnId: 'ignis-conversion-test', artifactDirectory: undefined,
      prompt: '用 Ignis 生成一个 3D 模型并拆分为 FBX 和贴图' };
    const events = await parseEvents(new ReadableStream<string>({ start: async controller => {
      await provider.handleIgnisFastPath(controller, params, 'local_only');
    } }));
    assert.deepEqual(f.toolNames, ['ignis_ask']);
    assert.equal(cdn.mock.calls.filter(call => String(call.arguments[0]).includes('/ultra/')).length, 1);
    assert.equal(events.find(event => event.type === 'result')!.data.is_error, true);
    const packet = JSON.parse(events.find(event => event.type === 'text')!.data.match(/```cti-final\n(.*)\n```/u)[1]);
    assert.match(packet.text, /^未完成 FBX\/贴图拆分/u);
    assert.match(packet.text, /受管产物 ID/u);
    assert.equal(packet.files.length, 1);
    assert.equal(fs.readFileSync(packet.files[0], 'utf8'), original);
  });

  for (const kind of ['api', 'manifest'] as const) {
    it(`${kind} preserves a real domain failure without replaying the tool`, async t => {
      const f = await fixture(t); f.setOutcome({ success: false, message: 'fixture domain refusal' });
      const provider = new CodexLocalCliProvider(f.config);
      const entry = (kind === 'api' ? provider : new ManifestSlimCodexProvider(f.config, provider)) as unknown as DispatchEntry;
      const result = await entry.executeValidatedJsonToolRequest(f.request, [], undefined, f.access);
      assert.equal(result.ok, false); assert.equal(result.error, 'fixture domain refusal');
      assert.equal(f.calls.filter(method => method === 'tools/call').length, 1);
    });
  }

  for (const kind of ['api', 'manifest', 'local_agent'] as const) {
    it(`${kind} stops after a real stdio protocol failure even if the model keeps requesting the same tool`, { skip: process.platform !== 'win32' }, async t => {
      const f = await fixture(t), stdio = stdioFixture(f, true);
      f.repeatModelTool();
      const provider = new CodexLocalCliProvider(f.config);
      const events = kind === 'local_agent' ? await parseEvents(localStream(f.local, f.params))
        : await parseEvents((kind === 'api' ? provider : new ManifestSlimCodexProvider(f.config, provider)).streamChat({ ...f.params,
          prompt: 'fixture-report', executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['mcp', 'artifact'] },
        }));
      assert.equal(stdio.calls().filter(message => message.method === 'tools/call').length, 1, 'an uncertain dispatched action must not return to the planner');
      assert.equal(events.some(event => event.type === 'tool_result' && !event.data.is_error), false);
      assert.equal(events.find(event => event.type === 'result')?.data.is_error, true, 'failed tools must produce an explicit failed terminal result');
      assert.equal(fs.existsSync(path.join(f.artifacts, 'report.txt')), false);
      assert.doesNotMatch(events.filter(event => event.type === 'text').map(event => String(event.data)).join(''), /private-error-details/u);
    });

    it(`${kind} executes a real stdio MCP exactly once through its production entry`, { skip: process.platform !== 'win32' }, async t => {
      const f = await fixture(t), stdio = stdioFixture(f);
      let events: Array<{ type: string; data: any }>;
      if (kind === 'local_agent') {
        const listed = await runLocal(f.local, { ...f.params, prompt: 'Fixture MCP 有哪些工具' });
        assert.match(listed.join(''), /create_report/u);
        events = await parseEvents(localStream(f.local, f.params));
      } else {
        const provider = new CodexLocalCliProvider(f.config);
        const entry: LLMProvider = kind === 'api' ? provider : new ManifestSlimCodexProvider(f.config, provider);
        events = await parseEvents(entry.streamChat({ ...f.params, prompt: 'fixture-report',
          executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['mcp', 'artifact'] },
        }));
        assert.ok(f.modelRequests.length > 0);
      }
      const toolCalls = stdio.calls().filter(message => message.method === 'tools/call');
      assert.equal(toolCalls.length, 1);
      const outputRoot = toolCalls[0].params.arguments.artifact_root;
      assert.equal(path.dirname(outputRoot), f.artifacts);
      assert.match(path.basename(outputRoot), /^mcp-output-/u);
      const succeeded = events.filter(event => event.type === 'tool_result' && !event.data.is_error);
      assert.equal(succeeded.length, 1);
      const [published, ...extra] = JSON.parse(succeeded[0].data.content).data.artifacts as string[];
      assert.deepEqual(extra, []);
      assert.match(path.relative(f.artifacts, published).split(path.sep).join('/'), /^mcp-result-[^/]+\/report\.txt$/u);
      assert.equal(fs.readFileSync(published, 'utf8'), '真实工具报告：42');
      assert.match(events.filter(event => event.type === 'text').map(event => event.data).join(''), /report\.txt/u);
    });
  }

  it('formal API does not replan an HTTP tool failure even when the model insists on repeating it', async t => {
    const f = await fixture(t);
    f.repeatModelTool(); f.setOutcome({ success: false, error: 'fixture partial effect requires verification', replayBlocked: false });
    const events = await parseEvents(new CodexLocalCliProvider(f.config).streamChat({ ...f.params, prompt: 'fixture-report',
      executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['mcp', 'artifact'] },
    }));
    assert.equal(f.calls.filter(method => method === 'tools/call').length, 1);
    assert.equal(events.some(event => event.type === 'tool_result' && !event.data.is_error), false);
    assert.equal(events.find(event => event.type === 'result')?.data.is_error, true);
    const failed = events.find(event => event.type === 'tool_result');
    assert.equal(JSON.parse(failed!.data.content).replayBlocked, true, 'remote payload cannot clear Runtime-owned replay blocking');
  });

  it('formal API stops after an oversized real HTTP MCP response without returning to model planning', async t => {
    const f = await fixture(t);
    f.repeatModelTool(); f.setOutcome({ success: true, data: 'x'.repeat(4 * 1024 * 1024) });
    const events = await parseEvents(new CodexLocalCliProvider(f.config).streamChat({ ...f.params, prompt: 'fixture-report',
      executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['mcp', 'artifact'] },
    }));
    assert.equal(f.calls.filter(method => method === 'tools/call').length, 1);
    assert.equal(events.some(event => event.type === 'tool_result' && !event.data.is_error), false);
    assert.equal(events.find(event => event.type === 'result')?.data.is_error, true);
    const failed = JSON.parse(events.find(event => event.type === 'tool_result')!.data.content);
    assert.match(failed.error, /response_limit/u);
    assert.equal(failed.replayBlocked, true);
    const reply = events.filter(event => event.type === 'text').map(event => String(event.data)).join('');
    assert.match(reply, /MCP 动作已提交.*无法确认执行结果/u);
    assert.doesNotMatch(reply, /response_limit/u);
  });

  it('formal API rejects a successful-looking HTTP result bound to another MCP request', async t => {
    const f = await fixture(t);
    fs.unlinkSync(path.join(f.root, 'config', 'action-manifests.d', 'fixture.json'));
    f.repeatModelTool(); f.misbindToolReceipt(); f.setOutcome({ success: true, message: 'private-unbound-receipt' });
    const events = await parseEvents(new CodexLocalCliProvider(f.config).streamChat({ ...f.params, prompt: '请调用可用工具生成报告并附上文件。',
      executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['mcp', 'artifact'] },
    }));
    assert.equal(f.calls.filter(method => method === 'tools/call').length, 1);
    assert.equal(f.modelRequests.length, 1);
    const tools = events.filter(event => event.type === 'tool_result');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].data.is_error, true);
    const failed = JSON.parse(tools[0].data.content);
    assert.match(failed.error, /protocol_error/u);
    assert.equal(failed.replayBlocked, true);
    assert.equal(events.find(event => event.type === 'result')?.data.is_error, true);
    assert.deepEqual(fs.readdirSync(f.artifacts).filter(name => name.startsWith('mcp-result-')), []);
    assert.doesNotMatch(JSON.stringify(events), /private-unbound-receipt|unrelated-request/u);
  });

  it('LocalAgent preserves a real stdio platform failure instead of publishing success', { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t), stdio = stdioFixture(f);
    const events = await parseEvents(localStream(f.local, { ...f.params, prompt: '调用 Fixture MCP 工具 create_report 参数 {"fail":true}' }));
    assert.equal(stdio.calls().filter(message => message.method === 'tools/call').length, 1);
    assert.equal(events.find(event => event.type === 'tool_result')!.data.is_error, true);
    assert.equal(events.find(event => event.type === 'result')!.data.is_error, true);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'report.txt')), false);
  });

  it('LocalAgent permits schema discovery in a read-only turn but refuses arbitrary stdio execution', { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t), stdio = stdioFixture(f);
    const params: StreamChatParams = { ...f.params, workspacePlan: {
      version: 'cti-turn-workspace/v1', primaryWorkspace: { path: f.workspace, accessMode: 'read_only', evidenceIds: ['current_message'], reason: 'fixture', expiresAfterTurn: true },
      temporaryMounts: [], deniedRoots: [], resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
    } };
    assert.match((await runLocal(f.local, { ...params, prompt: 'Fixture MCP 有哪些工具' })).join(''), /create_report/u);
    const events = await parseEvents(localStream(f.local, params));
    assert.equal(events.some(event => event.type === 'tool_use' || event.type === 'tool_result'), false);
    assert.equal(events.find(event => event.type === 'result')!.data.is_error, true);
    assert.equal(stdio.calls().filter(message => message.method === 'tools/call').length, 0);
  });

  it('LocalAgent cancellation terminates a real stdio child without a successful final result', { skip: process.platform !== 'win32', timeout: 12000 }, async t => {
    const f = await fixture(t), stdio = stdioFixture(f), parent = new AbortController();
    t.after(() => parent.abort());
    const running = runLocal(f.local, { ...f.params, abortController: parent, prompt: '调用 Fixture MCP 工具 create_report 参数 {"wait":true}' });
    const rejected = assert.rejects(running, { code: 'cancelled' });
    let pid: number | undefined;
    for (let i = 0; i < 250 && !pid; i++) {
      try { pid = JSON.parse(fs.readFileSync(stdio.marker, 'utf8')).pid; } catch { /* Wait for complete handshake. */ }
      if (!pid) await delay(20);
    }
    assert.ok(pid); parent.abort(); await rejected;
    assert.equal(stdio.calls().filter(message => message.method === 'tools/call').length, 1);
    assert.throws(() => process.kill(pid!, 0), /ESRCH/u);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'report.txt')), false);
  });
});
