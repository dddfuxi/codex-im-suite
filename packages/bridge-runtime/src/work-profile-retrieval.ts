import { createHash } from 'node:crypto';
import { currentWorkProfileRanges } from './work-profile.js';

type Range = { start: number; end: number };
type ProfileIndex = { digest: string; ranges: Range[]; structured: boolean };

// Only offsets survive a call. Never cache questions, evidence text or rendered prompts.
const indexes = new Map<string, ProfileIndex>();
const MAX_PATHS = 16;
const MAX_RANGES_PER_PATH = 2048;

function paragraphs(source: string): Range[] {
  const ranges: Range[] = [];
  let start = 0;
  for (const separator of source.matchAll(/\n(?:[ \t]*\n)+/gu)) {
    ranges.push({ start, end: separator.index! });
    start = separator.index! + separator[0].length;
  }
  ranges.push({ start, end: source.length });
  // Legacy profiles append newer facts at the end. Managed v2 entries are newest first.
  return ranges.reverse();
}

function profileIndex(filePath: string, source: string): ProfileIndex {
  const digest = createHash('sha256').update(source, 'utf8').digest('hex');
  let index = indexes.get(filePath);
  indexes.delete(filePath);
  if (index?.digest !== digest) {
    const entries = currentWorkProfileRanges(source);
    index = { digest, structured: !!entries, ranges: entries ?? paragraphs(source) };
  }
  if (index.ranges.length <= MAX_RANGES_PER_PATH) {
    if (indexes.size >= MAX_PATHS) indexes.delete(indexes.keys().next().value!);
    indexes.set(filePath, index);
  }
  return index;
}

const FOLLOW_UP = /^(?:请|那就|好的?[，, ]*)?(?:继续|接着|接上次|照旧|然后呢|下一步|再来|上一个|这个呢|那个呢|按(?:刚才|之前|上次|上面|原来)的?|continue\b|go on\b)/iu;
const FULL_PROFILE = /^(?:工作档案|工作区档案)$|(?:完整|全部|整个|所有|全文).{0,12}(?:工作档案|工作区档案)|(?:工作档案|工作区档案).{0,12}(?:完整|全部|所有|全文)|(?:full|entire) work(?:space)? profile/iu;
const FILLER = /(?:工作区档案|工作档案|工作区|这个|那个|当前|现在|项目|请问|帮我|一下|怎么|如何|什么|哪里|是否|可以|需要|查看|检查|告诉我|帮忙|一下子|\b(?:the|how|can|please|what|where|is|are|to|in|for|of|this|project|workspace|and|do)\b)/giu;

function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const [word] of query.normalize('NFKC').toLowerCase().replace(FILLER, ' ').matchAll(/[a-z0-9]{2,}|\p{Script=Han}{2,}/gu)) {
    if (/^[a-z0-9]/u.test(word)) terms.add(word);
    else {
      // Adjacent pairs also match project names that a general word segmenter splits apart.
      const chars = Array.from(word);
      for (let i = 1; i < chars.length && terms.size < 48; i++) terms.add(chars[i - 1] + chars[i]);
    }
    if (terms.size >= 48) break;
  }
  return [...terms];
}

/** undefined = use the existing head/tail budget; empty = no relevant evidence. */
export function retrieveWorkProfile(filePath: string, source: string, query: string, budget: number): string | undefined {
  if (!query || FOLLOW_UP.test(query) || FULL_PROFILE.test(query)) return undefined;
  const index = profileIndex(filePath, source);
  if (!index.structured && source.length <= budget) return undefined;
  const terms = queryTerms(query.slice(0, 2048));
  if (!terms.length) return undefined;
  const hits: Array<{ range: Range; score: number; focus: number }> = [];
  for (const range of index.ranges) {
    const text = source.slice(range.start, range.end).toLowerCase();
    let score = 0;
    let focus = 0;
    for (const term of terms) {
      const pos = text.indexOf(term);
      if (pos < 0) continue;
      if (!score) focus = pos;
      score += Math.min(term.length, 8);
    }
    if (score) hits.push({ range, score, focus });
  }
  hits.sort((a, b) => b.score - a.score);
  let result = '';
  for (const { range, score, focus } of hits) {
    if (score * 2 < hits[0].score) break;
    const room = budget - result.length - (result ? 2 : 0);
    const text = source.slice(range.start, range.end);
    if (result && text.length > room) continue;
    if (text.length > room) {
      if (room < 4) return '';
      const from = Math.min(Math.max(0, focus - Math.floor(room / 3)), text.length - room + 2);
      const excerpt = text.slice(from, from + room - 2).replace(/^\p{Cs}|\p{Cs}$/gu, '');
      return (from ? '…' : '') + excerpt + (from + room - 2 < text.length ? '…' : '');
    }
    result += (result ? '\n\n' : '') + text;
  }
  return result;
}
