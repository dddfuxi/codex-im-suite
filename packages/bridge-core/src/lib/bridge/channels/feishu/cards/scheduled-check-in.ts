import { getBridgeContext } from '../../../context.js';
import { canUseGroupFeature } from '../../../application/feishu-group-policy.js';

const checkInCallback = /^scheduled-check-in:([a-zA-Z0-9][a-zA-Z0-9_-]{5,80}):([1-9][0-9]{0,15}):([0-9a-f]{64})$/u;

/** Never enqueue a click as a chat turn. Identity comes solely from the SDK envelope. */
export async function handleScheduledCheckIn(
  key: string, event: { context?: { open_chat_id?: string; open_message_id?: string }; operator?: { open_id?: string } },
  authorized: (userId: string, chatId: string) => boolean,
  member: (chatId: string, userId: string, signal: AbortSignal) => Promise<boolean>,
) {
  const info = (content: string) => ({ toast: { type: 'info', content } });
  const denied = () => info('无法核验本轮打卡，请使用原群中最新的打卡卡片。');
  const unavailable = () => info('暂时无法核验群成员或打卡记录，请稍后再点一次。');
  const match = checkInCallback.exec(key);
  const chatId = event.context?.open_chat_id;
  const messageId = event.context?.open_message_id;
  const userId = event.operator?.open_id;
  if (!match || !Number.isSafeInteger(Number(match[2])) || typeof chatId !== 'string' || !/^oc_[a-zA-Z0-9_-]+$/u.test(chatId)
    || typeof messageId !== 'string' || !messageId.trim() || typeof userId !== 'string' || !/^ou_[a-zA-Z0-9_-]+$/u.test(userId)) return denied();
  const deadline = Date.now() + 2200;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const context = getBridgeContext();
    const checkIn = context.scheduledTasks?.checkIn;
    const allowed = () => {
      if (controller.signal.aborted || Date.now() >= deadline || !authorized(userId, chatId) || getBridgeContext() !== context) return false;
      const policy = context.store.getSetting('bridge_feishu_group_policy') || 'open';
      if (policy !== 'open' && !(policy === 'allowlist' && (context.store.getSetting('bridge_feishu_group_allow_from') || '')
        .split(',').some(id => id.trim() === chatId))) return false;
      return canUseGroupFeature({ channelType: 'feishu', chatType: 'group', chatId, userId }, 'tools');
    };
    if (!checkIn || !allowed()) return denied();
    const result = await Promise.race([
      checkIn({ taskId: match[1], version: Number(match[2]), runHash: match[3], chatId, messageId, userId, allowed,
        verifyGroupMember: () => member(chatId, userId, controller.signal) }),
      new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, 2200); }),
    ]);
    if (!result || result.status === 'unverified') return unavailable();
    if (result.status === 'expired') return info('本轮打卡已截止。');
    if (result.status === 'recorded') return { toast: { type: 'success', content: `打卡成功，本轮共 ${result.count} 人。` } };
    if (result.status === 'duplicate') return info(`你已打过卡，本轮共 ${result.count} 人。`);
    return denied();
  } catch { return unavailable(); }
  finally { clearTimeout(timer); controller.abort(); }
}
