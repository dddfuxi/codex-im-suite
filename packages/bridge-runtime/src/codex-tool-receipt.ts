import { classifyToolResultQuality } from 'claude-to-im/evidence';
import type { CodexMcpArtifactResult } from './codex-mcp-image-artifacts.js';
import { sseEvent } from './sse-utils.js';

/** item.completed closes an item, including failed items. The two Codex
 * transports must agree on which native outcomes are positive evidence. */
export function emitCodexToolReceipt(
  controller: ReadableStreamDefaultController<string>,
  item: Record<string, unknown>,
  mcpOutput?: CodexMcpArtifactResult,
  screenshot?: string,
  managedScreenshotTurn = false,
): void {
  const id = typeof item.id === 'string' ? item.id : '';
  const completed = !!id.trim() && item.status === 'completed' && !item.error;
  const emit = (name: string, input: unknown, content: string, ok: boolean) => {
    controller.enqueue(sseEvent('tool_use', { id, name, input }));
    controller.enqueue(sseEvent('tool_result', { tool_use_id: id, content, is_error: !ok }));
  };
  if (item.type === 'command_execution') {
    const command = typeof item.command === 'string' ? item.command : '';
    const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
    const ok = completed && !!command.trim() && item.exit_code === 0;
    const content = ok && screenshot ? JSON.stringify({ ok: true, images: [screenshot] })
      : managedScreenshotTurn && output ? JSON.stringify({ output })
      : output || (ok ? 'Done' : typeof item.exit_code === 'number' && item.exit_code !== 0
        ? `Exit code: ${item.exit_code}` : '未确认命令成功退出。');
    emit('Bash', { command }, content, ok);
    return;
  }
  if (item.type === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const ok = completed && changes.length > 0 && changes.every(change =>
      typeof change?.path === 'string' && change.path.trim() && ['add', 'update', 'delete'].includes(change.kind));
    emit('Edit', { files: changes }, ok ? changes.map(change => `${change.kind}: ${change.path}`).join('\n')
      : '未确认文件变更成功应用。', ok);
    return;
  }
  if (item.type !== 'mcp_tool_call') return;
  const server = typeof item.server === 'string' ? item.server : '';
  const tool = typeof item.tool === 'string' ? item.tool : '';
  const result = item.result && typeof item.result === 'object' ? item.result as Record<string, unknown> : undefined;
  const content = result?.content ?? result?.structured_content;
  const ok = completed && !!server.trim() && !server.includes('__') && !!tool.trim()
    && content != null && !mcpOutput?.isError && result?.isError !== true && result?.is_error !== true
    && classifyToolResultQuality(result?.structured_content).ok
    && (Array.isArray(content)
      ? content.every(block => block?.type !== 'text' || classifyToolResultQuality(block.text).ok)
      : classifyToolResultQuality(content).ok);
  // Managed artifact results have already stripped inline image bytes and
  // unverified paths. Never fall back to the original payload in that case.
  const text = mcpOutput?.content ?? (ok ? typeof content === 'string' ? content : JSON.stringify(content)
    : '未确认 MCP 工具调用成功。');
  emit(`mcp__${server}__${tool}`, item.arguments, text, ok);
}
