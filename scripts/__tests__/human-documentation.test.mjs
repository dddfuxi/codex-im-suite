import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assessHumanDocumentationChanges, collectWorkingTreeChanges } from '../check-human-documentation.mjs';

describe('Git change collection', () => {
  it('collects staged, unstaged, deleted and Unicode paths without invoking content filters', () => {
    const files = collectWorkingTreeChanges((command, args) => {
      assert.equal(command, 'git');
      assert.ok(args.includes('--no-renames'));
      assert.ok(args.includes('-z'));
      assert.ok(!args.includes('diff'));
      return ' M docs/PROJECT-ARCHITECTURE.md\0M  docs/DEVELOPMENT-LOG.md\0 D packages/example/src/old.ts\0?? packages/example/src/中文 file.ts\0';
    });
    assert.deepEqual(files, ['docs/PROJECT-ARCHITECTURE.md', 'docs/DEVELOPMENT-LOG.md', 'packages/example/src/old.ts', 'packages/example/src/中文 file.ts']);
    assert.equal(assessHumanDocumentationChanges(files).ok, true);
  });

  it('reports inspection failure instead of inventing missing documents or a clean tree', () => {
    assert.throws(() => collectWorkingTreeChanges(() => { throw new Error('Git unavailable'); }), /coverage was not assessed/u);
  });
});

describe('人类文档漂移门禁', () => {
  it('运行时代码变化要求同步开发日志和架构文档', () => {
    const result = assessHumanDocumentationChanges([
      'packages/bridge-runtime/src/human-document-governance.ts',
    ]);

    assert.equal(result.relevantChange, true);
    assert.equal(result.architectureChange, true);
    assert.deepEqual(result.missing, [
      'docs/DEVELOPMENT-LOG.md',
      'docs/PROJECT-ARCHITECTURE.md',
    ]);
  });

  it('对应人类入口随同修改后通过门禁', () => {
    const result = assessHumanDocumentationChanges([
      'packages/bridge-runtime/src/human-document-governance.ts',
      'docs/DEVELOPMENT-LOG.md',
      'docs/PROJECT-ARCHITECTURE.md',
    ]);

    assert.equal(result.ok, true);
    assert.deepEqual(result.missing, []);
  });

  it('原生 Runtime 实现和项目入口不能绕过架构文档门禁', () => {
    for (const file of [
      'packages/bridge-runtime/native/WindowsIsolation/AppContainerProcess.cs',
      'packages/bridge-runtime/native/WindowsIsolation/CodexImSuite.WindowsIsolation.csproj',
    ]) {
      const result = assessHumanDocumentationChanges([file]);
      assert.equal(result.relevantChange, true, file);
      assert.equal(result.architectureChange, true, file);
      assert.deepEqual(result.missing, ['docs/DEVELOPMENT-LOG.md', 'docs/PROJECT-ARCHITECTURE.md']);
    }
  });

  it('原生构建产物和独立测试夹具不冒充运行时架构变化', () => {
    const result = assessHumanDocumentationChanges([
      'packages/bridge-runtime/native/WindowsIsolation/bin/Release/WindowsIsolation.dll',
      'packages/bridge-runtime/native/WindowsIsolation/obj/project.assets.json',
      'scripts/__tests__/fixtures/windows-appcontainer/ManagedRunnerProof.cs',
    ]);
    assert.equal(result.relevantChange, false);
    assert.equal(result.architectureChange, false);
    assert.equal(result.ok, true);
  });

  it('纯测试和实施计划变化不伪造架构影响', () => {
    const result = assessHumanDocumentationChanges([
      'packages/bridge-runtime/src/__tests__/human-document-governance.test.ts',
      'docs/superpowers/plans/2026-07-18-多Agent协作与工作区治理总路线图.md',
    ]);

    assert.equal(result.relevantChange, false);
    assert.equal(result.ok, true);
  });

  it('Manifest 或用户入口脚本变化至少要求开发日志', () => {
    const result = assessHumanDocumentationChanges([
      'config/skills.d/example.json',
    ]);

    assert.equal(result.relevantChange, true);
    assert.equal(result.architectureChange, false);
    assert.deepEqual(result.missing, ['docs/DEVELOPMENT-LOG.md']);
  });
});
