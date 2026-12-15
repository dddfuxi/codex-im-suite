import { randomBytes } from 'node:crypto';
import type { ChannelBinding, InboundMessage } from '../types.js';
import type { OwnerProjectRequest, OwnerProjectAccess, OwnerDevelopmentHost } from '../host.js';
import { getBridgeContext } from '../context.js';
import { deliver } from '../delivery-layer.js';
import type { BaseChannelAdapter } from '../channel-adapter.js';
import { isCurrentProjectPull } from '../execution-requirement.js';
import { isFreshFeishuPrivateUserText } from './mcp-credential-maintenance-policy.js';
import type { DesktopTurn } from './feishu-desktop-dispatch.js';

export const PROJECT_ACTION = 'owner-pull:';
const nativeActions = new WeakMap<InboundMessage, string>();
const invalid = '授权无效或已过期，未再次执行。请在原私聊核对当前项目，必要时发送 /pull。';
const privateOnly = '请由 Owner 在飞书本人私聊中直接发送 /access 查看项目权限，或发送 /pull 申请一次快进拉取。';
const accessHelp = '发送“切换工作区”选择已登记项目。要修正登记，请在中控停止 Bridge，打开设置 → 路径 → 管理项目目录与权限，核对并保存后启动 Bridge。';
const blocked: Record<Exclude<OwnerProjectAccess['status'], 'writable'>, string> = {
  denied: '未核实当前 Owner 身份。请在中控 → 权限核对本人账号，再在私聊发送 /whoami。',
  unregistered: '当前目录未命中启用的项目登记。' + accessHelp,
  changed: '项目、会话或权限已变化。请刷新工作区；刚改过项目登记时请重启 Bridge 后再试。',
  unavailable: '当前目录或登记记录不可访问。' + accessHelp,
  read_only: '当前项目登记为只读，私聊不能扩大它的权限。' + accessHelp,
  restricted: '本机策略限制了该项目的写入，不能通过聊天解除。' + accessHelp,
  mode: '当前会话未开启开发模式。要在已登记的可写项目中开发，请发送 /mode code，再发送 /access 核对。',
};
export function ownerAccessBlocker(state: OwnerProjectAccess): string {
  return state.status === 'writable' ? '本次操作涉及其他工作区，未授予跨项目写入。请发送“切换工作区”，选中目标项目后单独操作。' : blocked[state.status];
}
type Result = Awaited<ReturnType<OwnerDevelopmentHost['pull']>>;
const reports: Record<Result['status'], string> = {
  updated: '已快进更新当前分支。', unchanged: '已核对上游，当前分支无需快进。',
  dirty: '未拉取：工作区有未提交、暂存或冲突内容。请先处理本地改动，再发送 /pull。',
  no_upstream: '未拉取：当前分支没有可核验的 HTTPS 或 SSH 上游。请在本机核对远端及跟踪分支。',
  diverged: '未合并：本地与上游已经分叉。已保留现场，请先决定如何处理分叉。',
  unavailable: '未完成：无法核验 Git 工具或仓库根目录。请检查本机 Git 安装和工作区。',
  unsafe_repository: '未更新：无法安全核验仓库，请在本机检查 Git 状态。',
  denied: '本次授权已失效。请发送 /access 重新核对项目与权限。',
  unknown: '拉取结果未确认，未自动重试。请先查看 git status 和最近提交，再决定是否重新拉取。',
  failed: '拉取未完成，未自动重试。请核对本机 Git 的网络和远端访问权限，勿在聊天中发送凭证。',
  busy: '当前会话还有任务在执行，未启动拉取。完成后请重新发送 /pull。',
};
const details: Record<NonNullable<Result['reason']>, string> = {
  configuration: '未拉取：仓库配置含不支持或重复的设置。请在本机检查 Git 本地配置。',
  tracking: '未拉取：无法唯一确定当前分支的抓取映射。请核对上游及 remote.fetch 设置。',
  metadata: '未更新：仓库目录、Git 元数据或引用无法安全核验。请检查仓库布局和文件链接。',
  untracked: '未更新：有未跟踪文件。可重新发 /pull，选择「保留未跟踪文件并拉取」。遇到路径冲突仍会停止。',
  tracked: '未更新：有已跟踪文件改动、暂存或冲突。请先在本机处理，再发 /pull。',
  operation: '未更新：检测到 Git 锁或未结束的仓库操作。请等待或在本机处理后再试。',
  local_collision: '未合并：上游新增路径与本地文件或目录冲突。请在本机核对并保留需要的文件。',
  change_scope: '未合并：上游包含超出快进范围的变更。请在本机核对子模块、链接及受保护路径。',
  ssh_auth: '未合并：SSH 认证未通过。请在电脑上确认默认 SSH 身份有仓库读取权限，不要在聊天中发送密钥。',
  ssh_host: '未合并：SSH 主机身份校验失败。请在电脑上核实远端主机指纹。',
  fetch: '未合并：获取当前上游失败。请核对网络、上游分支和本机非交互访问权限。',
  limit: '未合并：检查超时或变更量超出单次拉取限制。请在本机核对仓库状态。',
};
interface Challenge {
  host: OwnerDevelopmentHost; request: OwnerProjectRequest; fingerprint: string; project: string;
  messageId: string; expiry: number; keepNonce: string;
}
const pending = new Map<string, Challenge>();
const running = new Map<AbortController, OwnerProjectRequest>();
export function cancelProjectActions(chatId: string, filter: { userId?: string; messageId?: string }) {
  const matches = ({ actor }: OwnerProjectRequest) => actor.chatId === chatId
    && (!!filter.userId || !!filter.messageId) && (!filter.userId || actor.userId === filter.userId)
    && (!filter.messageId || actor.messageId === filter.messageId);
  let count = 0;
  for (const [id, item] of pending) if (matches(item.request)) { pending.delete(id); count++; }
  for (const [controller, request] of running) if (matches(request)) { controller.abort(); count++; }
  return count;
}
let lifetime = new AbortController();
export function resetProjectActions() {
  pending.clear();
  running.clear();
  lifetime.abort();
  lifetime = new AbortController();
}

// Only the authenticated card handler can stamp an action. No payload fallbacks for identity.
export function nativeProjectClick(key: string, event: {
  context?: { open_chat_id?: string; open_message_id?: string }; operator?: { open_id?: string };
}): InboundMessage | undefined {
  const chatId = event.context?.open_chat_id, messageId = event.context?.open_message_id, userId = event.operator?.open_id;
  if (!chatId || !messageId || !userId || !/^owner-pull:(?:once|keep|cancel):[a-f0-9]{32}$/u.test(key)) return;
  const message: InboundMessage = { address: { channelType: 'feishu', chatType: 'p2p', chatId, userId },
    messageId, text: '', timestamp: Date.now(), callbackData: key, callbackMessageId: messageId };
  nativeActions.set(message, JSON.stringify([key, chatId, userId, messageId]));
  return message;
}

export function ownerProjectRequest(msg: InboundMessage, binding: ChannelBinding | null, owner: boolean): OwnerProjectRequest | undefined {
  if (!owner || !binding?.active || binding.chatType !== 'p2p' || binding.channelType !== 'feishu'
    || binding.chatId !== msg.address.chatId || !isFreshFeishuPrivateUserText(msg) || !msg.address.userId
    || !msg.messageId || !binding.id || !binding.codepilotSessionId || !binding.workingDirectory) return;
  return { actor: { channel: 'feishu', userId: msg.address.userId, chatId: msg.address.chatId, messageId: msg.messageId },
    bindingId: binding.id, sessionId: binding.codepilotSessionId, root: binding.workingDirectory };
}

// Only complete questions about the current binding. A named resource, a
// second action or a permission check in source code must stay with the Agent.
function asksAboutProjectAccess(text: string): boolean {
  if (text.length > 80) return false;
  const question = text.replace(/[ \t]/gu, '').replace(/[。！？!?]+$/u, '').replace(/^什么情况[，,]/u, '')
    .replace(/^(?:请问|帮我看看|帮我查一下|查一下|看一下)?(?:你|我)?(?:现在|当前|这个|本)?(?:工作区|项目|仓库|会话)?(?:的)?/u, '')
    .replace(/(?:吗|么|呢|啊|呀|吧)$/u, '');
  return /^(?:为什么|为啥|怎么)?(?:现在|当前|你)?(?:工作区|项目|仓库|会话)?(?:还|仍然|仍|又)?(?:是|处于)?只读(?:模式|状态|权限)?(?:了)?(?:[，,](?:应该)?(?:从哪|在哪|怎么)(?:里)?(?:授权|改成读写)(?:或者改)?)?$/u.test(question)
    || /^(?:是|有|有没有|是否有|支持|能|能否|能不能|可以|可不可以)?(?:读写|可写|写入权限|写权限)(?:模式|状态|权限)?(?:了)?$/u.test(question)
    || /(?:项目|工作区|仓库|会话)/u.test(text) && /^(?:能|能否|能不能|可以|可不可以)(?:写|写入)$/u.test(question)
    || /^(?:能否|能不能|可以|可不可以|怎么|如何|在哪(?:里)?|从哪(?:里)?)(?:把(?:项目|工作区|只读)(?:权限|模式)?)?(?:修改|更改|切换|改|切|设|开通|开启|申请|获取|授权)(?:成|为|到)?(?:(?:可写|读写)(?:权限|模式)?|写入?权限)$/u.test(question)
    || /^(?:读写|写入|写|只读)?权限(?:是什么|怎么样|怎么改|如何修改|怎么修改|怎么开通|怎么授权|在哪改|能不能改|能改|可以改)$/u.test(question)
    || /^(?:能|能否|能不能|可以|可不可以)(?:写入|修改|编辑|改)(?:当前|这个|本)?(?:项目|工作区|仓库)(?:的?(?:文件|代码))?$/u.test(question);
}

export function projectCommand(text: string): 'access' | 'pull' | 'intent' | 'usage' | undefined {
  if (/[\r\n\u2028\u2029]/u.test(text)) return /^\/(?:pull|access)\b/iu.test(text) ? 'usage' : undefined;
  if (/^(?:\/access|添加权限|查看(?:工作区|项目)?权限|当前(?:工作区|项目)权限|工作区权限)[。！!]?$/iu.test(text)) return 'access';
  if (/^\/pull$/iu.test(text)) return 'pull';
  if (/^\/(?:pull|access)\b/iu.test(text)) return 'usage';
  if (asksAboutProjectAccess(text)) return 'access';
  if (isCurrentProjectPull(text)) return 'intent';
}

function challengeCard(project: string, nonce: string, keepNonce: string) {
  const button = (label: string, action: string) => ({ tag: 'button', type: action === 'once' ? 'primary' : 'default',
    text: { tag: 'plain_text', content: label }, behaviors: [{ type: 'callback', value: { callback_data: PROJECT_ACTION + action + ':' + (action === 'keep' ? keepNonce : nonce) } }] });
  return JSON.stringify({ schema: '2.0', header: { template: 'orange', title: { tag: 'plain_text', content: '授权本次 Git 拉取 · ' + project } },
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: '仅访问当前分支的上游并快进。默认要求工作区干净；如有未跟踪文件，可选第二项保留它们。遇到已跟踪改动、暂存、路径冲突或分叉都会停止。不会推送或重置。5 分钟内有效。' } },
      button('仅允许本次拉取', 'once'), button('保留未跟踪文件并拉取', 'keep'), button('取消', 'cancel'),
    ] } });
}

async function resolveClick(msg: InboundMessage, host: OwnerDevelopmentHost, owner: boolean) {
  const proof = nativeActions.get(msg);
  nativeActions.delete(msg);
  if (!owner || !proof || msg.address.chatType !== 'p2p' || msg.address.channelType !== 'feishu'
    || msg.messageId !== msg.callbackMessageId
    || proof !== JSON.stringify([msg.callbackData, msg.address.chatId, msg.address.userId, msg.callbackMessageId])) return invalid;
  const [, action, nonce] = msg.callbackData!.split(':');
  const preserve = action === 'keep';
  const grant = preserve ? [...pending].find(([, item]) => item.keepNonce === nonce)?.[0] : nonce;
  if (!grant) return invalid;
  const entry = pending.get(grant);
  if (!entry || entry.host !== host || entry.request.actor.userId !== msg.address.userId
    || entry.request.actor.chatId !== msg.address.chatId || entry.messageId !== msg.callbackMessageId) return invalid;
  pending.delete(grant);
  if (entry.expiry <= Date.now()) return invalid;
  if (action === 'cancel') return '已取消本次拉取，未授予权限。';
  const current = host.inspect(entry.request, true);
  if (current.status !== 'writable' || current.fingerprint !== entry.fingerprint) return invalid;
  const controller = new AbortController();
  running.set(controller, entry.request);
  try {
    const result = await host.pull(entry.request, entry.fingerprint, AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(90_000)]), preserve);
    const revision = result.status === 'updated' && /^[a-f0-9]{40,64}$/u.test(result.after || '')
      ? ' 当前提交 ' + result.after!.slice(0, 10) + '。' : '';
    return entry.project + '：' + (result.reason ? details[result.reason] : reports[result.status]) + revision;
  } catch { return reports.unknown; }
  finally { running.delete(controller); }
}

export async function handleOwnerDevelopment(adapter: BaseChannelAdapter, msg: InboundMessage, owner: boolean,
  command: NonNullable<ReturnType<typeof projectCommand>> | 'click', parent?: AbortSignal, desktop?: DesktopTurn) {
  const signal = parent ? AbortSignal.any([lifetime.signal, parent]) : lifetime.signal;
  const { ownerDevelopment: host, store } = getBridgeContext();
  const send = (text: string) => deliver(adapter, { address: msg.address, text, parseMode: 'plain',
    replyToMessageId: msg.messageId }, { auditSummary: '项目权限：' + text.slice(0, 70) });
  for (const [key, row] of pending) if (row.expiry <= Date.now()) pending.delete(key);
  if (adapter.channelType !== 'feishu' || !owner || msg.attachments?.length) return send(privateOnly);
  if (!host) return send('当前 Bridge 没有加载项目授权服务，请在中控 → 更新中心核对运行版。');
  if (command === 'click') return send(await resolveClick(msg, host, owner));
  if (command === 'usage') return send('直接发送 /access 或 /pull，不接受路径、远端、额外参数或凭证。');
  const request = ownerProjectRequest(msg, store.getChannelBinding('feishu', msg.address.chatId), owner);
  if (!request) return send(isFreshFeishuPrivateUserText(msg) ? accessHelp : privateOnly);
  const state = host.inspect(request, command !== 'access');
  if (command === 'access') desktop?.stage('delivering', state.status === 'writable' ? 'writable'
    : state.status === 'read_only' || state.status === 'restricted' || state.status === 'mode' ? 'readonly' : 'incomplete');
  if (state.status !== 'writable') return send(command !== 'access' && state.status === 'unavailable'
    ? '当前项目或 Git 仓库不可用，请先发送 /access 核对目录，并确认选择了 Git 仓库根目录。' : blocked[state.status]);
  if (command === 'access') return send('当前项目 ' + state.projectId + ' · Owner · 开发模式 · 已登记读写。\n'
    + '不用再授权。查权限、看状态时只读；明确要求修改、构建或测试时，才会给当前项目开放本轮写入。\n'
    + '可以直接说“先检查登录逻辑，再修复问题，不要提交”。联网快进拉取请发 /pull 单独确认。本次只查询，没有改变权限。');
  if (command === 'intent') {
    let confirmed = false;
    const decision = new AbortController();
    running.set(decision, request);
    try { confirmed = await host.classifyPull(msg.text.trim(), AbortSignal.any([signal, decision.signal])); }
    catch { /* Explicit command stays available. */ }
    finally { running.delete(decision); }
    if (signal.aborted || decision.signal.aborted) return;
    if (!confirmed) return send('未确认拉取意图，未执行。要快进更新当前项目，请单独发送 /pull。');
  }
  const current = host.inspect(request, true);
  if (current.status !== 'writable' || current.fingerprint !== state.fingerprint || !isFreshFeishuPrivateUserText(msg)) return send(invalid);
  const nonce = randomBytes(16).toString('hex');
  const keepNonce = randomBytes(16).toString('hex');
  const controller = new AbortController();
  running.set(controller, request);
  const receipt = await deliver(adapter, { address: msg.address, text: '等待授权：仅本次快进拉取 ' + state.projectId,
    feishuCardJson: challengeCard(state.projectId, nonce, keepNonce), feishuRequireInteractive: true, replyToMessageId: msg.messageId },
    { auditSummary: '项目快进拉取授权卡', sessionId: request.sessionId }).finally(() => running.delete(controller));
  if (signal.aborted || controller.signal.aborted) return;
  if (!receipt.ok || !receipt.messageId) return send('未确认授权卡送达，未执行拉取。请稍后发送 /pull 重新申请。');
  for (const [key, row] of pending) if (row.request.actor.chatId === request.actor.chatId) pending.delete(key);
  if (pending.size >= 128) pending.delete(pending.keys().next().value!);
  pending.set(nonce, { host, request, fingerprint: state.fingerprint, project: state.projectId, keepNonce,
    messageId: receipt.messageId, expiry: Date.now() + 300_000 });
}
