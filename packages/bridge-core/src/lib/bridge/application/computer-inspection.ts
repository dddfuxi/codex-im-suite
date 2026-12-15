import type { ScheduledTaskActionHost, ScheduledTaskActorInput } from '../host.js';
import type { InboundMessage } from '../types.js';
import { isFreshFeishuPrivateUserText } from './mcp-credential-maintenance-policy.js';
import type { DesktopTurn } from './feishu-desktop-dispatch.js';

export function isComputerInspectionCommand(text: string): boolean {
  return /^\/inspect(?:\s|$)/iu.test(text) || /^(?:只读)?电脑巡检[。！!]?$/u.test(text);
}

export function canScheduleComputerInspection(message: InboundMessage): boolean {
  const text = message.text.trim();
  return isFreshFeishuPrivateUserText(message) && !message.attachments?.length
    && /(?:电脑|计算机|本机|系统)(?:只读)?巡检|巡检(?:电脑|计算机|本机|系统)/u.test(text)
    && /定时|每(?:隔|天|日|周|月|晚|个|小时|分钟|\d)|周期|计划任务|明天|后天|\d+\s*(?:分钟|小时)后/u.test(text)
    && !/别|不要|不必|无需创建|取消|删除|暂停|怎么|如何|教程|[?？]/u.test(text);
}

export async function runComputerInspection(message: InboundMessage, actor: ScheduledTaskActorInput, host?: ScheduledTaskActionHost,
  desktop?: DesktopTurn): Promise<string> {
  if (!isFreshFeishuPrivateUserText(message) || actor.role !== 'owner') return '只读电脑巡检只接受当前 Owner 本人在飞书私聊中刚发送的文本。';
  if (message.attachments?.length || /^\/inspect\s/iu.test(message.text.trim())) return '请单独发送 /inspect，不要附加参数或文件。';
  if (!host?.inspectComputer) return '当前 Bridge 未启用只读电脑巡检。';
  try {
    desktop?.tool('inspection', 'computer.inspect', 'running');
    const result = await host.inspectComputer({ actor, chatId: message.address.chatId, signal: AbortSignal.timeout(12_000) });
    if (result.status) desktop?.tool('inspection', '', result.status === 'executed' ? 'complete' : 'error');
    desktop?.stage('delivering', result.status === 'executed' ? 'executed' : result.status === 'denied' ? 'incomplete' : 'answered');
    return result.text;
  } catch {
    desktop?.tool('inspection', '', 'error');
    desktop?.stage('delivering', 'failed');
    return '未完成：本机巡检没有返回可核验的结果，请稍后再试。';
  }
}
