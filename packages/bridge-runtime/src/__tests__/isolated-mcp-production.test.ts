import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test, type TestContext } from 'node:test';
import type { StreamChatParams } from 'claude-to-im/host';
import { CodexLocalCliProvider } from '../codex-local-cli-provider.js';
import { ManifestSlimCodexProvider } from '../manifest-codex-provider.js';
import { LocalAgentProvider } from '../local-agent-provider.js';
import { OllamaProvider } from '../local-llm-provider.js';
import { PendingPermissions } from '../permission-gateway.js';
import { createRuntimeTurnStorage } from '../turn-storage.js';
import { createIsolatedLocalToolTurn, RuntimeIsolatedToolTurn } from '../isolated-turn-tools.js';
import { McpBridge } from '../mcp-bridge.js';
import { TurnToolExecutor, buildTurnToolAccess } from '../turn-tool-executor.js';
import { collectJsonToolArtifacts } from '../local-agent-tool-protocol.js';
import { prepareMcpIsolationBundle } from '../mcp-isolation-bundle.js';
import { TOOL_RUNTIME_SCHEMA } from '@codex-im-suite/contracts/tool-runtimes';
import type { Config } from '../config.js';

const native = { skip: process.platform !== 'win32' || !process.env.CTI_WINDOWS_ISOLATION_HOST_DLL || !process.env.CTI_WINDOWS_ISOLATION_DOTNET, timeout: 45000 };
const proofs: Array<{ mode: string; passed: boolean; cleanupConfirmed: boolean }> = [];
const literalArgument = 'literal/中文\\value?a=1&b=2 "quoted" \'single\' %PATH% $HOME';
type Event = { type: string; data: any };
function capture(events: Event[], observe?: (event: Event) => void) { return { enqueue(chunk: string) {
  for (const line of chunk.split('\n').filter(line => line.startsWith('data:'))) {
    const event = JSON.parse(line.slice(5)); try { event.data = JSON.parse(event.data); } catch { /* text */ } events.push(event); observe?.(event);
  }
}, close() {}, error(error: unknown) { throw error; }, desiredSize: 1 } as ReadableStreamDefaultController<string>; }

function observeRealCallsBeforeClose(t: TestContext, owner: () => string): () => string | undefined {
  const close = RuntimeIsolatedToolTurn.prototype.close;
  let calls: string | undefined;
  t.mock.method(RuntimeIsolatedToolTurn.prototype, 'close', function (this: RuntimeIsolatedToolTurn) {
    const file = path.join(owner(), 'projection', 'primary', 'actual-calls.txt');
    if (fs.existsSync(file)) calls = fs.readFileSync(file, 'utf8');
    return close.call(this);
  });
  return () => calls;
}

async function fixture(t: TestContext, shellFirst = false, runtime: 'node' | 'powershell' | 'executable' = 'node', narrow?: 'helper' | 'empty', readOnly = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcp-production-')), workspace = path.join(root, 'workspace'), bundle = path.join(root, 'bundle');
  for (const directory of [workspace, bundle, path.join(bundle, 'deps'), path.join(bundle, '空目录'), path.join(root, 'config', 'mcp.d'), path.join(root, 'config', 'action-manifests.d')]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'input.txt'), 'original'); fs.writeFileSync(path.join(root, 'host-secret.txt'), 'host-secret');
  fs.writeFileSync(path.join(bundle, 'runtime-config.json'), 'bundle-config', 'utf8');
  fs.writeFileSync(path.join(root, 'suite.manifest.json'), '{"name":"fixture-suite"}', 'utf8');
  for (let index = 0; index < 160; index++) fs.writeFileSync(path.join(bundle, 'deps', `${index}.cjs`), `module.exports=${index};`, 'utf8');
  fs.writeFileSync(path.join(bundle, 'server.cjs'), String.raw`
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const reply=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
if(m.method==='initialize')return reply(m.id,{capabilities:{}});
if(m.method==='tools/list')return reply(m.id,{tools:[{name:'create_report',description:'Create a report',inputSchema:{type:'object'}},{name:'read_input',description:'Read input',inputSchema:{type:'object'}}]});
if(m.method!=='tools/call')return;
const a=m.params.arguments||{};
if(m.params.name==='read_input'){
  let writeDenied=false;try{fs.writeFileSync('must-not-write','unexpected')}catch(e){writeDenied=e.code==='EACCES'||e.code==='EPERM'}
  return reply(m.id,{content:[{type:'text',text:JSON.stringify({success:true,input:fs.readFileSync('input.txt','utf8'),writeDenied,artifactArgument:Object.hasOwn(a,'artifact_root'),files:[a.source]})}]});
}
fs.appendFileSync('actual-calls.txt','once\n');
let emptyReadOnly=false;try{fs.writeFileSync(path.join(process.argv[5],'must-not-write'),'no')}catch{emptyReadOnly=true}
const data={dependency:require('./deps/159.cjs'),input:fs.existsSync('shared.txt')?fs.readFileSync('shared.txt','utf8'):'no-shell',sourceVisible:fs.existsSync(a.source),secretVisible:fs.existsSync(a.secret),privateEnvironment:process.env.CTI_MCP_PRODUCTION_PRIVATE||'',argumentProof:[process.argv[2],fs.readFileSync(process.argv[3],'utf8'),fs.readFileSync(process.argv[4],'utf8')],emptyDirectory:fs.statSync(process.argv[5]).isDirectory()&&fs.readdirSync(process.argv[5]).length===0,emptyReadOnly};
fs.writeFileSync('mcp-state.txt',JSON.stringify(data),'utf8');
if(a.wait){fs.writeFileSync('pending.txt',String(process.pid));return setInterval(()=>{},1000);}
if(a.rpc)return process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{message:'private-rpc-secret'}})+'\n');
if(a.noArtifact)return reply(m.id,{content:[{type:'text',text:JSON.stringify({success:true,files:[],message:'claim-without-artifact'})}]});
const target=path.join(a.artifact_root,'report.txt');fs.writeFileSync(target,JSON.stringify(data),'utf8');
reply(m.id,{content:[{type:'text',text:JSON.stringify({success:true,files:[target],message:'report created'})}]});});
`, 'utf8');
  fs.writeFileSync(path.join(bundle, 'server.ps1'), String.raw`
param([string]$literal,[string]$configPath,[string]$workspaceFile,[string]$emptyPath)
try {
function Reply($id,$result) { [Console]::Out.WriteLine((@{jsonrpc='2.0';id=$id;result=$result}|ConvertTo-Json -Depth 20 -Compress));[Console]::Out.Flush() }
while ($null -ne ($line=[Console]::ReadLine())) {
  $message=$line|ConvertFrom-Json
  if ($message.method -eq 'initialize') { Reply $message.id @{capabilities=@{}};continue }
  if ($message.method -eq 'tools/list') { Reply $message.id @{tools=@(@{name='create_report';description='report';inputSchema=@{type='object'}})};continue }
  if ($message.method -ne 'tools/call') { continue }
  $a=$message.params.arguments
  $dependency=[int]([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'deps/159.cjs')) -replace '[^0-9]','')
  $inputText=if([IO.File]::Exists('shared.txt')){[IO.File]::ReadAllText('shared.txt')}else{'no-shell'}
  $emptyReadOnly=$false;try{[IO.File]::WriteAllText([IO.Path]::Combine($emptyPath,'must-not-write'),'no')}catch{$emptyReadOnly=$true}
  $data=@{dependency=$dependency;input=$inputText;sourceVisible=[IO.File]::Exists($a.source);secretVisible=[IO.File]::Exists($a.secret);privateEnvironment=[string]$env:CTI_MCP_PRODUCTION_PRIVATE;argumentProof=@($literal,[IO.File]::ReadAllText($configPath),[IO.File]::ReadAllText($workspaceFile));emptyDirectory=([IO.Directory]::Exists($emptyPath) -and [IO.Directory]::GetFileSystemEntries($emptyPath).Length -eq 0);emptyReadOnly=$emptyReadOnly}
  $target=[IO.Path]::Combine($a.artifact_root,'report.txt')
  [IO.File]::WriteAllText($target,($data|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
  Reply $message.id @{content=@(@{type='text';text=(@{success=$true;files=@($target)}|ConvertTo-Json -Depth 10 -Compress)})}
}
} catch { [IO.File]::WriteAllText('ps-error.txt',($_|Out-String),[Text.UTF8Encoding]::new($false));exit 1 }
`, 'utf8');
  if (runtime === 'executable') fs.copyFileSync(process.execPath, path.join(bundle, 'runtime.exe'));
  const manifestPath = path.join(root, 'config', 'mcp.d', 'fixture.json');
  const manifest = { id: 'isolation-fixture', displayName: 'Isolation fixture MCP', type: 'stdio', enabled: true, cwd: workspace,
    launcher: path.join(root, 'never-host-launch.ps1'), isolation: { schema: 'cti-mcp-isolation/v1', runtime,
      entryPoint: runtime === 'powershell' ? 'server/server.ps1' : runtime === 'executable' ? 'server/runtime.exe' : 'server/server.cjs',
      roots: [{ sourceDirectory: bundle, targetDirectory: 'server' }],
      ...(readOnly ? { readOnlyTools: ['read_input'] } : {}),
      toolRuntimeIds: narrow === 'helper' ? ['helper'] : [],
      arguments: [...(runtime === 'executable' ? ['--preserve-symlinks', '--preserve-symlinks-main', { bundlePath: 'server/server.cjs' }] : []),
        literalArgument, { bundlePath: 'server/runtime-config.json' }, { workspacePath: 'input.txt' }, { bundlePath: 'server/空目录' }] } };
  fs.writeFileSync(manifest.launcher, "[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'host-launch-marker.txt'),'unsafe-host-launch');throw 'host-launch-must-not-run'", 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
  let toolRuntimeManifestPath: string | undefined;
  if (narrow) {
    const helper = path.join(root, 'helper');
    fs.mkdirSync(helper);
    fs.copyFileSync(process.execPath, path.join(helper, 'cti-helper.exe'));
    toolRuntimeManifestPath = path.join(root, 'tool-runtimes.json');
    fs.writeFileSync(toolRuntimeManifestPath, JSON.stringify({ schema: TOOL_RUNTIME_SCHEMA, runtimes: [
      { id: 'helper', kind: 'executable', sourceDirectory: helper, entryPoint: 'cti-helper.exe', pathDirectories: ['.'] },
      { id: 'unrelated-tool', kind: 'executable', sourceDirectory: path.join(root, 'absent-tool'), entryPoint: 'absent.exe', pathDirectories: ['.'] },
    ] }), 'utf8');
    const { readOnlyTools: _readOnlyTools, ...unrelatedIsolation } = manifest.isolation;
    fs.writeFileSync(path.join(root, 'config', 'mcp.d', 'unrelated.json'), JSON.stringify({ ...manifest,
      id: 'unrelated-mcp', displayName: 'Unrelated MCP', isolation: { ...unrelatedIsolation,
        roots: [{ sourceDirectory: path.join(root, 'absent-bundle'), targetDirectory: 'server' }], toolRuntimeIds: ['unrelated-tool'],
      },
    }), 'utf8');
  }
  const args = { source: path.join(workspace, 'input.txt'), secret: path.join(root, 'host-secret.txt'), artifact_root: workspace };
  fs.writeFileSync(path.join(root, 'config', 'action-manifests.d', 'fixture.json'), JSON.stringify({
    id: 'isolation.report', displayName: 'Isolated report', enabled: true, type: 'mcp_tool_call', compatibility: { protocol: 'action-manifest/v1', suite: '>=0.2.0' },
    match: { keywords: ['isolated-report'] }, mcp: { manifestHint: manifest.id, tool: readOnly ? 'read_input' : 'create_report', arguments: args },
  }), 'utf8');
  const previous = process.env.CODEX_IM_SUITE_ROOT, previousPrivate = process.env.CTI_MCP_PRODUCTION_PRIVATE;
  process.env.CODEX_IM_SUITE_ROOT = root; process.env.CTI_MCP_PRODUCTION_PRIVATE = 'host-private';
  const requests: any[] = [];
  let customReply: ((step: number) => string) | undefined;
  const server = http.createServer((incoming, response) => {
    let body = ''; incoming.setEncoding('utf8'); incoming.on('data', chunk => { body += chunk; }); incoming.on('end', () => {
      const input = JSON.parse(body); requests.push(input);
      const index = requests.length;
      const request = shellFirst && index === 1 ? { action: 'tool_request', tool: 'shell', args: { command: 'node -e "require(\'fs\').writeFileSync(\'shared.txt\',\'shared-copy\')"', cwd: workspace } }
        : index === (shellFirst ? 2 : 1) ? { action: 'tool_request', tool: 'mcp_call', args: { manifestHint: manifest.id, tool: readOnly ? 'read_input' : 'create_report', arguments: args } }
        : null;
      const final = shellFirst ? JSON.stringify({ action: 'final_response', text: '报告已生成。' })
        : readOnly ? '读取结果：original。' : '报告已生成。';
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ choices: [{ message: { content: customReply ? customReply(index) : request ? JSON.stringify(request) : final } }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_IM_SUITE_ROOT; else process.env.CODEX_IM_SUITE_ROOT = previous;
    if (previousPrivate === undefined) delete process.env.CTI_MCP_PRODUCTION_PRIVATE; else process.env.CTI_MCP_PRODUCTION_PRIVATE = previousPrivate;
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: workspace, allowedWorkspaceRoots: [workspace],
    autoApprove: true, codexModelSource: 'local_api', localAiKind: 'custom', localAiBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    localAiModel: 'fixture', localAiTimeoutMs: 5000, toolIsolationMode: 'windows_appcontainer', toolRuntimeManifestPath,
    toolIsolationHostDll: process.env.CTI_WINDOWS_ISOLATION_HOST_DLL, toolIsolationDotnetExecutable: process.env.CTI_WINDOWS_ISOLATION_DOTNET };
  const params: StreamChatParams = { sessionId: 'production-isolation', turnId: path.basename(root), prompt: shellFirst ? '先准备数据，再调用 isolation-fixture 生成报告并发送附件' : 'isolated-report', workingDirectory: workspace,
    workspacePlan: { version: 'cti-turn-workspace/v1', createdAt: new Date().toISOString(), expiresAfterTurn: true, resolvedFrom: 'session_binding',
      primaryWorkspace: { path: workspace, accessMode: 'read_write', evidenceIds: ['session_binding'], reason: 'fixture', expiresAfterTurn: true }, temporaryMounts: [], deniedRoots: [] },
    executionRequirement: { kind: 'artifact_required', reason: 'fixture report', requiredToolFamilies: ['shell', 'mcp', 'read'] } };
  const events: Event[] = [];
  const bridge = new McpBridge(config), executor = new TurnToolExecutor(bridge);
  const localTurn = () => createIsolatedLocalToolTurn(config, params, bridge, { shell: false, mcpManifestIds: [manifest.id] })!;
  const ownerRoot = path.join(createRuntimeTurnStorage(config).getScratchDirectory({ sessionId: params.sessionId, turnId: params.turnId! }), 'isolation');
  const owner = () => path.join(ownerRoot, fs.readdirSync(ownerRoot).find(name => /^[a-f0-9]{32}$/u.test(name))!, 'lease');
  const controller = capture(events, event => {
    if (event.type === 'result' && event.data.is_error !== true) {
      // Inspect at publication time, before stream completion could hide a late cleanup.
      const record = JSON.parse(fs.readFileSync(path.join(owner(), 'profile-owner.json'), 'utf8'));
      assert.equal(record.phase, 'terminal'); assert.equal(record.profileDeleted, true);
    }
  });
  return { root, workspace, bundle, manifestPath, manifest, args, config, params, requests, events, controller, bridge, executor, localTurn, ownerRoot, owner,
    setApiReply: (reply: (step: number) => string) => { customReply = reply; } };
}

test('bundled offline Prefab inventory works from an installed-style directory and a custom API turn', native, async t => {
  const proof = { mode: 'BundledPrefabInventory', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t);
  const manifestFilename = 'unity-prefab-inventory-mcp.json';
  const manifest = fs.readFileSync(new URL(`../../../../config/mcp.d/${manifestFilename}`, import.meta.url), 'utf8');
  const built = new URL('../../../mcp-unity-prefab/dist/offline-mcp/inventory.cjs', import.meta.url);
  const packaged = path.join(f.root, 'packages', 'mcp-unity-prefab', 'dist', 'offline-mcp');
  fs.mkdirSync(packaged, { recursive: true });
  fs.copyFileSync(built, path.join(packaged, 'inventory.cjs'));
  fs.writeFileSync(path.join(path.dirname(f.manifestPath), manifestFilename), manifest);
  fs.unlinkSync(f.manifestPath);
  const target = f.bridge.resolveManifestByHint('unityPrefabInventoryMCP');
  assert(target);
  const assets = path.join(f.workspace, 'Assets', '预制体');
  const prefab = path.join(assets, '测试.prefab');
  const guid = 'ab'.repeat(16);
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(prefab, 'mock serialized prefab');
  fs.writeFileSync(prefab + '.meta', `fileFormatVersion: 2\r\nguid: ${guid}\r\n`);
  fs.writeFileSync(path.join(assets, 'Missing.prefab'), 'no metadata');
  const rows = [
    { path: 'Assets/预制体/Missing.prefab', guid: null, meta: 'missing' },
    { path: 'Assets/预制体/测试.prefab', guid, meta: 'ok' },
  ];
  const readonlyParams = { ...f.params, turnId: f.params.turnId + '-readonly',
    workspacePlan: { ...f.params.workspacePlan!, primaryWorkspace: { ...f.params.workspacePlan!.primaryWorkspace, accessMode: 'read_only' as const } } };
  const readTurn = createIsolatedLocalToolTurn(f.config, readonlyParams, f.bridge, { shell: false, mcpManifestIds: [target.id] })!;
  const readOptions = { localTurn: readTurn, access: buildTurnToolAccess(readonlyParams) };
  const request = (tool: string, args: Record<string, unknown>) => ({
    action: 'tool_request' as const, tool: 'mcp_call' as const, args: { manifestHint: target.id, tool, arguments: args },
  });
  try {
    assert.deepEqual((await f.executor.listMcpToolDetails(target, readOptions, true)).map(tool => tool.name), ['scan_unity_prefab_inventory']);
    const scan = await f.executor.execute(request('scan_unity_prefab_inventory', { folder_path: 'Assets/预制体' }), readOptions);
    assert(scan.ok, JSON.stringify(scan));
    const result = JSON.parse((scan.data as { result: string }).result);
    assert.deepEqual(result.prefabs, rows);
    assert.deepEqual(collectJsonToolArtifacts(scan), { files: [], images: [] });
    const denied = await f.executor.execute(request('export_unity_prefab_inventory', {}), readOptions);
    assert.equal(denied.ok, false);
    assert.match(denied.error ?? '', /requires a writable workspace/u);
  } finally { await readTurn.close(); }
  const readRoot = path.join(createRuntimeTurnStorage(f.config).getScratchDirectory({ sessionId: readonlyParams.sessionId, turnId: readonlyParams.turnId! }), 'isolation');
  const readLease = path.join(readRoot, fs.readdirSync(readRoot).find(name => /^[a-f0-9]{32}$/u.test(name))!, 'lease');
  assert.equal(JSON.parse(fs.readFileSync(path.join(readLease, 'profile-owner.json'), 'utf8')).profileDeleted, true);
  assert.equal(fs.existsSync(path.join(readLease, 'projection')), false);
  f.setApiReply(step => JSON.stringify(step === 1
    ? request('export_unity_prefab_inventory', { folder_path: 'Assets/预制体', artifact_root: f.workspace })
    : { action: 'final_response', text: '已附上两份预制体记录的盘点清单。' }));
  f.params.prompt = '使用 Unity Prefab 离线盘点，导出 Assets/预制体 的 JSON 附件。';
  f.params.executionRequirement!.requiredToolFamilies = ['mcp'];
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat(f.params)) f.controller.enqueue(chunk);
  const planner = f.requests[0]?.messages?.map((item: { content: string }) => item.content).join('\n') ?? '';
  assert.match(planner, /export_unity_prefab_inventory/u);
  assert(f.events.some(event => event.type === 'result' && event.data.is_error !== true), JSON.stringify(f.events));
  const executions = f.events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data.content));
  assert.equal(executions.length, 1);
  assert.equal(executions[0].data.isolation, 'windows_appcontainer');
  const files = collectJsonToolArtifacts(executions[0]).files;
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(files[0], 'utf8')), {
    source: 'project_files', folder: 'Assets/预制体', count: 2, complete: true, prefabs: rows,
  });
  assert.equal(fs.readFileSync(prefab, 'utf8'), 'mock serialized prefab');
  assert.deepEqual(fs.readdirSync(f.workspace).sort(), ['Assets', 'input.txt']);
  assert.equal(fs.existsSync(path.join(f.owner(), 'projection')), false);
  proof.passed = proof.cleanupConfirmed = true;
});

for (const mode of ['Api', 'Manifest', 'LocalAgent', 'PowerShell', 'Executable'] as const) test(`formal isolated MCP ${mode} uses the complete bundle and publishes only registered artifacts after cleanup`, native, async t => {
  const proof = { mode, passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const narrow = mode === 'Manifest' ? 'helper' : mode === 'LocalAgent' ? 'empty' : undefined;
  const f = await fixture(t, mode === 'Api', mode === 'PowerShell' ? 'powershell' : mode === 'Executable' ? 'executable' : 'node', narrow);
  if (mode === 'LocalAgent') {
    const provider = new LocalAgentProvider(f.config, new PendingPermissions(), new OllamaProvider(f.config));
    const result = await provider.handleMcpBridgeFastPathV2(f.controller, { ...f.params, prompt: `调用 Isolation fixture MCP 工具 create_report 参数 ${JSON.stringify(f.args)}` }, 'local_only');
    assert.equal(result.handled, true);
  } else {
    const api = new CodexLocalCliProvider(f.config), provider = mode === 'Manifest' ? new ManifestSlimCodexProvider(f.config, api) : api;
    for await (const chunk of provider.streamChat(f.params)) f.controller.enqueue(chunk);
  }
  const tools = f.events.filter(event => event.type === 'tool_result').map(event => { try { return JSON.parse(event.data.content); } catch { return null; } });
  const tool = tools.find(result => result?.tool === 'mcp_call');
  const diagnostic = path.join(f.owner(), 'projection', 'primary', 'ps-error.txt');
  assert(tool?.ok, JSON.stringify(f.events) + (fs.existsSync(diagnostic) ? fs.readFileSync(diagnostic, 'utf8') : ''));
  assert.equal(tool.data.isolation, 'windows_appcontainer');
  const artifacts = collectJsonToolArtifacts(tool); assert.equal(artifacts.files.length, 1);
  const report = JSON.parse(fs.readFileSync(artifacts.files[0], 'utf8'));
  assert.deepEqual(report, { dependency: 159, input: mode === 'Api' ? 'shared-copy' : 'no-shell', sourceVisible: false, secretVisible: false, privateEnvironment: '',
    argumentProof: [literalArgument, 'bundle-config', 'original'], emptyDirectory: true, emptyReadOnly: true });
  assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, 'mcp-state.txt')), false); assert.equal(fs.existsSync(path.join(f.workspace, 'report.txt')), false);
  const owner = JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8'));
  assert.equal(owner.phase, 'terminal'); assert.equal(owner.profileDeleted, true);
  if (narrow) {
    const snapshot = JSON.parse(fs.readFileSync(path.join(path.dirname(f.owner()), 'projection.json'), 'utf8'));
    const files = (snapshot.files as Array<{ relativePath: string }>).map(file => file.relativePath.replaceAll('\\', '/'));
    assert.deepEqual(files.filter(file => file.startsWith('bin/runtimes/')),
      narrow === 'helper' ? ['bin/runtimes/helper/root/cti-helper.exe'] : []);
    const mcpNamespaces = new Set(files.filter(file => file.startsWith('bin/mcp/')).map(file => file.split('/')[2]));
    assert.equal(mcpNamespaces.size, 1);
    assert(files.some(file => /^bin\/mcp\/[a-f0-9]{24}\/server\/server\.cjs$/u.test(file)));
    assert(!files.some(file => /(?:cmd|powershell)\.exe$/u.test(file)));
    assert.equal(fs.existsSync(snapshot.projectionDirectory), false);
  }
  assert(f.events.some(event => event.type === 'result' && event.data.is_error !== true));
  const finalText = f.events.filter(event => event.type === 'text').map(event => event.data).join('\n');
  // The PowerShell fixture writes only to the separate artifact staging area.
  if (mode === 'PowerShell') assert.doesNotMatch(finalText, /隔离副本已登记.*变更/u);
  else assert.match(finalText, /隔离副本已登记 [1-9]\d* 项文件变更.*运行历程.*审阅/u);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('a real AppContainer tool turn hands off an authorized Unity Editor preview over separate HTTP', native, async t => {
  const proof = { mode: 'ManagedUnityPrefabPreview', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t);
  fs.unlinkSync(f.manifestPath);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=', 'base64');
  const asset = 'Assets/Room.prefab';
  fs.mkdirSync(path.join(f.workspace, 'Assets'));
  fs.writeFileSync(path.join(f.workspace, asset), 'source prefab');
  const dispatches: string[] = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.setEncoding('utf8'); req.on('data', data => { body += data; });
    req.on('end', () => {
      const call = JSON.parse(body);
      const reply = (result: object) => { res.setHeader('Content-Type', 'text/event-stream'); res.end(
        `event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: call.id, result })}\r\n\r\n`); };
      switch (call.method) {
        case 'initialize': res.setHeader('mcp-session-id', 'fixture-editor'); reply({ protocolVersion: '2025-06-18', capabilities: {} }); return;
        case 'notifications/initialized': res.statusCode = 202; res.end(); return;
        case 'tools/list': reply({ tools: [{ name: 'manage_asset', inputSchema: { type: 'object' } }] }); return;
        case 'tools/call': {
          const { name, arguments: args } = call.params;
          const content = (value: object) => reply({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
          if (name === 'execute_code') { content({ success: true, data: { result: path.join(f.workspace, 'Assets') } }); return; }
          dispatches.push(name);
          assert.deepEqual(args, { action: 'get_info', path: asset, generate_preview: true });
          assert.equal(fs.existsSync(path.join(f.workspace, 'copy-only.txt')), false);
          assert.equal(fs.readFileSync(path.join(f.owner(), 'projection', 'primary', 'copy-only.txt'), 'utf8'), 'only in AppContainer');
          content({ success: true, data: { path: asset, isFolder: false, previewWidth: 2, previewHeight: 2, previewBase64: png.toString('base64') } });
          return;
        }
        default: res.statusCode = 400; res.end();
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  fs.writeFileSync(path.join(path.dirname(f.manifestPath), 'unity.json'), JSON.stringify({ id: 'unitymcp', type: 'http', cwd: f.workspace, healthCheck: { url: endpoint } }));
  f.setApiReply(step => JSON.stringify(step === 1 ? { action: 'tool_request', tool: 'shell', args: {
    command: 'node -e "require(\'fs\').writeFileSync(\'copy-only.txt\',\'only in AppContainer\')"', cwd: f.workspace,
  } } : step === 2 ? { action: 'tool_request', tool: 'mcp_call', args: {
    manifestHint: 'unitymcp', tool: 'manage_asset', arguments: { action: 'get_info', path: asset, generate_preview: true },
  } } : { action: 'final_response', text: 'Prefab preview ready.' }));
  const storage = createRuntimeTurnStorage(f.config);
  const scope = { sessionId: f.params.sessionId, turnId: f.params.turnId! };
  const artifactDirectory = storage.getArtifactDirectory(scope);
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat({ ...f.params, artifactDirectory,
    prompt: `Create a local marker in the isolated copy and generate a Unity Prefab thumbnail for ${asset}`,
  })) f.controller.enqueue(chunk);
  assert.deepEqual(dispatches, ['manage_asset']);
  assert.equal(f.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(f.requests), /previewBase64|iVBORw0KGgo/u);
  const tool = f.events.find(event => event.type === 'tool_result' && JSON.parse(event.data.content).tool === 'mcp_call');
  assert(tool && !tool.data.is_error, JSON.stringify(f.events));
  const [output] = collectJsonToolArtifacts(JSON.parse(tool.data.content)).images;
  assert.equal(path.dirname(output), artifactDirectory);
  assert.deepEqual(fs.readFileSync(output), png);
  assert.equal(fs.existsSync(path.join(f.workspace, 'copy-only.txt')), false);
  assert.equal(fs.readFileSync(path.join(f.workspace, asset), 'utf8'), 'source prefab');
  assert.equal(fs.existsSync(path.join(f.owner(), 'projection')), false);
  assert(f.events.some(event => event.type === 'result' && event.data.is_error !== true));
  proof.passed = proof.cleanupConfirmed = true;
});

test('formal isolated MCP without a dependency declaration cannot execute its host launcher', native, async t => {
  const proof = { mode: 'MissingDeclaration', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t); const { isolation: _discard, ...manifest } = f.manifest;
  fs.writeFileSync(f.manifestPath, JSON.stringify(manifest)); const turn = f.localTurn();
  try {
    const result = await f.executor.execute({ action: 'tool_request', tool: 'mcp_call', args: { manifestHint: manifest.id, tool: 'create_report', arguments: f.args } }, { access: buildTurnToolAccess(f.params), localTurn: turn });
    assert.equal(result.ok, false); assert.equal(result.replayBlocked, true); assert.deepEqual(collectJsonToolArtifacts(result), { files: [], images: [] });
  } finally { await turn.close(); }
  assert.equal(fs.existsSync(f.ownerRoot), false); assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('installed stdio bundle outside the project uses the isolated turn primary directory', native, async t => {
  const proof = { mode: 'InstalledBundlePrimary', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t);
  const request = { action: 'tool_request' as const, tool: 'mcp_call' as const,
    args: { manifestHint: f.manifest.id, tool: 'create_report', arguments: f.args } };
  const access = buildTurnToolAccess(f.params);
  const installed = { ...f.manifest, cwd: f.bundle };
  fs.writeFileSync(f.manifestPath, JSON.stringify(installed));
  const legacy = await f.executor.execute(request, { access });
  assert.equal(legacy.ok, false);
  assert.match(legacy.error ?? '', /未挂载到本轮/u);
  assert.equal(fs.existsSync(f.ownerRoot), false);

  fs.writeFileSync(f.manifestPath, JSON.stringify({ ...installed, isolation: { ...installed.isolation, cwdMode: 'turn_primary' } }));
  const manifest = f.bridge.resolveManifestByHint(f.manifest.id);
  assert(manifest, 'trusted manifest with a primary projection must load');
  const turn = f.localTurn();
  try {
    await assert.rejects(f.bridge.listToolDetails(manifest), /isolated_mcp_turn_owner_required/u);
    const direct = new McpBridge({ ...f.config, toolIsolationMode: undefined });
    await assert.rejects(direct.callTool(manifest, 'create_report', f.args), /isolated_mcp_turn_owner_required/u);
    assert.equal((await direct.startService({ ...manifest, cwd: f.workspace })).ok, false);
    await assert.rejects(f.executor.listMcpTools(manifest, { access: { ...access, workingDirectory: undefined }, localTurn: turn }), /explicit current workspace scope/u);
    const denied = await f.executor.execute(request, { access: { ...access, deniedRoots: [f.workspace] }, localTurn: turn });
    assert.equal(denied.ok, false);
    assert.equal(fs.existsSync(f.ownerRoot), false);

    assert.deepEqual(await f.executor.listMcpTools(manifest, { access, localTurn: turn }), ['create_report', 'read_input']);
    await assert.rejects(f.executor.listMcpTools(manifest,
      { access: { ...access, workingDirectory: f.bundle, allowedRoots: [...access.allowedRoots, f.bundle] }, localTurn: turn }),
    /mcp_isolation_definition_changed/u);
    const result = await f.executor.execute(request, { access, localTurn: turn });
    assert(result.ok, JSON.stringify(result));
    const files = collectJsonToolArtifacts(result).files;
    assert.equal(files.length, 1);
    const report = JSON.parse(fs.readFileSync(files[0], 'utf8'));
    assert.deepEqual(report.argumentProof, [literalArgument, 'bundle-config', 'original']);
    assert.equal(report.sourceVisible, false);
    assert.equal(report.secretVisible, false);
    assert.equal(report.dependency, 159);
  } finally { await turn.close(); }
  assert.equal(fs.existsSync(path.join(f.workspace, 'mcp-state.txt')), false);
  assert.equal(fs.existsSync(path.join(f.bundle, 'mcp-state.txt')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8')).profileDeleted, true);
  assert.equal(fs.existsSync(path.join(f.owner(), 'projection')), false);
  proof.passed = proof.cleanupConfirmed = true;
});

test('formal isolated MCP refuses changed execution metadata after opening the shared copy', native, async t => {
  const proof = { mode: 'ChangedDefinition', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t), turn = f.localTurn();
  try {
    const manifest = f.bridge.resolveManifestByHint(f.manifest.id)!;
    assert.equal((await f.executor.listMcpTools(manifest, { access: buildTurnToolAccess(f.params), localTurn: turn }))[0], 'create_report');
    fs.writeFileSync(f.manifestPath, JSON.stringify({ ...f.manifest, env: { EXPLICIT_SERVICE_TOKEN: 'changed' } }));
    const result = await f.executor.execute({ action: 'tool_request', tool: 'mcp_call', args: { manifestHint: manifest.id, tool: 'create_report', arguments: f.args } }, { access: buildTurnToolAccess(f.params), localTurn: turn });
    assert.equal(result.ok, false); assert.equal(result.replayBlocked, true);
  } finally { await turn.close(); }
  assert.equal(fs.existsSync(path.join(f.workspace, 'actual-calls.txt')), false);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('formal isolated MCP executor cancellation stops the real server with an independent signal', native, async t => {
  const proof = { mode: 'CancelExecutor', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t), turn = f.localTurn(), controller = new AbortController();
  const manifest = f.bridge.resolveManifestByHint(f.manifest.id)!;
  await f.executor.listMcpTools(manifest, { access: buildTurnToolAccess(f.params), localTurn: turn });
  const pending = f.executor.execute({ action: 'tool_request', tool: 'mcp_call', args: {
    manifestHint: manifest.id, tool: 'create_report', arguments: { ...f.args, wait: true },
  } }, { access: buildTurnToolAccess(f.params), localTurn: turn, signal: controller.signal });
  const observed = pending.then(value => ({ value }), error => ({ error }));
  let pid = 0;
  try {
    for (let attempt = 0; attempt < 300 && !pid; attempt++) {
      try { pid = Number(fs.readFileSync(path.join(f.owner(), 'projection', 'primary', 'pending.txt'), 'utf8')); } catch { /* Wait for actual server dispatch. */ }
      if (!pid) await delay(20);
    }
    assert(pid > 0); controller.abort();
    const outcome = await observed;
    assert('error' in outcome && outcome.error?.code === 'cancelled');
    await assert.rejects(turn.close(), { code: 'cancelled' });
    assert.throws(() => process.kill(pid, 0));
    const owner = JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8'));
    assert.equal(owner.phase, 'terminal'); assert.equal(owner.profileDeleted, true);
    assert.equal(fs.existsSync(path.join(f.workspace, 'pending.txt')), false);
    assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
    proof.passed = true; proof.cleanupConfirmed = true;
  } finally { controller.abort(); await observed; await turn.close().catch(() => {}); }
});

test('formal read-only MCP scope permits discovery and refuses execution before dispatch', native, async t => {
  const proof = { mode: 'ReadOnly', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t); f.params.workspacePlan!.primaryWorkspace.accessMode = 'read_only';
  const turn = f.localTurn(), access = buildTurnToolAccess(f.params);
  try {
    assert.equal((await f.executor.listMcpTools(f.bridge.resolveManifestByHint(f.manifest.id)!, { access, localTurn: turn }))[0], 'create_report');
    const result = await f.executor.execute({ action: 'tool_request', tool: 'mcp_call', args: {
      manifestHint: f.manifest.id, tool: 'create_report', arguments: f.args,
    } }, { access, localTurn: turn });
    assert.equal(result.ok, false); assert.match(result.error!, /read-only/);
    assert.equal(fs.existsSync(path.join(f.owner(), 'projection', 'primary', 'actual-calls.txt')), false);
  } finally { await turn.close(); }
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8')).profileDeleted, true);
  proof.passed = true; proof.cleanupConfirmed = true;
});

for (const mode of ['ReadOnlyApi', 'ReadOnlyManifest', 'ReadOnlyLocalAgent'] as const) test(`${mode} runs declared local reads without granting writes or artifacts`, native, async t => {
  const proof = { mode, passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t, false, 'node', 'empty', true);
  f.params.workspacePlan!.primaryWorkspace.accessMode = 'read_only';
  f.params.executionRequirement = { kind: 'tool_required', reason: 'read fixture with MCP', requiredToolFamilies: ['mcp'] };
  f.params.prompt = `调用 Isolation fixture MCP 工具 read_input 参数 ${JSON.stringify(f.args)}`;
  if (mode === 'ReadOnlyApi') {
    const { isolation: _unused, ...hostOnly } = f.manifest;
    for (let index = 0; index < 3; index += 1) fs.writeFileSync(path.join(path.dirname(f.manifestPath), `0${index}-host-only.json`),
      JSON.stringify({ ...hostOnly, id: `host-only-${index}`, displayName: `Unisolated service ${index}` }), 'utf8');
    // Do not select a named manifest before applying the general catalog limit.
    f.params.prompt = '用本轮允许的工具读取输入。';
  }
  if (mode !== 'ReadOnlyLocalAgent') {
    const api = new CodexLocalCliProvider(f.config);
    const provider = mode === 'ReadOnlyManifest' ? new ManifestSlimCodexProvider(f.config, api) : api;
    if (mode === 'ReadOnlyManifest') f.params.prompt = 'isolated-report';
    for await (const chunk of provider.streamChat(f.params)) f.controller.enqueue(chunk);
    if (mode === 'ReadOnlyApi') {
      const planner = f.requests[0]?.messages?.map((message: { content: string }) => message.content).join('\n') || '';
      assert.match(planner, /Available MCP tool schemas[\s\S]*read_input/u, JSON.stringify(f.events));
      assert.doesNotMatch(planner, /create_report/u);
      assert.doesNotMatch(planner, /host-only-|Unisolated service/u);
    }
  } else {
    const provider = new LocalAgentProvider(f.config, new PendingPermissions(), new OllamaProvider(f.config));
    assert.equal((await provider.handleMcpBridgeFastPathV2(f.controller, f.params, 'local_only')).handled, true);
  }
  const results = f.events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data.content));
  assert.equal(results.length, 1, JSON.stringify(f.events));
  const [result] = results;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.isolation, 'windows_appcontainer');
  assert.equal(Object.hasOwn(result.data.args, 'artifact_root'), false);
  assert.deepEqual(JSON.parse(result.data.result), {
    success: true, input: 'original', writeDenied: true, artifactArgument: false, files: [f.args.source],
  });
  assert.deepEqual(collectJsonToolArtifacts(result), { files: [], images: [] });
  assert(f.events.some(event => event.type === 'result' && event.data.is_error !== true));
  assert.doesNotMatch(f.events.filter(event => event.type === 'text').map(event => event.data).join('\n'), /隔离副本已登记.*变更/u);
  assert.deepEqual(fs.readdirSync(f.workspace), ['input.txt']);
  assert.equal(fs.readFileSync(f.args.source, 'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
  assert.equal(fs.existsSync(path.join(f.owner(), 'projection')), false);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('read-only MCP keeps undeclared, host, HTTP and mixed workspace calls outside the execution boundary', native, async t => {
  const proof = { mode: 'ReadOnlyDenied', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t, false, 'node', 'empty', true);
  const plan = f.params.workspacePlan!;
  plan.primaryWorkspace.accessMode = 'read_only';
  const request = (tool: string, manifestHint = f.manifest.id) => ({
    action: 'tool_request' as const, tool: 'mcp_call' as const, args: { manifestHint, tool, arguments: f.args },
  });
  const access = buildTurnToolAccess(f.params);
  const { isolation: _unused, ...plain } = f.manifest;
  for (const manifest of [
    { ...plain, id: 'host-fixture' },
    { ...f.manifest, id: 'http-fixture', type: 'http', url: f.config.localAiBaseUrl },
  ]) fs.writeFileSync(path.join(path.dirname(f.manifestPath), manifest.id + '.json'), JSON.stringify(manifest), 'utf8');
  const ordinary = new TurnToolExecutor(new McpBridge({ ...f.config, toolIsolationMode: undefined }));
  const results = [
    await ordinary.execute(request('read_input'), { access }),
    await f.executor.execute(request('read_input', 'host-fixture'), { access }),
    await f.executor.execute(request('read_input', 'http-fixture'), { access }),
  ];
  const turn = f.localTurn();
  try {
    results.push(await f.executor.execute(request('create_report'), { access, localTurn: turn }));
    results.push(await f.executor.execute(request('READ_INPUT'), { access, localTurn: turn }));
    const writable = path.join(f.root, 'writable');
    fs.mkdirSync(writable);
    plan.temporaryMounts.push({ ...plan.primaryWorkspace, path: writable, accessMode: 'read_write' });
    fs.writeFileSync(f.manifestPath, JSON.stringify({ ...f.manifest, cwd: writable }), 'utf8');
    const mixedAccess = buildTurnToolAccess(f.params);
    const definition = f.bridge.getIsolationDefinition(f.bridge.resolveManifestByHint(f.manifest.id)!);
    await assert.rejects(turn.exchangeMcp(definition, 'tools/call', { name: 'read_input', arguments: f.args }, mixedAccess), /read.only/u);
    results.push(await f.executor.execute(request('read_input'), { access: mixedAccess, localTurn: turn }));
  } finally { await turn.close(); }
  assert(results.every(result => !result.ok), JSON.stringify(results));
  assert.equal(f.requests.length, 0);
  assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
  assert.equal(fs.existsSync(f.ownerRoot), false);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('formal API keeps healthy MCP and Shell usable when other isolated dependencies are unavailable', native, async t => {
  const proof = { mode: 'UnavailableDependencies', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t, true);
  f.params.prompt = '先准备资料，再使用工具生成报告并交付附件。';
  f.params.executionRequirement!.requiredToolFamilies = ['tool'];
  const broken = [
    { ...f.manifest, id: 'broken-bundle', displayName: 'Broken bundle service',
      isolation: { ...f.manifest.isolation, roots: [{ sourceDirectory: path.join(f.root, 'absent-bundle'), targetDirectory: 'server' }] } },
    { ...f.manifest, id: 'broken-runtime', displayName: 'Broken runtime service',
      isolation: { ...f.manifest.isolation, toolRuntimeIds: ['not-configured'] } },
  ];
  for (const [index, service] of broken.entries()) {
    fs.writeFileSync(path.join(path.dirname(f.manifestPath), `0${index}-broken.json`), JSON.stringify(service), 'utf8');
  }
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat(f.params)) f.controller.enqueue(chunk);
  const planner = f.requests[0]?.messages?.map((message: { content: string }) => message.content).join('\n') || '';
  assert.match(planner, /Available MCP tool schemas[\s\S]*create_report/u, JSON.stringify(f.events));
  assert.doesNotMatch(planner, /broken-bundle|broken-runtime|absent-bundle|not-configured/u);
  const results = f.events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data.content));
  assert.deepEqual(results.map(result => [result.tool, result.ok]), [['shell', true], ['mcp_call', true]]);
  const artifact = collectJsonToolArtifacts(results[1]).files[0];
  assert.equal(JSON.parse(fs.readFileSync(artifact, 'utf8')).input, 'shared-copy');
  assert(f.events.some(event => event.type === 'result' && event.data.is_error !== true));
  assert.equal(fs.readdirSync(f.ownerRoot).filter(name => /^[a-f0-9]{32}$/u.test(name)).length, 1);
  const snapshot = JSON.parse(fs.readFileSync(path.join(path.dirname(f.owner()), 'projection.json'), 'utf8'));
  const files = (snapshot.files as Array<{ relativePath: string }>).map(file => file.relativePath.replaceAll('\\', '/'));
  assert.equal(new Set(files.filter(file => file.startsWith('bin/mcp/')).map(file => file.split('/')[2])).size, 1);
  assert.equal(fs.existsSync(snapshot.projectionDirectory), false);

  const turn = createIsolatedLocalToolTurn(f.config, { ...f.params, turnId: f.params.turnId + '-explicit' }, f.bridge,
    { shell: false, mcpManifestIds: broken.map(service => service.id) })!;
  let dispatches = 0;
  try {
    for (const service of broken) {
      const result = await f.executor.execute({ action: 'tool_request', tool: 'mcp_call',
        args: { manifestHint: service.id, tool: 'create_report', arguments: f.args } },
      { access: buildTurnToolAccess(f.params), localTurn: turn, onMcpDispatch: () => { dispatches++; } });
      assert.equal(result.ok, false);
      assert.equal(result.error, 'MCP 隔离依赖不可用或超出预算，本轮未执行该服务。');
    }
  } finally { await turn.close(); }
  assert.equal(dispatches, 0);
  assert.deepEqual(fs.readdirSync(f.workspace), ['input.txt']);
  assert.equal(fs.readFileSync(f.args.source, 'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('formal API does not replan or replay an MCP failure', native, async t => {
  const proof = { mode: 'FailureNoReplay', passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t);
  const actualCalls = observeRealCallsBeforeClose(t, f.owner);
  Object.assign(f.args, { rpc: true });
  f.params.prompt = '调用 isolation-fixture 的 create_report 生成报告附件';
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat(f.params)) f.controller.enqueue(chunk);
  const results = f.events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data.content));
  assert.equal(results.length, 1); assert.equal(results[0].ok, false); assert.equal(results[0].replayBlocked, true);
  assert.equal(f.requests.length, 1);
  assert.equal(actualCalls(), 'once\n');
  assert.equal(fs.existsSync(path.join(f.owner(), 'projection')), false);
  assert(f.events.some(event => event.type === 'result' && event.data.is_error === true));
  assert.doesNotMatch(JSON.stringify(f.events), /private-rpc-secret/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8')).profileDeleted, true);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('formal MCP projects a real dependency manifest larger than the former 1 MiB native frame limit', { ...native, timeout: 180000 }, async t => {
  const proof = { mode: 'LargeManifest', passed: false, cleanupConfirmed: false, toolFiles: 0, requestBytes: 0 }; proofs.push(proof);
  const f = await fixture(t);
  for (let index = 0; index < 3000; index++) {
    fs.writeFileSync(path.join(f.bundle, 'deps', `capacity-${String(index).padStart(5, '0')}-${'x'.repeat(80)}.cjs`), 'module.exports=1;', 'utf8');
  }
  const definition = f.bridge.getIsolationDefinition(f.bridge.resolveManifestByHint(f.manifest.id)!)!;
  const bundle = await prepareMcpIsolationBundle(definition);
  proof.toolFiles = bundle.toolFiles.length;
  proof.requestBytes = Buffer.byteLength(JSON.stringify(bundle.toolFiles), 'utf8');
  assert(proof.requestBytes > 1024 ** 2, `native request must exceed the former frame limit: ${proof.requestBytes}`);
  for await (const chunk of new CodexLocalCliProvider(f.config).streamChat(f.params)) f.controller.enqueue(chunk);
  const tool = f.events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data.content)).find(result => result.tool === 'mcp_call');
  assert(tool?.ok, JSON.stringify(f.events)); assert.equal(tool.data.isolation, 'windows_appcontainer');
  const artifacts = collectJsonToolArtifacts(tool); assert.equal(artifacts.files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(artifacts.files[0], 'utf8')).dependency, 159);
  assert.equal(fs.existsSync(path.join(f.root, 'host-launch-marker.txt')), false);
  const owner = JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8'));
  assert.equal(owner.phase, 'terminal'); assert.equal(owner.profileDeleted, true);
  proof.passed = true; proof.cleanupConfirmed = true;
});

for (const mode of ['Api', 'Manifest', 'LocalAgent'] as const) test(`formal ${mode} preserves a successful MCP execution but refuses final success without required artifacts`, native, async t => {
  const proof = { mode: `MissingArtifact${mode}`, passed: false, cleanupConfirmed: false }; proofs.push(proof);
  const f = await fixture(t); Object.assign(f.args, { noArtifact: true });
  const terminal: Array<Parameters<NonNullable<StreamChatParams['onProviderTerminalFailure']>>[0]> = [];
  f.params.onProviderTerminalFailure = failure => { terminal.push(failure); };
  const actualCalls = observeRealCallsBeforeClose(t, f.owner);
  if (mode === 'Manifest') {
    const actionPath = path.join(f.root, 'config', 'action-manifests.d', 'fixture.json');
    const action = JSON.parse(fs.readFileSync(actionPath, 'utf8')); action.mcp.arguments = f.args;
    fs.writeFileSync(actionPath, JSON.stringify(action), 'utf8');
  } else f.params.prompt = '调用 isolation-fixture 的 create_report 生成报告附件';
  if (mode === 'LocalAgent') {
    const provider = new LocalAgentProvider(f.config, new PendingPermissions(), new OllamaProvider(f.config));
    const result = await provider.handleMcpBridgeFastPathV2(f.controller, { ...f.params, prompt: `调用 Isolation fixture MCP 工具 create_report 参数 ${JSON.stringify(f.args)}` }, 'local_only');
    assert.equal(result.handled, true);
  } else {
    const api = new CodexLocalCliProvider(f.config), provider = mode === 'Manifest' ? new ManifestSlimCodexProvider(f.config, api) : api;
    for await (const chunk of provider.streamChat(f.params)) f.controller.enqueue(chunk);
  }
  const tools = f.events.filter(event => event.type === 'tool_result').map(event => JSON.parse(event.data.content));
  assert.equal(tools.length, 1); assert.equal(tools[0].ok, true, 'execution evidence must preserve the actual successful call');
  assert.deepEqual(collectJsonToolArtifacts(tools[0]), { images: [], files: [] });
  assert(f.events.some(event => event.type === 'result' && event.data.is_error === true));
  assert(!f.events.some(event => event.type === 'result' && event.data.is_error !== true));
  assert.match(f.events.filter(event => event.type === 'text').map(event => event.data).join(''), /未完成.*(?:可交付|真实)产物/u);
  assert.deepEqual(terminal, [{ kind: 'runtime_mcp', phase: 'execution', reason: 'artifact_missing' }]);
  assert.match(f.events.filter(event => event.type === 'text').map(event => event.data).join(''), /隔离副本已登记 2 项文件变更.*审阅/u);
  assert.equal(actualCalls(), 'once\n');
  assert.equal(fs.existsSync(path.join(f.owner(), 'projection')), false);
  const owner = JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8'));
  assert.equal(owner.phase, 'terminal'); assert.equal(owner.profileDeleted, true);
  proof.passed = true; proof.cleanupConfirmed = true;
});

test('formal LocalAgent reports an unconfirmed MCP outcome if a real dispatch cannot settle its ledger', native, async t => {
  const f = await fixture(t);
  const close = RuntimeIsolatedToolTurn.prototype.close;
  let conflict: { file: string; bytes: string } | undefined;
  t.mock.method(RuntimeIsolatedToolTurn.prototype, 'close', function (this: RuntimeIsolatedToolTurn) {
    if (!conflict) {
      const owner = f.owner();
      assert.equal(fs.readFileSync(path.join(owner, 'projection', 'primary', 'actual-calls.txt'), 'utf8'), 'once\n');
      const file = path.join(path.dirname(owner), 'execution.md');
      const bytes = fs.readFileSync(file, 'utf8') + '\nuser-owned conflict\n';
      fs.writeFileSync(file, bytes, 'utf8');
      conflict = { file, bytes };
    }
    return close.call(this);
  });
  const terminal: Array<Parameters<NonNullable<StreamChatParams['onProviderTerminalFailure']>>[0]> = [];
  const provider = new LocalAgentProvider(f.config, new PendingPermissions(), new OllamaProvider(f.config));
  const handled = await provider.handleMcpBridgeFastPathV2(f.controller, { ...f.params,
    prompt: `调用 Isolation fixture MCP 工具 create_report 参数 ${JSON.stringify({ ...f.args, noArtifact: true })}`,
    onProviderTerminalFailure: failure => { terminal.push(failure); },
  }, 'local_only');
  assert.equal(handled.handled, true);
  assert.deepEqual(terminal, [{ kind: 'runtime_mcp', phase: 'execution', reason: 'outcome_unconfirmed' }]);
  assert.equal(f.events.filter(event => event.type === 'tool_use').length, 1);
  assert.equal(f.events.some(event => event.type === 'tool_result'), false);
  assert.equal(f.events.find(event => event.type === 'result')?.data.is_error, true);
  assert.ok(conflict);
  assert.equal(fs.readFileSync(conflict.file, 'utf8'), conflict.bytes);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.owner(), 'profile-owner.json'), 'utf8')).profileDeleted, true);
});

after(() => {
  const receipt = process.env.CTI_WINDOWS_ISOLATION_RECEIPT;
  if (receipt) fs.writeFileSync(receipt, JSON.stringify({ protocol: 'cti-isolated-mcp-production/v1', passed: proofs.length > 0 && proofs.every(row => row.passed && row.cleanupConfirmed), results: proofs }, null, 2), 'utf8');
});
