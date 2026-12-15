import { randomBytes } from 'node:crypto';
import type { OwnerPanelHost, OwnerPanelScreen, OwnerProjectRequest } from '../host.js';
import type { InboundMessage } from '../types.js';
import type { BaseChannelAdapter } from '../channel-adapter.js';
import { getBridgeContext } from '../context.js';
import { deliver } from '../delivery-layer.js';
import { ownerProjectRequest } from './owner-development.js';
import { isFreshFeishuPrivateUserText } from './mcp-credential-maintenance-policy.js';
import { resolve } from '../channel-router.js';

export const PANEL_ACTION = 'owner-panel:';
const invalid = '此操作已过期、已处理或身份已变化。请在原私聊重新发送 /panel。';
const privateOnly = '中控仅限当前 Owner 在飞书本人私聊直接发送 /panel。';
const aliases = new Map([
  ['中控', 'home'], ['中控面板', 'home'], ['打开中控', 'home'], ['打开中控面板', 'home'], ['管理面板', 'home'],
  ['会话列表', 'sessions'], ['我的会话', 'sessions'], ['查看会话列表', 'sessions'], ['查看当前会话列表', 'sessions'],
  ['切换会话', 'sessions'], ['新建会话', 'sessions new'], ['新会话', 'sessions new'],
  ['模型列表', 'models'], ['切换模型', 'models'], ['当前模型', 'models'], ['选择模型', 'models'],
  ['技能管理', 'skills'], ['管理技能', 'skills'], ['skill 管理', 'skills'], ['mcp 管理', 'mcp'], ['管理mcp', 'mcp'],
  ['插件管理', 'plugins'], ['面板设置', 'settings'], ['中控设置', 'settings'],
  ['打开面板', 'home'], ['查看会话', 'sessions'], ['查看当前会话', 'sessions'], ['创建新会话', 'sessions new'],
  ['查看模型列表', 'models'], ['管理计划任务', 'tasks'], ['管理群权限', 'admin groups'], ['成员角色', 'admin members'],
  ['查看技能列表', 'skills'], ['技能列表', 'skills'], ['skill列表', 'skills'], ['skill 列表', 'skills'],
  ['mcp列表', 'mcp'], ['mcp 列表', 'mcp'], ['查看mcp列表', 'mcp'], ['插件列表', 'plugins'],
]);
/** Fixed control phrases only. Free-form questions, recommendations and search remain agent tasks. */
export function ownerPanelCommand(raw: string): string | undefined {
  const text = raw.trim();
  const slash = /^\/(panel|sessions?|bind|models?|skills?|mcp|plugins|settings)(?=\s|$)/iu.exec(text);
  if (slash) {
    if (text.length > 600 || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(text)) return 'invalid';
    const verb = slash[1].toLowerCase();
    const arg = text.slice(slash[0].length).trim();
    if (verb === 'panel') return arg || 'home';
    if (verb === 'bind') return arg ? 'sessions switch ' + arg : 'sessions';
    const key = verb === 'model' && arg && !/^(?:list|use|effort|source|default|reset|strength|global|target)(?: |$)/u.test(arg) ? 'models use'
      : verb === 'model' ? 'models' : verb === 'session' ? 'sessions' : verb === 'skill' ? 'skills' : verb;
    return [key, arg].filter(Boolean).join(' ');
  }
  if (/^\/new$/iu.test(text)) return 'sessions new';
  const label = text.toLowerCase().replace(/[。！!]$/u, '');
  const exact = aliases.get(label);
  if (exact) return exact;
  const jump = /^切换到会话\s*([a-z0-9_-]{1,128})$/u.exec(label);
  if (jump) return 'sessions switch ' + jump[1];
  const selection = /^(切换模型|模型切换|切换会话)(?:到|为|至|\s)\s*([A-Za-z0-9][A-Za-z0-9._:/-]{0,127})[。！!]?$/u.exec(text);
  if (selection) return (selection[1] === '切换会话' ? 'sessions switch ' : 'models use ') + selection[2];
  const operation = /^(加载|启用|禁用|卸载|启动|停止|检查)\s*(技能|skill|mcp|插件|plugin)\s*[:： ]?\s*([a-z0-9][a-z0-9._-]{0,99})[。！!]?$/iu.exec(text);
  if (!operation) return;
  const [, action, kind, id] = operation;
  const domain = /^mcp$/iu.test(kind) ? 'mcp' : /^(技能|skill)$/iu.test(kind) ? 'skills' : 'plugins';
  // Removal is not a synonym for unloading.
  if (action === '卸载') return domain;
  const name = action === '启动' ? 'start' : action === '停止' ? 'stop' : action === '检查' ? 'check'
    : action === '禁用' ? 'disable' : 'enable';
  return domain + ' ' + name + ' ' + id;
}

const proofs = new WeakMap<InboundMessage, string>();
export function nativePanelClick(key: string, event: {
  context?: { open_chat_id?: string; open_message_id?: string }; operator?: { open_id?: string };
}): InboundMessage | undefined {
  const chatId = event.context?.open_chat_id, userId = event.operator?.open_id, messageId = event.context?.open_message_id;
  if (!chatId || !userId || !messageId || !/^owner-panel:[a-f0-9]{32}:[0-8]$/u.test(key)) return;
  const msg: InboundMessage = { address: { channelType: 'feishu', chatType: 'p2p', chatId, userId },
    text: '', messageId, timestamp: Date.now(), callbackData: key, callbackMessageId: messageId };
  proofs.set(msg, JSON.stringify([key, chatId, userId, messageId]));
  return msg;
}

type Pick = { label: string; command: string } | { label: string; apply: true } | { label: string; cancel: true };
interface Menu {
  adapter: BaseChannelAdapter; host: OwnerPanelHost; request: OwnerProjectRequest;
  screen: OwnerPanelScreen; command: string; options: Pick[]; messageId: string; expires: number;
}
const menus = new Map<string, Menu>();
const inflight = new Map<string, { controller: AbortController; request: OwnerProjectRequest; card?: string }>();
export function cancelPanelActions(chatId?: string, filter?: { userId?: string; messageId?: string }) {
  const matches = (request: OwnerProjectRequest, card?: string) => !chatId || (request.actor.chatId === chatId &&
    (!!filter?.messageId || !!filter?.userId) && (!filter.userId || request.actor.userId === filter.userId) &&
    (!filter.messageId || request.actor.messageId === filter.messageId || card === filter.messageId));
  let count = 0;
  for (const [key, menu] of menus) if (matches(menu.request, menu.messageId)) { menus.delete(key); count++; }
  for (const job of inflight.values()) if (matches(job.request, job.card)) { job.controller.abort(); count++; }
  return count;
}

function panelCard(screen: OwnerPanelScreen, options: Pick[], id: string) {
  return JSON.stringify({ schema: '2.0',
    header: { template: screen.confirm ? 'orange' : 'blue', title: { tag: 'plain_text', content: screen.title } },
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: screen.text +
        (screen.confirm ? '\n\n仅此操作，5 分钟内有效。' : '') } },
      ...options.map((option, i) => ({ tag: 'button', type: 'apply' in option ? 'primary' : 'default',
        text: { tag: 'plain_text', content: option.label },
        behaviors: [{ type: 'callback', value: { callback_data: PANEL_ACTION + id + ':' + i } }] })),
    ] },
  });
}

export async function handleOwnerPanel(adapter: BaseChannelAdapter, msg: InboundMessage, command: string | undefined,
  owner: boolean, busy: (id: string, global: boolean) => boolean) {
  const { ownerPanel: host, store } = getBridgeContext();
  const { chatId, userId } = msg.address;
  const send = (text: string, json?: string) => deliver(adapter, { address: msg.address, text, parseMode: 'plain',
    ...(json ? { feishuCardJson: json, feishuRequireInteractive: true } : {}), replyToMessageId: msg.messageId },
    { auditSummary: '飞书中控 · 私聊操作回执' });
  if (adapter.channelType !== 'feishu' || !owner || !userId || msg.address.channelType !== 'feishu'
    || msg.address.chatType !== 'p2p' || msg.attachments?.length || !adapter.isAuthorized(userId, chatId)) return send(privateOnly);
  if (!host) return send('当前版本未加载私聊中控，请在本机更新中心核对运行版。');
  for (const [k, m] of menus) if (m.expires <= Date.now()) menus.delete(k);
  let request: OwnerProjectRequest | undefined;
  let confirm: OwnerPanelScreen['confirm'];
  if (msg.callbackData) {
    const proof = proofs.get(msg);
    proofs.delete(msg);
    const [, key, index] = msg.callbackData.split(':');
    const menu = menus.get(key);
    if (!proof || proof !== JSON.stringify([msg.callbackData, chatId, userId, msg.messageId])
      || msg.messageId !== msg.callbackMessageId || !menu || menu.adapter !== adapter || menu.host !== host
      || menu.request.actor.chatId !== chatId || menu.request.actor.userId !== userId || menu.messageId !== msg.messageId) return send(invalid);
    const option = menu.options[Number(index)];
    if (!option) return send(invalid);
    menus.delete(key);
    if ('cancel' in option) return send('已取消，没有应用本次更改。');
    if (!menu.screen.current()) return send(invalid);
    request = menu.request;
    if ('apply' in option) { confirm = menu.screen.confirm; command = menu.command; }
    else command = option.command;
  } else {
    if (!isFreshFeishuPrivateUserText(msg) || !command) return send(privateOnly);
    const previous = store.getChannelBinding('feishu', chatId);
    const binding = previous && store.getSession(previous.codepilotSessionId) ? previous : resolve(msg.address);
    request = ownerProjectRequest(msg, binding, owner);
  }
  if (!request || (!command && !confirm)) return send(invalid);
  if (inflight.has(chatId) || (confirm && busy(request.sessionId, command === 'admin restart'))) return send('当前会话有任务正在处理，请完成后重新发送 /panel。');
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  inflight.set(chatId, { request, controller, card: msg.callbackMessageId });
  try {
    const screen = confirm ? await confirm.run(signal) : await host.open(request, command!, signal);
    if (controller.signal.aborted) return;
    if (signal.aborted || !screen.current()) return send(confirm ? '结果尚未核实。请刷新中控核对，未自动重试。' : invalid);
    const options: Pick[] = screen.confirm ? [{ label: screen.confirm.label, apply: true }, { label: '取消', cancel: true }]
      : [...(screen.actions || []).slice(0, 8)];
    if (!screen.confirm && command !== 'home' && !options.some(o => 'command' in o && o.command === 'home')) {
      options.push({ label: '返回中控', command: 'home' });
    }
    const key = randomBytes(16).toString('hex');
    const receipt = await send(screen.title + '\n' + screen.text, panelCard(screen, options, key));
    if (signal.aborted) return;
    if (!receipt.ok || !receipt.messageId) return send(screen.title + '\n' + screen.text +
      (screen.confirm ? '\n确认卡未送达，未执行。请重新发送 /panel。' : '\n交互卡未确认送达，可发送 /panel 重试查看。'));
    for (const [id, old] of menus) if (old.request.actor.chatId === chatId) menus.delete(id);
    if (menus.size >= 128) menus.delete(menus.keys().next().value!);
    const next = store.getChannelBinding('feishu', chatId);
    if (!next || !screen.current()) return;
    menus.set(key, { adapter, host, request: { ...request, bindingId: next.id, sessionId: next.codepilotSessionId, root: next.workingDirectory },
      options, screen, command: command!, messageId: receipt.messageId, expires: Date.now() + 300_000 });
  } catch {
    if (!controller.signal.aborted) return send(confirm ? '未能核实操作结果。请先查看当前状态，未自动重试。'
      : '中控无法核验本人权限、会话或当前服务状态。请重新发送 /panel，必要时在本机核对权限。');
  } finally { inflight.delete(chatId); }
}
