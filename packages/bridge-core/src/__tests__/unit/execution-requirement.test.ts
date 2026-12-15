import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildExecutionRequirementPrompt,
  buildNoEvidenceRetryPrompt,
  classifyToolResultQuality,
  classifyExecutionRequirement,
  isExecutionEvidenceSatisfied,
  isUnsupportedPermissionClaim,
  mayReplanWithoutEvidence,
  shouldReplaceWithNoExecutionEvidenceText,
  buildNoExecutionEvidenceText,
  hasDeferredBridgeExecutionAction,
  hasAssistantExecutionClaim,
  ToolEvidenceLedger,
} from '../../lib/bridge/execution-requirement.js';

function withStrictToolRouting<T>(fn: () => T): T {
  const previous = process.env.CTI_STRICT_TOOL_ROUTING;
  process.env.CTI_STRICT_TOOL_ROUTING = 'true';
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTI_STRICT_TOOL_ROUTING;
    else process.env.CTI_STRICT_TOOL_ROUTING = previous;
  }
}

describe('execution requirement classifier', () => {
  it('treats a bare read-only excuse as unverified, never as authorization to replay an attempted action', () => {
    const requirement = classifyExecutionRequirement({ userText: '请运行 npm test' });
    for (const answer of ['当前工作区是只读模式，无法执行。', '本轮仍是只读。', '现在的沙箱为只读，不能写文件。']) {
      assert.equal(isUnsupportedPermissionClaim(answer), true, answer);
      assert.equal(shouldReplaceWithNoExecutionEvidenceText(requirement, { toolResultCount: 0, successfulToolResultCount: 0 }, answer), true);
    }
    assert.equal(isUnsupportedPermissionClaim('修复了只读模式的显示问题。'), false);
    assert.equal(mayReplanWithoutEvidence({ toolUseCount: 1, toolResultCount: 0, permissionRequestCount: 0 }), false);
    assert.equal(mayReplanWithoutEvidence({ toolUseCount: 0, toolResultCount: 0, permissionRequestCount: 0, replayBlocked: true }), false);
  });
  it('distinguishes an explanation or a plan from an independent execution instruction', () => {
    withStrictToolRouting(() => {
      for (const userText of ['教我用 PowerShell 创建文件', '请问如何在本地创建文件？', '创建文件需要什么权限？',
        '只给我一个方案：创建文件并上传到飞书', '怎么用 Unity MCP 查看当前场景？', '只解释如何查看当前目录，不要执行']) {
        assert.equal(classifyExecutionRequirement({ userText, workingDirectory: process.cwd() }).kind, 'none', userText);
      }
      assert.equal(classifyExecutionRequirement({ userText: '解释一下怎么创建文件，然后帮我创建 real.txt' }).kind, 'artifact_required');
    });
  });
  it('verifies completion statements without mistaking instructions for receipts', () => {
    for (const answer of ['可以用 New-Item 创建文件。', '第一步：创建文件，第二步：保存文件。', '如果已创建文件，可以打开它。',
      '我会创建文件，需要先确认保存位置。', '如何创建文件？下面是步骤。', '运行后会提示“已创建文件”。']) {
      assert.equal(hasAssistantExecutionClaim(answer), false, answer);
    }
    for (const answer of ['已创建文件。', '我已经帮你保存文件了。', '文件创建成功，上传失败。', '我创建了文件，但没有权限上传。', 'I have created the file.']) {
      assert.equal(hasAssistantExecutionClaim(answer), true, answer);
    }
  });
  it('does not borrow a successful read to validate an unsuccessful MCP call', () => {
    const requirement = classifyExecutionRequirement({ userText: '用 Unity MCP 查看当前场景' });
    assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 1,
      toolNames: ['Read', 'JsonTool:mcp_call'], successfulToolNames: ['Read'] }), false);
  });
  it('requires direct command evidence with default routing, but leaves tutorials alone', () => {
    const previous = process.env.CTI_STRICT_TOOL_ROUTING;
    delete process.env.CTI_STRICT_TOOL_ROUTING;
    try {
      for (const userText of ['请运行 npm test', '麻烦你执行一下 git status', '在当前目录执行命令：python check.py']) {
        const requirement = classifyExecutionRequirement({ userText });
        assert.equal(requirement.kind, 'tool_required', userText);
        assert.equal(shouldReplaceWithNoExecutionEvidenceText(requirement, { toolResultCount: 0, successfulToolResultCount: 0 }, '没有权限执行。'), true);
        assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 1, toolNames: ['Read'] }), false);
        assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 1, toolNames: ['Bash'] }), true);
      }
      for (const userText of ['怎么运行 npm test？', '运行 npm test 会怎样？', '只解释 git status，不要执行', '不要运行 npm test']) {
        assert.equal(classifyExecutionRequirement({ userText }).kind, 'none', userText);
      }
    } finally {
      if (previous === undefined) delete process.env.CTI_STRICT_TOOL_ROUTING;
      else process.env.CTI_STRICT_TOOL_ROUTING = previous;
    }
  });
  it('requires a matching successful action family for text edits and Unity calls', () => {
    const verify = (userText: string, name: string) => isExecutionEvidenceSatisfied(
      classifyExecutionRequirement({ userText, workingDirectory: 'C:\\project' }),
      { successfulToolResultCount: 1, successfulToolNames: [name] },
    );
    const edit = '请修改 README.md 的第一行';
    for (const name of ['Read', 'Bash', 'Delete', 'JsonTool:read_file', 'mcp__vendor__edit_file']) assert.equal(verify(edit, name), false, name);
    for (const name of ['Edit', 'Write', 'JsonTool:edit_file']) assert.equal(verify(edit, name), true, name);
    const unity = '请查看 Unity 当前场景的节点';
    for (const name of ['JsonTool:mcp_call', 'mcp__weather__manage_scene', 'mcp__unityCatalog__search', 'unity-helper']) assert.equal(verify(unity, name), false, name);
    for (const name of ['mcp__unityMCP__manage_scene', 'mcp__mcp-for-unity__get_editor_state', 'JsonTool:unity_mcp_execute_code']) {
      assert.equal(verify(unity, name), true, name);
    }
    const ledger = new ToolEvidenceLedger();
    for (const server of ['weather', 'unityMCP']) {
      ledger.observe(server, 'JsonTool:mcp_call', { manifestHint: 'unityMCP', tool: 'manage_scene' });
      const result = ledger.settle(server, JSON.stringify({ ok: true, tool: 'mcp_call', data: { server, tool: 'manage_scene' } }), false);
      assert.equal(verify(unity, result!.evidenceName!), server === 'unityMCP');
    }
  });
  it('separates a Unity process question from an editor action or MCP connectivity check', () => {
    for (const text of ['是不是没开unity', '是不是没打开 Unity？', 'Unity 编辑器现在开着吗？']) {
      const requirement = classifyExecutionRequirement({ userText: text });
      assert.deepEqual(requirement.requiredToolFamilies, ['shell'], text);
      assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 2, toolNames: ['Bash'] }), true);
      assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 0, toolNames: ['Bash'] }), false);
      assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 1, toolNames: ['Bash', 'Read'] }), false);
      assert.match(buildExecutionRequirementPrompt(requirement), /without a project match/u);
    }
    for (const text of ['Unity MCP 连上了吗？', '是不是没开 Unity？帮我打开', '帮我截一张 Unity Game view']) {
      assert.ok(classifyExecutionRequirement({ userText: text }).requiredToolFamilies.includes('unity-mcp'), text);
    }
  });
  it('classifies tool result quality from structured protocol fields instead of text phrases', () => {
    const protocolError = classifyToolResultQuality('plain diagnostic text', true);
    assert.equal(protocolError.ok, false);
    assert.match(protocolError.errorSummary || '', /plain diagnostic text/);

    const structuredError = classifyToolResultQuality(JSON.stringify({
      ok: false,
      message: 'backend unavailable',
    }), false);
    assert.equal(structuredError.ok, false);
    assert.equal(structuredError.errorSummary, 'backend unavailable');

    const plainText = classifyToolResultQuality('Error searching returned no usable data', false);
    assert.equal(plainText.ok, true);
  });

  it('classifies clean Chinese local read and command requests', () => {
    withStrictToolRouting(() => {
      const readRequirement = classifyExecutionRequirement({
        userText: '看一下工作目录',
        workingDirectory: 'C:\\unity\\ST3',
      });
      assert.equal(readRequirement.kind, 'local_read_required');

      const commandRequirement = classifyExecutionRequirement({
        userText: 'powershell -NoProfile -Command "Write-Output ok"',
        workingDirectory: 'C:\\unity\\ST3',
      });
      assert.equal(commandRequirement.kind, 'tool_required');
      assert.ok(commandRequirement.requiredToolFamilies.includes('shell'));
    });
  });

  it('routes named text file edits separately from advice, read-only requests and attachment delivery', () => {
    const requirement = (userText: string) => classifyExecutionRequirement({ userText, workingDirectory: 'C:\\project' });
    for (const text of ['先读取项目文件 note.txt，然后把旧值替换成新值。', '请在工作区 note.md 写入这行内容。', 'Replace the old title in README.md.']) {
      assert.equal(requirement(text).kind, 'tool_required', text);
      assert.ok(requirement(text).requiredToolFamilies.includes('text-edit'), text);
    }
    for (const text of ['请问怎么编辑 note.txt？', '请读取 note.txt，不要替换任何文字。', 'Do not edit README.md.',
      '删除 README.md', '生成一个 README.md 文件作为附件并发给我。', '用 PowerShell 修改 note.txt。']) {
      assert.equal(requirement(text).requiredToolFamilies.includes('text-edit'), false, text);
    }
  });

  it('treats terse directory questions as agent tool tasks without gating descriptive mentions', () => {
    const terseRequirement = classifyExecutionRequirement({
      userText: '工作目录',
      workingDirectory: 'F:\\unity\\ST4',
    });
    assert.equal(terseRequirement.kind, 'local_read_required');

    const explicitRequirement = classifyExecutionRequirement({
      userText: '当前工作路径是什么？',
      workingDirectory: 'F:\\unity\\ST4',
    });
    assert.equal(explicitRequirement.kind, 'local_read_required');

    for (const userText of [
      '导致构建失败，当前工作目录配置错误',
      '不要走快捷，导致 xxxx，当前工作路径 xxxx，这样的对话会被误触',
      '日志里写着当前工作路径 F:\\old，但这只是报错原文',
      '这个配置的工作目录字段怎么设计',
    ]) {
      assert.equal(classifyExecutionRequirement({
        userText,
        workingDirectory: 'F:\\unity\\ST4',
      }).kind, 'none', userText);
    }

    const initialPrompt = buildExecutionRequirementPrompt(terseRequirement);
    assert.match(initialPrompt, /routing metadata.*not.*tool evidence/i);
    assert.match(initialPrompt, /Get-Location|pwd/i);

    const retryPrompt = buildNoEvidenceRetryPrompt(terseRequirement);
    assert.match(retryPrompt, /routing metadata.*not.*tool evidence/i);
    assert.match(retryPrompt, /Get-Location|pwd/i);
  });

  it('requires tool evidence for local directory listing requests', () => {
    withStrictToolRouting(() => {
      const requirement = classifyExecutionRequirement({
        userText: '你能看一眼本地工作目录Game里都有哪些文件夹吗',
        workingDirectory: 'C:\\unity\\ST3',
      });

      assert.equal(requirement.kind, 'local_read_required');
      assert.deepEqual(requirement.requiredToolFamilies, ['shell', 'read', 'search']);
      assert.match(buildExecutionRequirementPrompt(requirement), /must call an appropriate real tool/i);
      assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 0 }), false);
      assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 1 }), true);
    });
  });

  it('requires artifact evidence for Unity screenshot tasks', () => {
    withStrictToolRouting(() => {
      const requirement = classifyExecutionRequirement({
        userText: 'unity game视角截个图',
        workingDirectory: 'C:\\unity\\ST3\\Game',
      });

      assert.equal(requirement.kind, 'artifact_required');
      assert.ok(requirement.requiredToolFamilies.includes('unity-mcp'));
      assert.ok(requirement.requiredToolFamilies.includes('artifact'));
    });
  });

  it('requires a real image artifact for an explicit Prefab thumbnail, while keeping advice and negation out of routing', () => {
    for (const userText of ['用 Unity 生成这个预制体的缩略图', '生成 Assets/Prefabs/Room.prefab 的预览图', 'Generate a PNG thumbnail for Assets/Prefabs/Room.prefab']) {
      const requirement = classifyExecutionRequirement({ userText });
      assert.equal(requirement.kind, 'artifact_required', userText);
      assert.deepEqual(requirement.requiredToolFamilies, ['unity-mcp', 'artifact'], userText);
    }
    for (const userText of ['解释怎么生成 Unity 预制体的缩略图', '不要生成 Unity 预制体的缩略图', 'Please do not generate a Prefab thumbnail']) {
      assert.equal(classifyExecutionRequirement({ userText }).kind, 'none', userText);
    }
  });

  it('requires provider-accepted input evidence for read-only image analysis', () => {
    const requirement = classifyExecutionRequirement({
      userText: '分析一下图片里的关键信息',
      workingDirectory: 'C:\\unity\\ST3',
      files: [{
        id: 'image-1',
        name: 'build-result.jpg',
        type: 'image/jpeg',
        size: 128,
        data: 'aW1hZ2U=',
      }],
    });

    assert.equal(requirement.kind, 'input_evidence_required');
    assert.deepEqual((requirement as any).requiredInputEvidenceKinds, ['image']);
    assert.deepEqual((requirement as any).requiredInputEvidenceIds, ['image-1']);
    assert.equal(
      isExecutionEvidenceSatisfied(requirement, {
        successfulToolResultCount: 0,
        acceptedInputEvidenceIds: [],
        acceptedInputEvidenceKinds: [],
      } as any),
      false,
    );
    assert.equal(
      isExecutionEvidenceSatisfied(requirement, {
        successfulToolResultCount: 0,
        acceptedInputEvidenceIds: ['image-1'],
        acceptedInputEvidenceKinds: ['image'],
      } as any),
      true,
    );

    assert.equal(
      shouldReplaceWithNoExecutionEvidenceText(
        requirement,
        {
          toolResultCount: 0,
          successfulToolResultCount: 0,
          acceptedInputEvidenceIds: [],
          acceptedInputEvidenceKinds: [],
        } as any,
        '```cti-final\n{"kind":"image","text":"图片分析完成","images":["claimed.png"],"files":[],"reply_mode":"markdown"}\n```',
      ),
      true,
      'A declared output artifact must not bypass missing provider input evidence',
    );

    assert.equal(
      shouldReplaceWithNoExecutionEvidenceText(
        requirement,
        {
          toolResultCount: 0,
          successfulToolResultCount: 0,
          acceptedInputEvidenceIds: ['image-1'],
          acceptedInputEvidenceKinds: ['image'],
        } as any,
        '图片里的构建状态是成功。',
      ),
      false,
    );

    const prompt = buildExecutionRequirementPrompt(requirement);
    assert.match(prompt, /structured input evidence/i);
    assert.doesNotMatch(prompt, /call an appropriate real tool/i);
  });

  it('checks the actual attached file without converting a read-only question into workspace tooling', () => {
    const file = { id: 'file-1', name: 'inventory.csv', type: 'text/csv', size: 5, data: 'YSxiCjE=' };
    const common = { files: [file], workingDirectory: 'C:\\project' };
    for (const userText of ['读取附件里的第一行', '这份表里一共有几条记录？']) {
      const requirement = classifyExecutionRequirement({ ...common, userText });
      assert.equal(requirement.kind, 'input_evidence_required', userText);
      assert.deepEqual(requirement.requiredInputEvidenceKinds, ['file']);
      assert.deepEqual(requirement.requiredInputEvidenceIds, [file.id]);
    }
    assert.equal(classifyExecutionRequirement({ ...common, userText: '根据附件生成并保存一份文档' }).kind, 'artifact_required');
    withStrictToolRouting(() => {
      for (const userText of ['分析附件，再读取工作目录里的配置文件', '分析这份表，然后读取 README.md']) {
        assert.equal(classifyExecutionRequirement({ ...common, userText }).kind, 'local_read_required', userText);
      }
    });
  });

  it('treats an attached screenshot noun as read-only input evidence', () => {
    const requirement = classifyExecutionRequirement({
      userText: '分析一下这张 Unity 截图里的报错',
      workingDirectory: 'C:\\unity\\ST3',
      files: [{
        id: 'screenshot-1',
        name: 'unity-error.png',
        type: 'image/png',
        size: 128,
        data: 'aW1hZ2U=',
      }],
    });

    assert.equal(requirement.kind, 'input_evidence_required');
    assert.deepEqual(requirement.requiredInputEvidenceIds, ['screenshot-1']);
    assert.deepEqual(requirement.requiredInputEvidenceKinds, ['image']);
    assert.equal(requirement.requiredToolFamilies.length, 0);
  });

  it('keeps explicit Unity or Blender follow-up actions above read-only screenshot analysis', () => {
    const cases = [
      {
        text: '先分析这张截图，再用 Unity 修复当前场景',
        family: 'unity-mcp',
      },
      {
        text: '根据这张截图检查 Unity 当前场景里的对象',
        family: 'unity-mcp',
      },
      {
        text: '根据这张截图通过 Blender 查看当前模型',
        family: 'blender',
      },
      {
        text: '先分析截图，当前场景里的对象也看一下',
        family: 'unity-mcp',
      },
      {
        text: '根据这张截图诊断 MCP 当前连接状态',
        family: 'mcp',
      },
      {
        text: '先分析截图，再查看不同 Unity 当前场景对象',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，不要改图但请用 Unity 检查当前场景',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，用 Unity 检查当前场景但不要修改图片',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图但不要修改图片而是通过 Blender 重建模型',
        family: 'blender',
      },
      {
        text: '先分析截图，不修改图片却要用 Unity 检查当前场景',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，不修改图片而要通过 Blender 重建模型',
        family: 'blender',
      },
      {
        text: '先分析截图，不处理 Blender 模型同时检查 MCP 当前连接状态',
        family: 'mcp',
      },
      {
        text: '先分析截图，不修改图片并且用 Unity 检查当前场景',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，不要修改图片然后用 Unity 检查当前场景',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，不用 Unity 改由 Blender 重建模型',
        family: 'blender',
      },
      {
        text: '先分析截图，不处理 Blender 模型接着查询 MCP 当前状态',
        family: 'mcp',
      },
      {
        text: '先分析截图，不要修改图片随后通过 Blender 重建模型',
        family: 'blender',
      },
      {
        text: '先分析截图，不得不用 Unity 检查当前场景',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，不能不用 Unity 查看当前场景',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，把不需要的 Unity 场景对象删除',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，把未使用的 Blender 模型删除',
        family: 'blender',
      },
      {
        text: '先分析截图，对不可见的 Unity 场景对象进行修改',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，把不是当前场景的 Unity 对象列出来',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，对 Unity 里未激活的场景对象进行检查',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，把没有必要保留的 Unity 场景对象删除',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，把没有必要修改的 Unity 场景对象删除',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，把不需要检查的 Unity 场景对象列出来',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，不需要修改图片而是用 Unity 检查当前场景的对象',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，不需要改图，但用 Unity 查看当前场景的对象',
        family: 'unity-mcp',
      },
      {
        text: '先分析截图，没有必要处理 Blender，同时检查 MCP 连接的状态',
        family: 'mcp',
      },
      {
        text: '分析截图后在 Blender 里修一下模型',
        family: 'blender',
      },
      {
        text: '分析截图后在 Blender 里处理一下模型',
        family: 'blender',
      },
      {
        text: '分析截图后通过 Blender 重建这个模型',
        family: 'blender',
      },
    ];

    for (const testCase of cases) {
      const requirement = classifyExecutionRequirement({
        userText: testCase.text,
        workingDirectory: 'C:\\workspace',
        files: [{
          id: 'screenshot-1',
          name: 'reference.png',
          type: 'image/png',
          size: 128,
          data: 'aW1hZ2U=',
        }],
      });

      assert.notEqual(requirement.kind, 'input_evidence_required', testCase.text);
      assert.ok(requirement.requiredToolFamilies.includes(testCase.family), testCase.text);
    }
  });

  it('keeps Unity or Blender names inside screenshot analysis as read-only input evidence', () => {
    const prompts = [
      '检查一下这张 Unity 截图里的报错',
      '查看这张 Unity 截图里的报错',
      '读取这张 Unity 截图里的文字',
      '看看这张 Blender 截图哪里错了',
      '分析这张 Scene View 截图里的构图',
      '诊断这张 Game View 截图反映的当前状态',
      '分析这张 MCP 截图里的连接错误',
      '看看这张 Unity 截图，不用 Unity，只分析截图内容',
      '只分析截图，不要修改 Unity 模型',
      '看看截图，不处理 Blender 模型',
      '不要用 Unity 查看当前场景，只分析这张截图',
      '不要再用 Unity，只分析截图',
      '别再调用 Blender，只分析截图',
      '分析这张当前场景截图里的布局',
      '看看这张场景里的对象截图哪里有问题',
      '分析这张截图里的当前场景布局',
      '不能用 Unity 查看当前场景，只分析这张截图',
      '不需要用 Unity 检查当前场景，只分析截图',
      '无法用 Blender 修改模型，只分析截图',
      '我不想用 Unity 检查当前场景，只分析截图',
      '我不打算调用 Blender 修改模型，只分析截图',
      '没有必要用 MCP 查询当前状态，只分析截图',
      '不要在 Unity 里查看当前场景，只分析这张截图',
      '我不想让 Blender 修改模型，只分析截图',
      '不需要借助 MCP 查询当前连接状态，只分析截图',
      '无法从 Unity 获取当前场景，只分析截图',
      '禁止对 Blender 模型进行修改，只分析截图',
      '无需在 Unity 当前场景中删除对象，只分析截图',
    ];

    for (const userText of prompts) {
      const requirement = classifyExecutionRequirement({
        userText,
        workingDirectory: 'C:\\workspace',
        files: [{
          id: 'screenshot-1',
          name: 'reference.png',
          type: 'image/png',
          size: 128,
          data: 'aW1hZ2U=',
        }],
      });

      assert.equal(requirement.kind, 'input_evidence_required', userText);
      assert.equal(requirement.requiredToolFamilies.length, 0, userText);
    }
  });

  it('keeps image editing and output requests behind artifact evidence', () => {
    const requirement = classifyExecutionRequirement({
      userText: '把这张图里的重点圈出来并保存成一张新图',
      files: [{
        id: 'image-1',
        name: 'source.png',
        type: 'image/png',
        size: 64,
        data: 'aW1hZ2U=',
      }],
    });

    assert.equal(requirement.kind, 'artifact_required');
    assert.ok(requirement.requiredToolFamilies.includes('artifact'));
  });

  it('requires artifact evidence for natural-language image creation with strict routing disabled', () => {
    const previous = process.env.CTI_STRICT_TOOL_ROUTING;
    process.env.CTI_STRICT_TOOL_ROUTING = 'false';
    try {
      for (const userText of [
        '帮我生成一张可爱猫咪的图片',
        '帮我画图',
        '做图，画面是一只举着牌子的小鸟',
        '请出图',
        '给我做个图',
        '画一张海边的小屋',
        '帮我绘制一幅森林插画',
        '不要发已有表情包，而是画一张新的',
      ]) {
        const requirement = classifyExecutionRequirement({ userText });
        assert.equal(requirement.kind, 'artifact_required', userText);
        assert.equal(requirement.strictToolEvidence, true, userText);
        assert.ok(requirement.requiredToolFamilies.includes('artifact'), userText);
        assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 0 }), false, userText);
        assert.equal(shouldReplaceWithNoExecutionEvidenceText(
          requirement,
          { toolResultCount: 0, successfulToolResultCount: 0 },
          '图已经做好了。',
        ), true, userText);
      }
    } finally {
      if (previous === undefined) delete process.env.CTI_STRICT_TOOL_ROUTING;
      else process.env.CTI_STRICT_TOOL_ROUTING = previous;
    }
  });

  it('does not require new image artifacts for explanations, negated creation, or existing stickers', () => {
    for (const userText of [
      '怎么画图',
      '告诉我如何生成图片',
      '解释一下生成图片的原理',
      '帮我解释一下做图的步骤',
      '不要出图',
      '不要做个图',
      '不要做一张图',
      '不需要做新头像',
      '不要出一张图',
      '不要生成图片',
      '无需制作新头像',
      '不要画一张新图，只分析文字',
      '发已有表情包',
      '不要重新生成图片，发已有表情包',
    ]) {
      assert.equal(classifyExecutionRequirement({ userText }).kind, 'none', userText);
    }

    const requirement = classifyExecutionRequirement({
      userText: '不要生成图片，用 Unity 检查当前场景',
    });
    assert.equal(requirement.kind, 'tool_required');
    assert.ok(requirement.requiredToolFamilies.includes('unity-mcp'));
  });

  it('keeps explicit file output out of text-only routing while excluding explanations and negations', () => {
    const previous = process.env.CTI_STRICT_TOOL_ROUTING;
    process.env.CTI_STRICT_TOOL_ROUTING = 'false';
    try {
      for (const userText of ['生成一个真实文本文件作为附件', '请新建 report.txt', '把结果保存为文件',
        '先生成一份文本报告，再读取刚生成的报告生成一份明细，两个真实文件都作为附件发给我。',
        '生成一份清单，作为附件发给我']) {
        const requirement = classifyExecutionRequirement({ userText });
        assert.equal(requirement.kind, 'artifact_required', userText);
        assert.ok(requirement.requiredToolFamilies.includes('artifact'), userText);
      }
      for (const userText of ['如何生成文本文件', '说明生成文件的步骤', '不要生成文本文件，只解释内容',
        '生成一份报告，直接写在聊天里，不要作为附件发给我',
        '说明如何生成一份报告，作为附件发给我',
        '不要生成一份新报告，把现有报告作为附件发给我']) {
        assert.equal(classifyExecutionRequirement({ userText }).kind, 'none', userText);
      }
    } finally {
      if (previous === undefined) delete process.env.CTI_STRICT_TOOL_ROUTING;
      else process.env.CTI_STRICT_TOOL_ROUTING = previous;
    }
  });

  it('does not treat an image noun without actual input as an artifact action', () => {
    const requirement = classifyExecutionRequirement({
      userText: '分析一下图片里的关键信息',
      workingDirectory: 'C:\\unity\\ST3',
    });

    assert.equal(requirement.kind, 'none');
  });

  it('requires Unity MCP evidence by default for concrete Unity actions', () => {
    const previous = process.env.CTI_STRICT_TOOL_ROUTING;
    delete process.env.CTI_STRICT_TOOL_ROUTING;
    try {
      const requirement = classifyExecutionRequirement({
        userText: '我还是要st4项目的，现在电脑里打开了，你检查一下mcp连接状态，能不能用，能用截一张game视角图给我',
        workingDirectory: 'C:\\unity\\ST3\\Game',
      });

      assert.equal(requirement.kind, 'artifact_required');
      assert.ok(requirement.requiredToolFamilies.includes('unity-mcp'));
      assert.equal(
        isExecutionEvidenceSatisfied(requirement, {
          successfulToolResultCount: 2,
          toolNames: ['Bash', 'Edit'],
        }),
        false,
      );
      assert.equal(
        isExecutionEvidenceSatisfied(requirement, {
          successfulToolResultCount: 1,
          toolNames: ['mcp__unityMCP__manage_camera'],
        }),
        true,
      );
    } finally {
      if (previous === undefined) delete process.env.CTI_STRICT_TOOL_ROUTING;
      else process.env.CTI_STRICT_TOOL_ROUTING = previous;
    }
  });

  it('does not auto-route time-sensitive questions into MCP tools without an explicit tool request', () => {
    const headlineRequirement = classifyExecutionRequirement({
      userText: '查一下今天的三个头条',
      workingDirectory: 'C:\\unity\\ST3',
    });
    assert.equal(headlineRequirement.kind, 'none');
    assert.equal(isExecutionEvidenceSatisfied(headlineRequirement, { successfulToolResultCount: 0 }), true);

    const vagueRequirement = classifyExecutionRequirement({
      userText: '查一下今天有什么新消息',
      workingDirectory: 'C:\\unity\\ST3',
    });
    assert.equal(vagueRequirement.kind, 'none');
  });

  it('allows low-risk local probing when the request names an available workspace object', () => {
    const workspaceRequirement = classifyExecutionRequirement({
      userText: '查一下当前工作目录里有哪些文件夹',
      workingDirectory: 'C:\\unity\\ST3',
    });
    assert.equal(workspaceRequirement.kind, 'local_read_required');
    assert.match(workspaceRequirement.reason, /low-risk/i);

    const fileRequirement = classifyExecutionRequirement({
      userText: '看一下 packages/bridge-core/package.json 里配置了什么',
      workingDirectory: 'C:\\Users\\admin\\Documents\\New project\\codex-im-suite',
    });
    assert.equal(fileRequirement.kind, 'local_read_required');

    const vagueRequirement = classifyExecutionRequirement({
      userText: '查一下今天有什么新消息',
      workingDirectory: 'C:\\unity\\ST3',
    });
    assert.equal(vagueRequirement.kind, 'none');
  });

  it('does not require tool evidence for ordinary explanations', () => {
    const requirement = classifyExecutionRequirement({
      userText: '解释一下自动切换模型来源怎么工作',
      workingDirectory: 'C:\\unity\\ST3',
    });

    assert.equal(requirement.kind, 'none');
    assert.equal(isExecutionEvidenceSatisfied(requirement, { successfulToolResultCount: 0 }), true);
  });

  it('does not require tool evidence for scene-name recall questions', () => {
    const requirement = classifyExecutionRequirement({
      userText: 'pve关卡场景叫啥',
      workingDirectory: 'C:\\unity\\ST3\\Game',
    });

    assert.equal(requirement.kind, 'none');
  });

  it('uses explicit memory recall intent instead of scene keyword tool gating', () => {
    const requirement = classifyExecutionRequirement({
      userText: '所有的常用场景名发给我',
      workingDirectory: 'C:\\unity\\ST3\\Game',
      memoryPlan: {
        intent: 'explicit_recall',
        queryText: '常用场景名',
        normalizedKey: '常用场景名',
        answerMode: 'evidence_if_confident',
        minConfidence: 0.78,
        allowHighConfidenceEvidence: true,
      },
    });

    assert.equal(requirement.kind, 'none');
  });

  it('does not turn a controlled memory write containing prefab paths into a Unity tool task', () => {
    const requirement = classifyExecutionRequirement({
      userText: '记住HSScene里面的交互物相关：__ArtData\\_Resources\\Prefab\\HospitalSimulation\\Actor\\Prop，命名格式是 H_Inter_ActualName',
      workingDirectory: 'C:\\unity\\ST3',
      memoryIntentHandled: true,
    });

    assert.equal(requirement.kind, 'none');
    assert.deepEqual(requirement.requiredToolFamilies, []);
  });

  it('does not require tool evidence for Feishu sticker semantic events', () => {
    const unknown = classifyExecutionRequirement({
      userText: [
        '用户发送了一个尚未标注语义的飞书表情包，file_key=v3_unknown。',
        '飞书事件只提供 file_key，且不支持机器人下载表情包图片；当前不能可靠识别图案、文字和意图。',
      ].join('\n'),
      messageKind: 'feishu_sticker_unknown',
      workingDirectory: 'C:\\unity\\ST3\\Game',
    });
    assert.equal(unknown.kind, 'none');

    const known = classifyExecutionRequirement({
      userText: [
        '用户发送了一个已记录语义的飞书表情包，file_key=v3_known。',
        '表情包语义：图案/名称：称赞表情；通常意图：表达称赞、认可。',
      ].join('\n'),
      messageKind: 'feishu_sticker_known',
      workingDirectory: 'C:\\unity\\ST3\\Game',
    });
    assert.equal(known.kind, 'none');

    const imageBacked = classifyExecutionRequirement({
      userText: '用户发送了一个飞书表情包，file_key=v3_image，记忆仓库中已有该表情包图片，并已作为本轮图片附件提供给模型。',
      messageKind: 'feishu_sticker_image',
      files: [{ id: 'img', name: 'sticker.png', type: 'image/png', size: 4, data: 'AAAA' }],
      workingDirectory: 'C:\\unity\\ST3\\Game',
    });
    assert.equal(imageBacked.kind, 'none');
  });

  it('requires tool evidence for current Unity scene object inspection even when asking for names', () => {
    withStrictToolRouting(() => {
      const requirement = classifyExecutionRequirement({
        userText: 'unity场景里找有相机组件的物体\n总结成节点名称发我',
        workingDirectory: 'C:\\unity\\ST3',
      });

      assert.equal(requirement.kind, 'tool_required');
      assert.ok(requirement.requiredToolFamilies.includes('unity-mcp'));
    });
  });

  it('preserves concrete failed tool output instead of replacing it with no-evidence text', () => {
    withStrictToolRouting(() => {
      const requirement = classifyExecutionRequirement({
        userText: 'powershell -ExecutionPolicy Bypass -File "C:\\unity\\ST3\\Game\\Assets\\FXTools\\Cli\\fxtools-cli.ps1" doctor',
        workingDirectory: 'C:\\unity\\ST3',
      });

      assert.equal(requirement.kind, 'tool_required');
      assert.equal(
        shouldReplaceWithNoExecutionEvidenceText(
          requirement,
          { toolResultCount: 1, successfulToolResultCount: 0 },
          '未完成：shell command exited with code 1\nstderr:\nCannot locate Unity.exe.',
        ),
        false,
      );
      assert.equal(
        shouldReplaceWithNoExecutionEvidenceText(
          requirement,
          { toolResultCount: 0, successfulToolResultCount: 0 },
          '检查好了。',
        ),
        true,
      );
    });
  });

  it('does not let cti-final bypass missing required tool evidence', () => {
    withStrictToolRouting(() => {
      const requirement = classifyExecutionRequirement({
        userText: 'powershell -NoProfile -Command "Write-Output ok"',
        workingDirectory: 'C:\\unity\\ST3',
      });

      assert.equal(
        shouldReplaceWithNoExecutionEvidenceText(
          requirement,
          { toolResultCount: 0, successfulToolResultCount: 0 },
          '```cti-final\n{"kind":"text","text":"今天三个头条是 A、B、C。","images":[],"files":[],"reply_mode":"markdown"}\n```',
        ),
        true,
      );
    });
  });

  it('defers evidence enforcement only for a valid structured artifact promotion action', () => {
    const valid = [
      '```cti-artifact-promote',
      JSON.stringify({
        artifactId: 'artifact-111111111111111111111111',
        targetProjectId: 'st3',
        targetRelativePath: 'Game/Assets/Generated/preview.png',
        expectedSha256: 'a'.repeat(64),
      }),
      '```',
    ].join('\n');
    assert.equal(hasDeferredBridgeExecutionAction(valid), true);
    assert.equal(hasDeferredBridgeExecutionAction(valid.replace('artifact-111111111111111111111111', 'fake-id')), false);
    assert.equal(hasDeferredBridgeExecutionAction('产物已经保存到项目。'), false);
  });

  it('includes failed tool reasons in no-evidence blockers', () => {
    const requirement = {
      kind: 'tool_required' as const,
      reason: 'compatibility test requirement',
      requiredToolFamilies: ['mcp'],
    };

    const text = buildNoExecutionEvidenceText(requirement, {
      toolUseCount: 1,
      toolResultCount: 1,
      successfulToolResultCount: 0,
      failedToolErrors: ['Network Error: fetch failed. Check if the configured service URL is correct.'],
      toolNames: ['JsonTool:mcp_call'],
    });

    assert.match(text, /失败原因：Network Error: fetch failed/);
    assert.match(text, /JsonTool:mcp_call/);
  });
});
