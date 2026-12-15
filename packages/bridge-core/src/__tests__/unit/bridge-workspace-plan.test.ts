import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isCurrentProjectPull, isDevelopmentRequest, classifyExecutionRequirement } from '../../lib/bridge/execution-requirement.js';
import { resolveTurnWorkspacePlan } from '../../lib/bridge/workspace-plan.js';

async function loadWorkspacePlanModule() {
  try {
    return await import('../../lib/bridge/workspace-plan.js');
  } catch {
    return null;
  }
}

describe('TurnWorkspacePlan', () => {
  it('separates Owner development from a tutorial, ordinary chat and explicit read-only requests', () => {
    const development = (userText: string) => isDevelopmentRequest(userText, classifyExecutionRequirement({ userText, workingDirectory: 'C:\\Example' }).kind);
    for (const userText of ['帮我修一下这个 bug', '跑一遍单测', '把这个按钮改成蓝色', 'npm run build', '重构这个模块', 'Please implement the plan.']) {
      assert.equal(development(userText), true, userText);
    }
    for (const userText of ['如何创建文本文件？', '只读检查当前项目，不要修改', '帮我写一首诗', '不要编译，只解释这个错误', 'Why did the build fail?', '谁是你的开发者？']) {
      assert.equal(development(userText), false, userText);
    }
    assert.equal(isCurrentProjectPull('pull到最新'), true);
    assert.equal(classifyExecutionRequirement({ userText: 'pull到最新' }).kind, 'tool_required');
    assert.equal(isCurrentProjectPull('如何执行 git pull？'), false);
  });

  it('uses explicit edit clauses, not a leading inspection, a scoped limit or an action mentioned in a question', () => {
    const classify = (userText: string) => classifyExecutionRequirement({ userText, workingDirectory: 'C:\\Example' }).kind;
    for (const text of ['先看一下项目结构，再修复登录问题，不要提交', '先看一下项目结构，再修复登录问题',
      '修复当前项目 bug，不要提交', '修复一下这个问题，不要修改无关文件', '分析一下问题并修复这个 bug',
      '给登录按钮加个动画', '把标题换成中文', '帮我优化一下界面', '加一行日志', '解决这个报错',
      '按照你的计划实施', '修复只读模式 bug', '修改项目权限校验代码', '修复登录问题，不要提交或推送',
      '先核对权限，再改 README.md', '先查看项目结构再优化界面，不动其他文件']) {
      for (const kind of [classify(text), 'none', 'local_read_required'] as const) {
        assert.equal(isDevelopmentRequest(text, kind), true, text + ' / ' + kind);
      }
      assert.equal(isDevelopmentRequest(text, 'input_evidence_required'), false);
    }
    for (const text of ['查看项目最近的提交记录', '查看 git 提交历史', '项目里的 bug 修复了吗？', '当前项目编译成功了吗？',
      '这个项目的代码怎么修改？', '如何修复这个 bug', '只读检查，分析一下问题并修复这个 bug', '先看一下项目结构，不要修改',
      '先给我方案，再修改代码', '不要修复登录问题', '解释“检查项目，再修改代码”的意思', '继续', '不要提交',
      '你能修改项目代码吗', '项目能不能改读写权限', '项目里有哪些测试', '看看上次修改了哪些文件',
      '只做分析，不要实际执行', '不要动代码，先看一下项目结构，再修复登录问题', '不要对项目做任何修改',
      '如何先看项目结构再修复登录问题', '只给我一个方案：修复登录问题', '不修改代码，列出失败原因', '不要提交和修改项目文件']) {
      for (const kind of [classify(text), 'none', 'tool_required', 'local_read_required'] as const) {
        assert.equal(isDevelopmentRequest(text, kind), false, text + ' / ' + kind);
      }
    }
  });

  it('requires a matching structured primary and never lends its grant to other roots', () => {
    const root = 'C:\\Example Project';
    const project = { id: 'app', workspaceRoot: root, type: 'node' as const, accessMode: 'read_write' as const, displayName: 'App', enabled: true };
    const options = { currentWorkingDirectory: root, writablePrimaryProjectId: 'app',
      registeredProjects: [project, { ...project, id: 'second', workspaceRoot: 'D:\\Other' }],
      registeredRoots: [root], deniedRoots: [{ path: 'E:\\Restricted', reason: 'private' }] };
    const plan = (prompt: string) => resolveTurnWorkspacePlan({ ...options, prompt });
    assert.equal(plan('修改 "C:\\Example Project\\src\\main.ts"').primaryWorkspace.accessMode, 'read_write');
    for (const path of ['D:\\Other', 'D:\\Unregistered', 'E:\\Restricted']) {
      const result = plan('同时修改 ' + path);
      assert.equal(result.primaryWorkspace.accessMode, 'read_only');
      assert.ok(result.temporaryMounts.every(mount => mount.accessMode === 'read_only'));
    }
    assert.equal(resolveTurnWorkspacePlan({ ...options, prompt: '修改', writablePrimaryProjectId: 'second' }).primaryWorkspace.accessMode, 'read_only');
    assert.throws(() => resolveTurnWorkspacePlan({ ...options, prompt: '修改', registeredProjects: [{ ...project, enabled: false }] }), /no safe primary/);
  });
  it('mounts only the current workspace when no explicit project is referenced', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '检查当前项目的状态',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredRoots: ['F:\\unity\\ST4', 'C:\\unity\\ST3', 'F:\\unity\\ST3_master'],
      deniedRoots: [
        { path: 'E:\\cli-md', reason: 'memory repository' },
        { path: 'C:\\Users\\admin\\.claude-to-im', reason: 'runtime data' },
      ],
      requiresWrite: false,
      now: '2026-07-17T12:00:00.000Z',
    });

    assert.equal(plan.version, 'cti-turn-workspace/v1');
    assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
    assert.equal(plan.primaryWorkspace.accessMode, 'read_only');
    assert.deepEqual(plan.temporaryMounts, []);
    assert.equal(plan.resolvedFrom, 'session_binding');
    assert.equal(plan.expiresAfterTurn, true);
  });

  it('does not turn registered allowed roots into automatic mounts', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '列出当前目录',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredRoots: ['F:\\unity\\ST4', 'C:\\unity\\ST3', 'F:\\unity\\ST3_master'],
      deniedRoots: [],
      requiresWrite: false,
    });

    assert.deepEqual(module.getWorkspacePlanRoots(plan), ['F:\\unity\\ST4']);
  });

  it('keeps the current workspace primary and mounts an explicitly referenced project temporarily', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '检查 C:\\unity\\ST3\\Assets\\Prefabs\\Desk.prefab 的引用',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredRoots: ['C:\\unity', 'C:\\unity\\ST3', 'F:\\unity\\ST4'],
      deniedRoots: [],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
    assert.equal(plan.resolvedFrom, 'session_binding');
    assert.deepEqual(plan.temporaryMounts.map((item: { path: string }) => item.path), ['C:\\unity\\ST3']);
    assert.match(plan.temporaryMounts[0].reason, /explicit/i);
  });

  it('keeps additional explicitly referenced projects as turn-scoped mounts', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '对照 "C:\\unity\\ST3\\Assets" 和 "F:\\unity\\ST3_master\\Assets" 的材质差异',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredRoots: ['C:\\unity\\ST3', 'F:\\unity\\ST3_master', 'F:\\unity\\ST4'],
      deniedRoots: [],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
    assert.deepEqual(plan.temporaryMounts.map((item: { path: string }) => item.path), [
      'C:\\unity\\ST3',
      'F:\\unity\\ST3_master',
    ]);
    assert.equal(plan.temporaryMounts[0].expiresAfterTurn, true);
  });

  it('does not duplicate the current project as a temporary mount', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '检查 F:\\unity\\ST4\\Assets\\Config.asset',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredRoots: ['F:\\unity\\ST4', 'C:\\unity\\ST3'],
      deniedRoots: [],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
    assert.deepEqual(plan.temporaryMounts, []);
  });

  it('rejects denied or out-of-bound session workspaces before choosing a safe fallback', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '检查当前项目',
      currentWorkingDirectory: 'E:\\cli-md',
      defaultWorkingDirectory: 'C:\\outside\\unknown',
      registeredRoots: ['F:\\unity\\ST4'],
      deniedRoots: [{ path: 'E:\\cli-md', reason: 'memory repository' }],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
    assert.equal(plan.resolvedFrom, 'default');
  });

  it('fails closed when every possible primary workspace is denied', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    assert.throws(() => module.resolveTurnWorkspacePlan({
      prompt: '检查当前项目',
      currentWorkingDirectory: 'E:\\cli-md',
      defaultWorkingDirectory: 'E:\\cli-md',
      registeredRoots: ['E:\\cli-md'],
      deniedRoots: [
        { path: 'E:\\cli-md', reason: 'memory repository' },
        { path: process.cwd(), reason: 'test denied cwd' },
      ],
      requiresWrite: false,
    }), /no safe primary workspace/i);
  });

  it('never promotes denied memory or runtime paths into workspace mounts', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '读取 E:\\cli-md\\memory\\users 和 C:\\Users\\admin\\.claude-to-im\\runtime',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredRoots: ['F:\\unity\\ST4', 'E:\\cli-md', 'C:\\Users\\admin\\.claude-to-im'],
      deniedRoots: [
        { path: 'E:\\cli-md', reason: 'memory repository' },
        { path: 'C:\\Users\\admin\\.claude-to-im', reason: 'runtime data' },
      ],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
    assert.deepEqual(plan.temporaryMounts, []);
    assert.deepEqual(plan.deniedRoots.map((item: { reason: string }) => item.reason), ['memory repository', 'runtime data']);
  });

  it('marks explicit modification turns as read-write without changing expiry', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '修改 F:\\unity\\ST4\\Assets\\Config.asset',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredRoots: ['F:\\unity\\ST4'],
      deniedRoots: [],
      requiresWrite: true,
    });

    assert.equal(plan.primaryWorkspace.accessMode, 'read_write');
    assert.equal(plan.expiresAfterTurn, true);
  });

  it('maps a Unity project directory back to its registered workspace root', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '检查当前 Unity 项目',
      currentWorkingDirectory: 'F:\\unity\\ST4\\Game',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredProjects: [{
        id: 'st4',
        displayName: 'ST4',
        type: 'unity',
        workspaceRoot: 'F:\\unity\\ST4',
        unityProjectRoot: 'F:\\unity\\ST4\\Game',
        accessMode: 'read_write',
        enabled: true,
      }],
      deniedRoots: [],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.projectId, 'st4');
    assert.equal(plan.primaryWorkspace.path, 'F:\\unity\\ST4');
  });

  it('temporarily mounts the workspace root when an explicit path points inside a Unity project root', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '对照 C:\\unity\\ST3\\Game\\Assets\\Config.asset',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredProjects: [{
        id: 'st4', displayName: 'ST4', type: 'unity', workspaceRoot: 'F:\\unity\\ST4',
        unityProjectRoot: 'F:\\unity\\ST4\\Game', accessMode: 'read_write', enabled: true,
      }, {
        id: 'st3', displayName: 'ST3', type: 'unity', workspaceRoot: 'C:\\unity\\ST3',
        unityProjectRoot: 'C:\\unity\\ST3\\Game', accessMode: 'read_only', enabled: true,
      }],
      deniedRoots: [],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.projectId, 'st4');
    assert.deepEqual(plan.temporaryMounts.map((item: { projectId?: string; path: string; accessMode: string }) => ({
      projectId: item.projectId,
      path: item.path,
      accessMode: item.accessMode,
    })), [{ projectId: 'st3', path: 'C:\\unity\\ST3', accessMode: 'read_only' }]);
  });

  it('never matches disabled structured projects', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    const plan = module.resolveTurnWorkspacePlan({
      prompt: '读取 C:\\unity\\ST3\\Game\\Assets\\Config.asset',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredProjects: [{
        id: 'st4', displayName: 'ST4', type: 'unity', workspaceRoot: 'F:\\unity\\ST4',
        unityProjectRoot: 'F:\\unity\\ST4\\Game', accessMode: 'read_write', enabled: true,
      }, {
        id: 'st3-disabled', displayName: 'ST3 Disabled', type: 'unity', workspaceRoot: 'C:\\unity\\ST3',
        unityProjectRoot: 'C:\\unity\\ST3\\Game', accessMode: 'read_write', enabled: false,
      }],
      deniedRoots: [],
      requiresWrite: false,
    });

    assert.equal(plan.primaryWorkspace.projectId, 'st4');
    assert.deepEqual(plan.temporaryMounts, []);
  });

  it('fails closed when a write turn targets a read-only registered project', async () => {
    const module = await loadWorkspacePlanModule();
    assert.ok(module, 'workspace plan module should exist');

    assert.throws(() => module.resolveTurnWorkspacePlan({
      prompt: '修改 C:\\unity\\ST3\\Game\\Assets\\Config.asset',
      currentWorkingDirectory: 'F:\\unity\\ST4',
      defaultWorkingDirectory: 'F:\\unity\\ST4',
      registeredProjects: [{
        id: 'st4', displayName: 'ST4', type: 'unity', workspaceRoot: 'F:\\unity\\ST4',
        unityProjectRoot: 'F:\\unity\\ST4\\Game', accessMode: 'read_write', enabled: true,
      }, {
        id: 'st3', displayName: 'ST3', type: 'unity', workspaceRoot: 'C:\\unity\\ST3',
        unityProjectRoot: 'C:\\unity\\ST3\\Game', accessMode: 'read_only', enabled: true,
      }],
      deniedRoots: [],
      requiresWrite: true,
    }), /project_read_only/u);
  });
});
