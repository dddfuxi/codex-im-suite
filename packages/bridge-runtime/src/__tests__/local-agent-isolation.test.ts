import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { StreamChatParams } from 'claude-to-im/host';
import { LocalAgentProvider } from '../local-agent-provider.js';
import { PendingPermissions } from '../permission-gateway.js';
import { createRuntimeTurnStorage } from '../turn-storage.js';
import { configToSettings, type Config } from '../config.js';
import { RuntimeIsolatedToolTurn } from '../isolated-turn-tools.js';
import { OllamaProvider } from '../local-llm-provider.js';
import { WORKSPACE_PROTECTED_BASENAMES } from '@codex-im-suite/contracts/windows-isolation';
import { TOOL_RUNTIME_SCHEMA } from '@codex-im-suite/contracts/tool-runtimes';
import { probeLocalModelCapabilities } from '../local-model-capability.js';

function fixture(t: TestContext, patch: Partial<Config> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-local-isolated-'));
  const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'input.txt'), '原始内容', 'utf8');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: workspace,
    autoApprove: true, toolIsolationMode: 'windows_appcontainer', ...patch };
  const params: StreamChatParams = { prompt: '请执行本地文件修改和验证步骤', sessionId: 'local-isolated', turnId: path.basename(root),
    workspacePlan: { version: 'cti-turn-workspace/v1', createdAt: new Date().toISOString(), expiresAfterTurn: true,
      resolvedFrom: 'session_binding', deniedRoots: [], temporaryMounts: [], primaryWorkspace: {
        path: workspace, accessMode: 'read_write', evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true } } };
  const events: Array<{ type: string; data: any }> = [];
  const controller = { enqueue(value: string) {
    const event = JSON.parse(value.split('\n').find(line => line.startsWith('data: '))!.slice(6));
    try { event.data = JSON.parse(event.data); } catch { /* text */ } events.push(event);
  }, close() {}, desiredSize: 1, error(error: unknown) { throw error; } };
  const context: Parameters<LocalAgentProvider['handleRoutedExecution']>[2] = {
    mode: 'local_only', conservative: { useLocal: true, preferredDecision: 'use_local_profile', reason: 'fixture',
      compressedPrompt: params.prompt, compressedHistory: '', requestKind: 'tool_request', allowLocalFallback: false,
      highRisk: false, readOnlyDraftOnly: false, executionIntent: true, canFastPath: false },
  };
  const plan = (steps: unknown[]) => ({ action: 'multi_step', reason: 'isolated local plan', taskKind: 'tool_request', steps, safetyFlags: [], finalReplyMode: 'concise' });
  const permissions = new PendingPermissions();
  const model = new OllamaProvider(config);
  const provider = new LocalAgentProvider(config, permissions, model, createRuntimeTurnStorage(config));
  const execute = (steps: unknown[], mode = 'local_only') => (provider as any).executePlan(controller, params, { ...context, mode }, plan(steps));
  const isolationRoot = path.join(createRuntimeTurnStorage(config).getScratchDirectory({ sessionId: params.sessionId, turnId: params.turnId! }), 'isolation');
  const owner = () => path.join(isolationRoot, fs.readdirSync(isolationRoot).find(name => /^[a-f0-9]{32}$/u.test(name))!);
  return { root, workspace, config, params, events, controller, context, plan, provider, permissions, model, execute, isolationRoot, owner };
}

test('LocalAgent keeps PowerShell, edits, reads and regex search in one copy and exports final file bytes', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const f = fixture(t);
  const result = await f.execute([
    { type: 'read_file', path: 'input.txt' },
    { type: 'write_file', path: 'input.txt', content: '第一次写入中文\n' },
    { type: 'shell_command', command: "Add-Content -LiteralPath 'input.txt' -Value '第二步中文' -Encoding UTF8;[Console]::Write('powershell-ok')" },
    { type: 'search_text', path: '.', pattern: '第二步.*中文' },
    { type: 'read_file', path: 'input.txt' },
    { type: 'write_file', path: 'new.txt', content: '附件正文\n' },
    { type: 'shell_command', command: "Add-Content -LiteralPath 'new.txt' -Value 'shell-last' -Encoding UTF8" },
    { type: 'read_file', path: 'new.txt' },
  ]);
  assert.deepEqual(result, { handled: true });
  assert.equal(f.events.find(event => event.type === 'result')?.data.is_error, false, JSON.stringify(f.events));
  const outputs = f.events.filter(event => event.type === 'tool_result').map(event => event.data.content);
  assert.equal(outputs[0], '原始内容');
  assert.match(outputs[2], /powershell-ok/u);
  assert.match(outputs[3], /input.txt:2: 第二步中文/u);
  assert.match(outputs[4], /第一次写入中文[\s\S]*第二步中文/u);
  assert.match(outputs[7], /shell-last/u);
  const final = f.events.find(event => event.type === 'text')!.data;
  assert.match(final, /未写回真实项目/u);
  assert.match(final, /隔离副本已登记 2 项文件变更.*运行历程.*审阅/u);
  const envelope = JSON.parse(/```cti-final\s*([\s\S]*?)```/u.exec(final)![1]);
  assert.equal(envelope.files.length, 2);
  const contents = envelope.files.map((file: string | { path: string }) => fs.readFileSync(typeof file === 'string' ? file : file.path, 'utf8'));
  assert(contents.some((text: string) => text.includes('第二步中文')));
  assert(contents.some((text: string) => text.includes('shell-last')));
  assert.equal(fs.readFileSync(path.join(f.workspace, 'input.txt'), 'utf8'), '原始内容');
  assert.equal(fs.existsSync(path.join(f.workspace, 'new.txt')), false);
  const record = JSON.parse(fs.readFileSync(path.join(f.owner(), 'execution.json'), 'utf8'));
  assert.equal(record.phase, 'succeeded'); assert.equal(record.commands.length, 5);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
});

test('LocalAgent PowerShell checks the native language policy before dispatching the user command', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t);
  const failures: unknown[] = [];
  f.params.onProviderTerminalFailure = failure => failures.push(failure);
  const command = "[Console]::Write('cti-user-command-ran')";
  assert.deepEqual(await f.execute([{ type: 'shell_command', command }]), { handled: true });
  const tool = f.events.find(event => event.type === 'tool_result')!.data;
  const terminal = f.events.find(event => event.type === 'result')!.data;
  const status = f.events.filter(event => event.type === 'status').at(-1)!.data;
  const owner = f.owner();
  const record = JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8'));
  assert.equal(status.cleanupConfirmed, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  if (tool.content === 'Windows 安全策略限制了隔离 PowerShell，本次命令未执行。') {
    assert.equal(record.commands.length, 1, 'only the trusted probe was dispatched');
    assert.equal(tool.is_error, true);
    assert.equal(terminal.is_error, true);
    assert.equal(status.executionPhase, 'execution');
    assert.deepEqual(failures, [{ kind: 'runtime_isolation', phase: 'execution', reason: 'powershell_restricted' }]);
    assert.doesNotMatch(f.events.find(event => event.type === 'text')!.data, /cti-final|清理未确认/u);
    t.diagnostic('Restricted Windows language policy: command dispatch was refused and the profile was removed.');
  } else {
    assert.equal(record.commands.length, 2, 'the trusted probe ran before the command');
    assert.match(tool.content, /cti-user-command-ran/u);
    assert.equal(tool.is_error, false);
    assert.equal(terminal.is_error, false);
    assert.deepEqual(failures, []);
  }
});

test('LocalAgent preserves an earlier isolated write when a later read fails', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t);
  const failures: unknown[] = [];
  f.params.onProviderTerminalFailure = failure => failures.push(failure);
  assert.deepEqual(await f.execute([
    { type: 'write_file', path: 'draft.txt', content: '已写入隔离副本' },
    { type: 'read_file', path: 'missing.txt' },
    { type: 'write_file', path: 'never.txt', content: '不应继续写入' },
  ]), { handled: true });
  assert.deepEqual(failures, [{ kind: 'runtime_isolation', phase: 'execution', reason: 'execution_incomplete', workspaceReviewEntries: 1 }]);
  assert.equal(f.events.filter(event => event.type === 'tool_result').length, 2);
  assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, true);
  const final = f.events.find(event => event.type === 'text')!.data;
  assert.match(final, /任务未完成[\s\S]*登记 1 项文件变更/u);
  assert.doesNotMatch(final, /cti-final/u);
  assert.deepEqual(fs.readdirSync(f.workspace), ['input.txt']);
});

test('LocalAgent formal routed planner receives the real isolation environment and shares its copy across steps', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t);
  const install = path.join(f.root, 'private-tool-install'), manifestPath = path.join(f.root, 'tool-runtimes.json');
  fs.mkdirSync(install);
  fs.copyFileSync(process.execPath, path.join(install, 'cti-plan-probe.exe'));
  fs.writeFileSync(manifestPath, JSON.stringify({ schema: TOOL_RUNTIME_SCHEMA, runtimes: [
    { id: 'fixture-helper', kind: 'executable', sourceDirectory: install, entryPoint: 'cti-plan-probe.exe', pathDirectories: ['.'] },
  ] }));
  f.config.toolRuntimeManifestPath = manifestPath;
  const invokeProjectedTool = [
    "$tool = Get-Command -Name 'cti-plan-probe.exe' -CommandType Application",
    "$proof = [IO.Path]::Combine([Environment]::CurrentDirectory,'version.txt')",
    "$child = Start-Process -FilePath $tool.Source -ArgumentList '--version' -NoNewWindow -Wait -PassThru -RedirectStandardOutput $proof",
    "if ($child.ExitCode -ne 0) { throw ('projected tool exit ' + $child.ExitCode) }",
    "Add-Content -LiteralPath 'routed.txt' -Value (Get-Content -LiteralPath 'version.txt') -Encoding UTF8",
  ].join('; ');
  f.context.route = { decision: 'use_local_profile', taskKind: 'tool_request', reason: 'fixture', needsCodex: false,
    canAnswerLocally: false, compressedPrompt: f.params.prompt, compressedHistory: '', suggestedReplyMode: 'concise', safetyFlags: [] };
  let planningPrompt = '';
  const planning = t.mock.method(f.model, 'complete', async (messages: Parameters<OllamaProvider['complete']>[0]) => {
    const system = messages.find(message => message.role === 'system')!.content;
    planningPrompt = system;
    assert.match(system, /one isolated workspace copy/u);
    assert.match(system, /Windows PowerShell with the CTI: drive/u);
    assert.match(system, /stdio MCP with a declared isolation dependency closure shares this workspace copy/u);
    assert.match(system, /undeclared stdio execution is refused/u);
    assert.match(system, /HTTP MCP uses a separately authorized remote boundary/u);
    assert.equal(fs.existsSync(f.isolationRoot), false, 'planning must not create a native owner');
    fs.writeFileSync(manifestPath, '{}');
    return { text: JSON.stringify(f.plan([
      { type: 'write_file', path: 'routed.txt', content: '正式规划中文' },
      { type: 'shell_command', requiresPermission: false, command: invokeProjectedTool },
      { type: 'read_file', path: 'routed.txt' },
    ])) };
  });
  assert.deepEqual(await f.provider.handleRoutedExecution(f.controller, f.params, f.context), { handled: true });
  assert.equal(planning.mock.callCount(), 1);
  assert.match(planningPrompt, /Declared optional shell runtimes.*fixture-helper \(cti-plan-probe\.exe\)/u);
  assert.doesNotMatch(planningPrompt, /private-tool-install|tool-runtimes\.json/u);
  const outputs = f.events.filter(event => event.type === 'tool_result').map(event => event.data.content);
  assert.equal(f.events.find(event => event.type === 'result')?.data.is_error, false, JSON.stringify(outputs));
  assert.match(outputs.at(-1)!, /正式规划中文[\s\S]*v\d+\.\d+\.\d+/u);
  assert.match(outputs.at(-1)!, new RegExp(process.version.replaceAll('.', '\\.'), 'u'));
  assert.equal(fs.existsSync(path.join(f.workspace, 'routed.txt')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, 'version.txt')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
});

for (const outcome of ['complete', 'second_missing', 'plain_shell'] as const) {
  test(`LocalAgent artifact plan keeps confirmed output and correctly reports ${outcome}`, { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
    const f = fixture(t);
    f.params.prompt = '请执行本地命令生成报告文件并把附件发给我';
    f.params.executionRequirement = { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['shell'] };
    f.context.route = { decision: 'use_local_profile', taskKind: 'tool_request', reason: 'fixture', needsCodex: false,
      canAnswerLocally: false, compressedPrompt: f.params.prompt, compressedHistory: '', suggestedReplyMode: 'concise', safetyFlags: [] };
    const failures: unknown[] = [];
    f.params.onProviderTerminalFailure = failure => failures.push(failure);
    const steps = outcome === 'plain_shell' ? [{ type: 'shell_command', command: "[Console]::Write('plain-shell-ok')" }] : [
      { type: 'shell_artifact', command: "Set-Content -LiteralPath 'first.txt' -Value 'first-proof'", artifactPaths: ['first.txt'] },
      { type: 'shell_artifact', command: outcome === 'complete'
        ? "Set-Content -LiteralPath 'second.txt' -Value (Get-Content -LiteralPath 'first.txt')"
        : "[Console]::Write('no-second-output')", artifactPaths: ['second.txt'] },
    ];
    let planningPrompt = '';
    t.mock.method(f.model, 'complete', async (messages: Parameters<OllamaProvider['complete']>[0]) => {
      planningPrompt = messages[0].content;
      return { text: JSON.stringify(f.plan(steps)) };
    });
    assert.deepEqual(await f.provider.handleRoutedExecution(f.controller, f.params, f.context), { handled: true });
    assert.match(planningPrompt, /shell_artifact.*artifactPaths/u);
    const terminal = f.events.find(event => event.type === 'result')!.data;
    assert.equal(terminal.is_error, outcome !== 'complete');
    const text = f.events.find(event => event.type === 'text')!.data;
    if (outcome === 'complete') {
      assert.deepEqual(failures, []);
      assert.match(text, /cti-final/u);
    } else {
      assert.doesNotMatch(text, /cti-final/u);
      assert.equal((failures[0] as { reason: string }).reason, 'artifact_missing');
    }
    const uses = new Map(f.events.filter(event => event.type === 'tool_use').map(event => [event.data.id, event.data.name]));
    const storage = createRuntimeTurnStorage(f.config);
    const records = f.events.filter(event => event.type === 'tool_result').flatMap(({ data }) => storage.registerToolResultArtifacts({
      sessionId: f.params.sessionId, turnId: f.params.turnId!, workspacePlan: f.params.workspacePlan,
      toolUseId: data.tool_use_id, toolName: uses.get(data.tool_use_id)!, content: data.content, isError: data.is_error,
    }, { managedOnly: true }));
    assert.equal(records.length, outcome === 'complete' ? 2 : outcome === 'second_missing' ? 1 : 0);
    assert(records.every(record => record.recoverableManagedOutput && fs.readFileSync(record.filePath, 'utf8').trim() === 'first-proof'));
    assert.deepEqual(fs.readdirSync(f.workspace), ['input.txt']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  });
}

for (const outcome of ['missing', 'deadline', 'consumer'] as const) test(`selected local-only Shell: ${outcome} preserves failure or cancellation and waits for native cleanup`, { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const f = fixture(t, { codexModelSource: 'official', localLlmEnabled: true, localLlmRouterEnabled: true,
    localLlmRouterMode: 'local_only', localAiKind: 'custom', localAiModel: 'local-plan-fixture',
    ...(outcome === 'deadline' ? { bridgeProcessingTimeoutMs: 7000 } : {}) });
  f.config.registeredProjects = [{ id: 'local-output', displayName: '本地报告夹具', type: 'generic', enabled: true, accessMode: 'read_write', workspaceRoot: f.workspace }];
  const requests: any[] = [];
  const server = http.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const message = body.tools?.length ? { tool_calls: [{ id: 'fixture-probe', type: 'function',
        function: { name: body.tools[0].function.name, arguments: '{"marker":"cti-tool-probe"}' } }] }
        : { content: JSON.stringify(f.plan([
          { type: 'shell_artifact', command: "Set-Content -LiteralPath 'first.txt' -Value 'workflow-first'", artifactPaths: ['first.txt'] },
          { type: 'shell_artifact', command: outcome === 'consumer'
            ? "Set-Content -LiteralPath 'started.txt' -Value $PID; Start-Sleep -Seconds 30"
            : outcome === 'deadline' ? 'Start-Sleep -Seconds 30' : "[Console]::Write('nothing-created')", artifactPaths: ['missing.txt'] },
        ])) };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message }] }));
    } catch { response.writeHead(400).end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  f.config.localAiBaseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  assert.equal((await probeLocalModelCapabilities(f.config)).toolCallingState, 'passed');
  const [{ initBridgeContext, _testOnly, registerAdapter }, { resolveProvider, startWorkflowRetryService }, { JsonFileStore },
    { ArtifactEncodingInspector }, { readWorkflowStatus, requestWorkflowRetry }] = await Promise.all([
    import('claude-to-im'), import('../main.js'), import('../store.js'), import('../artifact-encoding-inspector.js'), import('../workflow-status.js'),
  ]);
  const storage = createRuntimeTurnStorage(f.config);
  const store = new JsonFileStore(configToSettings(f.config));
  const llm = await resolveProvider(f.config, f.permissions, store, storage);
  const prompt = '请执行 PowerShell 命令生成一份报告文件，再生成一份明细文件，把两个文件作为附件发给我。';
  if (outcome === 'consumer') {
    const reader = llm.streamChat({ ...f.params, prompt, onDeliveryLifecycle: () => {},
      executionRequirement: { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['shell', 'artifact'] },
    }).getReader();
    try {
      let pid: number | undefined;
      for (let i = 0; i < 400 && !pid; i++) {
        try { pid = Number(fs.readFileSync(path.join(f.owner(), 'lease', 'projection', 'primary', 'started.txt'), 'utf8').trim()); } catch { /* Wait for the actual second process. */ }
        if (!pid) await delay(25);
      }
      assert.ok(pid);
      await reader.cancel();
      assert.throws(() => process.kill(pid!, 0));
      const record = JSON.parse(fs.readFileSync(path.join(f.owner(), 'execution.json'), 'utf8'));
      assert.equal(record.diskCleanup, 'removed');
      assert.equal(readWorkflowStatus().runs.find(run => run.sessionId === f.params.sessionId)?.status, 'cancelled');
      assert.equal(requests.length, 2);
      assert.deepEqual(fs.readdirSync(f.workspace), ['input.txt']);
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return;
  }
  initBridgeContext({ store, llm, turnStorage: storage, artifactEncoding: new ArtifactEncodingInspector(),
    permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
  const sent: string[] = [];
  const deliveries: Array<{ bytes: string; replyTo?: string }> = [];
  const adapter = { channelType: 'feishu', isRunning: () => true, isAuthorized: () => true,
    send: async (message: { text: string }) => { sent.push(message.text); return { ok: true, messageId: 'fixture-notice' }; },
    sendLocalFile: async (_chat: string, file: string, replyTo?: string) => {
      deliveries.push({ bytes: fs.readFileSync(file, 'utf8').trim(), replyTo }); return { ok: true, messageId: 'fixture-file' };
    },
  } as unknown as Parameters<typeof _testOnly.handleMessage>[0];
  const chatId = `fixture-local-shell-partial-${outcome}`;
  const workflow = () => readWorkflowStatus().runs.find(run => run.chatId === chatId);
  await _testOnly.handleMessage(adapter, { messageId: 'fixture-shell-source', address: { channelType: 'feishu', chatId, userId: 'fixture-owner' },
    text: prompt, timestamp: Date.now() });
  assert.equal(requests.length, 2, JSON.stringify(sent));
  assert.match(requests[1].messages[0].content, /本地执行计划器[\s\S]*shell_artifact/u);
  assert.deepEqual(deliveries, []);
  assert.equal(sent.length, 1);
  assert.match(sent[0], outcome === 'deadline'
    ? /整轮运行时限（7000 毫秒）.*已登记 1 个产物.*补交产物/u
    : /没有取得可交付产物.*已登记 1 个产物.*补交产物/u);
  assert.doesNotMatch(sent[0], /✅/u);
  const run = workflow()!;
  assert.equal(run.status, 'failed');
  assert.equal(run.delivery?.kind, 'partial_artifacts');
  assert.equal(requestWorkflowRetry(run.id, 'auto')?.retry?.status, 'unavailable');
  assert.equal(requestWorkflowRetry(run.id, 'manual')?.retry?.mode, 'delivery');
  const recovered = createRuntimeTurnStorage(f.config);
  const newStore = new JsonFileStore(configToSettings(f.config));
  const newLlm = await resolveProvider(f.config, new PendingPermissions(), newStore, recovered);
  registerAdapter(adapter);
  const service = startWorkflowRetryService('fixture-local-shell-partial', newLlm, newStore, undefined,
    { turnStorage: recovered, loadCurrentConfig: () => f.config });
  try { await service.pollNow(); }
  finally { service.stop(); registerAdapter({ ...adapter, isRunning: () => false } as typeof adapter); }
  assert.equal(requests.length, 2, 'delivery must not replay model planning');
  assert.deepEqual(deliveries, [{ bytes: 'workflow-first', replyTo: 'fixture-shell-source' }]);
  assert.equal(workflow()?.status, 'failed');
  assert.equal(workflow()?.delivery?.status, 'succeeded');
  assert.deepEqual(fs.readdirSync(f.workspace), ['input.txt']);
  const isolation = path.join(storage.getScratchDirectory({ sessionId: run.sessionId, turnId: run.recovery!.input!.turnId! }), 'isolation');
  const ownerIds = fs.readdirSync(isolation);
  assert.equal(ownerIds.length, 1);
  const ledger = JSON.parse(fs.readFileSync(path.join(isolation, ownerIds[0], 'execution.json'), 'utf8'));
  assert.equal(ledger.diskCleanup, 'removed');
});

test('LocalAgent Shell artifact planning cannot waive configured permission approval', { skip: process.platform !== 'win32', timeout: 8000 }, async t => {
  const f = fixture(t, { autoApprove: false });
  f.params.executionRequirement = { kind: 'artifact_required', reason: 'fixture', requiredToolFamilies: ['shell'] };
  const abortController = new AbortController();
  f.params.abortController = abortController;
  t.after(() => abortController.abort());
  t.mock.method(f.model, 'complete', async () => ({ text: JSON.stringify(f.plan([
    { type: 'shell_artifact', command: "Set-Content -LiteralPath 'draft.txt' -Value 'fixture'", artifactPaths: ['draft.txt'], requiresPermission: false },
  ])) }));
  const pending = f.provider.handleSelectedShellArtifactPlan(f.controller, f.params, f.context.conservative);
  const prompt = await Promise.race([pending.then(() => undefined), (async () => {
    for (let i = 0; i < 100; i++) {
      const event = f.events.find(item => item.type === 'permission_request');
      if (event) return event.data;
      await delay(10);
    }
  })()]);
  assert.ok(prompt?.permissionRequestId);
  assert.deepEqual(prompt.toolInput.artifactPaths, ['draft.txt']);
  assert.equal(fs.existsSync(f.isolationRoot), false);
  f.permissions.resolve(prompt.permissionRequestId, { behavior: 'deny', message: 'fixture declined' });
  assert.deepEqual(await pending, { handled: true });
  assert.equal(f.events.find(event => event.type === 'result')?.data.is_error, true);
  assert.equal(fs.existsSync(f.isolationRoot), false);
});

test('LocalAgent observational summary failure preserves the actual successful execution and emits one terminal', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t); const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  t.mock.method(f.provider as any, 'appendRouteSummary', () => { throw new Error('private-path-and-token-must-not-escape'); });
  await f.execute([{ type: 'write_file', path: 'telemetry.txt', content: '真实成功' }]);
  assert.equal(f.events.filter(event => event.type === 'text').length, 1);
  assert.equal(f.events.filter(event => event.type === 'result').length, 1);
  assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, false);
  assert.equal(f.events.filter(event => event.type === 'status').at(-1)!.data.cleanupConfirmed, true);
  assert.deepEqual(warnings, [['[local-agent] summary_write_failed']]);
  assert.doesNotMatch(JSON.stringify(f.events), /private-path-and-token/u);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'execution.json'), 'utf8')).phase, 'succeeded');
});

for (const phase of ['artifacts', 'cleanup'] as const) {
  test(`LocalAgent ${phase} failure retains its stage, sends no attachments and never replays`, { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
    const f = fixture(t);
    if (phase === 'artifacts') t.mock.method(RuntimeIsolatedToolTurn.prototype, 'collectWorkspaceFiles', async () => { throw new Error('private-artifact-failure'); });
    else {
      const close = RuntimeIsolatedToolTurn.prototype.close;
      t.mock.method(RuntimeIsolatedToolTurn.prototype, 'close', async function (this: RuntimeIsolatedToolTurn) { await close.call(this); throw new Error('private-cleanup-failure'); });
    }
    assert.deepEqual(await f.execute([{ type: 'write_file', path: 'input.txt', content: '副本结果' }], 'hybrid'), { handled: true });
    const terminal = f.events.filter(event => event.type === 'text');
    assert.equal(terminal.length, 1); assert.doesNotMatch(terminal[0].data, /cti-final|private-/u);
    assert.match(terminal[0].data, phase === 'artifacts' ? /产物收集失败/u : /清理未确认/u);
    if (phase === 'artifacts') assert.match(terminal[0].data, /隔离副本已登记 1 项文件变更.*运行历程.*审阅/u);
    else assert.doesNotMatch(terminal[0].data, /已登记.*变更/u);
    assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, true);
    const status = f.events.filter(event => event.type === 'status').at(-1)!.data;
    assert.equal(status.executionPhase, phase); assert.equal(status.cleanupConfirmed, phase !== 'cleanup');
    assert.equal(fs.readFileSync(path.join(f.workspace, 'input.txt'), 'utf8'), '原始内容');
  });
}

test('LocalAgent reports a native encoding failure with confirmed cleanup and no false completion', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t);
  const failures: unknown[] = [];
  f.params.onProviderTerminalFailure = failure => failures.push(failure);
  // Use the same native command boundary without requiring FullLanguage PowerShell on the test host.
  t.mock.method(RuntimeIsolatedToolTurn.prototype, 'executePowerShell', async function (this: RuntimeIsolatedToolTurn,
    _command: string, access: Parameters<RuntimeIsolatedToolTurn['executePowerShell']>[1]) {
    return this.execute({ action: 'tool_request', tool: 'shell', args: {
      command: 'node -e "process.stdout.write(Buffer.from([255]))"', cwd: f.workspace,
    } }, access);
  });
  assert.deepEqual(await f.execute([{ type: 'shell_command', command: 'write invalid test bytes' },
    { type: 'read_file', path: 'input.txt' }], 'hybrid'), { handled: true });
  const status = f.events.filter(event => event.type === 'status').at(-1)!.data;
  const final = f.events.filter(event => event.type === 'text');
  const owner = f.owner();
  const record = JSON.parse(fs.readFileSync(path.join(owner, 'execution.json'), 'utf8'));
  assert.equal(record.phase, 'failed');
  assert.equal(record.failureCode, 'invalid_output_encoding');
  assert.equal(record.diskCleanup, 'removed');
  assert.equal(record.commands.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(owner, 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  assert.equal(status.executionPhase, 'execution');
  assert.equal(status.cleanupConfirmed, true);
  assert.deepEqual(failures, [{ kind: 'runtime_isolation', phase: 'execution', reason: 'invalid_output_encoding' }]);
  assert.equal(f.events.filter(event => event.type === 'tool_use').length, 1);
  assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, true);
  assert.equal(final.length, 1);
  assert.match(final[0].data, /命令输出不是有效的 UTF-8/u);
  assert.doesNotMatch(final[0].data, /cti-final|清理未确认/u);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'input.txt'), 'utf8'), '原始内容');
});

test('LocalAgent native projection excludes protected credential names at every depth before Shell runs', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t); const nested = path.join(f.workspace, 'nested'); fs.mkdirSync(nested);
  for (const basename of WORKSPACE_PROTECTED_BASENAMES) {
    fs.writeFileSync(path.join(f.workspace, basename), 'credential-must-stay-outside', 'utf8');
    fs.writeFileSync(path.join(nested, basename.toUpperCase()), 'nested-credential-must-stay-outside', 'utf8');
  }
  await f.execute([{ type: 'shell_command', command: "[Console]::Write((Get-ChildItem -LiteralPath 'CTI:\\' -Recurse -Force -File | Select-Object -ExpandProperty Name) -join ',')" }]);
  assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, false);
  assert.equal(f.events.find(event => event.type === 'tool_result')!.data.content, 'input.txt');
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.owner(), 'projection.json'), 'utf8'));
  const projectedNames = (snapshot.files as Array<{ relativePath: string }>).map(file => file.relativePath.toLowerCase().split(/[\\/]/u).at(-1));
  assert(projectedNames.includes('input.txt'));
  assert.equal(fs.existsSync(path.join(f.owner(), 'lease', 'projection')), false);
  for (const basename of WORKSPACE_PROTECTED_BASENAMES) {
    assert(!projectedNames.includes(basename.toLowerCase()));
    assert.equal(fs.readFileSync(path.join(f.workspace, basename), 'utf8'), 'credential-must-stay-outside');
    assert.equal(fs.readFileSync(path.join(nested, basename.toUpperCase()), 'utf8'), 'nested-credential-must-stay-outside');
  }
});

for (const target of ['outside', 'secret', 'denied', 'read_only_mount'] as const) {
  test(`LocalAgent structured ${target} path never reads or writes protected source data`, { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
    const f = fixture(t); let targetPath: string;
    if (target === 'outside' || target === 'read_only_mount') {
      const directory = path.join(f.root, target); fs.mkdirSync(directory); targetPath = path.join(directory, 'private.txt');
      fs.writeFileSync(targetPath, 'must-not-change', 'utf8');
      if (target === 'read_only_mount') f.params.workspacePlan!.temporaryMounts.push({ path: directory, accessMode: 'read_only', evidenceIds: ['current_message'], reason: 'fixture', expiresAfterTurn: true });
    } else {
      targetPath = path.join(f.workspace, target === 'secret' ? '.env' : 'denied.txt'); fs.writeFileSync(targetPath, 'must-not-change', 'utf8');
      if (target === 'denied') f.params.workspacePlan!.deniedRoots.push({ path: targetPath, reason: 'runtime_state' });
    }
    const operation = target === 'read_only_mount' ? { type: 'write_file', path: targetPath, content: 'must-not-write' } : { type: 'read_file', path: targetPath };
    const outcome = await f.execute([operation]);
    if (target === 'read_only_mount') {
      // Current generic provider admission conservatively makes mixed grants
      // read-only. Native projection still enforces each mount independently.
      assert.equal(outcome.handled, false); assert.equal(outcome.fallbackToCodex, false); assert.equal(fs.existsSync(f.isolationRoot), false);
      assert.equal(fs.readFileSync(targetPath, 'utf8'), 'must-not-change');
      return;
    }
    assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, true);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'must-not-change');
    assert.doesNotMatch(JSON.stringify(f.events.filter(event => event.type === 'text' || event.type === 'tool_result')), /must-not-change|must-not-write/u);
  });
}

for (const kind of ['hardlink', 'junction'] as const) {
  test(`LocalAgent rejects a source ${kind} before executing a projected command`, { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
    const f = fixture(t); const external = path.join(f.root, 'external'); fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, 'external.txt'), 'external-private', 'utf8');
    if (kind === 'hardlink') fs.linkSync(path.join(external, 'external.txt'), path.join(f.workspace, 'linked.txt'));
    else fs.symlinkSync(external, path.join(f.workspace, 'linked'), 'junction');
    await f.execute([{ type: 'shell_command', command: "[Console]::Write('must-not-execute')" }]);
    assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, true);
    assert.equal(f.events.some(event => event.type === 'tool_result' && !event.data.is_error), false);
    assert.equal(fs.readFileSync(path.join(external, 'external.txt'), 'utf8'), 'external-private');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  });
}

for (const outcome of ['deny', 'cancel'] as const) {
  test(`LocalAgent ${outcome} during Edit permission never opens the native owner or leaves a waiter`, async t => {
    const f = fixture(t, { autoApprove: false }); const parent = new AbortController(); f.params.abortController = parent;
    const running = f.execute([{ type: 'write_file', path: 'input.txt', content: 'must-not-write' }]);
    void running.catch(() => {});
    try {
      for (let attempt = 0; attempt < 100 && !f.permissions.size; attempt++) await delay(10);
      assert.equal(f.permissions.size, 1);
      if (outcome === 'cancel') { parent.abort(); await assert.rejects(running, { code: 'cancelled' }); }
      else {
        const id = f.events.find(event => event.type === 'permission_request')!.data.permissionRequestId;
        assert.equal(f.permissions.resolve(id, { behavior: 'deny' }), true); await running;
        assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, true);
      }
      assert.equal(f.permissions.size, 0); assert.equal(fs.existsSync(f.isolationRoot), false);
      assert.equal(fs.readFileSync(path.join(f.workspace, 'input.txt'), 'utf8'), '原始内容');
      assert.equal(f.events.some(event => event.type === 'tool_use'), false);
    } finally { parent.abort(); f.permissions.denyAll(); await running.catch(() => {}); }
  });
}

test('LocalAgent expensive regex is cancelled in a native Job without blocking the daemon event loop', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.workspace, 'evil.txt'), 'a'.repeat(40000) + '!');
  const parent = new AbortController(); f.params.abortController = parent;
  const running = f.execute([{ type: 'search_text', path: 'evil.txt', pattern: '^(a+)+$' }]);
  void running.catch(() => {});
  try {
    let started = false;
    for (let attempt = 0; attempt < 400 && !started; attempt++) {
      try { started = JSON.parse(fs.readFileSync(path.join(f.owner(), 'execution.json'), 'utf8')).commands?.length > 0; } catch { /* Wait for actual native command admission. */ }
      if (!started) await delay(10);
    }
    assert.equal(started, true); await delay(100);
    const cancelAt = Date.now(); parent.abort(); await assert.rejects(running, { code: 'cancelled' });
    assert(Date.now() - cancelAt < 5000);
    assert.equal(f.events.some(event => event.type === 'text' || event.type === 'result'), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  } finally { parent.abort(); await running.catch(() => {}); }
});

test('LocalAgent isolation failure never falls back to a second executor or writes the source', async t => {
  const f = fixture(t, { toolIsolationHostDll: path.join(os.tmpdir(), 'absent-native-host.dll') });
  const result = await f.execute([{ type: 'write_file', path: 'input.txt', content: 'must-not-write' }], 'hybrid');
  assert.deepEqual(result, { handled: true });
  assert.equal(f.events.find(event => event.type === 'result')?.data.is_error, true);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'input.txt'), 'utf8'), '原始内容');
  assert.doesNotMatch(f.events.find(event => event.type === 'text')!.data, /absent-native-host|C:\\/u);
});

test('LocalAgent rejects writes in a read-only turn before opening a native owner', async t => {
  const f = fixture(t); f.params.workspacePlan!.primaryWorkspace.accessMode = 'read_only';
  const result = await f.execute([{ type: 'write_file', path: 'input.txt', content: 'must-not-write' }]);
  assert.equal(result.handled, false); assert.equal(result.fallbackToCodex, false);
  assert.equal(fs.existsSync(f.isolationRoot), false);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'input.txt'), 'utf8'), '原始内容');
});

test('LocalAgent read-only planning does not advertise optional shell runtimes or dispatch a model-selected Shell', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t);
  f.params.workspacePlan!.primaryWorkspace.accessMode = 'read_only';
  const manifestPath = path.join(f.root, 'tool-runtimes.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ schema: TOOL_RUNTIME_SCHEMA, runtimes: [
    { id: 'private-helper', kind: 'executable', sourceDirectory: path.join(f.root, 'absent'), entryPoint: 'probe.exe', pathDirectories: ['.'] },
  ] }));
  f.config.toolRuntimeManifestPath = manifestPath;
  f.context.route = { decision: 'use_local_profile', taskKind: 'tool_request', reason: 'fixture', needsCodex: false,
    canAnswerLocally: false, compressedPrompt: f.params.prompt, compressedHistory: '', suggestedReplyMode: 'concise', safetyFlags: [] };
  let systemPrompt = '';
  t.mock.method(f.model, 'complete', async (messages: Parameters<OllamaProvider['complete']>[0]) => {
    systemPrompt = messages.find(message => message.role === 'system')!.content;
    return { text: JSON.stringify(f.plan([{ type: 'shell_command', command: 'probe.exe' }])) };
  });
  const result = await f.provider.handleRoutedExecution(f.controller, f.params, f.context);
  assert.match(systemPrompt, /step\.type: read_file \| search_text/u);
  assert.doesNotMatch(systemPrompt, /private-helper|probe\.exe/u);
  assert.equal(result.handled, false);
  assert.equal(result.fallbackToCodex, false);
  assert.equal(fs.existsSync(f.isolationRoot), false);
  assert.deepEqual(f.events, []);
});

test('LocalAgent PowerShell errors fail the isolated plan instead of reporting a successful empty command', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t);
  await f.execute([{ type: 'shell_command', command: "Get-Content -LiteralPath 'absent-file.txt'" }]);
  assert.equal(f.events.find(event => event.type === 'result')?.data.is_error, true);
  assert.equal(f.events.find(event => event.type === 'tool_result')?.data.is_error, true);
});

for (const command of ['exit 7', '[Console]::OpenStandardOutput().Write([byte[]]@(255),0,1)']) {
  test(`LocalAgent rejects PowerShell ${command === 'exit 7' ? 'nonzero exit' : 'invalid UTF-8 output'} without success or attachments`, { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
    const f = fixture(t);
    await f.execute([{ type: 'shell_command', command }]);
    assert.equal(f.events.find(event => event.type === 'result')!.data.is_error, true);
    assert.doesNotMatch(f.events.find(event => event.type === 'text')!.data, /cti-final|隔离副本已登记.*变更/u);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
  });
}

test('LocalAgent cancellation terminates the actual projected PowerShell process before success', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = fixture(t); const parent = new AbortController(); f.params.abortController = parent;
  const running = f.execute([{ type: 'shell_command', command: "[System.IO.File]::WriteAllText([System.IO.Path]::Combine([Environment]::CurrentDirectory,'started.txt'),[string]$PID);Start-Sleep -Seconds 30" }]);
  void running.catch(() => {});
  let pid: number | undefined;
  try {
    for (let attempt = 0; attempt < 300 && !pid; attempt++) {
      try { pid = Number(fs.readFileSync(path.join(f.owner(), 'lease', 'projection', 'primary', 'started.txt'), 'utf8')); } catch { /* handshake */ }
      if (!pid) await delay(20);
    }
    assert.ok(pid && Number.isSafeInteger(pid)); parent.abort();
    await assert.rejects(running, { code: 'cancelled' });
    assert.throws(() => process.kill(pid!, 0));
    assert.equal(f.events.some(event => event.type === 'text' || event.type === 'result'), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'lease', 'profile-owner.json'), 'utf8')).profileDeleted, true);
    assert.equal(fs.existsSync(path.join(f.workspace, 'started.txt')), false);
  } finally { parent.abort(); await running.catch(() => {}); }
});
