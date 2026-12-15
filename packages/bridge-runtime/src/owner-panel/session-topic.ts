import { safeFeishuPrivateText } from '../feishu-private-text.js';
import { parseStrictJsonObjectText } from '../strict-json-record.js';

export function shortTopic(text: string, limit: number): string {
  const points = Array.from(text);
  return points.length <= limit ? text : points.slice(0, limit - 1).join('').trimEnd() + '…';
}

// Only the stored user turn may supply a subject. Never mine model output, tool
// results, filenames, workflow recovery prompts or the compacted summary.
export function sessionTopic(bytes: Uint8Array): string {
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const record = parseStrictJsonObjectText('{"items":' + raw + '}', 4);
  const items = record.items;
  if (Object.keys(record).length !== 1 || !Array.isArray(items)
    || !items.every(m => m && typeof m.role === 'string' && typeof m.content === 'string')) return '暂无主题';
  let fallback = '暂无主题';
  for (const message of items) {
    if (message.role !== 'user') continue;
    const content: string = message.content;
    if (/^(?:<!--files:|\[\d+ image\(s\) attached\])/u.test(content)) {
      fallback = '附件讨论';
      continue;
    }
    // Check the entire input before shortening. No part of a rejected message
    // may supply a name, even if the sensitive portion is after the first line.
    const safe = safeFeishuPrivateText(content)?.normalize('NFKC');
    if (!safe || /[\\/@<>{}[\]|=~：:\x60\uFFFD]|(?:[a-z\d-]+\.)+[a-z]{2,}\b|(?:\d[\s-]*){6}|(?:电话|邮箱|账号|帐号|银行卡|住址|不公开|勿记录)/iu.test(safe)) continue;
    const line = safe.split(/[\r\n\u2028\u2029]/u, 1)[0].replace(/\s+/gu, ' ').trim()
      .replace(/^(?:麻烦你|请你|请帮我|帮我|能不能帮我|能否帮我|请问)[, ]*/u, '')
      .replace(/[。!?.,; ]+$/u, '');
    if (!/\p{L}/u.test(line) || Array.from(line).length < 2
      || /^(?:确认|确定|继续|好的?|可以|是的?|收到|同意|执行|按计划执行|取消|谢谢|再试一次|没问题|ok|yes|no|中控|打开中控|我的会话|会话列表|切换会话|新建会话)$/iu.test(line)) continue;
    if (/^(?:你好[呀吗]?|在吗|嗨|hello|hi|早上好|晚上好)$/iu.test(line)) {
      if (fallback === '暂无主题') fallback = '日常问候';
      continue;
    }
    return shortTopic(line, 28);
  }
  return items.length ? fallback : '新会话';
}
