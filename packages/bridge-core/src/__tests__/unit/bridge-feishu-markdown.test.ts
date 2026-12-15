import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildCardContent,
  buildToolProgressMarkdown,
  buildFinalCardJson,
  buildPostContent,
  buildStreamingContent,
  extractStreamingFinalResponse,
  formatCompactFeishuAnswer,
  isCompactFeishuQuestion,
  escapeFeishuPlainText,
  preprocessFeishuMarkdown,
} from '../../lib/bridge/markdown/feishu.js';
import { buildFeishuCapabilityReport } from '../../lib/bridge/feishu-capabilities.js';

describe('Feishu streaming card markdown', () => {
  it('uses the final card layout for ordinary replies without inventing execution details', () => {
    const text = '**连接详情**\n连接已恢复。\n\n<u>配置已生效</u>';
    const mentions = [{ userId: 'ou_target', name: '张三' }];
    const card = JSON.parse(buildCardContent(text, mentions));

    assert.deepEqual(card, JSON.parse(buildFinalCardJson(text, [], null, undefined, mentions, { preserveMessageContent: true })));
    assert.equal(card.header.title.content, '连接详情');
    assert.equal(card.header.template, 'purple');
    assert.match(card.body.elements[0].content, /\*\*连接详情\*\*/u);
    assert.match(card.body.elements[0].content, /<font color='blue'>\*\*配置已生效\*\*<\/font>/u);
    assert.equal(card.body.elements.some((element: { tag: string }) => element.tag === 'hr'), false);
    assert.doesNotMatch(JSON.stringify(card), /耗时|Token|Cache|工具轨迹|执行过程|结果已生成|仅文本回复/u);
  });

  it('keeps protocol-shaped code examples as ordinary Markdown content', () => {
    const inputs = [
      '```cti-final\n{"kind":"text","text":"原样转发"}\n```',
      '```json\n{"kind":"text","text":"原样转发"}\n```',
      '```text\n执行结果\n这是代码中的示例\n```',
    ];

    for (const text of inputs) {
      const card = JSON.parse(buildCardContent(text));
      assert.equal(card.body.elements[0].content, text);
      assert.equal(card.header.title.content, '消息');
      assert.equal(card.body.elements.length, 1);
    }
  });

  it('preserves ordinary Markdown headings and completion marks without result extraction', () => {
    const text = [
      '**连接详情**',
      '✅',
      '处理思路',
      '原样保留这段文字',
      '',
      '执行结果',
      '- **状态：**已连接',
    ].join('\n');
    const card = JSON.parse(buildCardContent(text));

    assert.equal(card.body.elements[0].content, preprocessFeishuMarkdown(text));
    assert.equal(card.body.elements.length, 1);
    const finalCard = JSON.parse(buildFinalCardJson(text, [], null));
    assert.notEqual(finalCard.body.elements[0].content, card.body.elements[0].content);
    assert.equal(finalCard.body.elements.some((element: { tag: string }) => element.tag === 'collapsible_panel'), true);
  });

  it('escapes plain message Markdown and HTML syntax while leaving the words intact', () => {
    const escaped = escapeFeishuPlainText('*原文* _key_ [标签](地址) `命令`\n# 标题\n- 项目\n1. 步骤\n<at id="ou_untrusted"></at> & 内容');

    assert.equal(escaped, '\\*原文\\* \\_key\\_ \\[标签\\](地址) \\`命令\\`\n\\# 标题\n\\- 项目\n1\\. 步骤\n&lt;at id="ou\\_untrusted"&gt;&lt;/at&gt; &amp; 内容');
  });

  it('normalizes unsupported underline tags without touching fenced code', () => {
    const markdown = preprocessFeishuMarkdown([
      '<u>关键结论</u>，<ins>必须处理</ins>。',
      '',
      '```html',
      '<u>代码示例保持原样</u>',
      '```',
    ].join('\n'));

    assert.match(markdown, /<font color='blue'>\*\*关键结论\*\*<\/font>/u);
    assert.match(markdown, /<font color='blue'>\*\*必须处理\*\*<\/font>/u);
    assert.match(markdown, /```html\n<u>代码示例保持原样<\/u>\n```/u);
  });

  it('keeps Feishu section, quote, emphasis, and list syntax intact', () => {
    const markdown = preprocessFeishuMarkdown([
      '**结论**',
      '> 原文依据',
      '',
      '- **重点**：已经完成',
      '- *补充*：等待验收',
    ].join('\n'));

    assert.match(markdown, /^\*\*结论\*\*/u);
    assert.match(markdown, /^> 原文依据$/mu);
    assert.match(markdown, /- \*\*重点\*\*：已经完成/u);
    assert.match(markdown, /- \*补充\*：等待验收/u);
  });

  it('separates a bold label from adjacent body text for Card Markdown', () => {
    const markdown = preprocessFeishuMarkdown('**状态：**已完成\n\n```md\n**状态：**已完成\n```');

    assert.match(markdown, /^\*\*状态：\*\* 已完成/u);
    assert.match(markdown, /```md\n\*\*状态：\*\*已完成\n```/u);

    const card = JSON.parse(buildFinalCardJson('**结论：**可以发布', [], null)) as {
      body?: { elements?: Array<{ content?: string }> };
    };
    const content = (card.body?.elements || []).map((element) => element.content || '').join('\n');
    assert.match(content, /\*\*结论：\*\* 可以发布/u);
  });

  it('renders Bash tool traces as safe user-visible action summaries', () => {
    const markdown = buildToolProgressMarkdown([
      {
        id: 'read-status',
        name: 'Bash',
        status: 'complete',
        input: {
          command: "Get-Content -LiteralPath 'C:\\Users\\admin\\.claude-to-im\\runtime\\status.json' -Encoding UTF8",
        },
      },
      {
        id: 'test-core',
        name: 'Bash',
        status: 'complete',
        input: { command: 'npm run test:core' },
      },
      {
        id: 'sync-live',
        name: 'Bash',
        status: 'complete',
        input: { command: 'powershell -ExecutionPolicy Bypass -File .\\scripts\\sync-live-skill.ps1' },
      },
    ]);

    assert.match(markdown, /读取状态文件/);
    assert.match(markdown, /运行测试/);
    assert.match(markdown, /同步 live skill/);
    assert.doesNotMatch(markdown, /Bash/);
    assert.doesNotMatch(markdown, /Get-Content|npm run|powershell/i);
    assert.doesNotMatch(markdown, /C:\\Users\\admin/);
  });

  it('moves user-visible rationale into a collapsed execution detail panel when finalizing a progress card', () => {
    const text = [
      '# 处理思路',
      '先确认 MCP 服务，再读取可用工具。',
      '',
      '# 执行结果',
      '- 可用工具 12 个。',
    ].join('\n');

    const finalText = extractStreamingFinalResponse(text);
    assert.notEqual(finalText, '- 可用工具 12 个。');
    assert.match(finalText, /^# .+/m);
    assert.match(finalText, /\n\n# .+\n- /);

    const card = JSON.parse(buildFinalCardJson(text, [], null)) as {
      body?: {
        elements?: Array<{
          tag?: string;
          content?: string;
          expanded?: boolean;
          header?: { title?: { content?: string } };
          elements?: Array<{ content?: string }>;
        }>;
      };
    };
    const elements = card.body?.elements || [];
    const main = String(elements[0]?.content || '');
    const detailPanel = elements.find((element) => element.tag === 'collapsible_panel');
    const detail = (detailPanel?.elements || []).map((element) => element.content || '').join('\n');

    assert.match(main, /- .*12/);
    assert.doesNotMatch(main, /处理思路/);
    assert.doesNotMatch(main, /先确认 MCP/);
    assert.equal(detailPanel?.expanded, false);
    assert.equal(detailPanel?.header?.title?.content, '执行过程');
    assert.match(detail, /处理思路/);
    assert.match(detail, /先确认 MCP/);
  });

  it('preserves rationale headings inside the collapsed execution detail panel', () => {
    const text = [
      '**处理思路**',
      '- 先确认 MCP 服务，再读取可用工具。',
      '',
      '**执行结果**',
      '- 可用工具 12 个。',
    ].join('\n');

    const finalText = extractStreamingFinalResponse(text);
    assert.notEqual(finalText, '- 可用工具 12 个。');
    assert.match(finalText, /^\*\*.+\*\*/m);

    const card = JSON.parse(buildFinalCardJson(text, [], null)) as {
      body?: {
        elements?: Array<{
          tag?: string;
          content?: string;
          expanded?: boolean;
          elements?: Array<{ content?: string }>;
        }>;
      };
    };
    const elements = card.body?.elements || [];
    const main = String(elements[0]?.content || '');
    const detailPanel = elements.find((element) => element.tag === 'collapsible_panel');
    const detail = (detailPanel?.elements || []).map((element) => element.content || '').join('\n');

    assert.match(main, /可用工具 12 个/);
    assert.doesNotMatch(main, /处理思路/);
    assert.equal(detailPanel?.expanded, false);
    assert.match(detail, /^\*\*.+\*\*/m);
    assert.doesNotMatch(detail, /执行结果/);
  });

  it('renders structured mentions in finalized card markdown', () => {
    const card = JSON.parse(buildFinalCardJson('@张三 哈喽呀', [], null, undefined, [
      { userId: 'ou_target', name: '张三' },
    ])) as {
      body?: { elements?: Array<{ content?: string }> };
    };
    const content = (card.body?.elements || []).map((element) => element.content || '').join('\n');

    assert.match(content, /<at id="ou_target"><\/at>/);
    assert.doesNotMatch(content, /@张三/);
  });

  it('does not leak native at tags into the finalized card title', () => {
    const card = JSON.parse(buildFinalCardJson([
      '<at userid="all">所有人</at> <at userid="ou_bot">机器人</at>',
      '@所有人 @机器人 都通知到了。',
    ].join('\n'), [], null)) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string }> };
    };

    const title = String(card.header?.title?.content || '');
    const content = (card.body?.elements || []).map((element) => element.content || '').join('\n');
    assert.doesNotMatch(title, /<\/?at\b|userid=/iu);
    assert.match(title, /所有人|机器人/u);
    assert.match(content, /都通知到了/u);
  });

  it('renders post mentions in text order even when mention metadata order differs', () => {
    const post = JSON.parse(buildPostContent('@Bob and @Alice', [
      { userId: 'ou_alice', name: 'Alice' },
      { userId: 'ou_bob', name: 'Bob' },
    ]));
    const row = post.zh_cn.content[0];

    assert.deepEqual(row[0], { tag: 'at', user_id: 'ou_bob', user_name: 'Bob' });
    assert.deepEqual(row[1], { tag: 'text', text: ' and ' });
    assert.deepEqual(row[2], { tag: 'at', user_id: 'ou_alice', user_name: 'Alice' });
  });

  it('reports streaming cards as enabled by default', () => {
    const report = buildFeishuCapabilityReport({
      getSetting: () => '',
    });
    assert.match(report, /Streaming card enabled: yes/);
  });

  it('reports Feishu CLI as disabled by default and keeps cloud history on the adapter path', () => {
    const report = buildFeishuCapabilityReport({
      getSetting: () => '',
    }, {
      feishuCliProbe: () => {
        throw new Error('CLI probe should not run while disabled');
      },
    });

    assert.match(report, /Feishu CLI diagnostics/);
    assert.match(report, /CLI enabled: no/);
    assert.match(report, /Cloud chat history path: Feishu OpenAPI adapter/);
    assert.match(report, /CLI is diagnostic only/);
  });

  it('reports Feishu CLI version and resolved path when diagnostics are enabled', () => {
    let probedPath = '';
    const report = buildFeishuCapabilityReport({
      getSetting: (key) => ({
        bridge_feishu_cli_enabled: 'true',
        bridge_feishu_cli_path: 'C:\\Tools\\lark-cli.ps1',
      } as Record<string, string>)[key] || '',
    }, {
      feishuCliProbe: (cliPath) => {
        probedPath = cliPath;
        return {
          ok: true,
          version: 'lark-cli version 1.0.1',
          resolvedPath: 'C:\\Tools\\lark-cli.ps1',
        };
      },
    });

    assert.equal(probedPath, 'C:\\Tools\\lark-cli.ps1');
    assert.match(report, /CLI enabled: yes/);
    assert.match(report, /CLI path: C:\\Tools\\lark-cli\.ps1/);
    assert.match(report, /CLI probe: ready/);
    assert.match(report, /CLI version: lark-cli version 1\.0\.1/);
  });

  it('reports Feishu CLI blockers without claiming it is connected', () => {
    const report = buildFeishuCapabilityReport({
      getSetting: (key) => ({
        bridge_feishu_cli_enabled: '1',
        bridge_feishu_cli_path: 'missing-lark-cli',
      } as Record<string, string>)[key] || '',
    }, {
      feishuCliProbe: () => ({
        ok: false,
        error: 'command not found',
      }),
    });

    assert.match(report, /CLI enabled: yes/);
    assert.match(report, /CLI probe: blocked/);
    assert.match(report, /CLI blocker: command not found/);
    assert.doesNotMatch(report, /CLI probe: ready/);
  });

  it('renders a single polished thinking step with stage accents and a muted body', () => {
    const content = buildStreamingContent('### 处理思路\n正在理解问题。\n正在确认需要截图证据。', [
      { id: 'tool-1', name: 'JsonTool:shell_artifact', status: 'complete' },
      { id: 'tool-2', name: 'JsonTool:mcp_call', status: 'running' },
    ]);

    assert.match(content, /<font color="purple">\*\*确认证据\*\*<\/font>/);
    assert.match(content, /<font color="grey">正在确认需要截图证据。<\/font>/);
    assert.match(content, /依据确认/);
    assert.match(content, /工具调用/);
    assert.doesNotMatch(content, /工具完成|已完成/);
    assert.match(content, /结果生成/);
    assert.match(content, /正在确认需要截图证据/);
    assert.doesNotMatch(content, /正在理解问题/);
    assert.doesNotMatch(content, /桌面截图/);
    assert.doesNotMatch(content, /MCP 工具执行/);
    assert.doesNotMatch(content, /思考路径/);
    assert.doesNotMatch(content, /处理进度/);
    assert.doesNotMatch(content, /已收到请求/);
    assert.doesNotMatch(content, /会话、权限/);
    assert.doesNotMatch(content, /正在选择执行器/);
    assert.doesNotMatch(content, /JsonTool/);
    assert.doesNotMatch(content, /shell_artifact/);
  });

  it('renders final cards with an answer-derived header and compact completion mark', () => {
    const card = JSON.parse(buildFinalCardJson('自我介绍\n这个我处理好了。', [
      { id: 'tool-1', name: 'JsonTool:shell_artifact', status: 'complete' },
    ], { status: '已完成', elapsed: '1.2s' })) as {
      header?: { title?: { content?: string }; template?: string };
      body?: { elements?: Array<{ tag?: string; content?: string; text_size?: string; elements?: Array<{ content?: string }> }> };
    };
    const elements = card.body?.elements || [];
    const content = elements.map((element) => element.content || '').join('\n');
    const footer = elements.find((element) => String(element.content || '').includes('耗时'));

    assert.equal(card.header?.title?.content, '自我介绍');
    assert.equal(card.header?.template, 'purple');
    assert.match(content, /这个我处理好了/);
    assert.doesNotMatch(content, /最终结果/);
    assert.doesNotMatch(content, /处理完成/);
    assert.doesNotMatch(content, /状态：已完成[\s\S]*这个我处理好了/);
    const detailPanel = elements.find((element) => element.tag === 'collapsible_panel') as
      | { elements?: Array<{ content?: string }> }
      | undefined;
    const detail = (detailPanel?.elements || []).map((element) => element.content || '').join('\n');

    assert.match(detail, /工具轨迹/);
    assert.match(detail, /桌面截图/);
    assert.match(detail, /<font color="green">已完成<\/font>/);
    assert.match(content, /✅/);
    assert.match(content, /耗时：1\.2s/);
    assert.equal(footer?.text_size, 'notation');
    assert.doesNotMatch(detail, /JsonTool|shell_artifact/);
  });

  it('does not mark successful summaries as incomplete when the body quotes errors', () => {
    const card = JSON.parse(buildFinalCardJson([
      '群里刚才主要在调侃群聊就报错这件事。',
      '后面几个人在说学习一下这个做事方法。',
    ].join('\n'), [], { status: '已完成', elapsed: '23.2s' })) as {
      header?: { title?: { content?: string }; template?: string };
      body?: { elements?: Array<{ content?: string }> };
    };
    const content = (card.body?.elements || []).map((element) => element.content || '').join('\n');

    assert.notEqual(card.header?.title?.content, '未完成');
    assert.equal(card.header?.template, 'purple');
    assert.match(content, /群聊就报错/);
  });

  it('keeps usage folded, shows all counters and does not count cache twice', () => {
    const card = JSON.parse(buildFinalCardJson('处理结果\n已完成。', [], { status: '已完成', elapsed: '1.2s' }, {
      executorId: 'codex',
      executorName: 'Codex CLI / SDK',
      provider: 'codex',
      modelSource: 'official',
      model: 'gpt-5',
      tokenUsage: {
        input_tokens: 12345,
        output_tokens: 678,
        cache_read_input_tokens: 2048,
        cache_creation_input_tokens: 128,
      },
    }));
    const panel = card.body.elements.find((element: { tag: string }) => element.tag === 'collapsible_panel');
    const footer = panel.elements[0];
    assert.equal(panel.expanded, false);
    assert.equal(panel.header.title.content, '模型与用量');

    assert.equal(footer?.text_size, 'notation');
    assert.match(String(footer?.content || ''), /来源：Codex CLI \/ SDK \(codex\)/);
    assert.match(String(footer?.content || ''), /模型：gpt-5 \(official\)/);
    assert.match(String(footer?.content || ''), /Token：输入 12,345 \/ 输出 678/);
    assert.match(String(footer?.content || ''), /缓存读 2,048 \/ 写 128/);
    assert.match(String(footer?.content || ''), /总计 13,023/);
  });

  it('keeps an unreported cache counter distinct from a reported zero', () => {
    const footer = (read?: number, write?: number) => JSON.parse(buildFinalCardJson(
      '正文', [], { status: '已完成', elapsed: '1s' },
      { tokenUsage: { input_tokens: 15798, cache_read_input_tokens: read, cache_creation_input_tokens: write } },
    )).body.elements[1].elements[0].content;
    assert.match(footer(0), /Token：输入 15,798 \/ 输出 未知\n缓存读 0 \/ 写 未知\n总计 未知/u);
    assert.match(footer(undefined, 128), /缓存读 未知 \/ 写 128/u);
    assert.match(footer(0, 0), /缓存读 0 \/ 写 0/u);
    assert.match(footer(), /缓存读 未知 \/ 写 未知/u);
  });

  it('renders external executor source with an explicit unknown model', () => {
    const card = JSON.parse(buildFinalCardJson('处理结果\n已交给外部执行器。', [], { status: '已完成', elapsed: '2.4s' }, {
      executorId: 'mavis-agent',
      executorName: 'Mavis Agent (mavis)',
      executorKind: 'agent',
      provider: 'mavis-agent',
    })) as {
      body?: { elements?: Array<{ tag?: string; content?: string; text_size?: string; elements?: Array<{ content?: string }> }> };
    };
    const footer = (card.body?.elements || []).find((element) => element.tag === 'collapsible_panel')?.elements?.[0];

    assert.match(String(footer?.content || ''), /来源：Mavis Agent \(mavis\) \(mavis-agent\)/);
    assert.match(String(footer?.content || ''), /模型：未知/);
  });

  it('sends simple answer text without an inferred heading and rejects rich or sensitive metadata', () => {
    assert.equal(isCompactFeishuQuestion('只讲怎么创建一个文本文件，不要实际创建。'), true);
    assert.equal(isCompactFeishuQuestion('如何安装？然后帮我执行。'), false);
    const summary = {
      model: 'gpt-5', executorName: 'https://secret.invalid', selectedSource: 'C:\\private\\model',
      tokenUsage: { input_tokens: 820, output_tokens: 82, cache_read_input_tokens: 320, total_tokens: 950 },
    };
    assert.equal(formatCompactFeishuAnswer('右键选择**新建**。\n✅', 4200, summary),
      '右键选择新建。\n\n4.2s · gpt-5 · 输入 820 / 输出 82 · 缓存读 320 / 写 未知 · 总计 950');
    assert.equal(formatCompactFeishuAnswer('```ts\nconst x = 0;\n```', 10, summary), null);
    assert.equal(formatCompactFeishuAnswer('[表情包:开心] 正文', 10, summary), null);
    assert.doesNotMatch(buildFinalCardJson('正文', [], { status: '已完成', elapsed: '1s' }, summary), /secret|private/u);
    const fallback = JSON.parse(buildCardContent('1. 打开文件夹\n2. 右键新建', [], { run: {
      elapsedMs: 4210, summary, failed: false, sourceText: '如何创建文本文件？',
    } }));
    assert.equal(fallback.header.title.content, '如何创建文本文件');
    assert.match(fallback.body.elements[0].content, /^1\. 打开文件夹/u);
    assert.match(JSON.stringify(fallback), /总计 950/u);
  });

  it('keeps generated final card titles complete instead of clipping to a short prefix', () => {
    const card = JSON.parse(buildFinalCardJson([
      '今天（2026-06-06）的金融新闻',
      '',
      '1. 美股大跌，科技股领跌。',
      '2. 黄金回落，美元指数波动。',
    ].join('\n'), [], { status: '已完成', elapsed: '48.7s' })) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string }> };
    };

    assert.equal(card.header?.title?.content, '今天（2026-06-06）的金融新闻');
    assert.match(String(card.body?.elements?.[0]?.content || ''), /美股大跌/);
  });

  it('removes model completion marks from the final body while keeping footer status', () => {
    const card = JSON.parse(buildFinalCardJson([
      '我是小虾米呀，在这个飞书聊天里主要帮你处理 Unity、文件、脚本、本地工具和一些自动化任务。',
      '你直接说要查什么、改什么或生成什么，我会尽量直接动手做完再回你结果。',
      '',
      '✅',
    ].join('\n'), [], { status: '已完成', elapsed: '48.4s' })) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string; text_size?: string }> };
    };
    const elements = card.body?.elements || [];
    const main = String(elements[0]?.content || '');
    const content = elements.map((element) => element.content || '').join('\n');
    const footer = elements.find((element) => String(element.content || '').includes('耗时'));

    assert.equal(card.header?.title?.content, '自我介绍');
    assert.match(main, /我是小虾米呀/);
    assert.doesNotMatch(main, /✅\s*$/);
    assert.match(String(footer?.content || ''), /✅/);
    assert.match(content, /耗时：48\.4s/);
  });

  it('keeps lightweight reply text in the final body when only a status mark follows', () => {
    const card = JSON.parse(buildFinalCardJson([
      '收到满月脸啦，小虾米在这儿呢~',
      '',
      '✅',
    ].join('\n'), [], { status: '已完成', elapsed: '35.5s' })) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string; text_size?: string }> };
    };
    const elements = card.body?.elements || [];
    const main = String(elements[0]?.content || '');
    const footer = elements.find((element) => String(element.content || '').includes('耗时'));

    assert.equal(card.header?.title?.content, '表情回复');
    assert.match(main, /收到满月脸啦，小虾米在这儿呢~/);
    assert.doesNotMatch(main, /^\s*✅\s*$/);
    assert.doesNotMatch(main, /✅/);
    assert.match(String(footer?.content || ''), /✅/);
  });

  it('labels incomplete SDK replies by outcome even when the diagnostic contains 收到', () => {
    const screenshot = '未完成：Codex SDK 未收到回合完成事件，最终回复未确认。已执行的步骤不会自动重跑。请先核对已有结果。';
    for (const [text, status] of [
      [screenshot, '未完成'],
      [screenshot, '已完成'],
      ['未完成：没有收到完整回复，请重试。', '执行失败'],
      ['没有收到完整回复，请重试。', 'error'],
      ['已收到表情包，但回复未送达。', '未完成'],
      ['创建文件教程\n没有收到完整回复，请重试。', '未完成'],
    ]) {
      const card = JSON.parse(buildFinalCardJson(text, [], { status, elapsed: '1.1s' }));
      assert.equal(card.header.title.content, '未完成');
      assert.equal(card.header.template, 'red');
      assert.equal(card.body.elements[0].content, text);
      assert.match(card.body.elements.at(-1).content, /×/u);
    }
    const fallback = JSON.parse(buildCardContent(screenshot));
    assert.equal(fallback.header.title.content, '未完成');
    assert.equal(fallback.body.elements[0].content, screenshot);
    assert.equal(fallback.body.elements.length, 1);
  });

  it('keeps tutorial titles and never treats acknowledgments, wording about stickers or tone particles as reactions', () => {
    for (const [text, expected] of [
      ['创建文本文件的步骤\n1. 打开记事本。\n2. 输入内容并保存。', '创建文本文件的步骤'],
      ['如何发送表情包\n选择输入框旁的表情按钮。', '如何发送表情包'],
      ['打开记事本呀，按 Ctrl+S 保存就好啦。', '打开记事本呀'],
      ['收到通知后，点击链接就能查看啦。', '收到通知后'],
      ['表情包的用法是点击右侧加号。', '表情包的用法是点击右侧加号'],
      ['收到表情包后，按住它就能添加到收藏。', '收到表情包后'],
      ['没有收到文件时，请先确认是否上传成功，再检查共享范围。接下来可以按下列步骤检查发送状态和附件记录。', '没有收到文件时'],
    ]) {
      for (const serialized of [buildFinalCardJson(text, [], { status: '已完成', elapsed: '1.0s' }), buildCardContent(text)]) {
        const card = JSON.parse(serialized);
        assert.equal(card.header.title.content, expected);
        assert.equal(card.header.template, 'purple');
        assert.ok(card.body.elements[0].content.includes(text.split('\n').at(-1)));
      }
    }
    const interrupted = JSON.parse(buildFinalCardJson('收到满月脸啦。', [], { status: '已中断', elapsed: '2s' }));
    assert.equal(interrupted.header.title.content, '已中断');
    assert.equal(interrupted.header.template, 'orange');
    assert.equal(interrupted.body.elements[0].content, '收到满月脸啦。');
  });

  it('uses the instruction rather than a location or list marker for the title and keeps every step', () => {
    for (const [text, expected] of [
      ['Windows 上，在桌面或文件夹的空白处右键，选「新建 → 文本文档」，输入文件名后按回车就好。双击打开就能写，写完按 Ctrl+S 保存。', '新建文本文档'],
      ['在手机里，点开右上角，选择「添加 → 联系人」。', '添加联系人'],
      ['macOS 下，打开终端，然后输入命令。', '打开终端'],
      ['在设置中，\n1. 点击左侧菜单\n2. 选择需要的选项', '操作步骤'],
      ['1. 打开设置\n2. 选择账号', '操作步骤'],
      ['1. 美股小幅上涨\n2. 金价回落', '回复'],
      ['在这一页上，暂时没有更多信息。', '回复'],
    ]) {
      for (const serialized of [buildFinalCardJson(text, [], { status: '已完成', elapsed: '1s' }), buildCardContent(text)]) {
        const card = JSON.parse(serialized);
        assert.equal(card.header.title.content, expected);
        assert.equal(card.body.elements[0].content, text);
      }
    }
    const titled = JSON.parse(buildFinalCardJson('## 备份方法\n在电脑上，选择「导出 → 数据」。', [], null));
    assert.equal(titled.header.title.content, '备份方法');
    assert.equal(titled.body.elements[0].content, '在电脑上，选择「导出 → 数据」。');
    const progress = JSON.parse(buildFinalCardJson('处理中：\n正在等候确认。', [], null));
    assert.equal(progress.header.title.content, '处理中');
    assert.equal(progress.body.elements[0].content, '正在等候确认。');
  });

  it('derives safe tutorial topics without promoting the first instruction or overriding an explicit heading or outcome', () => {
    const cardFor = (sourceText: string, text: string, status = '已完成') => JSON.parse(buildFinalCardJson(
      text, [], { status, elapsed: '1s' }, undefined, [], { sourceText },
    ));
    for (const [question, answer, title] of [
      ['请问如何新建一个文件夹？', '1. 打开目录\n2. 选择新建文件夹', '如何新建文件夹'],
      ['教我怎样导出一份表格。', '打开文件菜单\n选择导出。', '如何导出表格'],
      ['只说怎么添加一个联系人，不用实际操作。', '在手机上，点击右上角的加号。', '如何添加联系人'],
    ]) {
      const card = cardFor(question, answer);
      assert.equal(card.header.title.content, title);
      assert.equal(card.body.elements[0].content, answer);
    }
    const source = '怎么创建一个文本文件？';
    const titled = cardFor(source, '## 通过记事本新建文件\n先打开记事本。');
    assert.equal(titled.header.title.content, '通过记事本新建文件');
    assert.equal(titled.body.elements[0].content, '先打开记事本。');
    for (const [status, text, title] of [
      ['未完成', '暂时无法回答。', '未完成'],
      ['已中断', '请稍后再试。', '已中断'],
      ['已完成', '未完成：没有足够信息。', '未完成'],
    ]) {
      const card = cardFor(source, text, status);
      assert.equal(card.header.title.content, title);
      assert.equal(card.body.elements[0].content, text);
    }
    for (const sourceText of [
      '怎么创建一个小王的薪资文件？', '如何打开 C:\\private\\notes.txt？',
      '怎么创建一个文件，令牌是 fake-secret？', '怎么添加<at id="ou_private">张三</at>？',
      '怎么创建一个文件，接着上传到群里？', '帮我创建一个文件。',
    ]) {
      const card = cardFor(sourceText, '1. 打开设置\n2. 选择对应选项');
      assert.equal(card.header.title.content, '操作步骤');
      assert.doesNotMatch(JSON.stringify(card), /薪资|private|fake-secret|张三|群里/u);
    }
  });

  it('retains the reaction title for an explicit sticker acknowledgment or a pictographic reply', () => {
    for (const text of ['收到你发来的表情包啦！', '🤝', '👋🏽']) {
      const card = JSON.parse(buildFinalCardJson(text, [], { status: '已完成', elapsed: '1s' }));
      assert.equal(card.header.title.content, '表情回复');
      assert.equal(card.body.elements[0].content, text);
    }
  });

  it('ignores reaction hints when summarizing final card titles', () => {
    const card = JSON.parse(buildFinalCardJson([
      '[表情] 收到满月脸啦，小虾米在这儿呢~',
      '',
      '✅',
    ].join('\n'), [], { status: '已完成', elapsed: '35.5s' })) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string }> };
    };
    const main = String(card.body?.elements?.[0]?.content || '');

    assert.equal(card.header?.title?.content, '表情回复');
    assert.doesNotMatch(String(card.header?.title?.content || ''), /表情\]/);
    assert.match(main, /\[表情\] 收到满月脸啦/);
    assert.doesNotMatch(main, /✅/);
  });

  it('does not classify a substantive game result as an emoji reply because it contains tone particles', () => {
    const card = JSON.parse(buildFinalCardJson([
      '这轮判断结果如下啦～',
      '',
      '- 你的问题：那个人认识酒保吗？',
      '- 主持人回答：不是',
      '- 当前公开线索：酒保的行为与危险无关',
      '',
      '请继续根据公开线索提问。',
    ].join('\n'), [], { status: '已完成', elapsed: '3.2s' })) as {
      header?: { title?: { content?: string } };
    };

    assert.notEqual(card.header?.title?.content, '表情回复');
  });

  it('keeps checklist marks inside the final body', () => {
    const card = JSON.parse(buildFinalCardJson([
      '处理结果',
      '- ✅ 已完成测试',
      '- 已同步 live',
      '',
      '✅',
    ].join('\n'), [], { status: '已完成', elapsed: '2.0s' })) as {
      body?: { elements?: Array<{ content?: string }> };
    };
    const main = String(card.body?.elements?.[0]?.content || '');

    assert.match(main, /- ✅ 已完成测试/);
    assert.doesNotMatch(main, /✅\s*$/);
  });

  it('extracts explicit titles only when the remaining body has content', () => {
    const titled = JSON.parse(buildFinalCardJson([
      '摘要标题',
      '正文内容',
      '',
      '✅',
    ].join('\n'), [], { status: '已完成', elapsed: '1.0s' })) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string }> };
    };
    assert.equal(titled.header?.title?.content, '摘要标题');
    assert.equal(titled.body?.elements?.[0]?.content, '正文内容');

    const untitled = JSON.parse(buildFinalCardJson([
      '摘要标题',
      '',
      '✅',
    ].join('\n'), [], { status: '已完成', elapsed: '1.0s' })) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string }> };
    };
    assert.equal(untitled.header?.title?.content, '摘要标题');
    assert.equal(untitled.body?.elements?.[0]?.content, '摘要标题');
  });

  it('removes trailing failure marks from the final body while keeping failed footer', () => {
    const card = JSON.parse(buildFinalCardJson([
      '未完成',
      '缺少必要授权，暂时无法继续。',
      '',
      '×',
    ].join('\n'), [], { status: '执行失败', elapsed: '3.6s' })) as {
      header?: { title?: { content?: string } };
      body?: { elements?: Array<{ content?: string }> };
    };
    const main = String(card.body?.elements?.[0]?.content || '');
    const content = (card.body?.elements || []).map((element) => element.content || '').join('\n');

    assert.equal(card.header?.title?.content, '未完成');
    assert.doesNotMatch(main, /×\s*$/);
    assert.match(content, /×/);
    assert.match(content, /耗时：3\.6s/);
  });

  it('keeps final cards non-empty when the provider returns no visible result', () => {
    const card = JSON.parse(buildFinalCardJson('', [], { status: '执行失败', elapsed: '36.7s' })) as {
      body?: { elements?: Array<{ content?: string }> };
    };
    const content = (card.body?.elements || []).map((element) => element.content || '').join('\n');

    assert.doesNotMatch(content, /状态：执行失败/);
    assert.doesNotMatch(content, /最终结果/);
    assert.match(content, /×/);
    assert.match(content, /未完成：模型没有返回可展示结果/);
    assert.match(content, /耗时：36\.7s/);
  });

  it('uses a red header when visible content is unfinished even if transport status completed', () => {
    const card = JSON.parse(buildFinalCardJson(
      '未完成：当前缺少目标发送权限。',
      [],
      { status: '已完成', elapsed: '1.2s' },
    )) as {
      header?: { template?: string; title?: { content?: string } };
      body?: { elements?: Array<{ content?: string }> };
    };
    const content = (card.body?.elements || []).map((element) => element.content || '').join('\n');

    assert.equal(card.header?.template, 'red');
    assert.equal(card.header?.title?.content, '未完成');
    assert.match(content, /×/);
    assert.doesNotMatch(content, /✅/);
  });
});
