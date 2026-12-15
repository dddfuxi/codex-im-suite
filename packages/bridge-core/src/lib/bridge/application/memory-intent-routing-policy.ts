import type { MemoryWriteIntentDecision } from '../host.js';

const MEMORY_REQUEST = /(?:记住|记一下|记下来|记入|记着|保存到?记忆|写入记忆|更新记忆|记录下来|以后(?:都|统一|默认)?按)/u;
const NEGATED_MEMORY_REQUEST = /(?:不要|不用|不必|别|无需|无须|禁止).{0,12}(?:记住|记录|保存|写入记忆)/u;
const TASK_CLAUSE = /^(?:(?:请|帮我|麻烦|你|先|再|顺便|也|继续|然后|随后|接着|同时)\s*)*(?:查一下|查一查|检查|核对|检测|查看|看看|读取|搜索|扫描|运行|执行|修复|修改|打开|生成|创建|导出|发送|重发|艾特|截个图|截图)/u;

export function hasExplicitMemoryWriteIntent(text: string): boolean {
  return MEMORY_REQUEST.test(text) && !NEGATED_MEMORY_REQUEST.test(text);
}

/** A specialist's task ambiguity must never become a memory-only turn. */
export function normalizeMemoryIntentForTurn(
  text: string,
  decision: MemoryWriteIntentDecision | null,
): MemoryWriteIntentDecision | null {
  if (!decision || decision.action === 'ignore') return decision;
  const hasCandidate = decision.candidates?.some((item) =>
    Boolean(item.text?.trim() || (item.key?.trim() && item.value?.trim())),
  );
  if ((decision.action === 'clarify' && decision.scope === 'temporary')
    || (!hasExplicitMemoryWriteIntent(text) && !hasCandidate)) {
    return { action: 'ignore', confidence: decision.confidence, reason: 'no_memory_operation_evidence' };
  }
  return decision;
}

/** Memory outcomes are evidence; independent work keeps the primary executor. */
export function isMemoryOnlyTurn(text: string, hasMemoryPreflight: boolean): boolean {
  if (!hasMemoryPreflight) return false;
  return !text.split(/[，,。；;\n]+|(?:然后|随后|接着|并且|同时|顺便)/u)
    .some((clause) => TASK_CLAUSE.test(clause.trim()));
}
