import { randomBytes } from 'node:crypto';
import type { FeishuTurnAction } from '../../../application/feishu-turn-actions.js';

export const TURN_ACTION_PREFIX = 'turn-action:';
const MAX_PENDING = 512;
type Pending = {
  action: FeishuTurnAction;
  messageId: string;
  expires: number;
  confirmed: boolean;
};
type Receipt = { chatId: string; userId: string; messageId: string };
const info = (content: string) => ({ toast: { type: 'info', content } });
const unavailable = () => info('此操作已失效或任务状态已变化，请到中控查看。');

function button(key: string, action: FeishuTurnAction, confirmed = false) {
  const label = action.kind === 'cancel' ? '取消本次任务' : confirmed ? '确认补交（可能重复）' : '仅补交未确认项';
  return {
    tag: 'button', type: confirmed ? 'danger' : 'default', size: 'medium',
    text: { tag: 'plain_text', content: label },
    behaviors: [{ type: 'callback', value: { callback_data: key } }],
  };
}

// The registry holds no message content. Nothing from a card value is an identity or a command.
export class FeishuTurnActionRegistry {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly now = Date.now) {}

  clear(): void { this.pending.clear(); }

  close(messageId: string): void {
    for (const [key, item] of this.pending) {
      if (item.messageId === messageId) this.pending.delete(key);
    }
  }

  issue(action: FeishuTurnAction | undefined, chatId: string, sourceMessageId?: string) {
    if (!action || !action.userId || !sourceMessageId || action.sourceMessageId !== sourceMessageId || action.chatId !== chatId) return;
    try {
      if (!action.allowed()) return;
    } catch { return; }
    const now = this.now();
    for (const [key, item] of this.pending) if (item.expires <= now) this.pending.delete(key);
    if (this.pending.size >= MAX_PENDING) return;
    const key = TURN_ACTION_PREFIX + randomBytes(24).toString('hex');
    // Do not register before the actual platform receipt. An unconfirmed card has no authority.
    const expires = now + (action.kind === 'cancel' ? 60 : 15) * 60_000;
    let bound = false;
    return {
      element: button(key, action),
      bind: (messageId: string) => {
        if (!messageId || bound || this.now() >= expires || this.pending.size >= MAX_PENDING) return;
        bound = true;
        this.pending.set(key, { messageId, action, expires, confirmed: false });
      },
    };
  }

  handle(key: string, receipt: Receipt) {
    const item = this.pending.get(key);
    if (!item || item.expires <= this.now()) {
      this.pending.delete(key);
      return unavailable();
    }
    const { action, messageId, confirmed } = item;
    if (messageId !== receipt.messageId || action.chatId !== receipt.chatId || action.userId !== receipt.userId) {
      return info('只有原会话中的任务发起人可以操作。');
    }
    // No await between claiming, revalidating authority and the synchronous Runtime submission.
    this.pending.delete(key);
    try {
      if (!action.allowed()) return unavailable();
      if (action.needsConfirmation && !confirmed) {
        const confirmKey = TURN_ACTION_PREFIX + randomBytes(24).toString('hex');
        this.pending.set(confirmKey, { ...item, confirmed: true, expires: Math.min(item.expires, this.now() + 120_000) });
        return {
          ...info('上次发送结果未知，请先检查会话，再决定是否补交。'),
          card: { type: 'raw', data: {
            schema: '2.0',
            body: { elements: [
              { tag: 'markdown', content: '**上次发送结果未知**\n请先检查会话。补交可能导致重复收到部分内容，不会重新执行任务。确认按钮两分钟内有效。' },
              button(confirmKey, action, true),
            ] },
          } },
        };
      }
      if (!action.submit(confirmed)) return unavailable();
      if (action.kind === 'cancel') return info('已向本次任务发出取消请求。');
      return { ...info('已申请补交，实际送达以回执为准。'),
        card: { type: 'raw', data: { schema: '2.0', body: { elements: [
          { tag: 'markdown', content: '**已申请补交**\n仅处理未确认项。是否送达请查看后续消息或中控任务详情。' },
        ] } } } };
    } catch { return unavailable(); }
  }
}
