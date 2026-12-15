import type { FileAttachment, MemoryQueryPlan } from './host.js';
import { parseArtifactPromotionRequest } from '@codex-im-suite/contracts';
import {
  describeInputEvidence,
  type InputEvidenceKind,
} from './input-evidence.js';

export type ExecutionRequirementKind = 'none' | 'input_evidence_required' | 'local_read_required' | 'tool_required' | 'artifact_required';

export interface ExecutionRequirement {
  kind: ExecutionRequirementKind;
  reason: string;
  requiredToolFamilies: string[];
  requiredInputEvidenceKinds?: InputEvidenceKind[];
  requiredInputEvidenceIds?: string[];
  strictToolEvidence?: boolean;
}

export interface ExecutionRequirementInput {
  userText: string;
  workingDirectory?: string;
  files?: FileAttachment[];
  memoryPlan?: MemoryQueryPlan;
  /** Bridge 已完成或安全收口本轮记忆意图；不得再按正文里的路径/Prefab 词触发工具任务。 */
  memoryIntentHandled?: boolean;
  messageKind?: string;
  hasPreResolvedEvidence?: boolean;
}

const NONE_REQUIREMENT: ExecutionRequirement = {
  kind: 'none',
  reason: 'no local execution evidence required',
  requiredToolFamilies: [],
};

function strictToolRoutingEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.CTI_STRICT_TOOL_ROUTING || '');
}

const MEMORY_RECALL_RE = /(记得|记不记得|之前.*说过|回忆|历史里|聊天记录里|记录|偏好)/iu;
const EXPLANATION_RE = /^(解释|说明|介绍|讲一下|说一下|为什么|怎么理解|原理|区别|方案|计划|总结|分析一下)/iu;
const NAME_LOOKUP_RE = /(叫啥|叫什么|名字|名称|是哪一个|叫作|叫做)/iu;
const LOCAL_READ_ACTION_RE = /(看一看|看一下|看一眼|看看|查看|查一下|查询|列出|列一下|读一下|读取|打开.*文件|搜索|搜一下|查找|获取|扫描|盘点|告诉我|给我看|发我|报一下|grep|rg\b|ls\b|dir\b|get-childitem)/iu;
const LOCAL_CONTEXT_QUESTION_RE = /(?:(?:工作|当前|本地)?(?:目录|路径)|文件夹|子目录|项目结构|仓库结构|文件|仓库).{0,16}(?:是什么|在哪(?:里|儿)?|位置|有哪些|有什么)|(?:是什么|在哪(?:里|儿)?|有哪些|有什么).{0,16}(?:(?:工作|当前|本地)?(?:目录|路径)|文件夹|子目录|项目结构|仓库结构|文件|仓库)/iu;
const TERSE_LOCAL_CONTEXT_QUERY_RE = /^(?:(?:请问|请告诉我|告诉我|查看|看看|查一下)\s*)?(?:(?:当前|本地)?(?:工作)?(?:目录|路径)|项目结构|仓库结构)(?:呢|吗)?[。！？!?]?$/iu;
const LOCAL_TARGET_RE = /(本地|工作目录|当前目录|目录|文件夹|文件|项目|仓库|路径|Game|Assets|Packages|ProjectSettings|\.md|\.json|\.txt|\.ts|\.tsx|\.cs|\.prefab|\.unity)/iu;
const TOOL_REQUIRED_RE = /(unity|unitymcp|unity mcp|mcp|blender|prefab|game\s*view|scene\s*view|powershell|pwsh|cmd\s*\/c|node\s+-|python|py\s+-|npm|npx|dotnet|git\s+|截图|截个图|截一张|场景|节点|运行|执行|命令|启动|停止|重启|安装|导入|导出|生成|创建|新建|写入|保存|删除|移动|复制|修改|替换|提交|发布|编辑|标注|圈出|圈起来|裁剪|压缩|转换|合成|修图|抠图|遮挡|打码)/iu;
const ARTIFACT_RE = /(生成|创建|导出|保存|截图|截个图|截一张|文件|文档|上传|下载|game\s*view|scene\s*view|编辑|标注|圈出|圈起来|裁剪|压缩|转换|合成|修图|抠图|遮挡|打码)/iu;
// 通用自然语言的出图动作不一定包含“生成/创建”等工具词；单独识别它们，
// 但不把“怎么画图”、否定动作或复用已有表情包误判成新产物请求。
const IMAGE_OUTPUT_REQUEST_RE = /(?:生成|创建|制作|绘制|画|做|出)[^，,。；;！？!?\n]{0,32}(?:图片|图像|缩略图|预览图|插图|插画|海报|漫画|头像|壁纸|示意图|流程图|封面)|(?:生成|创建|制作|做|出)\s*(?:(?:一张|一幅|一个|个)\s*)?图|(?:画图|做图|出图|生图|绘图|做(?:一)?个图|(?:画|绘制)\s*(?:一|几|两|\d+)\s*(?:张|幅))|^\s*(?:please\s+)?(?:(?:do not|don't|never)\s+)?(?:generate|render|export|create)\b[^,;!?\n]{0,96}\b(?:thumbnail|preview image)\b/iu;
const ENGLISH_IMAGE_OUTPUT_NEGATION_RE = /^\s*(?:please\s+)?(?:do not|don't|never)\s+/iu;
const HOW_TO_IMAGE_QUERY_RE = /(?:(?:怎么|如何|怎样)[^，,。；;！？!?\n]{0,16}(?:生成|创建|制作|绘制|画|做|出)|(?:生成|创建|制作|绘制|画|做|出)(?:图|图片|图像)?[^，,。；;！？!?\n]{0,16}(?:怎么|如何|怎样|原理|方法|教程|步骤))/iu;
const FILE_OUTPUT_REQUEST_RE = /(?:生成|创建|新建|制作|导出|另存为)\s*(?:一个|一份|一张)?\s*(?:真实|实际|本地|新的)?\s*(?:(?:[\w-]+\s*|文本|压缩|数据|报告|表格|配置)?文件(?!夹|名|格式)|(?:[^\s，,。；;！？!?`"'\\/]+\.)+(?:txt|md|json|csv|tsv|xlsx|pdf|zip)\b)|(?:写成|保存为|导出为|打包成)\s*(?:一个|一份)?\s*(?:本地|文本|压缩)?\s*文件(?!夹|名|格式)/iu;
const HOW_TO_FILE_QUERY_RE = /(?:怎么|如何|怎样)\s*(?:才能\s*)?(?:生成|创建|新建|制作|导出|另存为|写成|保存为|打包成)|(?:文件|\.(?:txt|md|json|csv|tsv|xlsx|pdf|zip)\b)\s*(?:的)?\s*(?:原理|方法|教程|步骤)/iu;
const NAMED_DOCUMENT_OUTPUT_RE = /(?:生成|创建|制作|写成)[^\n]{0,24}(?:报告|明细|清单|表格)(?!名|格式|目录)/u;
const NAMED_DOCUMENT_ATTACHMENT_RE = /^(?:请\s*)?(?:(?:把|将)?\s*(?:(?:刚生成的)?(?:报告|明细|清单|表格)|[一两二三四五六七八九十\d]+\s*(?:个|份)\s*(?:真实|实际)?(?:文件|报告|明细|清单|表格))\s*(?:都|一起|分别)?\s*)?(?:作为附件|以(?:附件|文件)(?:的)?形式)\s*(?:发给|发我|发送|交付|返回|提供|给我)/u;
const WORKSPACE_TEXT_FILE_RE = /\.(?:txt|md|json|jsonl|csv|tsv|ya?ml|toml|ini|xml|html|css|[cm]?js|tsx?|jsx|cs|py|ps1)\b/iu;
const WORKSPACE_TEXT_EDIT_RE = /(?:写入|修改|编辑|替换|改成|\b(?:edit|replace|modify)\b)/iu;
const WORKSPACE_TEXT_EDIT_ADVICE_RE = /^(?:请问\s*)?(?:怎么|如何|怎样|演示|举例|how\b)|\b(?:don't|do\s+not|never|without)\s+(?:edit|replace|modify)\b/iu;
const FILE_DELIVERY_ACTION_RE = /(?:发给|发我|上传|下载|导出|另存为|打包|作为附件|\b(?:attach|upload|download|export)\b)/iu;
const ACTION_VERB_RE = /(截图|截个图|截一张|运行|执行|命令|启动|停止|重启|安装|导入|导出|生成|创建|新建|写入|保存|删除|移动|复制|修改|替换|提交|发布)/iu;
const INPUT_ARTIFACT_ACTION_RE = /(生成|创建|导出|保存|截个图|截一张|上传|下载|编辑|标注|圈出|圈起来|裁剪|压缩|转换|合成|修图|抠图|遮挡|打码|写入|修改|替换)/iu;
const READ_ONLY_IMAGE_ANALYSIS_RE = /(分析|总结|识别|查看|看看|看一下|看一眼|解释|读取|提取|判断|检查|诊断).{0,24}(?:图片|图像|照片|截图|画面|附件)|(?:图片|图像|照片|截图|画面|附件).{0,24}(?:分析|总结|识别|查看|看看|解释|读取|提取|判断|检查|诊断)/iu;
const ATTACHED_FILE_REFERENCE_RE = /(?:附件|(?:这|该|刚上传的)(?:份|个|张)?\s*(?:文件|文档|表格?|账单|报表|清单|报告|文本|CSV\b|TSV\b|JSON\b|Markdown\b|PDF\b))/iu;
const EXPLICIT_WORKSPACE_READ_TARGET_RE = /(?:工作区|工作目录|当前目录|本地|仓库|项目(?:中|里|内))|[A-Za-z]:[\\/]|(?:^|[\s"'`])\.{1,2}[\\/]/iu;
const EXTERNAL_MUTATION_ACTION_RE = /(?:(?:修复|修一下|修改|改一下|调整(?:一下)?|处理(?:一下)?|重建|创建|删除|运行|执行|启动|停止|重启|导入|导出).{0,32}(?:unity(?:\s*mcp)?|blender|mcp|game\s*view|scene\s*view|当前场景|场景(?:里的|中的)?(?:对象|节点|组件|物体|层级))|(?:unity(?:\s*mcp)?|blender|mcp|game\s*view|scene\s*view|当前场景|场景(?:里的|中的)?(?:对象|节点|组件|物体|层级)).{0,32}(?:修复|修一下|修改|改一下|调整(?:一下)?|处理(?:一下)?|重建|创建|删除|运行|执行|启动|停止|重启|导入|导出))/iu;
const EXTERNAL_READ_STATE_RE = /(?:(?:分析|诊断|检查|查看|看看|看一下|看一眼|看一看|查询|列出|列一下|读取|获取|扫描|查找|搜索).{0,32}(?:mcp|game\s*view|scene\s*view|当前场景|场景(?:里的|中的)?(?:对象|节点|组件|物体|层级))|(?:mcp|game\s*view|scene\s*view|当前场景|场景(?:里的|中的)?(?:对象|节点|组件|物体|层级)).{0,32}(?:分析|诊断|检查|查看|看看|看一下|看一眼|看一看|查询|列出|列一下|读取|获取|扫描|查找|搜索))/iu;
const EXPLICIT_EXTERNAL_READ_INVOCATION_RE = /(?:用|使用|通过|调用|连接到?)\s*(?:unity(?:\s*mcp)?|blender|mcp).{0,32}(?:分析|诊断|检查|查看|看看|看一下|看一眼|看一看|查询|列出|列一下|读取|获取|扫描|查找|搜索)|(?:分析|诊断|检查|查看|看看|看一下|看一眼|看一看|查询|列出|列一下|读取|获取|扫描|查找|搜索).{0,32}(?:用|使用|通过|调用|连接到?)\s*(?:unity(?:\s*mcp)?|blender|mcp)/iu;
const ACTION_SIGNAL_GLOBAL_RE = /(?:使用|通过|调用|连接到?|修复|修一下|修改|改一下|替换|写入|改成|调整(?:一下)?|处理(?:一下)?|重建|创建|删除|运行|执行|启动|停止|重启|导入|导出|生成|制作|绘制|绘图|生图|保存|编辑|标注|圈出|裁剪|转换|分析|诊断|检查|查看|看看|看一下|看一眼|看一看|查询|列出|列一下|读取|获取|扫描|查找|搜索|画|做|出|用)/giu;
const LOCAL_NEGATION_MODAL_RE = /(?:不要|不必|不能|不需要|不想|不打算|不准备|不希望|不考虑|不是|无法|没法|没有必要|不可|不允许|别|无需|无须|禁止|勿)/u;
const DIRECT_NEGATION_PREFIX_RE = /不(?:\s|再|继续|直接|实际|真的|立即|现在|重新|尝试)*$/u;
const DOUBLE_NEGATION_SCOPE_RE = /(?:不得不|不能不|不是不|不可能不)/u;
const NEGATED_TARGET_ATTRIBUTE_RE = /(?:不需要|不可见|不是|没有必要|未(?:使用|激活|启用|加载|选择|保存|处理|修改|删除|检查|查看|完成|采用|配置|绑定)).{0,24}?的/giu;
const EXTERNAL_TARGET_LABEL_RE = /(?:unity(?:\s*mcp)?|blender|mcp|game\s*view|scene\s*view|当前场景|场景(?:里的|中的)?(?:对象|节点|组件|物体|层级)?)/iu;
const ACTION_SCOPE_RESET_RE = /(?:[，,。；;！？!?\n]+|但(?:是)?|不过|然而|而是|而要|却(?:要)?|同时|并且|以及|转而|只是|然后|随后|接着|继而|改由|改为)/u;
const SCREENSHOT_SUFFIX_EXTERNAL_LABEL_RE = /(?:unity(?:\s*mcp)?|blender|mcp|game\s*view|scene\s*view|当前场景|场景(?:里的|中的)?(?:对象|节点|组件|物体|层级)?)(?:\s*的)?\s*截图/giu;
const SCREENSHOT_PREFIX_EXTERNAL_LABEL_RE = /截图(?:里|里的|中|中的|所示的)\s*(?:unity(?:\s*mcp)?|blender|mcp|game\s*view|scene\s*view|当前场景|场景(?:里的|中的)?(?:对象|节点|组件|物体|层级)?)/giu;
const NEGATIVE_EXECUTION_RESULT_RE = /(未完成|失败|无法|不能|没有|未能|不可用|阻塞|报错|错误|找不到|不存在|未执行|已拒绝|exitCode|exited with code)/i;
const EXPLICIT_INCOMPLETE_REPLY_RE = /(未完成|没有拿到|没拿到|未能|无法|不能|不可用|阻塞|失败|报错|错误|找不到|不存在|未执行|已拒绝)/i;
const INSPECTION_ACTION_RE = /(看一下|看一眼|看看|查看|查询|列出|列一下|查找|搜索|找|总结|统计|读取|获取|扫描|盘点|有[^，。；\n]*组件|组件|物体|对象|节点|层级|hierarchy)/iu;
const TOOL_DOMAIN_RE = /(unity|unitymcp|unity mcp|mcp|blender|prefab|game\s*view|scene\s*view|GameObject|Assets|Packages|ProjectSettings|场景|节点|组件|物体|对象|层级|Hierarchy)/iu;
const STRICT_EVIDENCE_FAMILIES = new Set(['artifact', 'filesystem', 'shell', 'unity-mcp', 'blender']);
const UNITY_EDITOR_STATUS_REASON = 'request asks whether the Unity Editor process for the bound project is running';
const UNITY_EDITOR_STATUS_QUESTION_RE = /^(?:(?:请问|帮我确认(?:一下)?|帮我看(?:一下)?)[，,：:\s]*)?(?:(?:(?:是不是|难道|是否)(?:还)?(?:没|没有)(?:开|打开|启动|运行)|(?:有没有|是否)(?:开|打开|启动|运行))\s*Unity(?:\s*(?:编辑器|Editor))?|Unity(?:\s*(?:编辑器|Editor))?\s*(?:现在|目前|当前)?\s*(?:是不是|是否)?\s*(?:开着|开了没|开没开|开了|启动了|正在运行|在运行|没开|没启动)(?:吗|么|没有)?)[。！？!?]*$/iu;

export function isUnityEditorStatusQuestion(text: string): boolean {
  return UNITY_EDITOR_STATUS_QUESTION_RE.test(text.normalize('NFKC').trim());
}
const PATH_LIKE_TARGET_RE = /(?:[A-Za-z]:[\\/]|(?:^|[\s"'`])\.{1,2}[\\/]|[\w.-]+[\\/][\w .\\/.-]+|\.(?:md|json|txt|ts|tsx|js|mjs|cjs|cs|prefab|unity|yml|yaml|toml|env|log)\b)/iu;
const LOW_RISK_CONTEXT_TARGET_RE = /(工作目录|当前目录|本地目录|项目结构|仓库结构|目录|文件夹|子目录|路径|文件|仓库|workspace|repo|repository|mcp\s*manifest|manifest|config\/mcp\.d|配置目录)/iu;
const COMMAND_INVOCATION_RE = /(powershell|pwsh|cmd\s*\/c|node\s+-|python|py\s+-|npm|npx|dotnet|git\s+)/iu;
const DEFERRED_REMINDER_INTENT_RE = /(?:(?:\d+\s*)?(?:分钟|小时|天|周|星期|礼拜)后|明天|后天|今天|今晚|上午|下午|晚上|\d{1,2}\s*[点:：]).{0,30}(?:提醒|提示|叫我|告诉我|发消息)|(?:提醒|提示|叫我|告诉我|发消息).{0,30}(?:(?:\d+\s*)?(?:分钟|小时|天|周|星期|礼拜)后|明天|后天|今天|今晚|上午|下午|晚上|\d{1,2}\s*[点:：])/iu;

export interface ToolResultQuality {
  ok: boolean;
  errorSummary?: string;
}

function truncateEvidenceText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function readStringField(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function readBooleanFailure(record: Record<string, unknown>): string {
  for (const key of ['ok', 'success', 'successful', 'completed']) {
    const value = record[key];
    if (value === false) return `${key}=false`;
  }
  for (const key of ['failed', 'error']) {
    const value = record[key];
    if (value === true) return `${key}=true`;
  }
  const status = typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';
  if (status && /^(error|failed|failure|blocked|unavailable|timeout|timed_out)$/i.test(status)) {
    return `status=${status}`;
  }
  return '';
}

function summarizeStructuredFailure(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const record = value as Record<string, unknown>;
  const booleanFailure = readBooleanFailure(record);
  const directError = readStringField(record, ['error', 'stderr']);
  if (directError) return directError;
  const directMessage = readStringField(record, ['message', 'reason']);
  if (booleanFailure && directMessage) return directMessage;
  const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
    ? summarizeStructuredFailure(record.data)
    : '';
  if (data) return data;
  const result = record.result && typeof record.result === 'object' && !Array.isArray(record.result)
    ? summarizeStructuredFailure(record.result)
    : '';
  if (result) return result;
  return booleanFailure;
}

export function classifyToolResultQuality(content: unknown, isError?: boolean): ToolResultQuality {
  const raw = typeof content === 'string' ? content.trim() : '';
  if (isError === true) {
    return { ok: false, errorSummary: truncateEvidenceText(raw || 'tool_result is_error=true', 220) };
  }
  try {
    const parsed = raw ? JSON.parse(raw) as unknown : content;
    const structuredFailure = summarizeStructuredFailure(parsed);
    if (structuredFailure) {
      return { ok: false, errorSummary: truncateEvidenceText(structuredFailure, 220) };
    }
  } catch {
    // Plain-text tool output is handled below.
  }

  return { ok: true };
}

interface ObservedToolUse {
  name: string;
  input: unknown;
}

function successfulEvidenceName(use: ObservedToolUse, content: unknown): string {
  if (use.name === 'JsonTool:mcp_call') {
    // The requested hint may be ambiguous. Only the dispatched manifest and
    // tool in the executor's own result identify the server that responded.
    try {
      const result = typeof content === 'string' ? JSON.parse(content) : content;
      const { server, tool } = result?.data ?? {};
      if (result?.ok === true && result.tool === 'mcp_call'
        && typeof server === 'string' && typeof tool === 'string'
        && /^[\w.-]+$/u.test(server) && !server.includes('__') && /^[\w.-]+$/u.test(tool)
        && tool === (use.input as { tool?: unknown } | undefined)?.tool) return `mcp__${server}__${tool}`;
    } catch { /* An unqualified MCP result cannot prove a Unity action. */ }
  }
  if (use.name === 'Edit') {
    const changes = (use.input as { files?: unknown } | undefined)?.files;
    if (Array.isArray(changes) && !changes.some(change => change?.kind && change.kind !== 'delete')) return 'Delete';
  }
  return use.name;
}

/** One invocation may settle once. A duplicate start before settlement is
 * ambiguous; after settlement the ID is permanently retired for this turn. */
export class ToolEvidenceLedger {
  private readonly pending = new Map<string, ObservedToolUse | null>();
  private readonly retired = new Set<string>();
  get size(): number { return this.pending.size; }

  observe(id: unknown, name: unknown, input: unknown): boolean {
    if (typeof id !== 'string' || !id.trim() || this.retired.has(id)) return false;
    if (this.pending.has(id) || typeof name !== 'string' || !name.trim()) {
      this.pending.set(id, null);
      return false;
    }
    if (this.pending.size >= 256) {
      this.retired.add(id);
      return false;
    }
    this.pending.set(id, { name: name.trim(), input });
    return true;
  }

  settle(id: unknown, content: unknown, isError: unknown): {
    use?: ObservedToolUse; quality: ToolResultQuality; evidenceName?: string;
  } | undefined {
    const key = typeof id === 'string' ? id : '';
    if (this.retired.has(key)) return undefined;
    this.retired.add(key);
    const use = this.pending.get(key);
    this.pending.delete(key);
    if (!use) return { quality: { ok: false, errorSummary: '工具结果与本轮调用不匹配' } };
    const quality = content == null || (isError !== undefined && typeof isError !== 'boolean')
      ? { ok: false, errorSummary: '工具没有返回有效终态' }
      : classifyToolResultQuality(content, isError);
    return { use, quality, evidenceName: quality.ok ? successfulEvidenceName(use, content) : undefined };
  }
}

function shouldRequireStrictToolEvidence(kind: ExecutionRequirementKind, families: string[]): boolean {
  if (kind === 'none') return false;
  if (kind === 'input_evidence_required' || kind === 'artifact_required' || kind === 'local_read_required') return true;
  return families.some((family) => STRICT_EVIDENCE_FAMILIES.has(family));
}

function makeExecutionRequirement(
  kind: ExecutionRequirementKind,
  reason: string,
  requiredToolFamilies: string[],
  inputEvidence?: { kinds: InputEvidenceKind[]; ids: string[] },
): ExecutionRequirement {
  return {
    kind,
    reason,
    requiredToolFamilies,
    ...(inputEvidence ? {
      requiredInputEvidenceKinds: inputEvidence.kinds,
      requiredInputEvidenceIds: inputEvidence.ids,
    } : {}),
    strictToolEvidence: shouldRequireStrictToolEvidence(kind, requiredToolFamilies),
  };
}

function hasConcreteReadableContextTarget(text: string, input: ExecutionRequirementInput): boolean {
  if (PATH_LIKE_TARGET_RE.test(text)) return true;
  if (LOW_RISK_CONTEXT_TARGET_RE.test(text) && !!input.workingDirectory) return true;
  return false;
}

function hasLocalReadIntent(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  return LOCAL_READ_ACTION_RE.test(normalized)
    || LOCAL_CONTEXT_QUESTION_RE.test(normalized)
    || TERSE_LOCAL_CONTEXT_QUERY_RE.test(normalized);
}

function shouldUseLowRiskLocalProbe(text: string, input: ExecutionRequirementInput): boolean {
  if (input.hasPreResolvedEvidence) return false;
  if (!hasLocalReadIntent(text)) return false;
  if (!hasConcreteReadableContextTarget(text, input)) return false;
  if (COMMAND_INVOCATION_RE.test(text)) return false;
  // Mutating verbs still go through the stricter tool/action branches below.
  return !ACTION_VERB_RE.test(text);
}

function shouldRequireToolEvidenceByDefault(
  text: string,
  kind: ExecutionRequirementKind,
  families: string[],
): boolean {
  const familySet = new Set(families.map((family) => family.trim().toLowerCase()).filter(Boolean));
  if (familySet.has('unity-mcp') || familySet.has('mcp') || familySet.has('web-search')) return true;
  if (kind === 'tool_required' && familySet.has('shell')
    && /^(?:(?:请你?|帮我|麻烦你?|现在|直接|实际|在(?:当前)?(?:工作区|项目|仓库|目录)(?:里|下)?)\s*)*(?:执行|运行|跑)(?:一下|一遍)?\s*(?:命令\s*)?[：:「“\x60]?\s*(?:npm|npx|node|git|dotnet|powershell|pwsh|cmd|python|py)\s+\S+/iu.test(text)
    && !/(?:怎么|如何|为什么|什么意思|会怎样|会怎么样|会发生什么|的作用|的原理|需要什么|要不要|是否|吗[？?。]?$)/u.test(text)) return true;
  if (kind === 'artifact_required' && /(截图|截个图|截一张|截屏|图片|图像|game\s*(?:view|视角)|scene\s*view|screenshot|capture)/iu.test(text)) {
    return true;
  }
  return false;
}

export function isFeishuStickerMessageKind(messageKind?: string): boolean {
  return messageKind === 'feishu_sticker_unknown'
    || messageKind === 'feishu_sticker_known'
    || messageKind === 'feishu_sticker_image';
}

function isGeneratedFeishuStickerSemanticEvent(text: string): boolean {
  return /file_key=/i.test(text)
    && /飞书表情包/u.test(text)
    && /(尚未标注语义|已记录语义)/u.test(text);
}

function normalizeAffirmativeActionText(text: string): string {
  const screenshotNormalized = text
    .replace(SCREENSHOT_SUFFIX_EXTERNAL_LABEL_RE, '截图')
    .replace(SCREENSHOT_PREFIX_EXTERNAL_LABEL_RE, '截图');
  const actionSource = screenshotNormalized
    .split(ACTION_SCOPE_RESET_RE)
    .map((segment) => segment.replace(NEGATED_TARGET_ATTRIBUTE_RE, (attribute) => (
      attribute.match(EXTERNAL_TARGET_LABEL_RE)?.[0] || ''
    )))
    .join('\n');

  // 逐动作维护局部极性：否定可覆盖紧随动作，转向后重置，双重否定恢复为肯定。
  let normalized = '';
  let cursor = 0;
  let previousActionEnd = 0;
  let inheritedNegation: boolean = false;

  for (const match of actionSource.matchAll(ACTION_SIGNAL_GLOBAL_RE)) {
    const action = match[0];
    const offset = match.index ?? 0;
    const betweenActions = actionSource.slice(previousActionEnd, offset);
    if (ACTION_SCOPE_RESET_RE.test(betweenActions)) inheritedNegation = false;

    const localScope = (betweenActions.split(ACTION_SCOPE_RESET_RE).at(-1) || '')
      .replace(NEGATED_TARGET_ATTRIBUTE_RE, '');
    const doubleNegation = DOUBLE_NEGATION_SCOPE_RE.test(localScope);
    const localNegation = !doubleNegation
      && (LOCAL_NEGATION_MODAL_RE.test(localScope) || DIRECT_NEGATION_PREFIX_RE.test(localScope));
    const actionNegated: boolean = doubleNegation ? false : localNegation || inheritedNegation;

    normalized += actionSource.slice(cursor, offset);
    if (!actionNegated) normalized += action;
    cursor = offset + action.length;
    previousActionEnd = cursor;
    inheritedNegation = actionNegated;
  }

  normalized += actionSource.slice(cursor);
  return normalized.replace(new RegExp(ACTION_SCOPE_RESET_RE.source, 'gu'), '\n');
}

function hasExplicitExternalToolAction(actionText: string): boolean {
  // 只对肯定动作判断：截图标签和否定子句已在统一归一化入口剥离。
  return EXTERNAL_MUTATION_ACTION_RE.test(actionText)
    || EXTERNAL_READ_STATE_RE.test(actionText)
    || EXPLICIT_EXTERNAL_READ_INVOCATION_RE.test(actionText);
}

function normalizeImageOutputActionText(actionText: string): string {
  return actionText.split('\n').filter((segment) => {
    if (!IMAGE_OUTPUT_REQUEST_RE.test(segment)) return true;
    const request = segment.trim().replace(/^(?:(?:请|请问|帮我|给我|麻烦你|能不能|可以)\s*)+/u, '');
    return !EXPLANATION_RE.test(request) && !HOW_TO_IMAGE_QUERY_RE.test(request) && !ENGLISH_IMAGE_OUTPUT_NEGATION_RE.test(request);
  }).join('\n');
}

function normalizeFileOutputActionText(actionText: string): string {
  return actionText.split('\n').filter(segment => {
    if (!FILE_OUTPUT_REQUEST_RE.test(segment)) return true;
    const request = segment.trim().replace(/^(?:(?:请|请问|帮我|给我|麻烦你|能不能|可以)\s*)+/u, '');
    return !EXPLANATION_RE.test(request) && !HOW_TO_FILE_QUERY_RE.test(request);
  }).join('\n');
}

// Apply advice scope per clause: "教我创建文件，然后帮我创建 real.txt" still
// contains a real action. A question can never stand in for an assistant claim.
function isAdviceOnly(text: string): boolean {
  const clauses = text.normalize('NFKC').split(ACTION_SCOPE_RESET_RE).map(item => item.trim()).filter(Boolean);
  const asksForAdvice = (clause: string) =>
    /^(?:(?:请问|请|麻烦你|能否|可以|能不能|帮我|只需|只要|只|先|你)\s*)*(?:教我|教一下|讲讲|讲解|解释|告诉我(?:怎么|如何|怎样)|怎么|怎样|如何|给(?:我)?(?:一个|一份)?(?:教程|方案|计划)|(?:制定|列出|写)(?:一个|一份)?(?:方案|计划)|how\s+(?:can|do|to)\b)/iu.test(clause)
    || /(?:的方法|的步骤|的教程|怎么做|需要什么权限|需要哪些权限|有什么区别|是什么意思|的(?:实施)?方案|的(?:实施)?计划)$/u.test(clause);
  return clauses.some(asksForAdvice) && clauses.every(clause => asksForAdvice(clause)
    || /^(?:先)?(?:不要|不用|别|无需|不必|只需|仅需|只要)(?:实际|真的|直接)?(?:执行|操作|创建|写入|修改|运行|讲解|说明)/u.test(clause)
    || !/(?:帮我|请你|实际|直接|运行|执行|读取|查看|检查|列出|查询|搜索|生成|创建|新建|编辑|修改|写入|替换|保存|导出|发给|上传|截图|画图|做图|出图|删除|安装|启动|重启|打开)/u.test(clause));
}

/** Inspect only the visible answer. Bare action verbs describe instructions,
 * not execution. Reject false success even if a later step explicitly failed. */
export function hasAssistantExecutionClaim(answer: string): boolean {
  const visible = answer.replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60/gu, '').replace(/\x60[^\x60\n]*\x60/gu, '');
  return visible.split(/[，,。；;！？!?\n]+/u).some(raw => {
    const clause = raw.replace(/^\s*(?:[-*>#]+\s*)*/u, '').trim();
    if (/^(?:如果|假如|当你|比如|例如|示例|假设|等你|你可以|执行后|完成后|运行后|成功后|若|待你|when\b|if\b)/iu.test(clause)) return false;
    return /(?:^|[：:\s，。]|我|这边|本轮|文件|文档|图片|截图|命令|任务|脚本|操作|请求|结果|附件)(?:已(?:经)?|成功|刚刚|正在)(?:为你|帮你|替你|给你|按要求|顺利|成功|实际|直接|全部|在.{1,36}?(?=创建|生成|写入|保存))*(?:执行|完成|创建|生成|新建|写入|保存|上传|下载|安装|导入|导出|启动|停止|重启|提交|关机|删除|修改|发送|读取|查看|检查|截图|截取|处理|运行|更新|发出|搞定)|(?:生成|创建|新建|写入|上传|下载|安装|导入|导出|保存|执行|提交|修改|发送|截图|处理)(?:文件|文档|图片|任务|命令|脚本|附件)?(?:成功|完成|好了|了)|(?:文件|文档|图片|截图|附件)(?:已|已经)(?:就绪|准备好|发给|发到)|^(?:我(?:帮你|为你)?)?(?:搞定了|完成了|已完成|已执行)|\b(?:i|we)(?:'ve|\s+have)?\s+(?:created|saved|generated|uploaded|sent|ran|executed|deleted|modified)\b/iu.test(clause);
  });
}

function asksToCreateNamedDocumentAttachments(actionText: string): boolean {
  const clauses = actionText.split('\n').map(clause => clause.trim());
  const deliveryIndex = clauses.findIndex(clause => NAMED_DOCUMENT_ATTACHMENT_RE.test(clause));
  if (deliveryIndex < 0) return false;
  return clauses.slice(0, deliveryIndex).some(clause => {
    const request = clause.replace(/^(?:(?:请问|请|帮我|给我|麻烦你|能不能|可以)\s*)+/u, '');
    return !EXPLANATION_RE.test(request) && !HOW_TO_FILE_QUERY_RE.test(request) && NAMED_DOCUMENT_OUTPUT_RE.test(request);
  });
}

/** A natural-language candidate still needs a tool-free Provider decision and an independent Owner approval. */
export function isCurrentProjectPull(text: string): boolean {
  return text.length < 100 && /^(?:(?:请你?|帮我|给我|麻烦你?|直接|现在|执行|运行|把|将|当前|这个|项目|工作区|仓库|代码|的)\s*)*(?:(?:git\s+)?pull(?:\s*--ff-only)?|拉取)(?:\s*(?:一下|到|至|当前|远端|远程|最新|的|代码|版本|分支|更新|仓库))*[。！!]?$/iu.test(text.trim());
}

// A read probe is a routing hint, not a veto on a separate edit. Only the
// original request is inspected here; no history, tool output or model text.
export function isDevelopmentRequest(text: string, kind: ExecutionRequirementKind): boolean {
  if (kind === 'input_evidence_required') return false;
  const request = text.normalize('NFKC').trim()
    .replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|^>.*$/gmu, '')
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|\x60[^\x60\n]*\x60/gu, '…');
  if (/^(?:请问|请你?|帮我|麻烦你?)?(?:教我|讲解|举例|演示|怎么|如何|怎样|告诉我怎么|解释一下如何|解释一下怎么|我想知道|如果|假设|例如|示例)/u.test(request)
    && !/(?:然后|接着|随后|再|[，,。；;])\s*(?:帮我|请你|直接|实际)/u.test(request)) return false;
  // These constraints limit a different operation or its scope. Keep them in
  // the actual prompt, but don't let "不要提交" itself count as an edit or veto one.
  const intent = request.replace(/(?:请勿|不要|不用|无需|不许|禁止|别|不必|不)(?:再|自动|直接)?(?:(?:git\s*)?(?:提交|推送|commit\b|push\b)(?:(?:和|或|、)推送)?|(?:改动?|修改|编辑|动)(?:任何)?(?:无关|其他|其它)(?:的)?(?:文件|代码|模块|内容|部分))(?=\s*(?:[，,。；;！!?\n]|$))/giu, '')
    .replace(/\b(?:do not|don't|without|never)\s+(?:commit(?:ting)?|push(?:ing)?)\b/giu, '');
  if (/(?:只读(?!模式(?:的)?\s*(?:bug|问题|错误|故障))|只(?:看|查|分析|检查|解释|回答|讲解)|(?:只|仅)(?:需|要|需要)?(?:给|出|做|提供)?我?(?:一个|一份|个)?(?:方案|计划|建议|思路|分析|检查|说明)|先(?:给我?|做|出)(?:个|一份)?(?:方案|计划)|仅供参考|不要做任何)/iu.test(intent)
    || /(?:请勿|不要|不用|无需|不许|禁止|别|不必|不能|不允许|暂不|先不|不)(?:对[^，,。；;!?\n]{1,24}?(?:进行|做))?(?:实际|直接|真的|再|擅自|做任何|任何|进行|去){0,3}(?:动|改|写|删|操作|执行|编辑|修改|创建|运行|构建|编译|跑|修|更新|重构|更改|提交|拉取|安装|优化|实现|开发|落实|实施|替换|保存|新增|添加|加|调整|解决)/u.test(intent)
    || /\b(?:read[- ]only|(?:do not|don't|never|without)\s+(?:edit|chang|writ|run|install|modif|fix|implement)|explain how|what is|how (?:to|can|do|should)\b)/iu.test(intent)) return false;
  const clauses = intent.split(/[，,。；;！!\n]+|然后|接着|随后|并且|再(?=帮我|修|改|优化|解决|实现|构建|编译|跑|重构|执行|把|给)|并(?=修|改|优化|解决|实现|构建|编译|重构|执行)/u);
  return clauses.some(clause => {
    const action = clause.trim().replace(/^(?:(?:请你?|麻烦你?|帮我|给我|先|再|直接|现在)\s*)+/u, '');
    if (!action || /^(?:不改|不动|请勿|不要|不用|无需|禁止|别|查看|查一下|看看|看一下|查询|检查|核对|列出|读取|搜索|分析|解释|说明|介绍|讲一下|总结|举例|演示|问问|你是|谁是|谁开发|教我|告诉我|请问|问一下|是否|能否|能不能|可以|如果|假设|比如|what\b|why\b|explain\b|show\b|check\b|list\b|git\s+(?:log|show|diff|status)\b)/iu.test(action)
      || /(?:[?？]|怎么|怎样|为何|为啥|为什么|如何|是否|能不能|可不可以|有哪些|什么原因|是什么意思|需要什么权限|教程|仅供参考|给我方案|有什么区别|能否|提交(?:记录|历史|日志)|(?:了吗|了没|没有|吗|么|呢|步骤|的方法|的方案|的计划|的历史|的记录|成功了|完成了)$)/u.test(action)
      || isAdviceOnly(action)) return false;
    if (kind === 'artifact_required') return true;
    if (/^(?:改|改动|修|补|加|删|写)\s*(?:当前项目|项目里|代码|README\b|[\w./\\-]+\.(?:md|ts|tsx|js|cs|json|txt)\b)/iu.test(action)) return true;
    if (/^(?:(?:按照?|依照)(?:你|我|之前|刚才)?的?(?:计划|方案)(?:来)?(?:实施|执行|实现|落实|做)|(?:给|为).{1,48}(?:按钮|组件|页面|界面|模块|代码|方法|函数).{0,8}(?:加|补|添加|新增)|(?:加|补|新增|添加)(?:一行|个|一条|一些)?(?:日志|埋点|断言|单测)|(?:把|将).{1,60}(?:换成|换为|改成|改为)|(?:解决|修复|修好|优化|调整|改进).{0,48}(?:问题|报错|错误|bug|界面|页面|代码|性能|样式|按钮|布局|逻辑|功能|动画|体验|模块|流程))/iu.test(action)) return true;
    return hasDevelopmentAction(action, kind === 'tool_required');
  });
}

function hasDevelopmentAction(text: string, explicitTool: boolean): boolean {
  if (!explicitTool && !LOCAL_TARGET_RE.test(text)
    && !/(?:修复|修好|修一下|修个|改一下|改下|改成|改为|改掉|重构|代码|功能|补丁|组件|接口|单测|测试|构建|编译|打包|bug|报错|脚本|工程|模块|页面|样式|分支|命令|依赖|直接做|按方案实施|继续实现|\b(?:fix|implement|refactor|build|compile|npm|dotnet|pytest|cargo|cmake|git|lint|mkdir|touch)\b)/iu.test(text)) return false;
  return isCurrentProjectPull(text)
    || /(?:把.{1,60}(?:改|换|改造|拆|合并|迁移|移到|挪到)|(?:修|改|写|补|加|跑|做)(?:一遍|一版|个|下|一下|一轮|好|掉|完|上|齐|这|这里|这个|这个项目)|(?:单测|回归测试|跑通|重新构建|编译一下|落到代码|按方案实施|直接做|继续实现|打个包)|\b(?:rebuild|patch|migrate|format|lint|scaffold|compile|generate|remove|delete|replace|install|upgrade|make|pytest|cmake)\b)/iu.test(text)
    || /(?:修改|改下|改一下|改成|改为|改掉|编辑|调整|落地|实现|应用补丁|新增|添加|补上|补齐|加上|修复|修好|修下|修一下|优化|重构|写入|写个|写一|开发|删掉|删除|移动|复制|重命名|新建|创建|生成|更新|替换|保存|导出|构建|编译|打包|重建|安装|跑测|跑.{0,4}测试|运行.{0,4}测试|执行.{0,4}测试|提交|切换分支|截图|截个图|截一张|出图|绘制|制作|[a-z]+-item\b|\b(?:build|test|fix|implement|refactor|edit|create|update|rename|write|apply|mkdir|touch|mv|cp|git\s+(?:add|commit|switch|checkout|merge)|(?:pnpm|npm|yarn|dotnet|cargo|go)\s+(?:run|test|build))\b)/iu.test(text);
}

function classifyExecutionRequirementInternal(
  input: ExecutionRequirementInput,
  options: { respectStrictToolRouting: boolean },
): ExecutionRequirement {
  const text = (input.userText || '').trim();

  if (isFeishuStickerMessageKind(input.messageKind) || isGeneratedFeishuStickerSemanticEvent(text)) {
    return NONE_REQUIREMENT;
  }

  const inputEvidence = describeInputEvidence(input.files);
  if (!inputEvidence.length && isAdviceOnly(text)) return NONE_REQUIREMENT;
  if (!inputEvidence.length && isCurrentProjectPull(text)) {
    return { ...makeExecutionRequirement('tool_required', 'current repository pull needs verified execution', ['shell']), strictToolEvidence: true };
  }
  const imageEvidence = inputEvidence.filter((item) => item.kind === 'image');
  const fileEvidence = inputEvidence.filter((item) => item.kind === 'file');
  const affirmativeActionText = normalizeFileOutputActionText(normalizeImageOutputActionText(normalizeAffirmativeActionText(text)));
  // 产物生成的解释和否定片段不能再从后面的通用工具词分支重新触发。
  const imageOutputRequested = IMAGE_OUTPUT_REQUEST_RE.test(text);
  const suppressedImageOnly = imageOutputRequested && !IMAGE_OUTPUT_REQUEST_RE.test(affirmativeActionText)
    && !ACTION_SCOPE_RESET_RE.test(text.replace(/[，,。；;！？!?\n]+$/u, ''))
    && !affirmativeActionText.match(ACTION_SIGNAL_GLOBAL_RE) && !COMMAND_INVOCATION_RE.test(affirmativeActionText);
  const toolRequestText = suppressedImageOnly ? ''
    : imageOutputRequested || FILE_OUTPUT_REQUEST_RE.test(text) ? affirmativeActionText : text;
  if (!text && imageEvidence.length === 0) return NONE_REQUIREMENT;

  const asksForExternalExecution = TOOL_REQUIRED_RE.test(toolRequestText) || (TOOL_DOMAIN_RE.test(toolRequestText) && INSPECTION_ACTION_RE.test(toolRequestText));
  const referencesFileAttachment = fileEvidence.length > 0 && ATTACHED_FILE_REFERENCE_RE.test(text);
  if (referencesFileAttachment && !asksForExternalExecution
    && !INPUT_ARTIFACT_ACTION_RE.test(affirmativeActionText)
    && !affirmativeActionText.split('\n').some(segment => hasLocalReadIntent(segment)
      && (EXPLICIT_WORKSPACE_READ_TARGET_RE.test(segment) || (PATH_LIKE_TARGET_RE.test(segment) && !ATTACHED_FILE_REFERENCE_RE.test(segment))))) {
    const referencedInput = inputEvidence.filter((item) => item.kind === 'file' || item.kind === 'image');
    return makeExecutionRequirement('input_evidence_required', 'request depends on provider-accepted structured input evidence', [], {
      kinds: [...new Set(referencedInput.map(item => item.kind))], ids: referencedInput.map(item => item.id),
    });
  }

  if ((imageEvidence.length > 0 || (referencesFileAttachment && ARTIFACT_RE.test(affirmativeActionText)))
    && INPUT_ARTIFACT_ACTION_RE.test(affirmativeActionText)) {
    return makeExecutionRequirement(
      'artifact_required',
      'request asks to create or modify an output artifact from structured input evidence',
      inferToolFamilies(text, input.files),
    );
  }

  if (
    imageEvidence.length > 0
    && READ_ONLY_IMAGE_ANALYSIS_RE.test(text)
    && !hasExplicitExternalToolAction(affirmativeActionText)
  ) {
    return makeExecutionRequirement(
      'input_evidence_required',
      'request depends on provider-accepted structured input evidence',
      [],
      {
        kinds: ['image'],
        ids: imageEvidence.map((item) => item.id),
      },
    );
  }

  if (imageEvidence.length > 0 && !asksForExternalExecution) {
    return makeExecutionRequirement(
      'input_evidence_required',
      'request depends on provider-accepted structured input evidence',
      [],
      {
        kinds: ['image'],
        ids: imageEvidence.map((item) => item.id),
      },
    );
  }

  if (input.memoryIntentHandled) {
    return NONE_REQUIREMENT;
  }

  if (input.memoryPlan?.intent === 'explicit_recall') {
    return NONE_REQUIREMENT;
  }

  if (MEMORY_RECALL_RE.test(text) && !LOCAL_TARGET_RE.test(text) && !TOOL_REQUIRED_RE.test(text)) {
    return NONE_REQUIREMENT;
  }

  if (DEFERRED_REMINDER_INTENT_RE.test(text)) {
    return NONE_REQUIREMENT;
  }

  // A process status question does not ask to connect to the editor or dispatch a Unity action.
  if (inputEvidence.length === 0 && isUnityEditorStatusQuestion(text)) {
    return makeExecutionRequirement('tool_required', UNITY_EDITOR_STATUS_REASON, ['shell']);
  }

  if (IMAGE_OUTPUT_REQUEST_RE.test(affirmativeActionText)) {
    return makeExecutionRequirement(
      'artifact_required',
      'request asks to create an image output artifact',
      inferToolFamilies(affirmativeActionText, input.files),
    );
  }

  if (FILE_OUTPUT_REQUEST_RE.test(affirmativeActionText) || asksToCreateNamedDocumentAttachments(affirmativeActionText)) {
    return makeExecutionRequirement('artifact_required', 'request asks to create a file output artifact',
      [...new Set(['artifact', ...inferToolFamilies(affirmativeActionText, input.files)])]);
  }

  // An explicit edit of a named workspace text file needs action evidence even
  // with strict routing off. Editing in place and sending an attachment differ.
  const editRequest = text.replace(/^(?:(?:请问|请|帮我|麻烦你|能不能|可以)\s*)+/u, '');
  if (input.workingDirectory && !inputEvidence.length && WORKSPACE_TEXT_FILE_RE.test(affirmativeActionText)
    && WORKSPACE_TEXT_EDIT_RE.test(affirmativeActionText)
    && !EXPLANATION_RE.test(editRequest) && !WORKSPACE_TEXT_EDIT_ADVICE_RE.test(editRequest)
    && !hasExplicitExternalToolAction(affirmativeActionText) && !COMMAND_INVOCATION_RE.test(affirmativeActionText)
    && !FILE_DELIVERY_ACTION_RE.test(affirmativeActionText)
    && !inferToolFamilies(affirmativeActionText).some(family => !['filesystem', 'tool'].includes(family))) {
    return makeExecutionRequirement('tool_required', 'request asks to edit a named workspace text file', ['filesystem', 'text-edit']);
  }

  if (shouldUseLowRiskLocalProbe(text, input)) {
    return makeExecutionRequirement(
      'local_read_required',
      'low-risk readable context target is available for proactive inspection',
      ['shell', 'read', 'search'],
    );
  }

  if (EXPLANATION_RE.test(text) && !hasLocalReadIntent(text) && !TOOL_REQUIRED_RE.test(text)) {
    return NONE_REQUIREMENT;
  }

  const asksForCurrentToolState = TOOL_DOMAIN_RE.test(toolRequestText) && INSPECTION_ACTION_RE.test(toolRequestText);

  if (NAME_LOOKUP_RE.test(text) && !hasLocalReadIntent(text) && !ACTION_VERB_RE.test(text) && !asksForCurrentToolState) {
    return NONE_REQUIREMENT;
  }

  if (TOOL_REQUIRED_RE.test(toolRequestText) || asksForCurrentToolState) {
    const kind = ARTIFACT_RE.test(toolRequestText) ? 'artifact_required' : 'tool_required';
    const families = inferToolFamilies(toolRequestText, input.files);
    if (
      options.respectStrictToolRouting
      && !strictToolRoutingEnabled()
      && !shouldRequireToolEvidenceByDefault(toolRequestText, kind, families)
    ) {
      return NONE_REQUIREMENT;
    }
    const requirement = makeExecutionRequirement(
      kind,
      'request asks for a concrete tool, MCP, file, command, or artifact action',
      families,
    );
    return requirement;
  }

  if (hasLocalReadIntent(text) && (LOCAL_TARGET_RE.test(text) || !!input.workingDirectory)) {
    if (input.hasPreResolvedEvidence) return NONE_REQUIREMENT;
    if (options.respectStrictToolRouting && !strictToolRoutingEnabled()) {
      return NONE_REQUIREMENT;
    }
    const requirement = makeExecutionRequirement(
      'local_read_required',
      'request asks for factual local filesystem or workspace information',
      ['shell', 'read', 'search'],
    );
    return requirement;
  }

  return NONE_REQUIREMENT;
}

export function classifyExecutionRequirement(input: ExecutionRequirementInput): ExecutionRequirement {
  return classifyExecutionRequirementInternal(input, { respectStrictToolRouting: true });
}

function inferToolFamilies(text: string, files?: FileAttachment[]): string[] {
  const families = new Set<string>();
  if (/unity|unitymcp|unity mcp|prefab|预制体|场景|节点|game\s*(?:view|视角)|scene\s*view/iu.test(text)) families.add('unity-mcp');
  if (/mcp/iu.test(text)) families.add('mcp');
  if (/blender/iu.test(text)) families.add('blender');
  if (/截图|截个图|截一张|图片|图像/iu.test(text) || IMAGE_OUTPUT_REQUEST_RE.test(text) || (files?.length || 0) > 0) families.add('artifact');
  if (/文件|文档|目录|文件夹|项目|仓库|路径|读取|查看|列出|搜索|写入|保存|删除|移动|复制|修改|替换/iu.test(text)) families.add('filesystem');
  if (/powershell|pwsh|cmd\s*\/c|node\s+-|python|py\s+-|npm|npx|dotnet|git\s+|运行|执行|命令|启动|停止|重启|安装|发布/iu.test(text)) families.add('shell');
  if (families.size === 0) families.add('tool');
  return Array.from(families);
}

export function buildExecutionRequirementPrompt(requirement: ExecutionRequirement): string {
  if (requirement.kind === 'none') return '';
  if (requirement.kind === 'input_evidence_required') {
    const kinds = requirement.requiredInputEvidenceKinds?.join(', ') || 'input';
    const ids = requirement.requiredInputEvidenceIds?.join(', ') || 'unknown';
    return [
      'Structured input evidence requirement for this turn:',
      `- Requirement: ${requirement.kind}.`,
      `- Reason: ${requirement.reason}.`,
      `- Required input evidence kinds: ${kinds}.`,
      `- Required input evidence IDs: ${ids}.`,
      '- Base the answer on the attached evidence actually supplied to this provider.',
      '- If the input evidence is unavailable or unreadable, reply with "未完成：" and the concrete input blocker instead of guessing from filenames or history.',
    ].join('\n');
  }
  const families = requirement.requiredToolFamilies.length
    ? requirement.requiredToolFamilies.join(', ')
    : 'appropriate tool';
  const localReadGuidance = requirement.kind === 'local_read_required'
    ? [
      '- Working-directory and path values already present in routing metadata are context only, not successful tool evidence.',
      '- For a current-directory question, call an available shell/current-directory tool (for example Get-Location on PowerShell or pwd on POSIX) in the supplied workspace, then answer from that result.',
    ]
    : [];
  if (requirement.reason === UNITY_EDITOR_STATUS_REASON) {
    return [
      'This is a read-only Unity Editor process status question for the bound project.',
      '- Verify with a narrow, authorized process check. Seeing a Unity process without a project match does not confirm the bound project.',
      '- Report only the verified status or say it could not be confirmed. Do not output process arguments, local paths, or unrelated host data.',
      '- A running process is not evidence that MCP is connected. Do not start, restart, or operate Unity or MCP for this question.',
    ].join('\n');
  }
  if (requirement.strictToolEvidence === false) {
    return [
      'Execution evidence preference for this turn:',
      `- Requirement: ${requirement.kind}.`,
      `- Reason: ${requirement.reason}.`,
      `- Preferred tool families: ${families}.`,
      ...localReadGuidance,
      '- Prefer a real tool when it is available.',
      '- If the preferred tool path is unavailable, you may still answer using the best available model knowledge, but do not claim that a tool succeeded.',
      '- When possible, include source names, dates, and uncertainty instead of fabricating tool evidence.',
    ].join('\n');
  }
  return [
    'Execution evidence requirement for this turn:',
    `- Requirement: ${requirement.kind}.`,
    `- Reason: ${requirement.reason}.`,
    `- Required tool families: ${families}.`,
    ...localReadGuidance,
    '- You must call an appropriate real tool before answering with local facts or completion claims.',
    '- Do not answer from memory, guesses, examples, or prior screenshots when the request asks for current local state.',
    '- If the required tool path is unavailable, answer with "未完成：" followed by the concrete blocker and the attempted tool path.',
  ].join('\n');
}

export function buildNoEvidenceRetryPrompt(requirement: ExecutionRequirement): string {
  if (requirement.kind === 'input_evidence_required') {
    return [
      'The previous attempt did not confirm provider acceptance of the required structured input evidence.',
      `Required input evidence IDs: ${(requirement.requiredInputEvidenceIds || []).join(', ') || 'unknown'}.`,
      'Retry with a provider that supports the required input evidence. Do not infer content from filenames, metadata, memory, or nearby messages.',
      'If the input cannot be accepted, reply only with "未完成：" and the concrete input blocker.',
    ].join('\n');
  }
  const localReadGuidance = requirement.kind === 'local_read_required'
    ? [
      'Working-directory and path values already present in routing metadata are context only, not successful tool evidence.',
      'For a current-directory question, call an available shell/current-directory tool now (for example Get-Location on PowerShell or pwd on POSIX) in the supplied workspace.',
    ]
    : [];
  return [
    'No successful tool result was detected in the previous attempt.',
    `This request still requires execution evidence: ${requirement.kind}.`,
    ...localReadGuidance,
    'Retry now by calling the required real tool first. Do not provide a factual local answer without a successful tool result.',
    'If you cannot call the tool, reply only with "未完成：" and the concrete blocker.',
  ].join('\n');
}

export function requiresSuccessfulToolEvidence(requirement: ExecutionRequirement): boolean {
  return requirement.kind !== 'none' && requirement.strictToolEvidence !== false;
}

function normalizeToolEvidenceName(name: string): string {
  return name.trim().toLowerCase();
}

function hasUnityMcpToolEvidence(toolNames: string[]): boolean {
  return toolNames.some((name) => {
    const normalized = normalizeToolEvidenceName(name);
    return normalized === 'jsontool:unity_mcp_execute_code'
      || /^mcp__(?:unity[-_]?mcp|mcp[-_]?for[-_]?unity)__[\w.-]+$/u.test(normalized)
      || /^(?:manage_camera|manage_scene|manage_asset|manage_gameobject|find_gameobjects)$/u.test(normalized);
  });
}

function hasMcpToolEvidence(toolNames: string[]): boolean {
  return toolNames.some((name) => {
    const normalized = normalizeToolEvidenceName(name);
    return normalized.includes('jsontool:mcp_call')
      || normalized.includes('mcp')
      || /(^|[:/._-])(web_search|search|fetch|query)(?:$|[:/._-])/.test(normalized);
  });
}

function hasRequiredToolFamilyEvidence(
  requirement: ExecutionRequirement,
  evidence: { successfulToolResultCount: number; toolNames?: string[]; successfulToolNames?: string[] },
): boolean {
  if (evidence.successfulToolResultCount <= 0) return false;
  const toolNames = evidence.successfulToolNames ?? evidence.toolNames ?? [];
  if (evidence.successfulToolNames && !toolNames.length) return false;
  if (requirement.reason === UNITY_EDITOR_STATUS_REASON) {
    // This aggregate has no per-family success counts. Accept a successful result
    // only when all observed tool names are process-check-capable Shell tools.
    return toolNames.length > 0 && toolNames.every((name) =>
      /^(?:bash|shell|shell_command|powershell|jsontool:shell)$/iu.test(normalizeToolEvidenceName(name)),
    );
  }
  const families = new Set(requirement.requiredToolFamilies.map((family) => family.trim().toLowerCase()).filter(Boolean));
  if (families.has('unity-mcp')) return hasUnityMcpToolEvidence(toolNames);
  if (families.has('mcp') || families.has('web-search')) return hasMcpToolEvidence(toolNames);
  if (families.has('text-edit')) return toolNames.some(name =>
    /^(?:edit|multiedit|write|apply_patch|jsontool:edit_file|jsontool:write_file)$/iu.test(name.trim()));
  if (requirement.kind === 'tool_required' && families.has('shell')) return toolNames.some(name =>
    /^(?:bash|shell|shell_command|powershell|jsontool:shell|jsontool:shell_artifact)$/iu.test(name.trim()));
  return true;
}

export function isExecutionEvidenceSatisfied(
  requirement: ExecutionRequirement,
  evidence: {
    successfulToolResultCount: number;
    toolNames?: string[];
    successfulToolNames?: string[];
    acceptedInputEvidenceIds?: string[];
    acceptedInputEvidenceKinds?: InputEvidenceKind[];
  },
): boolean {
  if (requirement.kind === 'input_evidence_required') {
    const acceptedIds = new Set(evidence.acceptedInputEvidenceIds || []);
    const acceptedKinds = new Set(evidence.acceptedInputEvidenceKinds || []);
    const requiredIds = requirement.requiredInputEvidenceIds || [];
    const requiredKinds = requirement.requiredInputEvidenceKinds || [];
    return requiredIds.length > 0
      && requiredIds.every((id) => acceptedIds.has(id))
      && requiredKinds.every((kind) => acceptedKinds.has(kind));
  }
  if (!requiresSuccessfulToolEvidence(requirement)) return true;
  return hasRequiredToolFamilyEvidence(requirement, evidence);
}

function ctiFinalDeclaresArtifacts(responseText: string): boolean {
  const matches = responseText.matchAll(/(?:^|\n)\s*```cti-final\s*\n([\s\S]*?)\n\s*```/gi);
  for (const match of matches) {
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      const images = Array.isArray(record.images) ? record.images : [];
      const files = Array.isArray(record.files) ? record.files : [];
      if (images.some((item) => typeof item === 'string' && item.trim())) return true;
      if (files.some((item) => typeof item === 'string' && item.trim())) return true;
    } catch {
      // Malformed cti-final should not bypass missing-evidence replacement.
    }
  }
  return false;
}

export function hasDeferredBridgeExecutionAction(responseText: string): boolean {
  const matches = responseText.matchAll(/(?:^|\n)\s*```cti-artifact-promote\s*\n([\s\S]*?)\n\s*```/giu);
  const allowedFields = new Set(['artifactId', 'targetProjectId', 'targetRelativePath', 'expectedSha256']);
  for (const match of matches) {
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (Object.keys(parsed as Record<string, unknown>).some((key) => !allowedFields.has(key))) continue;
      parseArtifactPromotionRequest(parsed);
      return true;
    } catch {
      // 无效动作不能推迟工具证据判定。
    }
  }
  return false;
}

export function shouldReplaceWithNoExecutionEvidenceText(
  requirement: ExecutionRequirement,
  evidence: {
    toolResultCount: number;
    successfulToolResultCount: number;
    acceptedInputEvidenceIds?: string[];
    acceptedInputEvidenceKinds?: InputEvidenceKind[];
  },
  responseText: string,
): boolean {
  if (requirement.kind === 'tool_required' && !evidence.toolResultCount && isUnsupportedPermissionClaim(responseText)
    && !hasDeferredBridgeExecutionAction(responseText)) return true;
  if (!requiresSuccessfulToolEvidence(requirement)) return false;
  if (isExecutionEvidenceSatisfied(requirement, evidence)) return false;
  if (hasDeferredBridgeExecutionAction(responseText)) return false;

  if (evidence.toolResultCount === 0 && isUnsupportedPermissionClaim(responseText)) return true;

  if (requirement.kind !== 'input_evidence_required' && ctiFinalDeclaresArtifacts(responseText)) {
    return false;
  }

  if (EXPLICIT_INCOMPLETE_REPLY_RE.test(responseText)) {
    return false;
  }

  if (evidence.toolResultCount > 0 && NEGATIVE_EXECUTION_RESULT_RE.test(responseText)) {
    return false;
  }

  return true;
}

export function isUnsupportedPermissionClaim(answer: string): boolean {
  return /(?:本轮|这轮|当前|目前|现在|会话|环境|沙箱|工作区|项目|目录)(?:的|权限|环境|沙箱|会话|工作区|项目|目录|仍然|还是|仍是|为|是|处于|只有|仅有|被设为|被限制为){0,5}只读(?:模式|权限|状态|环境|沙箱|[，,。；;！!\s]|$)/u.test(answer)
    || /(?:没有|没|缺少|缺乏|不具备|未获得|无)(?:相关|相应|必要|足够|访问|操作|读取|写入|执行|调用|所需的?){0,4}权限|权限(?:不足|不够|受限|不允许)|未授权|未获授权|(?:permission denied|lack (?:the )?permissions?|not authori[sz]ed|no permission)/iu.test(answer);
}

/** A missing-evidence retry is a fresh plan, not a general failure retry. A
 * single dispatch marker is enough to veto it even if the stream ended early. */
export function mayReplanWithoutEvidence(evidence: {
  toolUseCount: number; toolResultCount: number; permissionRequestCount: number;
  replayBlocked?: boolean; noEvidenceRetryAttempted?: boolean;
}): boolean {
  return !evidence.noEvidenceRetryAttempted && !evidence.replayBlocked
    && evidence.toolUseCount === 0 && evidence.toolResultCount === 0 && evidence.permissionRequestCount === 0;
}

export function buildNoExecutionEvidenceText(
  requirement: ExecutionRequirement,
  evidence: {
    toolUseCount: number;
    toolResultCount: number;
    successfulToolResultCount: number;
    toolNames: string[];
    failedToolErrors?: string[];
    acceptedInputEvidenceIds?: string[];
    acceptedInputEvidenceKinds?: InputEvidenceKind[];
    inputEvidenceProvider?: string;
  },
): string {
  if (requirement.reason === UNITY_EDITOR_STATUS_REASON) {
    return '未完成：本轮没能核实当前项目的 Unity 编辑器是否正在运行。';
  }
  if (requirement.kind === 'input_evidence_required') {
    return [
      '未完成：本轮模型执行没有确认接收到所需输入证据。',
      `证据要求：${requirement.kind}`,
      `需要的输入证据：${(requirement.requiredInputEvidenceIds || []).join('、') || '未记录'}`,
      `已接收输入证据：${(evidence.acceptedInputEvidenceIds || []).join('、') || '0'}`,
      `Provider：${evidence.inputEvidenceProvider || '未确认'}`,
    ].join('\n');
  }
  const lines = [
    '未完成：本轮没有检测到真实工具执行成功记录。',
    `证据要求：${requirement.kind}`,
    `原因：${requirement.reason}`,
    `本轮工具证据：tool_use=${evidence.toolUseCount}，tool_result=${evidence.toolResultCount}，成功结果=${evidence.successfulToolResultCount}。`,
  ];
  if (evidence.toolNames.length > 0) lines.push(`工具：${evidence.toolNames.slice(0, 6).join('、')}`);
  if (evidence.failedToolErrors?.length) lines.push(`失败原因：${evidence.failedToolErrors.slice(0, 3).join('；')}`);
  return lines.join('\n');
}
