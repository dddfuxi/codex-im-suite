import type { InboundMessage } from '../types.js';
import type { BridgeStore, MemoryWriteIntentDecision } from '../host.js';
import { isFreshFeishuPrivateUserText } from './mcp-credential-maintenance-policy.js';
import { extractFinalReplyEnvelope } from './delivery-preparation.js';
import { hasAssistantExecutionClaim } from '../execution-requirement.js';

/**
 * Local, negative-only memory classifier. Accept one complete question, optionally
 * followed by a prohibition. Anything ambiguous still needs the normal classifier.
 */
export function classifyStandaloneAdvice(message: InboundMessage, settings: Pick<BridgeStore, 'getSetting'>): MemoryWriteIntentDecision | undefined {
  if (!isFreshFeishuPrivateUserText(message) || message.attachments?.length || message.control
    || message.messageKind || message.callbackMessageId || message.text.length > 100) return;
  // response_only bypasses the Hub's local task router; never opt a local-only
  // conversation into the primary provider by treating it as a tutorial.
  const mode = settings.getSetting('bridge_local_llm_router_mode')?.trim().toLowerCase();
  if (mode === 'local_only' || (mode !== 'hybrid' && mode !== 'codex_only'
    && settings.getSetting('bridge_local_llm_fallback_to_codex') === 'false')) return;
  const raw = message.raw as {
    feishuReplyTo?: unknown; feishuHistoryContext?: unknown; feishuMentions?: unknown[];
    feishuConversationContext?: { replyToMessageId?: string; evidence?: { relation?: string }[] };
    feishuDocRequest?: unknown; feishuStickerLibraryContext?: unknown; feishuAvatarEvidence?: unknown;
    feishuOAuthResume?: unknown; messageKind?: unknown; attachmentDownloadFailed?: boolean; imageDownloadFailed?: boolean;
  } | undefined;
  if (raw?.feishuReplyTo || raw?.feishuHistoryContext || raw?.feishuMentions?.length
    || raw?.feishuDocRequest || raw?.feishuStickerLibraryContext || raw?.feishuAvatarEvidence
    || raw?.feishuOAuthResume || raw?.messageKind || raw?.attachmentDownloadFailed || raw?.imageDownloadFailed
    || raw?.feishuConversationContext?.replyToMessageId
    || raw?.feishuConversationContext?.evidence?.some(item => item.relation === 'native_reply')) return;
  const question = message.text.normalize('NFKC').trim()
    .replace(/[。!?]+$/u, '')
    .replace(/[,;。]\s*(?:请)?(?:不要|不用|无需|不必|别)(?:真的|实际|直接)?(?:操作|执行|创建|新建|修改|生成|运行|写入)(?:文件)?$/u, '')
    .trim();
  // Never remove a second request, a reference, a personal fact, or an execution target.
  const match = /^(?:请问|请|麻烦)?(?:只需|只要|仅|只)?(?:说明一下|告诉我|教我|讲讲|讲解|讲|说一下|说明)?\s*(?:怎么|怎样|如何|什么是)([\p{L}\p{N} +#-]{2,48})$/u.exec(question);
  if (!match) return;
  const topic = match[1].trim();
  if (topic.length < 2 || /^(?:办|做|弄|处理|解决|回事|操作|使用|打开|修复|设置|创建|修改|执行|安装)(?:呢|啊|吗)?$/u.test(topic)
    || /记住|记录|记下|记一|记忆|偏好|喜欢|习惯|以后|默认|每次|提醒|定时|[我你他她它这那]|刚才|之前|上次|刚刚|刚发|上述|上面|上文|前面|前文|上条|上一|前一|继续|接着|根据|参考|照着|按原|原来/u.test(topic)
    || /附件|截图|图片|表情|消息|历史|群聊|私聊|当前|本机|本地|电脑上|工作区|项目|仓库|目录下|最新|实时|今天|现在|状态|失败|报错|错误|不对|不行|还没/u.test(topic)
    || /再|然后|随后|另外|顺便|同时|并|帮|直接|实际|立刻|马上|调用|权限|授权|密码|凭证|密钥|令牌|token|secret|mcp|https?|[a-z0-9]{20,}/iu.test(topic)) return;
  return { action: 'ignore', confidence: 1, reason: 'standalone_advice' };
}

/** Text-only replies cannot select media or reactions. Keep just the channel identity. */
export function standaloneAdviceIdentity(displayName?: string): string {
  const name = displayName?.trim();
  return name ? `飞书助手显示名：${JSON.stringify(name)}。仅被问及底层引擎时提及 Codex。`
    : '你是飞书助手。仅被问及底层引擎时提及 Codex。';
}

/** Rebuild the envelope before any storage, action parsing or implicit file discovery. */
export function standaloneAdviceReply(value: string): string | null {
  const envelope = extractFinalReplyEnvelope(value);
  const visible = (envelope ? envelope.text : value).trim();
  if (!visible || /cti-(?!final\b)|<at\b/iu.test(value) || /cti-final\b/iu.test(visible)
    || hasAssistantExecutionClaim(visible) || (envelope && (envelope.kind !== 'text'
      || envelope.images.length || envelope.files.length || envelope.mentions?.length
      || envelope.mention_targets?.length || envelope.reply_to || envelope.choice_prompt
      || envelope.speech || envelope.speech_action || envelope.singing || envelope.analysis_view
      || envelope.unsupportedInteraction))) return null;
  // Escape backticks at the JSON layer so fenced examples survive verbatim.
  const json = JSON.stringify({ kind: 'text', text: visible, images: [], files: [], reply_mode: 'markdown' });
  return '\x60\x60\x60cti-final\n' + json.replaceAll('\x60', '\\u0060') + '\n\x60\x60\x60';
}
