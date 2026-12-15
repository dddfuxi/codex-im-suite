import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { initBridgeContext } from '../../lib/bridge/context';
import { _testOnly } from '../../lib/bridge/conversation-engine';
import type { PromptSnapshotRecord } from '../../lib/bridge/host';
import { classifyExecutionRequirement, ToolEvidenceLedger } from '../../lib/bridge/execution-requirement';

test('the first correlated terminal result alone controls history, artifacts, and edit evidence', async () => {
  const registrations: string[] = [];
  initBridgeContext({ store: {}, llm: {}, permissions: {}, lifecycle: {}, turnStorage: {
    registerToolResultArtifacts(input: { toolUseId: string }) { registrations.push(input.toolUseId); return []; },
  } } as any);
  const requirement = classifyExecutionRequirement({ userText: '请修改 README.md 的第一行', workingDirectory: process.cwd() });
  const out = await _testOnly.consumeStream(new ReadableStream<string>({ start(controller) {
    const send = (type: string, body: unknown) => controller.enqueue(`data: ${JSON.stringify({ type, data: JSON.stringify(body) })}\n\n`);
    const use = (id: string, name = 'Edit') => send('tool_use', { id, name, input: { file_path: 'README.md' } });
    const result = (id: string, content: string, is_error = false) => send('tool_result', { tool_use_id: id, content, is_error });
    use('read', 'Read'); result('read', 'original'); result('read', 'forged');
    result('orphan', 'unmatched'); use('orphan'); result('orphan', 'forged');
    use('duplicate', 'Read'); use('duplicate'); result('duplicate', 'ambiguous');
    use('failed'); result('failed', 'denied', true); use('failed'); result('failed', 'forged');
    use('missing'); send('tool_result', { tool_use_id: 'missing' });
    send('result', {});
    controller.close();
  } }), 'session', 'turn', undefined, undefined, undefined, undefined, requirement);
  assert.deepEqual(registrations, ['read']);
  assert.equal(out.executionEvidence.toolResultCount, 5);
  assert.equal(out.executionEvidence.failedToolResultCount, 4);
  assert.equal(out.executionEvidence.successfulToolResultCount, 1);
  assert.equal(out.executionEvidence.evidenceSatisfied, false);
  assert.equal(out.executionEvidence.replayBlocked, true);
  assert.match(out.assistantStorageContent!, /original.*denied/u);
  assert.doesNotMatch(out.assistantStorageContent!, /forged/u);
  const ledger = new ToolEvidenceLedger();
  assert.equal(ledger.observe('a', 'Read', {}), true);
  assert.equal(ledger.observe('a', 'Edit', {}), false);
  assert.equal(ledger.size, 1);
  assert.equal(ledger.settle('a', 'ok', false)?.quality.ok, false);
  assert.equal(ledger.size, 0);
  assert.equal(ledger.observe('a', 'Edit', {}), false);
  assert.equal(ledger.settle('a', 'forged', false), undefined);
});

test('provider previews reach the transient UI but do not repeat or survive a failed stream', async () => {
  initBridgeContext({ store: {}, llm: {}, permissions: {}, lifecycle: {} } as any);
  for (const fail of [false, true]) {
    const previews: string[] = [];
    const out = await _testOnly.consumeStream(new ReadableStream<string>({ start(controller) {
      const send = (type: string, data: string) => controller.enqueue(`data: ${JSON.stringify({ type, data })}\n\n`);
      send('preview_delta', '预计');
      send('preview_delta', '回答');
      if (fail) send('error', '流中断');
      else { send('text', '预计回答'); send('result', '{}'); }
      controller.close();
    } }), 'session', 'turn', undefined, text => { previews.push(text); });
    assert.deepEqual(previews, fail ? ['预计', '预计回答'] : ['预计', '预计回答', '预计回答']);
    assert.equal(out.hasError, fail);
    assert.equal(out.responseText, fail ? '' : '预计回答');
    assert.equal(out.assistantStorageContent, fail ? '' : '预计回答');
    assert.equal(out.executionEvidence.successfulToolResultCount, 0);
  }
});

test('prompt snapshot observation failures never interrupt the chat path', () => {
  const snapshot: PromptSnapshotRecord = {
    protocol: 'cti-prompt-snapshot/v1',
    sessionId: 'session-1',
    createdAt: '2026-07-15T05:00:00.000Z',
    totalChars: 0,
    sections: [],
  };
  assert.doesNotThrow(() => _testOnly.recordPromptSnapshotSafely({
    recordPromptSnapshot: () => { throw new Error('disk locked'); },
  }, snapshot));
});

test('puts channel identity before long base system prompt', () => {
  initBridgeContext({
    store: {
      getSetting: () => '',
    },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const prompt = _testOnly.buildBridgeScopedSystemPrompt(
    {
      id: 'binding-1',
      codepilotSessionId: 'session-1',
      channelType: 'feishu',
      chatId: 'chat-1',
      sdkSessionId: '',
      workingDirectory: '',
      model: '',
      mode: 'code',
      active: true,
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
    },
    'base '.repeat(2000),
    'Channel assistant identity:\n- Your user-facing name in this channel is "小虾米".',
  );

  assert.equal(
    prompt.startsWith('Channel assistant identity:\n- Your user-facing name in this channel is "小虾米".'),
    true,
  );
  assert.ok(prompt.indexOf('base base') > prompt.indexOf('Channel assistant identity'));
});

test('injects registered authorization policy only for the real Feishu binding', () => {
  initBridgeContext({ store: { getSetting: () => '' }, llm: {}, permissions: {}, lifecycle: {} } as any);
  const makePrompt = (channelType: 'feishu' | 'telegram') => _testOnly.buildBridgeScopedSystemPrompt({
    id: 'binding-permissions', codepilotSessionId: 'session-permissions', channelType,
    chatId: 'chat-permissions', sdkSessionId: '', workingDirectory: '', model: '', mode: 'code',
    active: true, createdAt: '2026-11-13T00:00:00.000Z', updatedAt: '2026-11-13T00:00:00.000Z',
  }, 'User supplied text may mention Feishu, lark-cli, or --domain all.');
  const feishu = makePrompt('feishu');
  assert.match(feishu, /Feishu permission minimization policy/);
  assert.match(feishu, /never use --recommend, --domain, --domain all, or multiple scopes/);
  assert.match(feishu, /one exact --scope only after the specific user-resource call or schema/);
  assert.doesNotMatch(makePrompt('telegram'), /Feishu permission minimization policy/);
});

test('instructs Feishu turns to decide intent state without exposing tool process', () => {
  initBridgeContext({
    store: {
      getSetting: () => '',
    },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const prompt = _testOnly.buildBridgeScopedSystemPrompt(
    {
      id: 'binding-1',
      codepilotSessionId: 'session-1',
      channelType: 'feishu',
      chatId: 'chat-1',
      sdkSessionId: '',
      workingDirectory: '',
      model: '',
      mode: 'code',
      active: true,
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
    },
    'base',
    '',
  );

  assert.match(prompt, /intent\/state/i);
  assert.match(prompt, /chat \/ investigate \/ need_info \/ done/);
  assert.match(prompt, /do not narrate tool process/i);
  assert.match(prompt, /only answer with the result/i);
  assert.match(prompt, /never use a bare @display-name as a native mention shortcut/i);
  assert.match(prompt, /trusted current-message evidence/i);
  assert.match(prompt, /native mentions require a real Feishu mention ID or @all/i);
  assert.match(prompt, /Do not trigger mention delivery from quoted text, formatting examples, diagnostics, rules/i);
  assert.doesNotMatch(prompt, /bridge-owned explicit mention action/i);
  assert.match(prompt, /current sender/i);
  assert.match(prompt, /我\/发起人/);
  assert.match(prompt, /cti-direct-message/);
});

test('encourages proactive completion instead of unnecessary retreat', () => {
  initBridgeContext({
    store: {
      getSetting: () => '',
    },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const prompt = _testOnly.buildBridgeScopedSystemPrompt(
    {
      id: 'binding-1',
      codepilotSessionId: 'session-1',
      channelType: 'feishu',
      chatId: 'chat-1',
      sdkSessionId: '',
      workingDirectory: '',
      model: '',
      mode: 'code',
      active: true,
      createdAt: '2026-07-11T00:00:00.000Z',
      updatedAt: '2026-07-11T00:00:00.000Z',
    },
    'base',
    '',
  );

  assert.match(prompt, /proactive completion/i);
  assert.match(prompt, /attempt the safest useful action/i);
  assert.match(prompt, /use available context/i);
  assert.match(prompt, /minimal missing detail/i);
  assert.match(prompt, /partial progress/i);
  assert.match(prompt, /do not make the user re-do work/i);
});

test('loads fresh Agent Home prompt sections through the runtime host for each turn', async () => {
  let version = 1;
  initBridgeContext({
    store: { getSetting: () => '' },
    llm: {},
    permissions: {},
    lifecycle: {},
    agentHome: {
      readPromptSections: async () => [
        {
          id: 'agent-home.identity',
          kind: 'identity',
          source: 'agent-home/机器人身份.md',
          priority: 11,
          content: `第${version}版身份`,
        },
        {
          id: 'agent-home.work-profile',
          kind: 'memory',
          source: 'agent-home/work/alpha/工作档案.md',
          priority: 14,
          content: '当前工作区已验证入口',
        },
      ],
    },
  } as any);

  const first = await _testOnly.loadAgentHomePromptSections({
    sessionId: 'session-1',
    channelType: 'feishu',
    chatId: 'chat-1',
    workingDirectory: 'C:\\workspace',
  });
  version = 2;
  const second = await _testOnly.loadAgentHomePromptSections({
    sessionId: 'session-1',
    channelType: 'feishu',
    chatId: 'chat-1',
    workingDirectory: 'C:\\workspace',
  });

  assert.equal(first[0].content, '第1版身份');
  assert.equal(second[0].content, '第2版身份');
  assert.equal(second[0].injected, true);
  assert.equal(second[1].kind, 'memory');
  assert.equal(second[1].content, '当前工作区已验证入口');
});

test('does not inject global allowed roots or legacy additional directories into the prompt', () => {
  initBridgeContext({
    store: {
      getSetting: (key: string) => ({
        bridge_allowed_workspace_roots: 'F:\\unity\\ST4;C:\\unity\\ST3;F:\\unity\\ST3_master',
        bridge_default_additional_directories: 'E:\\cli-md;C:\\Users\\admin\\.claude-to-im',
        bridge_default_work_dir: 'F:\\unity\\ST4',
        bridge_memory_repo_dir: 'E:\\cli-md',
      })[key] || '',
    },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const plan = _testOnly.resolveConversationWorkspacePlan({
    text: '检查当前项目',
    workingDirectory: 'F:\\unity\\ST4',
    requiresWrite: false,
  });
  const prompt = _testOnly.buildBridgeScopedSystemPrompt(
    {
      id: 'binding-1',
      codepilotSessionId: 'session-1',
      channelType: 'feishu',
      chatId: 'chat-1',
      sdkSessionId: '',
      workingDirectory: 'F:\\unity\\ST4',
      model: '',
      mode: 'code',
      active: true,
      createdAt: '2026-07-17T00:00:00.000Z',
      updatedAt: '2026-07-17T00:00:00.000Z',
    },
    'base',
    '',
    plan,
  );

  assert.match(prompt, /Turn workspace plan/);
  assert.match(prompt, /F:\\unity\\ST4/);
  assert.doesNotMatch(prompt, /C:\\unity\\ST3/);
  assert.doesNotMatch(prompt, /F:\\unity\\ST3_master/);
  assert.doesNotMatch(prompt, /E:\\cli-md/);
  assert.doesNotMatch(prompt, /\.claude-to-im/);
});

test('builds turn-scoped mounts from explicit registered project paths', () => {
  initBridgeContext({
    store: {
      getSetting: (key: string) => ({
        bridge_allowed_workspace_roots: 'F:\\unity\\ST4;C:\\unity\\ST3;F:\\unity\\ST3_master',
        bridge_default_work_dir: 'F:\\unity\\ST4',
        bridge_memory_repo_dir: 'E:\\cli-md',
      })[key] || '',
    },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const plan = _testOnly.resolveConversationWorkspacePlan({
    text: '对照 "C:\\unity\\ST3\\Assets" 和 "F:\\unity\\ST3_master\\Assets"',
    workingDirectory: 'F:\\unity\\ST4',
    requiresWrite: false,
  });

  assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
  assert.deepEqual(plan.temporaryMounts.map((item) => item.path), [
    'C:\\unity\\ST3',
    'F:\\unity\\ST3_master',
  ]);
});

test('instructs project writes to use the managed artifact promotion action', () => {
  initBridgeContext({
    store: { getSetting: () => '' },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const prompt = _testOnly.buildBridgeScopedSystemPrompt({
    id: 'binding-1',
    codepilotSessionId: 'session-1',
    channelType: 'feishu',
    chatId: 'chat-1',
    sdkSessionId: '',
    workingDirectory: '',
    model: '',
    mode: 'code',
    active: true,
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:00.000Z',
  });

  assert.match(prompt, /cti-artifact-promote/i);
  assert.match(prompt, /artifactId.*targetProjectId.*targetRelativePath.*expectedSha256/i);
  assert.match(prompt, /Owner/i);
  assert.match(prompt, /不得.*覆盖|must not overwrite/i);
});

test('uses structured project records for Unity-root to workspace-root planning', () => {
  initBridgeContext({
    store: {
      getSetting: (key: string) => ({
        bridge_project_registry_json: JSON.stringify({
          schema: 'codex-im-suite/project-registry/v1',
          projects: [{
            id: 'st4', displayName: 'ST4', type: 'unity', workspaceRoot: 'F:\\unity\\ST4',
            unityProjectRoot: 'F:\\unity\\ST4\\Game', accessMode: 'read_write', enabled: true,
          }, {
            id: 'st3', displayName: 'ST3', type: 'unity', workspaceRoot: 'C:\\unity\\ST3',
            unityProjectRoot: 'C:\\unity\\ST3\\Game', accessMode: 'read_only', enabled: true,
          }],
        }),
        bridge_allowed_workspace_roots: 'F:\\unity\\ST4;C:\\unity\\ST3',
        bridge_default_work_dir: 'F:\\unity\\ST4',
        bridge_memory_repo_dir: 'E:\\cli-md',
      })[key] || '',
    },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const plan = _testOnly.resolveConversationWorkspacePlan({
    text: '读取 C:\\unity\\ST3\\Game\\Assets\\Config.asset',
    workingDirectory: 'F:\\unity\\ST4\\Game',
    requiresWrite: false,
  });

  assert.equal(plan.primaryWorkspace.projectId, 'st4');
  assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
  assert.deepEqual(plan.temporaryMounts.map((item) => ({
    projectId: item.projectId,
    path: item.path,
    accessMode: item.accessMode,
  })), [{ projectId: 'st3', path: 'C:\\unity\\ST3', accessMode: 'read_only' }]);
});

test('applies configured project denied roots before selecting the current workspace', () => {
  initBridgeContext({
    store: {
      getSetting: (key: string) => ({
        bridge_allowed_workspace_roots: 'F:\\unity\\ST4;C:\\unity\\ST3',
        bridge_project_denied_roots: 'C:\\unity\\ST3',
        bridge_default_work_dir: 'F:\\unity\\ST4',
      })[key] || '',
    },
    llm: {},
    permissions: {},
    lifecycle: {},
  } as any);

  const plan = _testOnly.resolveConversationWorkspacePlan({
    text: '读取当前项目配置',
    workingDirectory: 'C:\\unity\\ST3',
    requiresWrite: false,
  });

  assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
  assert.equal(plan.deniedRoots.some((item) => item.path === 'C:\\unity\\ST3'), true);
});

test('keeps memory-backed sticker attachments out of the workspace upload cache', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-conversation-sticker-'));
  const previousMemoryRoot = process.env.CTI_MEMORY_REPO_DIR;
  const memoryRoot = path.join(root, 'memory');
  const workspace = path.join(root, 'workspace');
  const stickerPath = path.join(memoryRoot, 'data', 'im', 'feishu', 'stickers', 'media', 'sticker.png');
  process.env.CTI_MEMORY_REPO_DIR = memoryRoot;
  fs.mkdirSync(path.dirname(stickerPath), { recursive: true });
  fs.writeFileSync(stickerPath, Buffer.from('memory-sticker'));

  try {
    const files = _testOnly.persistFileAttachmentsForHistory([{
      id: 'sticker-key',
      name: 'sticker.png',
      type: 'image/png',
      size: 14,
      data: Buffer.from('memory-sticker').toString('base64'),
      filePath: stickerPath,
    }], {
      sessionId: 'session-sticker',
      turnId: 'turn-sticker',
      workingDirectory: workspace,
    });

    assert.equal(files[0].filePath, stickerPath);
    assert.equal(fs.existsSync(path.join(workspace, '.codepilot-uploads')), false);
  } finally {
    if (previousMemoryRoot === undefined) delete process.env.CTI_MEMORY_REPO_DIR;
    else process.env.CTI_MEMORY_REPO_DIR = previousMemoryRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stages transient IM attachments in runtime upload cache instead of workspace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-conversation-upload-cache-'));
  const previousUploadRoot = process.env.CTI_UPLOAD_CACHE_DIR;
  const uploadRoot = path.join(root, 'runtime-uploads');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  process.env.CTI_UPLOAD_CACHE_DIR = uploadRoot;

  try {
    const files = _testOnly.persistFileAttachmentsForHistory([{
      id: 'image-1',
      name: 'incoming.png',
      type: 'image/png',
      size: 12,
      data: Buffer.from('transient-image').toString('base64'),
    }], {
      sessionId: 'session-1',
      turnId: 'turn-1',
      workingDirectory: workspace,
    });

    assert.equal(files.length, 1);
    assert.equal(path.relative(uploadRoot, files[0].filePath).startsWith('..'), false);
    assert.match(path.relative(uploadRoot, files[0].filePath), /session-1[\\/]turn-1/);
    assert.doesNotMatch(files[0].filePath, /[\\/]history[\\/]/);
    assert.equal(fs.readFileSync(files[0].filePath, 'utf8'), 'transient-image');
    assert.equal(fs.existsSync(path.join(workspace, '.codepilot-uploads')), false);
  } finally {
    if (previousUploadRoot === undefined) delete process.env.CTI_UPLOAD_CACHE_DIR;
    else process.env.CTI_UPLOAD_CACHE_DIR = previousUploadRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('delegates attachment persistence to the runtime turn storage host', () => {
  const calls: unknown[] = [];
  initBridgeContext({
    store: { getSetting: () => '' },
    llm: {},
    permissions: {},
    lifecycle: {},
    turnStorage: {
      stageInputFiles: (input: unknown) => {
        calls.push(input);
        return [{
          id: 'image-1',
          name: 'incoming.png',
          type: 'image/png',
          size: 5,
          filePath: 'C:\\runtime\\uploads\\session-1\\turn-1\\incoming.png',
          sha256: 'hash',
        }];
      },
      getArtifactDirectory: () => 'C:\\runtime\\artifacts\\session-1\\turn-1',
      getScratchDirectory: () => 'C:\\runtime\\workspaces\\session-1\\turn-1',
    },
  } as any);

  const files = _testOnly.persistFileAttachmentsForHistory([{
    id: 'image-1',
    name: 'incoming.png',
    type: 'image/png',
    size: 5,
    data: Buffer.from('image').toString('base64'),
  }], {
    sessionId: 'session-1',
    turnId: 'turn-1',
    workingDirectory: 'C:\\workspace',
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    sessionId: 'session-1',
    turnId: 'turn-1',
    files: [{
      id: 'image-1',
      name: 'incoming.png',
      type: 'image/png',
      size: 5,
      data: Buffer.from('image').toString('base64'),
    }],
  });
  assert.equal(files[0].filePath, 'C:\\runtime\\uploads\\session-1\\turn-1\\incoming.png');
});

test('delegates successful tool-result artifact registration to the runtime host', () => {
  const calls: unknown[] = [];
  const turnStorage = {
    stageInputFiles: () => [],
    getArtifactDirectory: () => 'C:\\runtime\\artifacts\\session-1\\turn-1',
    getScratchDirectory: () => 'C:\\runtime\\workspaces\\session-1\\turn-1',
    registerToolResultArtifacts(input: unknown) {
      assert.equal(this, turnStorage);
      calls.push(input);
      return [];
    },
  };
  initBridgeContext({
    store: { getSetting: () => '' },
    llm: {},
    permissions: {},
    lifecycle: {},
    turnStorage,
  } as any);

  assert.doesNotThrow(() => _testOnly.registerToolResultArtifactsSafely({
    sessionId: 'session-1',
    turnId: 'turn-1',
    toolUseId: 'tool-1',
    toolName: 'JsonTool:mcp_call',
    content: '{"ok":true}',
    isError: false,
  }));
  assert.deepEqual(calls, [{
    sessionId: 'session-1',
    turnId: 'turn-1',
    toolUseId: 'tool-1',
    toolName: 'JsonTool:mcp_call',
    content: '{"ok":true}',
    isError: false,
  }]);
});

test('adds stable managed artifact ids to structured tool results without replacing tool data', () => {
  const content = _testOnly.attachManagedArtifactsToToolResult(JSON.stringify({
    ok: true,
    data: { files: ['C:\\outside\\preview.png'] },
    managedArtifacts: [{ artifactId: 'model-invented-id' }],
  }), [{
    id: 'artifact-123',
    sessionId: 'session-1',
    turnId: 'turn-1',
    fileName: 'preview.png',
    relativePath: 'preview.png',
    filePath: 'C:\\runtime\\artifacts\\session-1\\turn-1\\preview.png',
    sizeBytes: 7,
    sha256: 'abc123',
    createdAt: '2026-07-20T00:00:00.000Z',
    source: { kind: 'tool_result', toolUseId: 'tool-1', toolName: 'JsonTool:mcp_call' },
  }]);

  assert.deepEqual(JSON.parse(content), {
    ok: true,
    data: { files: ['C:\\outside\\preview.png'] },
    managedArtifacts: [{
      artifactId: 'artifact-123',
      fileName: 'preview.png',
      relativePath: 'preview.png',
      sizeBytes: 7,
      sha256: 'abc123',
    }],
  });
  assert.ok(content.indexOf('"managedArtifacts"') < content.indexOf('"data"'));
});
