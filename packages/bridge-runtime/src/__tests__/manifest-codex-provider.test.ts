import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it, type TestContext } from 'node:test';
import type { LLMProvider, ProviderTerminalFailure, StreamChatParams, TurnDeliveryLifecycle } from 'claude-to-im/host';
import { configToSettings, type Config } from '../config.js';
import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import { ManifestSlimCodexProvider } from '../manifest-codex-provider.js';
import { sseEvent } from '../sse-utils.js';
import { createRuntimeTurnStorage } from '../turn-storage.js';

type Event = { type: string; data: any };
async function collect(stream: ReadableStream<string>): Promise<Event[]> {
  const events: Event[] = [];
  for await (const chunk of stream) {
    for (const line of chunk.split('\n').filter((value) => value.startsWith('data:'))) {
      const event = JSON.parse(line.slice(5));
      try { event.data = JSON.parse(event.data); } catch { /* text */ }
      events.push(event);
    }
  }
  return events;
}

const request = { action: 'tool_request', tool: 'mcp_call', args: { manifestHint: 'fixture-mcp', tool: 'create_report', arguments: { id: 'real-42' } } };

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-manifest-agent-'));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'unmounted');
  const artifacts = path.join(root, 'artifacts');
  for (const dir of [workspace, outside, artifacts]) fs.mkdirSync(dir);
  const previous = process.env.CODEX_IM_SUITE_ROOT;
  process.env.CODEX_IM_SUITE_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_IM_SUITE_ROOT;
    else process.env.CODEX_IM_SUITE_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const modelRequests: Array<{ body: any; authorization?: string }> = [];
  const mcpMethods: string[] = [];
  let executions = 0;
  let modelResponse: string | null = JSON.stringify(request);
  let modelStatus = 200;
  let onModel: (() => void) | undefined;
  let holdTool = false;
  let checkHeldArtifactRoot: ((artifactRoot: string) => void) | undefined;
  let lateToolResponseMs: number | undefined;
  let cancelledToolResponse = false;
  let disconnectTool = false;
  let omitArtifactThrough = 0;
  let invalidOutput: 'unmounted' | 'protected' | 'hardlink' | 'redirected' | 'prose' | undefined;
  let structuredOutput = false;
  let disconnectInitialize = false;
  let onTool: (() => void) | undefined;
  const server = http.createServer((incoming, response) => {
    let raw = '';
    incoming.setEncoding('utf8');
    incoming.on('data', (value) => { raw += value; });
    incoming.on('end', () => {
      const body = JSON.parse(raw);
      response.setHeader('content-type', 'application/json');
      if (incoming.url === '/v1/chat/completions') {
        modelRequests.push({ body, authorization: incoming.headers.authorization });
        onModel?.();
        if (modelResponse === null) return;
        response.statusCode = modelStatus;
        response.end(JSON.stringify({ choices: [{ message: { content: modelResponse } }], usage: { prompt_tokens: 9, completion_tokens: 4 } }));
        return;
      }
      assert.equal(incoming.headers.authorization, undefined);
      mcpMethods.push(body.method);
      const result = (value: unknown) => response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: value }));
      if (body.method === 'initialize') {
        if (disconnectInitialize) { response.destroy(); return; }
        response.setHeader('mcp-session-id', 'fixture-session');
        result({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
      } else if (body.method === 'notifications/initialized') {
        response.statusCode = 202; response.end();
      } else if (body.method === 'tools/call') {
        assert.equal(body.params.name, 'create_report');
        assert.equal(body.params.arguments.id, 'real-42');
        if (!disconnectTool && !invalidOutput && executions >= omitArtifactThrough) {
          if (holdTool && checkHeldArtifactRoot) checkHeldArtifactRoot(body.params.arguments.artifact_root);
          else assert.equal(path.dirname(body.params.arguments.artifact_root), artifacts);
        }
        executions++;
        onTool?.();
        if (disconnectTool) { response.destroy(); return; }
        if (invalidOutput) {
          const artifactRoot = String(body.params.arguments.artifact_root);
          const outsideFile = path.join(outside, 'fixture-unmounted.txt');
          const output = invalidOutput === 'unmounted' ? outsideFile : invalidOutput === 'redirected'
            ? path.join(artifactRoot, 'redirected', path.basename(outsideFile))
            : path.join(artifactRoot, invalidOutput === 'protected' ? '.env' : 'unverified.txt');
          if (invalidOutput === 'redirected') {
            fs.writeFileSync(outsideFile, 'fixture', 'utf8');
            const link = path.dirname(output);
            if (!fs.existsSync(link)) fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
          } else if (invalidOutput === 'hardlink') {
            fs.writeFileSync(outsideFile, 'fixture', 'utf8');
            if (!fs.existsSync(output)) fs.linkSync(outsideFile, output);
          } else fs.writeFileSync(output, 'fixture', 'utf8');
          result({ content: [{ type: 'text', text: JSON.stringify(invalidOutput === 'prose'
            ? { success: true, message: `Reference only: ${output}` } : { success: true, files: [output] }) }] });
          return;
        }
        if (executions <= omitArtifactThrough) {
          result({ content: [{ type: 'text', text: '{"success":true,"message":"已运行，未返回文件"}' }] });
          return;
        }
        if (holdTool) {
          let release: ReturnType<typeof setTimeout> | undefined;
          if (lateToolResponseMs !== undefined)
            release = setTimeout(() => result({ content: [{ type: 'text', text: 'late fixture receipt' }] }), lateToolResponseMs);
          response.once('close', () => { cancelledToolResponse = !response.writableEnded; clearTimeout(release); });
          return;
        }
        const output = path.join(body.params.arguments.artifact_root, 'report.txt');
        fs.writeFileSync(output, '本轮真实产物：42', 'utf8');
        if (structuredOutput) {
          const other = path.join(outside, 'not-for-delivery.txt');
          fs.writeFileSync(other, 'fixture', 'utf8');
          result({ content: [{ type: 'text', text: '报告已生成' }],
            structuredContent: { success: true, files: [{ filePath: output }, { filePath: other }] } });
          return;
        }
        result({ content: [{ type: 'text', text: JSON.stringify({ success: true, files: [output], message: '报告已生成' }) }] });
      } else { response.statusCode = 400; response.end(); }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const mcpPath = path.join(root, 'config', 'mcp.d', 'fixture.json');
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  fs.mkdirSync(path.join(root, 'config', 'action-manifests.d'), { recursive: true });
  fs.writeFileSync(path.join(root, 'suite.manifest.json'), '{"name":"fixture-suite"}', 'utf8');
  fs.writeFileSync(path.join(root, 'config', 'action-manifests.d', 'fixture.json'), JSON.stringify({
    id: 'fixture.create-report', displayName: 'Fixture report', enabled: true, type: 'mcp_tool_call',
    compatibility: { protocol: 'action-manifest/v1', suite: '>=0.2.0' }, match: { keywords: ['fixture-report'] },
    mcp: { manifestHint: 'fixture-mcp', tool: 'create_report', arguments: { id: 'real-42' } },
  }), 'utf8');
  const setCwd = (cwd: string) => fs.writeFileSync(mcpPath, JSON.stringify({
    id: 'fixture-mcp', displayName: 'Fixture MCP', enabled: true, type: 'http', cwd,
    healthCheck: { url: `${base}/mcp` },
  }), 'utf8');
  setCwd(workspace);
  const config: Config = {
    runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: outside,
    allowedWorkspaceRoots: [root], unityProjectPath: outside, codexModelSource: 'local_api',
    localAiKind: 'custom', localAiBaseUrl: `${base}/v1`, localAiApiKey: 'fixture-api-key', localAiModel: 'fixture-model',
  };
  const mount = (target: string) => ({ path: target, accessMode: 'read_write' as const, evidenceIds: ['current_message'], reason: 'fixture', expiresAfterTurn: true as const });
  const params: StreamChatParams = {
    prompt: 'fixture-report', sessionId: 'manifest-fixture', workingDirectory: outside, additionalDirectories: [outside], artifactDirectory: artifacts,
    workspacePlan: { version: 'cti-turn-workspace/v1', primaryWorkspace: mount(workspace), temporaryMounts: [], deniedRoots: [], resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true },
    executionRequirement: { kind: 'artifact_required', reason: 'report', requiredToolFamilies: ['mcp', 'artifact'] },
  };
  const wrapped = (provider: LLMProvider = new CodexLocalCliProvider(config)) => new ManifestSlimCodexProvider(config, provider);
  return { root, workspace, outside, artifacts, config, params, wrapped, setCwd, modelRequests, mcpMethods,
    executions: () => executions,
    setResponse: (text: string | null, status = 200) => { modelResponse = text; modelStatus = status; },
    onModel: (callback: () => void) => { onModel = callback; },
    holdTool: (callback: () => void, lateResponseMs?: number, checkArtifactRoot?: (root: string) => void) => {
      holdTool = true; onTool = callback; lateToolResponseMs = lateResponseMs; checkHeldArtifactRoot = checkArtifactRoot;
    },
    cancelledToolResponse: () => cancelledToolResponse,
    disconnectTool: () => { disconnectTool = true; },
    omitArtifact: (calls = Number.POSITIVE_INFINITY) => { omitArtifactThrough = calls; },
    invalidOutput: (mode: NonNullable<typeof invalidOutput>) => { invalidOutput = mode; },
    useStructuredOutput: () => { structuredOutput = true; },
    disconnectInitialize: () => { disconnectInitialize = true; },
  };
}

describe('formal manifest wrapper with a custom API', () => {
  for (const mode of ['unmounted', 'protected', 'hardlink', 'redirected', 'prose'] as const) {
    it(`does not accept an existing ${mode} MCP path as a turn artifact`, async t => {
      const f = await fixture(t);
      f.invalidOutput(mode);
      const terminal: ProviderTerminalFailure[] = [];
      const events = await collect(f.wrapped().streamChat({ ...f.params, onProviderTerminalFailure: failure => terminal.push(failure) }));
      assert.equal(f.executions(), 1);
      assert.equal(events.find(event => event.type === 'result')?.data.is_error, true);
      assert.match(events.find(event => event.type === 'text')?.data ?? '', /未取得可交付产物/u);
      assert.deepEqual(terminal, [{ kind: 'runtime_mcp', phase: 'execution', reason: 'artifact_missing' }]);
    });
  }
  it('accepts only the current turn file in a structured MCP result with mixed paths', async t => {
    const f = await fixture(t);
    f.useStructuredOutput();
    const events = await collect(f.wrapped().streamChat(f.params));
    assert.equal(f.executions(), 1);
    assert.equal(events.find(event => event.type === 'result')?.data.is_error, undefined);
    const outputs: string[] = JSON.parse(events.find(event => event.type === 'tool_result')?.data.content).data.artifacts;
    assert.equal(outputs.length, 1);
    assert.equal(path.dirname(path.dirname(outputs[0])), f.artifacts);
    assert.match(path.relative(f.artifacts, outputs[0]).split(path.sep).join('/'), /^mcp-result-[^/]+\/report\.txt$/u);
    assert.equal(fs.readFileSync(outputs[0], 'utf8'), '本轮真实产物：42');
    assert.match(events.find(event => event.type === 'text')?.data ?? '', /report\.txt/u);
    assert.doesNotMatch(JSON.stringify(events), /not-for-delivery/u);
  });
  for (const route of ['manifest', 'agent_loop', 'local_direct'] as const) for (const failure of [
    'connection_lost', 'missing_artifact', 'outside_artifact',
    ...(route === 'manifest' ? ['turn_deadline'] as const : []),
    ...(route === 'local_direct' ? ['duplicate_args', 'unknown_target', 'literal_lifecycle_words'] as const : []),
  ] as const) {
    it(`never redispatches an action via ${route} after ${failure}`, async t => {
      const f = await fixture(t);
      if (failure === 'connection_lost') f.disconnectTool();
      else if (failure === 'turn_deadline') {
        f.config.bridgeProcessingTimeoutMs = 1800;
        f.holdTool(() => {}, undefined, root => {
          const relative = path.relative(path.join(process.env.CTI_HOME!, 'runtime', 'artifacts'), root);
          assert.match(relative.split(path.sep).join('/'), /^[\da-f-]{36}\/fixture-call\/mcp-output-[^/]+$/u);
        });
      }
      else if (failure === 'outside_artifact') f.invalidOutput('unmounted');
      else f.omitArtifact();
      if (route === 'agent_loop') fs.unlinkSync(path.join(f.root, 'config', 'action-manifests.d', 'fixture.json'));
      if (route === 'agent_loop' && failure !== 'connection_lost') {
        f.onModel(() => {
          if (f.modelRequests.length === 2) f.setResponse(JSON.stringify({ ...request,
            args: { ...request.args, arguments: { artifact_root: f.outside, id: 'real-42' } } }));
        });
      }
      const [{ initBridgeContext, _testOnly }, { resolveProvider }, { PendingPermissions }, { JsonFileStore },
        { createRuntimeTurnStorage }, { readWorkflowStatus, requestWorkflowRetry }] = await Promise.all([
        import('claude-to-im'), import('../main.js'), import('../permission-gateway.js'), import('../store.js'),
        import('../turn-storage.js'), import('../workflow-status.js'),
      ]);
      const config: Config = { ...f.config, defaultWorkDir: f.workspace, localLlmEnabled: true, localLlmRouterEnabled: true,
        ...(route === 'local_direct' ? { codexModelSource: 'official', localLlmRouterMode: 'local_only' } as const : {}),
        registeredProjects: [{ id: 'fixture', type: 'generic', enabled: true, displayName: 'Fixture', accessMode: 'read_write', workspaceRoot: f.workspace }] };
      const store = new JsonFileStore(configToSettings(config));
      const storage = createRuntimeTurnStorage(config);
      const llm = await resolveProvider(config, new PendingPermissions(), store, storage);
      initBridgeContext({ store, llm, turnStorage: storage, permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
      const chatId = `fixture-${failure}-${route}`;
      const sent: string[] = [];
      const attachments: string[] = [];
      const rejected = failure === 'duplicate_args' || failure === 'unknown_target';
      const directPrompt = failure === 'unknown_target'
        ? '调用 Other MCP 工具 create_report 参数 {"id":"real-42","note":"Fixture MCP，生成报告附件发我"}'
        : failure === 'duplicate_args'
          ? '调用 Fixture MCP 工具 create_report 参数 {"id":"discarded","id":"real-42","output":"生成报告附件发我"}'
          : `调用 Fixture MCP 工具 create_report 参数 {"id":"real-42","output":"生成真实的报告文件并把附件发给我${failure === 'literal_lifecycle_words' ? '，原样记下：停止、重启' : ''}"}`;
      await _testOnly.handleMessage({
        channelType: 'feishu', isRunning: () => true, isAuthorized: () => true,
        send: async (message: { text: string }) => { sent.push(message.text); return { ok: true, messageId: 'fixture-notice' }; },
        sendLocalFile: async (_chatId: string, file: string) => { attachments.push(file); return { ok: true, messageId: 'fixture-file' }; },
      } as unknown as Parameters<typeof _testOnly.handleMessage>[0], {
        messageId: 'fixture-call', address: { channelType: 'feishu', chatId, userId: 'fixture-owner' },
        text: route === 'local_direct' ? directPrompt
          : '调用 MCP fixture-report 生成真实的报告文件并把附件发给我。', timestamp: Date.now(),
      });
      assert.equal(f.executions(), rejected ? 0 : 1, JSON.stringify({ sent, methods: f.mcpMethods }));
      if (rejected) assert.deepEqual(f.mcpMethods, []);
      assert.equal(f.modelRequests.length, route === 'local_direct' ? 0 : failure !== 'connection_lost' && route === 'agent_loop' ? 2 : 1);
      assert.deepEqual(attachments, []);
      assert.equal(sent.length, 1);
      assert.match(sent[0], rejected ? /未完成/u : failure === 'connection_lost'
        ? /MCP 动作已提交.*核对现场/u : failure === 'turn_deadline'
          ? /整轮运行时限.*MCP 动作已提交.*未确认.*不会自动重跑/u : /MCP 工具已返回成功.*未取得可交付产物/u);
      assert.doesNotMatch(sent[0], /✅|补交产物|fixture-unmounted/u);
      const runs = readWorkflowStatus().runs.filter(run => run.chatId === chatId);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].status, 'failed');
      assert.equal(requestWorkflowRetry(runs[0].id, 'auto')?.retry?.status, 'unavailable');
      assert.equal(requestWorkflowRetry(runs[0].id, 'manual')?.retry?.status, 'unavailable');
    });
  }
  it('permits another real tool step, then the original invocation in the resulting state', async t => {
    const f = await fixture(t);
    fs.unlinkSync(path.join(f.root, 'config', 'action-manifests.d', 'fixture.json'));
    f.omitArtifact(2);
    f.onModel(() => {
      if (f.modelRequests.length === 2) f.setResponse(JSON.stringify({ ...request,
        args: { ...request.args, arguments: { id: 'real-42', format: 'text' } } }));
      if (f.modelRequests.length === 3) f.setResponse(JSON.stringify(request));
      if (f.modelRequests.length === 4) f.setResponse(JSON.stringify({ action: 'final_response', text: '报告已生成，请查收附件。' }));
    });
    const terminal: ProviderTerminalFailure[] = [];
    const events = await collect(new CodexLocalCliProvider(f.config).streamChat({
      ...f.params, onProviderTerminalFailure: failure => { terminal.push(failure); },
    }));
    assert.equal(f.executions(), 3);
    assert.equal(f.modelRequests.length, 4);
    assert.deepEqual(terminal, []);
    assert.match(events.find(event => event.type === 'text')?.data ?? '', /report\.txt/u);
    assert.equal(events.find(event => event.type === 'result')?.data.is_error, undefined);
  });
  it('does not report MCP submission when initialization failed before tools/call', async t => {
    const f = await fixture(t);
    f.disconnectInitialize();
    const terminal: ProviderTerminalFailure[] = [];
    const events = await collect(f.wrapped().streamChat({ ...f.params, onProviderTerminalFailure: failure => terminal.push(failure) }));
    assert.deepEqual(f.mcpMethods, ['initialize']);
    assert.equal(f.executions(), 0);
    assert.deepEqual(terminal, []);
    assert.equal(events.find(event => event.type === 'result')?.data.is_error, true);
  });
  it('explains local isolation to the actual API planner while preserving the separate MCP boundary', async t => {
    const f = await fixture(t);
    f.config.toolIsolationMode = 'windows_appcontainer';
    const events = await collect(f.wrapped().streamChat(f.params));
    assert.equal(events.some(event => event.type === 'error'), false, JSON.stringify(events));
    assert.equal(f.executions(), 1);
    assert.equal(f.modelRequests.length, 1);
    const planningPrompt = JSON.stringify(f.modelRequests[0].body.messages);
    assert.match(planningPrompt, /Local file and shell tools use one isolated workspace copy/u);
    assert.match(planningPrompt, /Use relative paths inside shell commands/u);
    assert.match(planningPrompt, /The trusted tool scope determines which executables are projected/u);
    assert.match(planningPrompt, /Configured stdio MCP with a declared isolation dependency closure shares this workspace copy/u);
    assert.match(planningPrompt, /HTTP MCP uses a separately authorized remote boundary/u);
    assert.equal((planningPrompt.match(/Local file and shell tools use one isolated workspace copy/gu) || []).length, 1);
  });

  for (const mode of ['nonzero', 'deadline'] as const) it(`preserves the native outcome of an isolated manifest shell action (${mode})`, {
    skip: process.platform !== 'win32', timeout: 20000,
  }, async t => {
    const f = await fixture(t);
    f.config.toolIsolationMode = 'windows_appcontainer';
    if (mode === 'deadline') f.config.bridgeProcessingTimeoutMs = 7000;
    const command = mode === 'nonzero' ? `node -e "require('fs').appendFileSync('workspace-only.txt','once');process.exit(7)"`
      : `node -e "require('fs').writeFileSync('started.json',JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)"`;
    const shellArtifact = { command, cwd: '.', timeoutMs: 12000, artifactPaths: ['report.txt'] };
    fs.writeFileSync(path.join(f.root, 'config', 'action-manifests.d', 'shell-fixture.json'), JSON.stringify({
      id: 'fixture.shell-report', displayName: 'Fixture shell report', description: 'Temporary shell action',
      enabled: true, type: 'shell_artifact', compatibility: { protocol: 'action-manifest/v1', suite: '>=0.2.0' },
      match: { keywords: ['synthetic-shell-output'] }, shellArtifact,
    }), 'utf8');
    f.setResponse(JSON.stringify({ action: 'tool_request', tool: 'shell_artifact', args: shellArtifact }));
    const terminal: ProviderTerminalFailure[] = [];
    const scope = { sessionId: f.params.sessionId, turnId: path.basename(f.root) };
    const running = collect(f.wrapped().streamChat({ ...f.params, ...scope,
      prompt: 'synthetic-shell-output',
      executionRequirement: { kind: 'artifact_required', reason: 'fixture report', requiredToolFamilies: ['shell', 'artifact'] },
      onProviderTerminalFailure: failure => terminal.push(failure),
    }));
    if (mode === 'deadline') {
      const isolation = path.join(createRuntimeTurnStorage(f.config).getScratchDirectory(scope), 'isolation');
      let owner: string | undefined, pid: number | undefined;
      for (let i = 0; i < 300 && !pid; i++) {
        try {
          const [id] = fs.readdirSync(isolation);
          if (id) {
            owner = path.join(isolation, id);
            pid = JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'projection', 'primary', 'started.json'), 'utf8')).pid;
          }
        } catch { /* Wait for the real isolated command to start. */ }
        if (!pid) await delay(20);
      }
      const events = await running;
      assert.ok(owner && pid, 'must reach the native execution phase');
      assert.throws(() => process.kill(pid, 0));
      assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8')).diskCleanup, 'removed');
      assert.deepEqual(terminal, [{ kind: 'manifest_turn', phase: 'execution', reason: 'deadline', timeoutMs: 7000 }]);
      assert.match(events.find(event => event.type === 'error')?.data, /执行工具时达到整轮运行时限/u);
      assert.ok(!events.some(event => ['text', 'tool_result', 'result'].includes(event.type)));
      assert.equal(f.modelRequests.length, 1);
      assert.deepEqual(fs.readdirSync(f.workspace), []);
      assert.deepEqual(fs.readdirSync(f.artifacts), []);
      return;
    }
    const events = await running;
    assert.equal(f.modelRequests.length, 1);
    assert.equal(events.filter(event => event.type === 'tool_use').length, 1, JSON.stringify(events));
    assert.equal(events.filter(event => event.type === 'tool_result' && event.data.is_error).length, 1);
    assert.deepEqual(terminal, [{ kind: 'runtime_isolation', phase: 'execution', reason: 'command_nonzero', exitCode: 7, workspaceReviewEntries: 1 }]);
    assert.equal(events.find(event => event.type === 'result')?.data.is_error, true);
    assert.match(events.find(event => event.type === 'text')?.data, /退出码 7/u);
    assert.deepEqual(fs.readdirSync(f.workspace), []);
    assert.deepEqual(fs.readdirSync(f.artifacts), []);
  });

  for (const pathKind of ['manifest', 'agent_loop'] as const) {
    it(`cancels a running MCP in the ${pathKind} path without claiming remote rollback or replaying`, async (t) => {
      const f = await fixture(t);
      let arrived!: () => void;
      const pending = new Promise<void>((resolve) => { arrived = resolve; });
      f.holdTool(arrived);
      const parent = new AbortController();
      const provider = pathKind === 'manifest' ? f.wrapped() : new CodexLocalCliProvider(f.config);
      const output = collect(provider.streamChat({ ...f.params, abortController: parent }));
      await pending;
      parent.abort();
      const events = await output;
      assert.equal(f.executions(), 1);
      assert.equal(events.some((event) => event.type === 'text' || event.type === 'result'), false);
      assert.match(events.find((event) => event.type === 'error')!.data, /取消/);
      if (pathKind === 'manifest') assert.match(events.find((event) => event.type === 'error')!.data, /远端执行状态未知/);
    });
  }

  it('enforces the whole-turn limit after the configured action has been dispatched', async t => {
    const f = await fixture(t);
    f.config.bridgeProcessingTimeoutMs = 1200;
    f.holdTool(() => {}, 2300);
    const failures: ProviderTerminalFailure[] = [];
    const events = await collect(f.wrapped().streamChat({ ...f.params, onProviderTerminalFailure: failure => failures.push(failure) }));
    assert.equal(f.modelRequests.length, 1);
    assert.equal(f.executions(), 1);
    assert.deepEqual(failures, [{ kind: 'manifest_turn', phase: 'execution', reason: 'deadline', timeoutMs: 1200, mcpOutcomeUnconfirmed: true }]);
    assert.match(events.find(event => event.type === 'error')?.data, /达到整轮运行时限.*MCP 动作已提交，执行结果未确认/u);
    assert.ok(!events.some(event => ['text', 'tool_result', 'result'].includes(event.type)));
    for (let attempt = 0; attempt < 25 && !f.cancelledToolResponse(); attempt++) await delay(20);
    assert.equal(f.cancelledToolResponse(), true);
    const [staging, ...extra] = fs.readdirSync(f.artifacts);
    assert.match(staging, /^mcp-output-/u);
    assert.deepEqual(extra, []);
    assert.deepEqual(fs.readdirSync(path.join(f.artifacts, staging)), []);
  });

  it('uses the production Provider factory including the Hub without starting a second tool loop', async (t) => {
    const f = await fixture(t);
    const [{ resolveProvider }, { PendingPermissions }, { JsonFileStore }, { createRuntimeTurnStorage }] = await Promise.all([
      import('../main.js'), import('../permission-gateway.js'), import('../store.js'), import('../turn-storage.js'),
    ]);
    const provider = await resolveProvider({ ...f.config, localLlmEnabled: true, localLlmRouterEnabled: true },
      new PendingPermissions(), new JsonFileStore(new Map()), createRuntimeTurnStorage(f.config));
    const events = await collect(provider.streamChat(f.params));
    assert.equal(events.some((event) => event.type === 'error'), false, JSON.stringify(events));
    assert.equal(f.executions(), 1);
    assert.equal(f.modelRequests.length, 1);
    assert.equal(events.filter((event) => event.type === 'tool_result').length, 1);
  });

  it('the production factory keeps a single normal-turn workflow pending until delivery is confirmed', async (t) => {
    const f = await fixture(t);
    const [{ resolveProvider }, { PendingPermissions }, { JsonFileStore }, { createRuntimeTurnStorage }, { readWorkflowStatus }] = await Promise.all([
      import('../main.js'), import('../permission-gateway.js'), import('../store.js'), import('../turn-storage.js'), import('../workflow-status.js'),
    ]);
    const store = new JsonFileStore(new Map());
    const session = store.createSession('delivery', '', '', f.params.workingDirectory);
    store.upsertChannelBinding({ channelType: 'feishu', chatId: 'factory-chat', codepilotSessionId: session.id,
      workingDirectory: f.params.workingDirectory!, displayName: 'fixture', mode: 'code', model: '' });
    const provider = await resolveProvider({ ...f.config, localLlmEnabled: true, localLlmRouterEnabled: true },
      new PendingPermissions(), store, createRuntimeTurnStorage(f.config));
    let lifecycle: TurnDeliveryLifecycle | undefined;
    const events = await collect(provider.streamChat({ ...f.params, sessionId: session.id, onDeliveryLifecycle: (value) => { lifecycle = value; } }));
    assert.equal(events.some((event) => event.type === 'error'), false, JSON.stringify(events));
    const runs = readWorkflowStatus().runs.filter((run) => run.sessionId === session.id);
    assert.equal(runs.length, 1); assert.notEqual(runs[0].status, 'succeeded'); assert.equal(f.executions(), 1);
    assert.equal(runs[0].execution?.toolUseCount, 1);
    const journal = lifecycle!.begin('verified result');
    await journal.prepare({ text: 'verified result', parseMode: 'plain', images: [], files: [] });
    await journal.dispatch('text', async () => ({ ok: true, messageId: 'real-fixture-receipt' }));
    lifecycle!.complete(); assert.equal(readWorkflowStatus().runs.find((run) => run.id === runs[0].id)?.status, 'succeeded');
  });

  it('hands a rejected manifest plan through the production factory as a terminal failure', async t => {
    const f = await fixture(t);
    f.setResponse(JSON.stringify(request).replace('"id":"real-42"', '"id":"other","id":"real-42"'));
    const [{ resolveProvider }, { PendingPermissions }, { JsonFileStore }, { createRuntimeTurnStorage }] = await Promise.all([
      import('../main.js'), import('../permission-gateway.js'), import('../store.js'), import('../turn-storage.js'),
    ]);
    const provider = await resolveProvider({ ...f.config, localLlmEnabled: true, localLlmRouterEnabled: true },
      new PendingPermissions(), new JsonFileStore(new Map()), createRuntimeTurnStorage(f.config));
    const terminal: ProviderTerminalFailure[] = [];
    const events = await collect(provider.streamChat({ ...f.params, onProviderTerminalFailure: failure => { terminal.push(failure); } }));
    assert.deepEqual(terminal, [{ kind: 'runtime_tool_plan', phase: 'planning', reason: 'plan_rejected' }]);
    assert.equal(f.modelRequests.length, 1);
    assert.deepEqual(f.mcpMethods, []);
    assert.equal(events.some(event => event.type === 'tool_use' || event.type === 'result'), false);
  });

  it('executes the configured MCP action exactly once and preserves real artifact and usage evidence', async (t) => {
    const f = await fixture(t);
    const events = await collect(f.wrapped().streamChat(f.params));
    assert.equal(events.some((event) => event.type === 'error'), false, JSON.stringify(events));
    assert.equal(f.executions(), 1);
    assert.equal(f.modelRequests.length, 1);
    assert.equal(events.filter((event) => event.type === 'tool_use').length, 1);
    assert.equal(events.filter((event) => event.type === 'tool_result').length, 1);
    assert.match(events.find((event) => event.type === 'text')!.data, /report.txt/);
    const output = JSON.parse(events.find(event => event.type === 'tool_result')!.data.content).data.artifacts[0];
    assert.equal(fs.readFileSync(output, 'utf8'), '本轮真实产物：42');
    assert.equal(events.find((event) => event.type === 'result')!.data.usage.input_tokens, 9);
    assert.equal(f.modelRequests[0].authorization, 'Bearer fixture-api-key');
    assert.doesNotMatch(JSON.stringify(f.modelRequests[0].body), new RegExp(f.outside.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(f.mcpMethods.includes('tools/list'), false);
    assert.doesNotMatch(JSON.stringify(f.modelRequests[0].body.messages), /Local file and shell tools use one isolated workspace copy/u);
  });

  for (const [name, response, status] of [
    ['invalid model output', 'done', 200],
    ['ambiguous nested argument', JSON.stringify(request).replace('"id":"real-42"', '"id":"other","id":"real-42"'), 200],
    ['prose wrapped action', 'Here is an example only:\n' + JSON.stringify(request), 200],
    ['multiple action frames', JSON.stringify(request) + '\n' + JSON.stringify(request), 200],
    ['different action', JSON.stringify({ ...request, args: { ...request.args, tool: 'delete_report' } }), 200],
    ['provider failure', 'private failure detail', 500],
  ] as const) {
    it(`never executes a fallback after ${name}`, async (t) => {
      const f = await fixture(t);
      f.setResponse(response, status);
      const events = await collect(f.wrapped().streamChat(f.params));
      assert.equal(f.executions(), 0);
      assert.deepEqual(f.mcpMethods, []);
      assert.equal(events.some((event) => event.type === 'tool_use' || event.type === 'result'), false);
      assert.match(events.find((event) => event.type === 'error')!.data, /未执行预设动作/);
      assert.doesNotMatch(JSON.stringify(events), /private failure detail|fixture-api-key/);
    });
  }

  it('accepts exactly one JSON action in a standalone Markdown fence', async t => {
    const f = await fixture(t);
    f.setResponse('```json\n' + JSON.stringify(request) + '\n```');
    const events = await collect(f.wrapped().streamChat(f.params));
    assert.equal(f.executions(), 1);
    assert.equal(events.filter(event => event.type === 'tool_result').length, 1);
  });

  it('rejects tool events from an incorrectly wired planner before invoking the outer action', async (t) => {
    const f = await fixture(t);
    const provider: LLMProvider = { streamChat(params) {
      assert.equal(params.interactionMode, 'response_only');
      assert.equal(params.workingDirectory, undefined);
      assert.equal(params.workspacePlan, undefined);
      return new ReadableStream({ start(controller) {
        controller.enqueue(sseEvent('tool_use', { name: 'already-executing' }));
        controller.enqueue(sseEvent('text', JSON.stringify(request)));
        controller.close();
      } });
    } };
    const events = await collect(f.wrapped(provider).streamChat(f.params));
    assert.equal(f.executions(), 0);
    assert.match(events.find((event) => event.type === 'error')!.data, /invalid_output/);
  });

  for (const mode of ['parent', 'consumer', 'timeout', 'already_cancelled'] as const) {
    it(`stops pending planning on ${mode} without touching MCP`, async (t) => {
      const f = await fixture(t);
      f.setResponse(null);
      let arrived!: () => void;
      const pendingRequest = new Promise<void>((resolve) => { arrived = resolve; });
      f.onModel(arrived);
      const abortController = new AbortController();
      if (mode === 'already_cancelled') abortController.abort();
      if (mode === 'timeout') f.config.bridgeProcessingTimeoutMs = 300;
      const failures: ProviderTerminalFailure[] = [];
      const stream = f.wrapped().streamChat({ ...f.params, abortController,
        onProviderTerminalFailure: failure => failures.push(failure) });
      if (mode === 'consumer') {
        const reader = stream.getReader();
        await pendingRequest;
        await reader.cancel();
      } else {
        const output = collect(stream);
        if (mode === 'parent') { await pendingRequest; abortController.abort(); }
        const events = await output;
        assert.match(events.find((event) => event.type === 'error')!.data,
          mode === 'timeout' ? /规划工具步骤时达到整轮运行时限/u : /取消/u);
      }
      assert.equal(f.executions(), 0);
      assert.deepEqual(f.mcpMethods, []);
      assert.equal(f.modelRequests.length, mode === 'already_cancelled' ? 0 : 1);
      assert.deepEqual(failures, mode === 'timeout'
        ? [{ kind: 'manifest_turn', phase: 'planning', reason: 'deadline', timeoutMs: 300 }] : []);
    });
  }

  it('reports the independent planner deadline without dispatching or expiring the turn budget', async (t) => {
    const f = await fixture(t);
    f.config.bridgeProcessingTimeoutMs = 180_000;
    const failures: ProviderTerminalFailure[] = [];
    let planningCalls = 0;
    const planner: LLMProvider = { streamChat: () => {
      planningCalls++;
      return new ReadableStream<string>();
    } };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const output = collect(f.wrapped(planner).streamChat({ ...f.params,
        onProviderTerminalFailure: failure => failures.push(failure) }));
      assert.equal(planningCalls, 1);
      t.mock.timers.tick(120_000);
      const events = await output;
      assert.deepEqual(failures, [{ kind: 'runtime_tool_plan', phase: 'planning', reason: 'planning_timeout' }]);
      assert.match(events.find(event => event.type === 'error')!.data, /工具规划超时，未派发工具/u);
      assert.equal(f.executions(), 0);
      assert.deepEqual(f.mcpMethods, []);
    } finally { t.mock.timers.reset(); }
  });

  for (const scope of ['unmounted', 'denied', 'temporary_mount'] as const) {
    it(`uses Workspace Plan scope for an MCP in ${scope}`, async (t) => {
      const f = await fixture(t);
      f.setCwd(f.outside);
      const plan = f.params.workspacePlan!;
      if (scope === 'temporary_mount') plan.temporaryMounts = [{ ...plan.primaryWorkspace, path: f.outside }];
      if (scope === 'denied') { plan.temporaryMounts = [{ ...plan.primaryWorkspace, path: f.outside }]; plan.deniedRoots = [{ path: f.outside, reason: 'private' }]; }
      const events = await collect(f.wrapped().streamChat(f.params));
      assert.equal(f.executions(), scope === 'temporary_mount' ? 1 : 0);
      assert.equal(events.find((event) => event.type === 'tool_result')!.data.is_error, scope !== 'temporary_mount');
      if (scope !== 'temporary_mount') assert.deepEqual(f.mcpMethods, []);
    });
  }

  it('refuses a missing primary workspace before making a model request', async (t) => {
    const f = await fixture(t);
    f.params.workspacePlan!.primaryWorkspace.path = path.join(f.root, 'missing');
    const events = await collect(f.wrapped().streamChat(f.params));
    assert.match(events.find((event) => event.type === 'error')!.data, /缺少有效工作区/);
    assert.equal(f.modelRequests.length, 0);
    assert.deepEqual(f.mcpMethods, []);
  });
});
