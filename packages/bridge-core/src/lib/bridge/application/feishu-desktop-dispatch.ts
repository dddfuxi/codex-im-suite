import type { BaseChannelAdapter } from '../channel-adapter.js';
import { canResumeBinding } from '../channel-router.js';
import { getBridgeContext } from '../context.js';
import type { FeishuDesktopProgress, FeishuDesktopSnapshot } from '../host.js';
import type { ChannelBinding, InboundMessage } from '../types.js';
import { isFreshFeishuPrivateUserText } from './mcp-credential-maintenance-policy.js';

type Outcome = FeishuDesktopSnapshot['outcome'];
type Tool = NonNullable<FeishuDesktopSnapshot['tool']>;

function toolCategory(name: string): Tool {
  if (/^mcp(?:$|[.:_-])/iu.test(name)) return 'mcp';
  if (/^(?:read|read_file|list_dir|list_directory|computer\.inspect)$/iu.test(name)) return 'read';
  if (/^(?:edit|write|write_file|edit_file|apply_patch|file_change|multiedit)$/iu.test(name)) return 'edit';
  if (/^(?:shell|bash|powershell|exec_command|shell_command|command_execution)$/iu.test(name)) return 'shell';
  if (/^(?:search|search_files|web_search|websearch|grep|glob)$/iu.test(name)) return 'search';
  return 'other';
}

/** Only this turn owns the writer. The host receives a read-only view, never the event payload. */
function desktopTurn(isCurrent: () => boolean, startedAt: number) {
  let snapshot: FeishuDesktopSnapshot = { stage: 'received', outcome: 'pending', delivery: 'pending',
    startedAt, updatedAt: startedAt, succeeded: 0, failed: 0, active: 0 };
  const listeners = new Set<(value: FeishuDesktopSnapshot) => void>();
  const pending = new Map<string, Tool>();
  const progress: FeishuDesktopProgress = Object.freeze({
    current: () => ({ ...snapshot }), isCurrent,
    subscribe(listener: (value: FeishuDesktopSnapshot) => void) {
      if (snapshot.stage !== 'ended' && isCurrent()) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  const update = (change: Partial<FeishuDesktopSnapshot>) => {
    if (snapshot.stage === 'ended') return;
    snapshot = { ...snapshot, ...change, updatedAt: Math.max(snapshot.updatedAt, Date.now()) };
    if (listeners.size && !isCurrent()) listeners.clear();
    for (const listener of [...listeners]) {
      try { void Promise.resolve(listener({ ...snapshot })).catch(() => {}); } catch { /* observer only */ }
    }
    if (snapshot.stage === 'ended') { listeners.clear(); pending.clear(); }
  };
  return {
    progress,
    stage(stage: 'checking' | 'thinking' | 'delivering', outcome: Outcome = 'pending') { update({ stage, outcome }); },
    tool(id: string, name: string, status: 'running' | 'complete' | 'error') {
      if (snapshot.stage === 'ended') return;
      if (status === 'running') {
        if (pending.has(id) || pending.size >= 256) return;
        const tool = toolCategory(name);
        pending.set(id, tool);
        update({ stage: 'tools', outcome: 'pending', tool, active: pending.size });
      } else {
        const tool = pending.get(id);
        if (!tool) return;
        pending.delete(id);
        update({ stage: 'tools', tool, active: pending.size, succeeded: snapshot.succeeded + Number(status === 'complete'),
          failed: snapshot.failed + Number(status === 'error') });
      }
    },
    end(outcome: Outcome, confirmed = false) {
      update({ stage: 'ended', outcome, delivery: confirmed ? 'confirmed' : 'unconfirmed', active: 0 });
    },
    finish(confirmed = false, cancelled = false) {
      this.end(cancelled ? 'cancelled' : snapshot.outcome === 'pending' ? 'incomplete' : snapshot.outcome, confirmed);
    },
  };
}

export type DesktopTurn = ReturnType<typeof desktopTurn>;

/** Keep only the typed request. No quoted context, private links, credentials or control commands. */
function desktopRequestText(input: string): string | undefined {
  const text = input.trim();
  if (!text || text.length > 2_000 || /[\p{Cc}\p{Cf}]/u.test(text.replace(/\r?\n/gu, ''))) return;
  if (/^\/inspect$/iu.test(text)) return '只读电脑巡检';
  if (/^\s*[/!]|^[123]$/mu.test(text)
    || /oauth|(?:access|refresh|device|user|tenant|app)[_-]?(?:token|secret|code)|bearer|cookie|password|passphrase|api[_ -]?key|credential|token|secret|验证码|授权码|设备码|密钥|口令|密码|凭证|令牌|授权回调/iu.test(text)
    || /(?:\b(?:code|state|key|sig|signature)\s*[=:]|-----BEGIN |(?:^|\s)sk-[\w-]{8,})/iu.test(text)) return;
  const projected = text.replace(/https?:\/\/[^\s<>"'，。；！？、）】]+/giu, '[链接]');
  if (/[:][/\\]|\\\\|(?:^|\s)~?\/|(?:feishu\.cn|larksuite\.com)\b|[\w.+-]+@[\w.-]+|\b(?:ou|oc|om|on|cli)_[\w-]+|[A-Za-z0-9_-]{24,}|\d{6,}/iu.test(projected)) return;
  return projected;
}

/**
 * Called only after the inbound claim. The inspection shortcut must use a previously
 * established binding; observing it must never create a session. A pending, rejected or
 * throwing observer has no authority over the original turn, its receipts or its reply.
 */
export function observeFeishuDesktopDispatch(
  adapter: BaseChannelAdapter,
  message: InboundMessage,
  owner: boolean,
  expectedBinding?: ChannelBinding,
  shortcut?: 'access' | 'inspect',
): DesktopTurn | undefined {
  try {
    const { store, feishuDesktopDispatch } = getBridgeContext();
    if (!feishuDesktopDispatch || !owner || adapter.channelType !== 'feishu'
      || !isFreshFeishuPrivateUserText(message) || message.control || message.messageKind
      || message.callbackMessageId !== undefined || message.attachments?.length) return;
    const { userId, chatId } = message.address;
    const raw = message.raw as {
      feishuSender?: { openId?: string; chatType?: string; senderType?: string };
      feishuReplyTo?: { messageId?: string };
      feishuOAuthResume?: unknown;
      messageKind?: unknown;
    } | undefined;
    const sender = raw?.feishuSender;
    const replyToMessageId = raw?.feishuReplyTo?.messageId;
    if (!userId || !/^ou_[\w-]+$/u.test(userId) || !/^oc_[\w-]+$/u.test(chatId) || !/^om_[\w-]+$/u.test(message.messageId)
      || sender?.openId !== userId || sender.senderType !== 'user' || sender.chatType !== 'p2p'
      || raw?.feishuOAuthResume !== undefined || raw?.messageKind !== undefined
      || (raw?.feishuReplyTo !== undefined && (!replyToMessageId || !/^om_[\w-]+$/u.test(replyToMessageId)))
      || !adapter.isRunning() || !adapter.isAuthorized(userId, chatId)) return;
    // Never elevate the legacy single allowed-user fallback to a linked desktop Owner.
    const owners = (store.getSetting('bridge_feishu_owner_users') ?? '').split(/[,\n;|]/u).map(s => s.trim()).filter(Boolean);
    const text = shortcut === 'access' ? '查看当前项目权限' : desktopRequestText(message.text);
    if (owners.length !== 1 || owners[0] !== userId || !text) return;
    const binding = store.getChannelBinding('feishu', chatId);
    if (!binding?.id || !binding.codepilotSessionId || binding.channelType !== 'feishu'
      || binding.chatType !== 'p2p' || binding.chatId !== chatId || !binding.workingDirectory
      || (expectedBinding && (binding.id !== expectedBinding.id || binding.codepilotSessionId !== expectedBinding.codepilotSessionId
        || binding.workingDirectory !== expectedBinding.workingDirectory))
      || !canResumeBinding(binding)) return;
    const session = store.getSession(binding.codepilotSessionId);
    if (!session || session.id !== binding.codepilotSessionId || session.working_directory !== binding.workingDirectory) return;
    const { id, codepilotSessionId, workingDirectory } = binding;
    const isCurrent = () => {
      try {
        const now = getBridgeContext();
        if (now.store !== store || now.feishuDesktopDispatch !== feishuDesktopDispatch
          || !adapter.isRunning() || !adapter.isAuthorized(userId, chatId)
          || store.getSetting('bridge_feishu_enabled') !== 'true') return false;
        const currentOwners = (store.getSetting('bridge_feishu_owner_users') ?? '').split(/[,\n;|]/u).map(s => s.trim()).filter(Boolean);
        const current = store.getChannelBinding('feishu', chatId);
        const originalSession = store.getSession(codepilotSessionId);
        return currentOwners.length === 1 && currentOwners[0] === userId && current?.id === id
          && current.channelType === 'feishu' && current.chatType === 'p2p' && current.chatId === chatId
          && current.codepilotSessionId === codepilotSessionId && current.workingDirectory === workingDirectory
          && originalSession?.id === codepilotSessionId && originalSession.working_directory === workingDirectory
          && canResumeBinding(current);
      } catch { return false; }
    };
    if (!isCurrent()) return;
    const turn = desktopTurn(isCurrent, Date.now());
    void feishuDesktopDispatch.observe({
      userId, chatId, sessionId: session.id, messageId: message.messageId,
      ...(replyToMessageId && !shortcut ? { replyToMessageId } : {}),
      receivedAt: message.timestamp, text, workingDirectory: binding.workingDirectory,
    }, turn.progress).catch(() => { /* The host owns its private failure state. */ });
    turn.stage('checking');
    return turn;
  } catch { /* Never leak the input or observer errors to chat, logs or workflow receipts. */ }
}
