import type { McpCredentialMaintenanceHost } from '../host.js';
import type { InboundMessage } from '../types.js';

type MaintenanceAction = Parameters<McpCredentialMaintenanceHost['maintain']>[0]['action'];
type MaintenanceStatus = Awaited<ReturnType<McpCredentialMaintenanceHost['maintain']>>['status'];
type MaintenanceCommand = { action: MaintenanceAction; service: string };

const USAGE = '用法：/mcp-credential delegate|revoke|repair|rotate|status <服务 ID 或别名>。此命令只接受服务名称，请勿附带凭证内容。';
const UNAVAILABLE = '未能确认凭证维护结果。请检查本机 Runtime 后查询状态。';
export const MCP_CREDENTIAL_MAINTENANCE_AUDIT_SUMMARY = 'MCP 凭证维护请求';
const MESSAGES: Record<MaintenanceStatus, string> = {
  delegation_required: '当前私聊没有该服务的维护委托。Owner 可在飞书私聊发送 /mcp-credential delegate <服务> 授权。',
  not_allowed: '当前账号没有执行此操作的权限，或该服务不支持受控凭证维护。',
  binding_restored: '已恢复该服务的受信加载绑定。尚未验证业务接口。',
  already_restored: '该服务已使用受信加载绑定，无需修复。尚未验证业务接口。',
  rotated: '已将本机暂存凭证切换为当前凭证。尚未验证业务接口。',
  no_staged_credential: '没有可切换的本机暂存凭证。请先在本机通过隐藏输入暂存新凭证。',
  unavailable: UNAVAILABLE,
  delegated: '该服务已有维护委托，可以请求修复绑定或切换暂存凭证。',
  restored: '已恢复该服务的受信加载绑定。尚未验证业务接口。',
  delegation_granted: '已授权维护该服务的凭证绑定。现在可请求修复绑定或切换本机暂存凭证。',
  delegation_revoked: '已撤销该服务的凭证维护授权。',
};

const SERVICE = '([A-Za-z][A-Za-z0-9_-]{0,31})';
const SLASH = new RegExp(`^[ \\t]*/mcp-credential[ \\t]+(delegate|revoke|repair|rotate|status)[ \\t]+${SERVICE}[ \\t]*$`, 'u');
// A malformed authority command is reserved too: trailing data must not fall through to the model or audit text.
const NATURAL_AUTHORITY_PREFIX = /^[ \t]*(?:授权|撤销)[ \t]*[A-Za-z][A-Za-z0-9_-]*[ \t]*凭证维护/u;
const NATURAL_DELEGATE = new RegExp(`^[ \\t]*授权[ \\t]*${SERVICE}[ \\t]*凭证维护[。！!]?[ \\t]*$`, 'u');
const NATURAL_REVOKE = new RegExp(`^[ \\t]*撤销[ \\t]*${SERVICE}[ \\t]*凭证维护授权[。！!]?[ \\t]*$`, 'u');
const NATURAL = new RegExp(`^[ \\t]*(修复|轮换|更换|查询|查看)[ \\t]*${SERVICE}[ \\t]*凭证(绑定|加载|状态)?[。！!]?[ \\t]*$`, 'u');

/** undefined falls through; null is a malformed reserved command and must never reach the model. */
export function parseMcpCredentialMaintenanceCommand(text: string): MaintenanceCommand | null | undefined {
  const isSingleLine = text.length <= 96 && !/[\r\n\u2028\u2029]/u.test(text);
  if (/^\s*\/mcp-credential/iu.test(text)) {
    const match = isSingleLine ? SLASH.exec(text) : null;
    return match ? { action: match[1] as MaintenanceAction, service: match[2] } : null;
  }
  if (NATURAL_AUTHORITY_PREFIX.test(text)) {
    if (!isSingleLine) return null;
    const delegate = NATURAL_DELEGATE.exec(text);
    if (delegate) return { action: 'delegate', service: delegate[1] };
    const revoke = NATURAL_REVOKE.exec(text);
    if (revoke) return { action: 'revoke', service: revoke[1] };
    return null;
  }
  if (!isSingleLine) return undefined;
  const match = NATURAL.exec(text);
  if (!match) return undefined;
  const [, verb, service, suffix] = match;
  if (verb === '修复' && suffix !== '状态') return { action: 'repair', service };
  if (verb === '轮换' || verb === '更换') return suffix === undefined ? { action: 'rotate', service } : undefined;
  return suffix === '状态' ? { action: 'status', service } : undefined;
}

/** Only the Feishu adapter marks native, non-recovered, private user text. */
export function isFreshFeishuPrivateUserText(message: InboundMessage, now = Date.now()): boolean {
  const { channelType, chatType, chatId, userId } = message.address;
  const age = now - message.timestamp;
  return message.feishuLivePrivateUserText === true && channelType === 'feishu' && chatType === 'p2p'
    && message.callbackData === undefined && !!userId && !!chatId
    && Number.isFinite(age) && age >= -10_000 && age <= 5 * 60_000;
}

export async function runMcpCredentialMaintenanceCommand(input: {
  command: MaintenanceCommand | null;
  message: InboundMessage;
  isOwner: boolean;
  host?: McpCredentialMaintenanceHost;
  now?: number;
}): Promise<string> {
  const { command, message, isOwner, host } = input;
  if (!command) return USAGE;
  const { channelType, chatId, userId } = message.address;
  if (!isFreshFeishuPrivateUserText(message, input.now) || channelType !== 'feishu' || !userId) {
    return '凭证维护只接受本人在飞书私聊中刚发送的文本请求。';
  }
  if (!isOwner) return '凭证维护只允许当前 Owner 发起。';
  if (!host) return '当前 Bridge 未加载受控凭证维护。';
  try {
    const result = await host.maintain({ ...command, requestedBy: { channelType, chatId, userId }, signal: AbortSignal.timeout(20_000) });
    return Object.hasOwn(MESSAGES, result.status) ? MESSAGES[result.status] : UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}
