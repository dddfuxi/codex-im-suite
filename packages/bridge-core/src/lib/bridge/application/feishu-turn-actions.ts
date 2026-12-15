import type { ChannelBinding, InboundMessage } from '../types.js';
import type { FeishuDeliveryAction, TurnDeliveryLifecycle } from '../host.js';
import { getBridgeContext } from '../context.js';
import { canResumeBinding } from '../channel-router.js';
import { canUseGroupFeature } from './feishu-group-policy.js';

export interface FeishuTurnAction {
  readonly chatId: string;
  readonly userId: string;
  readonly sourceMessageId: string;
  readonly kind: 'cancel' | 'redeliver';
  readonly needsConfirmation: boolean;
  allowed(): boolean;
  submit(confirmed: boolean): boolean;
}

interface TurnAuthority {
  chatId: string; chatType: 'group' | 'p2p'; userId: string; sourceMessageId: string;
  bindingId: string; sessionId: string; workingDirectory: string; role: string | null;
  resolveRole: (msg: InboundMessage) => string | null;
}

function canAct(actor: TurnAuthority, kind: FeishuTurnAction['kind']): boolean {
  const { store } = getBridgeContext();
  const address = { channelType: 'feishu', chatType: actor.chatType, chatId: actor.chatId, userId: actor.userId };
  const binding = store.getChannelBinding('feishu', actor.chatId);
  if (!binding?.active || binding.channelType !== 'feishu' || binding.chatId !== actor.chatId
    || binding.chatType !== actor.chatType || binding.id !== actor.bindingId || binding.codepilotSessionId !== actor.sessionId
    || (binding.workingDirectory || store.getSession(actor.sessionId)?.working_directory) !== actor.workingDirectory
    || !canResumeBinding(binding)
    || actor.role !== actor.resolveRole({ address, messageId: actor.sourceMessageId, text: '', timestamp: Date.now() })) return false;
  if (actor.chatType === 'group') {
    const policy = store.getSetting('bridge_feishu_group_policy') || 'open';
    if (policy === 'disabled' || (policy === 'allowlist' && !(store.getSetting('bridge_feishu_group_allow_from') || '')
      .split(',').map((s) => s.trim()).includes(actor.chatId))) return false;
  }
  return canUseGroupFeature(address, kind)
    && (kind === 'cancel' || canUseGroupFeature(address, 'attachments'));
}

// Capture identifiers only: no request, files, conversation history, provider or card payload enters a pending action.
export function captureFeishuTurnAuthority(message: InboundMessage, binding: ChannelBinding,
  resolveRole: TurnAuthority['resolveRole'], now = Date.now()): TurnAuthority | undefined {
  const { channelType, chatId, chatType, userId } = message.address;
  if (!message.feishuLiveTurnUser || channelType !== 'feishu' || (chatType !== 'group' && chatType !== 'p2p')
    || !chatId || !userId || !message.messageId || !binding.id || !binding.codepilotSessionId
    || !Number.isSafeInteger(message.timestamp) || message.timestamp > now + 30_000 || now - message.timestamp > 300_000) return;
  const workingDirectory = binding.workingDirectory || getBridgeContext().store.getSession(binding.codepilotSessionId)?.working_directory;
  if (!workingDirectory) return;
  return { chatId, chatType, userId, sourceMessageId: message.messageId, bindingId: binding.id,
    sessionId: binding.codepilotSessionId, workingDirectory, role: resolveRole(message), resolveRole };
}

function bindAction(actor: TurnAuthority, kind: FeishuTurnAction['kind'], action: FeishuDeliveryAction): FeishuTurnAction {
  return { kind, chatId: actor.chatId, userId: actor.userId, sourceMessageId: actor.sourceMessageId,
    needsConfirmation: action.needsConfirmation, allowed: () => canAct(actor, kind),
    submit: (confirmed) => action.submit(confirmed, () => canAct(actor, kind)) };
}

export function cancelTurnAction(actor: TurnAuthority | undefined, cancel: () => boolean): FeishuTurnAction | undefined {
  if (!actor) return;
  return bindAction(actor, 'cancel', { needsConfirmation: false, submit: cancel });
}

export function redeliverTurnAction(actor: TurnAuthority | undefined, turnId: string,
  lifecycle: Pick<TurnDeliveryLifecycle, 'getFeishuDeliveryAction'> | undefined): FeishuTurnAction | undefined {
  if (!actor || !lifecycle?.getFeishuDeliveryAction) return;
  try {
    if (!canAct(actor, 'redeliver')) return;
    const action = lifecycle.getFeishuDeliveryAction({
      userId: actor.userId, chatId: actor.chatId, sessionId: actor.sessionId, sourceMessageId: actor.sourceMessageId, turnId,
    });
    if (action) return bindAction(actor, 'redeliver', action);
  } catch { /* Failure diagnostics and the original recovery record remain available. */ }
}
