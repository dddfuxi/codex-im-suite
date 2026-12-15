import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildWorkspaceChatCatalog,
  parseWorkspaceChatCommand,
  resolveWorkspaceChatTarget,
  workspaceBindingKey,
  WorkspaceSelectionCards,
} from '../../lib/bridge/workspace-chat-policy.js';

const projects = [
  {
    id: 'st4',
    displayName: 'ST4',
    type: 'unity' as const,
    workspaceRoot: 'F:\\unity\\ST4',
    unityProjectRoot: 'F:\\unity\\ST4',
    accessMode: 'read_write' as const,
    enabled: true,
  },
  {
    id: 'st3-master',
    displayName: 'ST3_master',
    type: 'unity' as const,
    workspaceRoot: 'F:\\unity\\ST3_master',
    unityProjectRoot: 'F:\\unity\\ST3_master',
    accessMode: 'read_only' as const,
    enabled: true,
  },
  {
    id: 'disabled',
    displayName: 'Disabled',
    type: 'generic' as const,
    workspaceRoot: 'C:\\disabled',
    accessMode: 'read_write' as const,
    enabled: false,
  },
];

describe('workspace chat policy', () => {
  it('只识别明确的工作区列出和切换表达', () => {
    assert.deepEqual(parseWorkspaceChatCommand('列出当前可用工作区'), { kind: 'list' });
    assert.deepEqual(parseWorkspaceChatCommand('当前有哪些工作区？'), { kind: 'list' });
    assert.deepEqual(parseWorkspaceChatCommand('工作区'), { kind: 'list' });
    assert.deepEqual(parseWorkspaceChatCommand('我想切换工作区'), { kind: 'list' });
    assert.deepEqual(parseWorkspaceChatCommand('切换工作目录'), { kind: 'list' });
    assert.deepEqual(parseWorkspaceChatCommand('我需要选择工作路径'), { kind: 'list' });
    assert.deepEqual(parseWorkspaceChatCommand('把当前工作区切换到 ST4'), { kind: 'switch', target: 'ST4' });
    assert.deepEqual(parseWorkspaceChatCommand('切换到工作区 2'), { kind: 'switch', target: '2' });
    assert.deepEqual(parseWorkspaceChatCommand('切换工作目录到 ST4'), { kind: 'switch', target: 'ST4' });
    assert.deepEqual(parseWorkspaceChatCommand('切换工作区'), { kind: 'list' });
    assert.deepEqual(parseWorkspaceChatCommand('请帮我切换到 ST3_master 工作区。'), { kind: 'switch', target: 'ST3_master' });
    assert.deepEqual(parseWorkspaceChatCommand('我要切到“项目 B”的工作区'), { kind: 'switch', target: '项目 B' });
    assert.deepEqual(parseWorkspaceChatCommand('选择工作区：第２个'), { kind: 'switch', target: '第2个' });
    assert.deepEqual(parseWorkspaceChatCommand('切换到 F:\\unity\\ST4 工作区'), { kind: 'switch', target: 'F:\\unity\\ST4' });
    assert.equal(parseWorkspaceChatCommand('如何切换到 ST4 工作区？'), null);
    assert.equal(parseWorkspaceChatCommand('不要切换到 ST4 工作区'), null);
    assert.equal(parseWorkspaceChatCommand('切换到 ST4 工作区后检查资源'), null);
    assert.equal(parseWorkspaceChatCommand('在 ST4 项目里检查资源'), null);
    assert.equal(parseWorkspaceChatCommand('介绍一下工作区切换原理'), null);
    assert.equal(parseWorkspaceChatCommand('工作目录'), null);
    assert.equal(parseWorkspaceChatCommand('导致构建失败，当前工作路径配置错误'), null);
  });

  it('只列出启用项目并标记当前工作区', () => {
    const catalog = buildWorkspaceChatCatalog(projects, 'F:\\unity\\ST4\\');
    assert.deepEqual(catalog.map((item) => item.project.id), ['st3-master', 'st4']);
    assert.equal(catalog[0].current, false);
    assert.equal(catalog[1].current, true);
  });

  it('按编号、稳定 ID、名称和注册路径精确解析，拒绝片段和未注册目录', () => {
    const catalog = buildWorkspaceChatCatalog(projects);
    assert.equal(resolveWorkspaceChatTarget(catalog, '1').kind, 'resolved');
    assert.equal(resolveWorkspaceChatTarget(catalog, 'st3-master').kind, 'resolved');
    assert.equal(resolveWorkspaceChatTarget(catalog, 'ST4').kind, 'resolved');
    assert.equal(resolveWorkspaceChatTarget(catalog, 'master').kind, 'not_found');
    assert.equal(resolveWorkspaceChatTarget(catalog, 'F:/UNITY/st3_master/').kind, 'resolved');
    assert.equal(resolveWorkspaceChatTarget(catalog, '第 2 个').kind, 'resolved');
    assert.equal(resolveWorkspaceChatTarget(catalog, '2号').kind, 'resolved');
    assert.equal(resolveWorkspaceChatTarget(catalog, 'F:\\unity\\ST4\\Assets').kind, 'not_found');
    assert.equal(resolveWorkspaceChatTarget(catalog, 'disabled').kind, 'not_found');
    assert.equal(resolveWorkspaceChatTarget(catalog, 'unknown').kind, 'not_found');
    const duplicate = [...catalog, { ...catalog[1], project: { ...catalog[1].project, id: '1' } }];
    assert.equal(resolveWorkspaceChatTarget(duplicate, '1').kind, 'ambiguous');
    assert.equal(resolveWorkspaceChatTarget(duplicate, 'ST4').kind, 'ambiguous');
  });

  it('expires grants, rejects old receipts and consumes a valid selection only once', () => {
    let now = 100_000;
    const cards = new WorkspaceSelectionCards(() => now);
    const address = { channelType: 'feishu', chatId: 'oc_group', userId: 'ou_owner' };
    const binding = { ...address, id: 'bind', active: true, workingDirectory: 'D:\\current',
      codepilotSessionId: 'session', sdkSessionId: '', mode: 'code' as const, model: '', createdAt: '', updatedAt: '' };
    const issue = (id: string) => cards.remember(address, workspaceBindingKey(binding), id, [projects[0]]);
    issue('card-1');
    issue('card-2');
    assert.equal(cards.consume(address, binding, 'card-1', 'st4', projects[0]), false);
    assert.equal(cards.consume(address, binding, 'card-2', 'st3-master', projects[1]), false);
    assert.equal(cards.consume(address, binding, 'card-2', 'st4', projects[0]), true);
    assert.equal(cards.consume(address, binding, 'card-2', 'st4', projects[0]), false);
    issue('card-3');
    now += 16 * 60_000;
    assert.equal(cards.consume(address, binding, 'card-3', 'st4', projects[0]), false);
    issue('card-4');
    assert.equal(cards.consume(address, { ...binding, codepilotSessionId: 'other' }, 'card-4', 'st4', projects[0]), false);
    issue('card-5');
    assert.equal(cards.consume(address, binding, 'card-5', 'st4', { ...projects[0], accessMode: 'read_only' }), false);
  });
});
