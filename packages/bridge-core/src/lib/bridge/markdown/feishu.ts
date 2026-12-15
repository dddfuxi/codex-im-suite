import type { OutboundMention, OutboundMessage, RunSummary, ToolCallInfo } from '../types.js';

/**
 * Feishu-specific Markdown processing.
 *
 * Compact answers use native text. Structured replies share the final Card
 * 2.0 renderer; post and plain text remain transport fallbacks.
 */

/**
 * Detect complex markdown (code blocks / tables).
 * Used by send() to decide between card and post rendering.
 */
export function hasComplexMarkdown(text: string): boolean {
  // Fenced code blocks
  if (/```[\s\S]*?```/.test(text)) return true;
  // Tables: header row followed by separator row with pipes and dashes
  if (/\|.+\|[\r\n]+\|[-:| ]+\|/.test(text)) return true;
  return false;
}

/**
 * Preprocess markdown for Feishu rendering.
 * Only ensures code fences have a newline before them.
 * Does NOT touch the text after ``` to preserve language tags like ```python.
 */
export function preprocessFeishuMarkdown(text: string): string {
  // Ensure ``` has newline before it (unless at start of text), then only
  // normalize presentation syntax outside fenced code so examples stay exact.
  const withFenceSpacing = text.replace(/\r\n/g, '\n').replace(/([^\n])```/g, '$1\n```');
  return withFenceSpacing
    .split(/(```[\s\S]*?(?:```|$))/g)
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      // Card 2.0 Markdown does not document underline support. Preserve the
      // intended emphasis with a supported accent instead of leaking raw HTML.
      const supportedEmphasis = segment.replace(/<(u|ins)\b[^>]*>([\s\S]*?)<\/\1>/giu, (_match, _tag, content: string) => (
        `<font color='blue'>**${content.trim()}**</font>`
      ));
      // Card Markdown 对“加粗标签闭合后立刻接正文”的解析不稳定；只规范化
      // 以中英文冒号结尾的标签，不改普通句内加粗，也不触碰代码示例。
      return supportedEmphasis.replace(/(\*\*[^*\r\n]{1,64}[：:]\*\*)(?=[\p{L}\p{N}“‘"'（(\[])/gu, '$1 ');
    })
    .join('');
}

/**
 * Preserve plain-message semantics when placing text inside card Markdown.
 */
export function escapeFeishuPlainText(text: string): string {
  return escapeFeishuInlineMarkdown(text)
    .replace(/([\\`*_[\]~|])/gu, '\\$1')
    .replace(/^(\s*)([#>+-]|\d+[.)])(?=\s)/gmu, (_match, indent: string, marker: string) => (
      `${indent}${marker.replace(/([#>+.\-)])/gu, '\\$1')}`
    ));
}

export interface FeishuCardPresentationOptions {
  run?: OutboundMessage['feishuRun'];
  /** Matched original question for a final card; never display it verbatim. */
  sourceText?: string;
  /** Caller-owned plain messages are content, not model result formatting. */
  preserveLiteralText?: boolean;
  /** Caller-owned Markdown is already message content, not a raw final result. */
  preserveMessageContent?: boolean;
}

/** Ordinary replies use the final renderer without invented execution data. */
export function buildCardContent(
  text: string,
  mentions: OutboundMention[] = [],
  presentation: FeishuCardPresentationOptions = {},
): string {
  const run = presentation.run;
  return buildFinalCardJson(text, [], run ? {
    status: run.failed ? '未完成' : '已完成', elapsed: formatElapsed(run.elapsedMs),
  } : null, run?.summary, mentions, { ...presentation, preserveMessageContent: true });
}

/**
 * Build Feishu post message content (msg_type: 'post') with md tag.
 * Used for simple text without code blocks or tables.
 * Aligned with Openclaw's buildFeishuPostMessagePayload().
 */
export function buildPostContent(text: string, mentions: OutboundMention[] = []): string {
  const content = mentions.length > 0
    ? [buildPostElementsWithMentions(text, mentions)]
    : [[{ tag: 'md', text }]];
  return JSON.stringify({
    zh_cn: {
      content,
    },
  });
}

interface NormalizedMention {
  userId: string;
  name: string;
  atAll: boolean;
}

function normalizeMentions(mentions: OutboundMention[]): NormalizedMention[] {
  const normalized: NormalizedMention[] = [];
  const seen = new Set<string>();
  for (const mention of mentions) {
    const atAll = mention.atAll === true;
    const userId = atAll ? 'all' : (mention.userId || '').trim();
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    normalized.push({
      userId,
      name: (mention.name || (atAll ? '所有人' : '用户')).trim() || (atAll ? '所有人' : '用户'),
      atAll,
    });
  }
  return normalized;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeAttr(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function mentionTextPattern(mention: NormalizedMention): RegExp {
  if (mention.atAll) return /@(?:all|所有人)(?=$|[\s,，.。!！?？~～:：;；])/iu;
  return new RegExp(`@${escapeRegExp(mention.name)}(?=$|[\\s,，.。!！?？~～:：;；])`, 'u');
}

function renderMarkdownAt(mention: NormalizedMention): string {
  return `<at id="${escapeAttr(mention.userId)}"></at>`;
}

function renderPostAt(mention: NormalizedMention): Record<string, string> {
  return {
    tag: 'at',
    user_id: mention.userId,
    user_name: mention.name,
  };
}

function mentionKey(mention: NormalizedMention): string {
  return mention.atAll ? '__all__' : mention.userId;
}

interface PostMentionMatch {
  mention: NormalizedMention;
  index: number;
  length: number;
}

export function renderFeishuMarkdownMentions(text: string, mentions: OutboundMention[] = []): string {
  const normalizedMentions = normalizeMentions(mentions);
  if (normalizedMentions.length === 0) return text;
  if (/<at\s+(?:id|user_id)=/iu.test(text)) return text;

  let rendered = text;
  const missing: NormalizedMention[] = [];
  for (const mention of normalizedMentions) {
    const pattern = mentionTextPattern(mention);
    if (pattern.test(rendered)) {
      rendered = rendered.replace(pattern, renderMarkdownAt(mention));
    } else {
      missing.push(mention);
    }
  }

  if (missing.length === 0) return rendered;
  const prefix = missing.map(renderMarkdownAt).join(' ');
  return rendered.trim() ? `${prefix} ${rendered}` : prefix;
}

function buildPostElementsWithMentions(text: string, mentions: OutboundMention[]): Array<Record<string, string>> {
  const normalizedMentions = normalizeMentions(mentions);
  const elements: Array<Record<string, string>> = [];
  let remaining = text;
  const found = new Set<string>();

  while (remaining) {
    let next: PostMentionMatch | null = null;
    for (const mention of normalizedMentions) {
      const match = mentionTextPattern(mention).exec(remaining);
      if (!match || match.index < 0) continue;
      if (
        !next
        || match.index < next.index
        || (match.index === next.index && match[0].length > next.length)
      ) {
        next = { mention, index: match.index, length: match[0].length };
      }
    }
    if (!next) break;
    const before = remaining.slice(0, next.index);
    if (before) elements.push({ tag: 'text', text: before });
    elements.push(renderPostAt(next.mention));
    found.add(mentionKey(next.mention));
    remaining = remaining.slice(next.index + next.length);
  }

  if (remaining) elements.push({ tag: 'text', text: remaining });
  const missing = normalizedMentions.filter((mention) => !found.has(mentionKey(mention)));
  const prefix = missing.map(renderPostAt);
  const combined = [...prefix, ...elements];
  return combined.length > 0 ? combined : [{ tag: 'text', text }];
}

/**
 * Convert simple HTML (from command responses) to markdown for Feishu.
 * Handles common tags: <b>, <i>, <code>, <br>, entities.
 */
export function htmlToFeishuMarkdown(html: string): string {
  return html
    .replace(/<b>(.*?)<\/b>/gi, '**$1**')
    .replace(/<strong>(.*?)<\/strong>/gi, '**$1**')
    .replace(/<i>(.*?)<\/i>/gi, '*$1*')
    .replace(/<em>(.*?)<\/em>/gi, '*$1*')
    .replace(/<code>(.*?)<\/code>/gi, '`$1`')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Build user-visible tool progress markdown lines.
 */
export function buildToolProgressMarkdown(tools: ToolCallInfo[]): string {
  if (tools.length === 0) return '';
  const lines = tools.map((tc) => {
    const status = formatToolStatus(tc.status);
    return `${status} · ${formatVisibleToolCall(tc)}`;
  });
  return lines.join('\n');
}

function formatToolStatus(status: ToolCallInfo['status']): string {
  if (status === 'running') return '<font color="blue">进行中</font>';
  if (status === 'complete') return '<font color="green">已完成</font>';
  return '<font color="red">失败</font>';
}

export function formatVisibleToolName(name: string): string {
  const normalized = (name || '').trim();
  const lower = normalized.toLowerCase();
  if (!normalized) return '工具执行';
  if (lower === 'bash' || lower === 'shell' || lower === 'powershell') return '本地命令';
  if (lower.includes('shell_artifact')) return '桌面截图';
  if (lower.includes('manage_camera')) return 'Unity MCP 截图';
  if (lower.includes('manage_scene')) return 'Unity MCP 场景操作';
  if (lower.includes('find_gameobjects') || lower.includes('manage_gameobject')) return 'Unity MCP 节点查询';
  if (lower.includes('read_file')) return '文件读取';
  if (lower.includes('list_dir')) return '目录读取';
  if (lower.includes('search_files')) return '文件搜索';
  if (lower.includes('mcp_call') || lower.includes('unity_mcp')) return 'MCP 工具执行';
  if (lower.includes('shell')) return '本地命令';
  return normalized.replace(/^JsonTool:/i, '');
}

function formatVisibleToolCall(tool: ToolCallInfo): string {
  const name = (tool.name || '').trim();
  const lower = name.toLowerCase();
  if (lower === 'bash' || lower === 'shell' || lower === 'powershell') {
    return summarizeShellToolInput(tool.input) || '执行本地命令';
  }
  return formatVisibleToolName(name);
}

function summarizeShellToolInput(input: unknown): string | null {
  const command = readStringField(input, 'command');
  if (!command) return null;
  return summarizeShellCommand(command);
}

function readStringField(input: unknown, key: string): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const value = (input as Record<string, unknown>)[key];
  return typeof value === 'string' ? value.trim() : '';
}

function summarizeShellCommand(command: string): string {
  const normalized = command.replace(/\s+/g, ' ').trim();
  const lower = normalized.toLowerCase();
  if (!lower) return '执行本地命令';

  // Show intent, not the raw command. This keeps final cards useful without leaking local paths.
  if (/sync-live-skill\.ps1/u.test(lower)) return '同步 live skill';
  if (/daemon\.ps1/u.test(lower) && /\brestart\b/u.test(lower)) return '重启 bridge 服务';
  if (/daemon\.ps1/u.test(lower) && /\bstatus\b/u.test(lower)) return '检查 bridge 状态';
  if (/doctor-suite-targets\.ps1/u.test(lower)) return '检查 suite/live 目标';
  if (/update-architecture-docs\.ps1/u.test(lower)) return '检查架构文档';
  if (/status\.json|bridge-runtime-audit\.json/u.test(lower)) return '读取状态文件';
  if (/bridge\.log|\.log\b/u.test(lower)) return '查看日志';
  if (/\bgit\s+status\b/u.test(lower)) return '检查 Git 状态';
  if (/\bgit\s+diff\b/u.test(lower)) return '查看代码变更';
  if (/\bgit\s+(?:show|log)\b/u.test(lower)) return '查看 Git 记录';
  if (/\bnpm\b[\s\S]{0,120}\brun\b[\s\S]{0,120}\btest|(?:^|[\s;&|])node\s+--test\b|\bdotnet\s+test\b|\bpnpm\b[\s\S]{0,120}\btest\b|\byarn\b[\s\S]{0,120}\btest\b/u.test(lower)) {
    return '运行测试';
  }
  if (/\bnpm\b[\s\S]{0,120}\brun\b[\s\S]{0,120}\bbuild|\bpnpm\b[\s\S]{0,120}\bbuild\b|\byarn\b[\s\S]{0,120}\bbuild\b|\btsc\b|\bvite\s+build\b|\bdotnet\s+(?:build|publish)\b/u.test(lower)) {
    return '构建项目';
  }
  if (/\brg\b|\bgrep\b|\bfindstr\b|\bselect-string\b/u.test(lower)) return '搜索文件';
  if (/\bget-content\b|\bcat\b|\btype\b|\btail\b|\bhead\b|\bsed\b/u.test(lower)) return '读取文件';
  if (/\bget-childitem\b|(?:^|[\s;&|])ls(?:\s|$)|(?:^|[\s;&|])dir(?:\s|$)/u.test(lower)) return '查看目录';
  if (/\bremove-item\b|\bdel\b|\brm\b/u.test(lower)) return '清理文件';
  if (/\bcopy-item\b|\bcopy\b|\bcp\b/u.test(lower)) return '复制文件';
  if (/\bmove-item\b|\bmove\b|\bmv\b/u.test(lower)) return '移动文件';
  return '执行本地命令';
}

/**
 * Format elapsed time for card footer.
 */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.floor(sec % 60);
  return `${min}m ${remSec}s`;
}

function extractStreamingStepLines(text: string): string[] {
  return (text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^\s*[-•]\s*/, '').trim())
    .filter(Boolean)
    .filter((line) => !/^(?:#{1,6}\s*)?(?:处理进度|处理思路|执行细节|工具阶段结果)\s*[:：]?\s*$/u.test(line))
    .filter((line) => !/^[-_]{3,}$/.test(line));
}

function escapeFeishuInlineMarkdown(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function inferStreamingStepTitle(step: string, tools: ToolCallInfo[]): string {
  const text = `${step} ${tools.filter((tool) => tool.status === 'running').map((tool) => tool.name).join(' ')}`.toLowerCase();
  if (/等待.*授权|需要你确认/u.test(step)) return '等待确认';
  if (/证据|依据|截图|文件|目录|搜索|查找|读取|capture|read_file|list_dir|search_files/u.test(text)) return '确认证据';
  if (/工具|执行|命令|mcp|unity|shell|tool/u.test(text)) return '调用工具';
  if (/记忆|上下文|历史|会话|memory|context/u.test(text)) return '整理上下文';
  if (/整理|回复|收口|结果|final|answer/u.test(text)) return '整理回复';
  return '理解请求';
}

function formatStreamingStageRail(title: string): string {
  const stages = [
    { label: '依据确认', color: title === '确认证据' ? 'purple' : 'grey' },
    { label: '工具调用', color: title === '调用工具' ? 'purple' : 'grey' },
    { label: '结果生成', color: title === '整理回复' ? 'purple' : 'grey' },
  ];
  return stages.map((stage) => `<font color="${stage.color}">${stage.label}</font>`).join(' · ');
}

export function buildStreamingStepContent(step: string, tools: ToolCallInfo[] = []): string {
  const currentStep = step.trim() || '正在根据这条消息判断下一步。';
  const title = inferStreamingStepTitle(currentStep, tools);
  return buildStreamingStepContentWithTitle(title, currentStep);
}

function buildStreamingStepContentWithTitle(title: string, step: string): string {
  return [
    `<font color="purple">**${title}**</font>`,
    `<font color="grey">${escapeFeishuInlineMarkdown(step)}</font>`,
    '',
    formatStreamingStageRail(title),
  ].join('\n');
}

export function getStreamingCurrentStep(text: string, tools: ToolCallInfo[]): string {
  const steps = extractStreamingStepLines(text);
  const activeTool = tools.find((tool) => tool.status === 'running') || tools[tools.length - 1];
  return steps[steps.length - 1]
    || (activeTool ? `正在根据 ${formatVisibleToolName(activeTool.name)} 的状态推进。` : '正在根据这条消息判断下一步。');
}

export function buildStreamingTypewriterContent(text: string, tools: ToolCallInfo[], visibleChars: number): string {
  const currentStep = getStreamingCurrentStep(text, tools);
  const visibleStep = [...currentStep].slice(0, Math.max(0, visibleChars)).join('');
  return buildStreamingStepContentWithTitle(inferStreamingStepTitle(currentStep, tools), visibleStep);
}

/**
 * Build the body elements array for a streaming card update.
 * Shows one current user-visible planning step, refreshed as new progress arrives.
 */
export function buildStreamingContent(text: string, tools: ToolCallInfo[]): string {
  return buildStreamingStepContent(getStreamingCurrentStep(text, tools), tools);
}

/**
 * Streaming cards show progress while the task is running. Once the same card
 * is finalized, keep only the user-facing result section if the model provided
 * a separate rationale + result structure.
 */
export function extractStreamingFinalResponse(text: string): string {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  if (hasVisibleRationaleSections(normalized)) return normalized;

  const resultHeading = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:执行结果|最终结果)(?:\*\*)?\s*[:：]?[ \t]*(?:\n)?/u;
  const match = resultHeading.exec(normalized);
  if (!match) {
    return normalized.replace(/^\s*(?:#{1,6}\s*)?(?:\*\*)?最终结果(?:\*\*)?\s*[:：]?\s*/u, '').trim() || normalized;
  }

  const resultText = normalized.slice(match.index + match[0].length).trim();
  return resultText || normalized;
}

/**
 * Build the final card JSON (schema 2.0) with text, tool progress, and footer.
 */
export function buildFinalCardJson(
  text: string,
  tools: ToolCallInfo[],
  footer: { status: string; elapsed: string } | null,
  summary?: RunSummary,
  mentions: OutboundMention[] = [],
  presentation: FeishuCardPresentationOptions = {},
): string {
  const elements: Array<Record<string, unknown>> = [];

  // Main result content stays result-first; detailed rationale is folded below.
  const preserveMessageContent = presentation.preserveLiteralText || presentation.preserveMessageContent;
  let content = presentation.preserveLiteralText
    ? text
    : presentation.preserveMessageContent
      ? preprocessFeishuMarkdown(text)
      : stripStandaloneCompletionMarkLines(preprocessFeishuMarkdown(extractStreamingFinalResponse(text)));
  if (!content.trim()) {
    content = '未完成：模型没有返回可展示结果。';
  }
  const effectiveStatus = preserveMessageContent
    ? footer?.status || ''
    : inferVisibleFinalCardStatus(footer?.status || '', content);
  const splitContent = preserveMessageContent
    ? { result: content, detail: '' }
    : splitFinalCardContentForDisplay(content);
  const titledContent = presentation.preserveLiteralText
    ? { title: '消息', body: content }
    : presentation.preserveMessageContent
      ? {
        // Keep the caller-owned body intact, but retain the familiar title for
        // ordinary Markdown. A leading fence is a code example, not a title.
        title: /^\s*```/u.test(content) ? '消息' : extractFinalCardTitleAndBody(content, effectiveStatus, presentation.run?.sourceText).title,
        body: content,
      }
      : extractFinalCardTitleAndBody(splitContent.result || content, effectiveStatus, presentation.sourceText);

  elements.push({
    tag: 'markdown',
    content: renderFeishuMarkdownMentions(titledContent.body, mentions),
    text_align: 'left',
    text_size: 'normal',
  });

  const executionDetailBlocks: string[] = [];
  if (splitContent.detail) {
    executionDetailBlocks.push(renderFeishuMarkdownMentions(splitContent.detail, mentions));
  }
  const toolMd = buildToolProgressMarkdown(tools);
  if (toolMd) {
    executionDetailBlocks.push(`<font color="grey">**工具轨迹**</font>\n${toolMd}`);
  }

  const executionDetailPanel = buildExecutionDetailPanel(executionDetailBlocks);
  if (executionDetailPanel) {
    elements.push(executionDetailPanel);
  }

  // Keep the status visible; usage is readable on demand and never inferred
  // from model text, elapsed time or the number of progress events.
  if (footer) {
    const parts: string[] = [];
    parts.push(formatCompletionMark(effectiveStatus));
    if (footer.elapsed) parts.push(`耗时：${footer.elapsed}`);
    if (summary) {
      elements.push({
        tag: 'collapsible_panel', expanded: false, element_id: 'cti_run_usage',
        header: {
          title: { tag: 'plain_text', content: '模型与用量' },
          template: 'default', padding: '8px 12px 8px 12px',
        },
        elements: [{ tag: 'markdown', text_size: 'notation', text_align: 'left',
          content: formatRunSummaryFooterParts(summary).join('\n') }],
      });
    }
    if (parts.length > 0) {
      elements.push({ tag: 'hr' });
      elements.push({
        tag: 'markdown',
        content: `<font color="grey">${parts.join(' · ')}</font>`,
        text_size: 'notation',
      });
    }
  }

  const header = buildFinalCardHeader(effectiveStatus, titledContent.title);

  return JSON.stringify({
    schema: '2.0',
    config: { wide_screen_mode: true },
    header,
    body: { elements },
  });
}

function inferVisibleFinalCardStatus(status: string, content: string): string {
  if (/失败|未完成|中断|部分完成|等待授权|error|interrupted/iu.test(status || '')) return status;
  const visible = stripStandaloneCompletionMarkLines(content)
    .replace(/^\s*(?:#{1,6}\s*)?(?:\*\*)?/u, '')
    .trim();
  return /^(?:未完成|失败|执行失败|阻塞|已拦截|无法完成)(?:\s*[:：]|\s|$)/iu.test(visible)
    ? '未完成'
    : status;
}

interface FinalCardContentSplit {
  result: string;
  detail: string;
}

const FINAL_RESULT_SECTION_RE = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:执行结果|最终结果)(?:\*\*)?\s*[:：]?[ \t]*(?:\n|$)/gu;
const FINAL_DETAIL_HEADING_RE = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:处理思路|处理依据|执行过程|执行细节|工具计划|工具阶段结果|依据)(?:\*\*)?\s*[:：]?/u;

function splitFinalCardContentForDisplay(content: string): FinalCardContentSplit {
  const normalized = stripStandaloneCompletionMarkLines((content || '').replace(/\r\n/g, '\n')).trim();
  if (!normalized) return { result: '', detail: '' };

  FINAL_RESULT_SECTION_RE.lastIndex = 0;
  for (const match of normalized.matchAll(FINAL_RESULT_SECTION_RE)) {
    const index = match.index ?? -1;
    if (index < 0) continue;
    const before = normalized.slice(0, index).trim();
    const after = normalized.slice(index + match[0].length).trim();
    if (!before || !after) continue;
    if (!FINAL_DETAIL_HEADING_RE.test(before)) continue;
    if (!hasSubstantiveFinalBody(after)) continue;
    return {
      result: stripStandaloneCompletionMarkLines(after).trim(),
      detail: before,
    };
  }

  return { result: normalized, detail: '' };
}

function buildExecutionDetailPanel(blocks: string[]): Record<string, unknown> | null {
  const content = blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n');
  if (!content) return null;

  // Feishu Card JSON 2.0 supports collapsible_panel; keep evidence/process
  // details collapsed by default so the final answer remains result-first.
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'plain_text', content: '执行过程' },
      template: 'default',
      padding: '8px 12px 8px 12px',
    },
    elements: [{
      tag: 'markdown',
      content,
      text_align: 'left',
      text_size: 'notation',
    }],
  };
}

function publicRunLabel(value?: string): string {
  const text = value?.trim() || '';
  // No endpoints, credential strings, query parameters, host paths or markup.
  if (!text || text.length > 64 || /(?:[\r\n\\@<>&?#=]|:\/\/|^\w:|^\/|(?:^|\s)(?:sk-|Bearer\s|token[:_]|secret[:_])|\b(?:\d+\.){3}\d+\b)/iu.test(text)) return '';
  return /^[\p{L}\p{N}+_.() -]+(?:\s*\/\s*[\p{L}\p{N}+_.() -]+)?$/u.test(text) ? text : '';
}

function formatTokenCount(value: unknown): string {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value.toLocaleString('en-US') : '未知';
}

function formatRunSummaryFooterParts(summary: RunSummary, compact = false): string[] {
  const parts: string[] = [];
  const name = publicRunLabel(summary.executorName);
  const id = publicRunLabel(summary.executorId);
  const executor = name && id && name !== id ? name + ' (' + id + ')' : name || id || publicRunLabel(summary.provider);
  if (executor && !compact) parts.push('来源：' + executor);
  const model = publicRunLabel(summary.model) || '未知';
  const source = publicRunLabel(summary.selectedSource || summary.modelSource);
  parts.push(compact ? model : '模型：' + model + (source ? ' (' + source + ')' : ''));
  const usage = summary.tokenUsage;
  const input = formatTokenCount(usage?.input_tokens);
  const output = formatTokenCount(usage?.output_tokens);
  const total = usage?.total_tokens ?? (input !== '未知' && output !== '未知'
    ? usage!.input_tokens! + usage!.output_tokens! : undefined);
  parts.push((compact ? '' : 'Token：') + '输入 ' + input + ' / 输出 ' + output);
  parts.push('缓存读 ' + formatTokenCount(usage?.cache_read_input_tokens) + ' / 写 ' + formatTokenCount(usage?.cache_creation_input_tokens));
  parts.push('总计 ' + formatTokenCount(total));
  return parts;
}

/** Presentation hint only, never an execution, routing or permission decision. */
export function isCompactFeishuQuestion(raw: string): boolean {
  const text = raw.normalize('NFKC').trim();
  return text.length > 0 && text.length <= 180 && !/[\r\n]|https?:\/\/|(?:然后|顺便|并且|同时|附件|截图|帮我|执行一下)/iu.test(text)
    && /(?:怎么|如何|怎样|为什么|是什么|什么是|啥意思|有什么区别|请问|解释一下|说说|教我|^(?:what|why|where|when|which|who|how)\b|[?吗呢]$)/iu.test(text);
}

/** Return null for structured output: preserve rich content, hints and code. */
export function formatCompactFeishuAnswer(text: string, elapsedMs: number, summary: RunSummary): string | null {
  const content = stripStandaloneCompletionMarkLines(text);
  if (!content || content.length > 600 || content.split('\n').length > 12 || hasComplexMarkdown(content)
    || /<[^>\n]+>|\[[^\]\n]+\]\(|^\s*\[[^\]\n]{1,100}\]|^\s*(?:>|#{1,6}\s|(?:执行结果|处理思路)[:：])|(?:cti-|@_user_)/imu.test(content)) return null;
  const answer = content.replace(/\*\*([^*\n]+)\*\*/gu, '$1');
  return answer + '\n\n' + [formatElapsed(Math.max(0, elapsedMs)), ...formatRunSummaryFooterParts(summary, true)].join(' · ');
}

function hasVisibleRationaleSections(text: string): boolean {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return false;
  return /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?\u5904\u7406\u601d\u8def(?:\*\*)?/u.test(normalized)
    && /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?\u6267\u884c\u7ed3\u679c(?:\*\*)?/u.test(normalized);
}

/** Use only closed sets of generic actions and objects. Never copy a free-form
 * question, private filename, mention, URL or other identifier into a header. */
function inferTutorialQuestionTitle(sourceText?: string): string | undefined {
  if (!sourceText || sourceText.length > 160 || /[\r\n]/u.test(sourceText)) return;
  const question = sourceText.normalize('NFKC').trim()
    .replace(/[。!?]+$/u, '')
    .replace(/[,;。]\s*(?:请)?(?:不要|不用|无需|不必|别)(?:真的|实际|直接)?(?:操作|执行|创建|新建|修改|生成|运行|写入)(?:文件)?$/u, '')
    .trim();
  const how = /^(?:请问|请|麻烦)?(?:只需|只要|仅|只)?(?:说明一下|告诉我|教我|讲讲|讲解|讲|说一下|说明|说)?\s*(?:怎么|怎样|如何)\s*(?:才能|可以)?\s*(.+)$/u.exec(question);
  if (!how) return;
  const task = /^(创建|新建|制作|生成|添加|插入|打开|关闭|启用|安装|卸载|导入|导出|上传|下载|复制|移动|重命名|保存|修改|设置|分享|删除|压缩|解压)\s*(?:一[个份张条封本]|新的)?\s*(.+)$/u.exec(how[1]);
  if (!task || !/^(?:(?:纯文本|文本|空白|共享|电子|压缩|PDF|Excel|Word|Markdown)?(?:文件夹|文件|目录|文档|表格|工作表)|压缩包|图片|照片|快捷方式|联系人|群聊|日程|会议|提醒|任务|书签|标签页|浏览器|应用|软件|字体|插件|表情包|邮件|通知|二维码|幻灯片)$/u.test(task[2])) return;
  return `如何${task[1]}${task[2]}`;
}

/** A location or the first numbered step is part of the instructions, not a heading. */
function inferInstructionTitle(content: string): string | undefined {
  const lead = stripFeishuInlineHintText(content).slice(0, 512);
  if (/^(?:#{1,6}\s|\*\*[^\n]+\*\*[ \t]*\n)/u.test(lead)) return;
  const location = /^(?:在[^，,。！？!?：:\n]{1,24}[上下中里内端]|[a-z0-9. +_-]{1,20}[上下中里端]|[\p{L}\p{N} ]{1,20}(?:上|里|为例))[ \t]*[，,：:]/iu.exec(lead);
  const steps = lead.slice(location?.[0].length || 0).trimStart();
  const numbered = /^(?:\d{1,2}[、.)）](?!\d)|第[一二三四五六七八九十\d]+步[：:、])/u.test(steps);
  if (!location && !numbered) return;

  // Prefer a short verb + object from the actual menu, not incidental context such as a right-click.
  const menuText = steps.replace(/[」』”"'’][ \t]*(→|➜|->|›)[ \t]*[「『“"'‘]/gu, '$1');
  const menu = /(?:^|[「『“"'‘]|选择?|点击)(?:\*\*)?(新建|创建|添加|插入|导入|导出|打开|下载|上传|保存|安装)[ \t]*(?:→|➜|->|›)[ \t]*([\p{L}\p{N}][\p{L}\p{N}. _-]{0,19})(?=[」』”"'’*，,。；;\n]|$)/u.exec(menuText);
  if (menu) return menu[1] + menu[2].trim();
  const action = /^(?:你可以|可以|请)?(?:先)?((?:打开|新建|创建|添加|安装|启用|关闭|导出|导入|保存|查看|修改)[\p{L}\p{N}. +_-]{1,18})(?=[，,。；;\n]|$)/u.exec(steps);
  if (action) return action[1].trim();
  return /点击|右键|双击|选择|按下|打开|输入|新建|创建|安装|保存|切换|→/u.test(steps) ? '操作步骤' : '回复';
}

function extractFinalCardTitleAndBody(content: string, status = '', sourceText?: string): { title: string; body: string } {
  const normalized = stripStandaloneCompletionMarkLines(content.replace(/\r\n/g, '\n')).trim();
  if (/^(?:部分完成|等待授权|投递失败)$/u.test(status)) return { title: status, body: normalized };
  const outcome = /失败|未完成|error/iu.test(status) ? '未完成' : /中断|interrupted/iu.test(status) ? '已中断' : '';
  if (outcome) {
    // A status title must not swallow an answer heading or a diagnostic on the first line.
    const [first, ...rest] = normalized.split('\n');
    const sameHeading = sanitizeFinalCardTitle(first).replace(/[:：]$/u, '') === outcome;
    return { title: outcome, body: (sameHeading && rest.join('\n').trim()) || normalized };
  }
  if (hasVisibleRationaleSections(normalized)) {
    return {
      title: summarizeFinalCardTitle('执行结果'),
      body: normalized,
    };
  }
  const topic = inferTutorialQuestionTitle(sourceText);
  const instructionTitle = inferInstructionTitle(normalized);
  if (instructionTitle) return { title: topic || instructionTitle, body: normalized };
  if (topic && /^(?:[-+*]\s|请|先|右键|双击|点击|打开|选择|输入|按下)/u.test(normalized)) {
    return { title: topic, body: normalized };
  }
  const heading = /^(?:#{1,6}\s+|\*\*)?(.{2,48}?)(?:\*\*)?\s*[:：]?\s*\n+([\s\S]+)$/u.exec(normalized);
  if (heading && !/[。！？.!?]$/u.test(heading[1].trim())) {
    const body = stripStandaloneCompletionMarkLines(heading[2]).trim();
    if (hasSubstantiveFinalBody(body)) {
      return {
        title: summarizeFinalCardTitle(heading[1], false),
        body,
      };
    }
  }

  const firstLine = normalized.split('\n').map((line) => line.trim()).find(Boolean) || '';
  return {
    title: topic || summarizeFinalCardTitle(normalized || firstLine || '回复'),
    body: normalized,
  };
}

function stripStandaloneCompletionMarkLines(content: string): string {
  return (content || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*[✅✔☑❌×]+\s*$/u.test(line))
    .join('\n')
    .trim();
}

function hasSubstantiveFinalBody(content: string): boolean {
  return stripStandaloneCompletionMarkLines(content)
    .split('\n')
    .some((line) => line.trim().length > 0);
}

function summarizeFinalCardTitle(content: string, allowLightweightChat = true): string {
  const visible = stripFeishuInlineHintText(content);
  const cleaned = sanitizeFinalCardTitle(visible);
  if (!cleaned) return '回复';

  if (/^(?:失败|未完成|执行失败|报错|错误|阻塞|已拦截|无法完成)(?:[：:，,。！!\s]|$)/u.test(cleaned)) {
    return '未完成';
  }
  if (!allowLightweightChat) return cleaned;
  if (/^(?:自我介绍|我是|我(?:可以|能|主要)帮你|我陪你聊天)/u.test(cleaned)) {
    return '自我介绍';
  }
  // Check the source before title truncation and whitespace folding. Acknowledgements
  // and tone particles alone are not evidence that this is a reply to an emoji.
  if (visible.length <= 48 && !/[\r\n]/u.test(visible) && (
    /^(?:(?:已(?:经)?)?收到(?:了)?(?:你(?:发来)?的|这[个张枚]|一?[个张枚])?\s*(?:满月脸|表情(?:包)?|贴纸|sticker)|满月脸)(?:[了啦呀哦哈呢啊~～！!。…]|$)/iu.test(visible)
    || /^(?:\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}\u200D\s]*)+$/u.test(visible)
  )) {
    return '表情回复';
  }
  if (/^(?:已(?:经)?(?:完成|处理|修复|更新|生成|同步|检查|整理|创建|删除|恢复)|处理结果|完成了)/u.test(cleaned)) {
    return '处理结果';
  }

  const firstClause = cleaned.split(/[。！？.!?；;，,]/u).map((part) => part.trim()).find(Boolean) || cleaned;
  return firstClause || '回复';
}

function stripFeishuInlineHintText(text: string): string {
  return (text || '')
    .replace(/^\s*\[(?:微笑|赞|OK|BULL|牛|表情|表情包|sticker|飞书表情包)(?::|：)?[^\]\r\n]{0,180}\]\s*/iu, '')
    .trim();
}

function sanitizeFinalCardTitle(title: string): string {
  const cleaned = title
    // Card headers are plain text. Keep the visible label but never expose native mention markup.
    .replace(/<at\b[^>]*>([\s\S]*?)<\/at>/giu, '$1')
    .replace(/<at\b[^>]*\/?\s*>/giu, '')
    .replace(/^[-*>\s#]+/u, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '回复';
  return [...cleaned].slice(0, 48).join('');
}

function formatCompletionMark(status: string): string {
  if (/^(?:部分完成|等待授权)$/u.test(status)) return status;
  if (status === '投递失败') return '× 投递失败';
  return /失败|未完成|中断|error|interrupted/i.test(status || '') ? '×' : '✅';
}

function buildFinalCardHeader(status: string, title: string): Record<string, unknown> {
  const normalized = status.trim();
  if (/失败|未完成|error/i.test(normalized)) {
    return {
      title: { tag: 'plain_text', content: title || '回复' },
      template: 'red',
      padding: '12px 12px 12px 12px',
    };
  }
  if (/中断|部分完成|等待授权|interrupted/i.test(normalized)) {
    return {
      title: { tag: 'plain_text', content: title || '回复' },
      template: 'orange',
      padding: '12px 12px 12px 12px',
    };
  }
  return {
    title: { tag: 'plain_text', content: title || '回复' },
    template: 'purple',
    padding: '12px 12px 12px 12px',
  };
}

/**
 * Build a permission card with real action buttons (column_set layout).
 * Structure aligned with CodePilot's working Feishu outbound implementation.
 * Returns the card JSON string for msg_type: 'interactive'.
 */
export function buildPermissionButtonCard(
  text: string,
  permissionRequestId: string,
  chatId?: string,
): string {
  const buttons = [
    { label: 'Allow', type: 'primary', action: 'allow' },
    { label: 'Allow Session', type: 'default', action: 'allow_session' },
    { label: 'Deny', type: 'danger', action: 'deny' },
  ];

  const buttonColumns = buttons.map((btn) => ({
    tag: 'column',
    width: 'auto',
    elements: [{
      tag: 'button',
      text: { tag: 'plain_text', content: btn.label },
      type: btn.type,
      size: 'medium',
      value: { callback_data: `perm:${btn.action}:${permissionRequestId}`, ...(chatId ? { chatId } : {}) },
    }],
  }));

  return JSON.stringify({
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: 'Permission Required' },
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'lock-chat_filled' },
      padding: '12px 12px 12px 12px',
    },
    body: {
      elements: [
        { tag: 'markdown', content: text, text_size: 'normal' },
        { tag: 'markdown', content: '⏱ This request will expire in 5 minutes', text_size: 'notation' },
        { tag: 'hr' },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_align: 'left',
          columns: buttonColumns,
        },
        { tag: 'hr' },
        {
          tag: 'markdown',
          content: 'Or reply: `1` Allow · `2` Allow Session · `3` Deny',
          text_size: 'notation',
        },
      ],
    },
  });
}
