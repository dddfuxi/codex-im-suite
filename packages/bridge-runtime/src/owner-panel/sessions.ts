import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isWorkspaceProtectedBasename } from '@codex-im-suite/contracts';
import type { ChannelBinding } from 'claude-to-im/channel';
import type { BridgeSession } from 'claude-to-im/host';
import { CTI_HOME, loadConfig } from '../config.js';
import { assertUnredirectedPath, readBoundedIsolationFile } from '../artifacts/isolation-lease.js';
import { readWorkflowStatus } from '../workflow-status.js';
import { sessionTopic, shortTopic } from './session-topic.js';
import type { PanelContext, PanelPage } from './types.js';

type Mode = ChannelBinding['mode'];
type Row = { session: BridgeSession; mode: Mode; at: string };
const modes = { ask: '询问', plan: '计划', code: '开发' };
const size = 5;
const same = (a: string, b: string) => !!a && !!b && path.isAbsolute(a) && path.isAbsolute(b) && !path.relative(a, b);
const validId = (id: string) => /^[a-z0-9][a-z0-9_-]{0,127}$/iu.test(id);
const refresh = { label: '查看会话', command: 'sessions' };
const rejected = (text = '会话或权限已变化，请重新查看会话。'): PanelPage =>
  ({ title: '未切换会话', text, actions: [refresh] });

/** Only immutable addresses count. Neither a shared project nor a matching title or prompt proves ownership. */
function history(ctx: PanelContext) {
  const { store, request, signal } = ctx;
  const { chatId, userId, channel } = request.actor;
  const current = store.getChannelBinding('feishu', chatId);
  const session = store.getSession(request.sessionId);
  if (signal.aborted || !ctx.valid() || channel !== 'feishu' || !chatId || !userId || !same(ctx.root, CTI_HOME)
    || !same(ctx.root, process.env.CTI_HOME || CTI_HOME) || !current?.active || current.channelType !== 'feishu'
    || current.chatType !== 'p2p' || current.chatId !== chatId || current.id !== request.bindingId
    || current.codepilotSessionId !== request.sessionId || !session || session.id !== request.sessionId
    || !same(request.root, current.workingDirectory) || !same(request.root, session.working_directory)
    || !Object.hasOwn(modes, current.mode)) throw new Error('owner_session_changed');
  const rows = new Map<string, Row>();
  const modeTimes = new Map<string, number>();
  const conflicts = new Set<string>();
  const active = new Set<string>();
  const add = (id: string, at?: string, mode?: Mode) => {
    if (!validId(id) || !at || !Number.isFinite(Date.parse(at))) return;
    const target = store.getSession(id);
    if (!target || target.id !== id || !target.working_directory) return;
    const row = rows.get(id) ?? { session: target, at, mode: 'plan' as Mode };
    if (Date.parse(row.at) < Date.parse(at)) row.at = at;
    if (mode && (modeTimes.get(id) ?? -Infinity) <= Date.parse(at)) {
      row.mode = mode;
      modeTimes.set(id, Date.parse(at));
    }
    rows.set(id, row);
  };
  for (const binding of store.listChannelBindings()) {
    if (binding !== current) conflicts.add(binding.codepilotSessionId);
  }
  // Only the adapter's own streaming finalizer records this purpose. Plain outbound refs
  // can be proactive or cross-chat deliveries, so never use them as positive evidence.
  for (const ref of store.listOutboundRefs()) {
    if (!ref.platformMessageId) continue;
    if (ref.channelType !== 'feishu' || ref.chatId !== chatId) conflicts.add(ref.codepilotSessionId);
    else if (ref.purpose === 'streaming_card' && /^om_[a-z0-9_-]+$/iu.test(ref.platformMessageId)) add(ref.codepilotSessionId, ref.createdAt);
  }
  for (const run of readWorkflowStatus().runs) {
    const id = run.sessionId;
    if (['running', 'retrying', 'retry_pending'].includes(run.status)) active.add(id);
    const input = run.recovery?.input;
    if ((run.channelType && run.channelType !== 'feishu') || (run.chatId && run.chatId !== chatId)
      || (input?.channelType && input.channelType !== 'feishu') || (input?.chatId && input.chatId !== chatId)
      || (input?.userId && input.userId !== userId)) {
      conflicts.add(id);
      continue;
    }
    if (run.channelType !== 'feishu' || run.chatId !== chatId || input?.channelType !== 'feishu'
      || input.chatId !== chatId || input.userId !== userId || !/^om_[a-z0-9_-]+$/iu.test(input.messageId || '')) continue;
    const target = store.getSession(id);
    if (!target || !input.workingDirectory || !same(target.working_directory, input.workingDirectory)) continue;
    const mode = input.permissionMode === 'acceptEdits' ? 'code' : input.permissionMode === 'default' ? 'ask' : 'plan';
    add(id, run.updatedAt, mode);
  }
  for (const origin of store.privateSessionOrigins(chatId, userId)) {
    if (origin.owned) add(origin.id, origin.at, origin.mode);
    else conflicts.add(origin.id);
  }
  if (conflicts.has(session.id)) throw new Error('ambiguous_current_session');
  for (const id of conflicts) rows.delete(id);
  const rememberCurrent = rows.delete(session.id);
  const previous = [...rows.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.session.id.localeCompare(b.session.id));
  return { current, session, rememberCurrent, previous, active };
}

function projectFor(ctx: PanelContext, session: BridgeSession) {
  return ctx.config.registeredProjects?.find(project => project.enabled && same(project.workspaceRoot, session.working_directory));
}

/** Bind a confirmation to the on-disk project and directory identity, then recheck at commit. */
function destination(ctx: PanelContext, row: Row): string {
  const project = projectFor(ctx, row.session);
  const root = row.session.working_directory;
  if (!project || root === path.parse(root).root || root.split(/[\\/]/u).some(isWorkspaceProtectedBasename)) throw new Error('invalid_project');
  const configPath = path.join(ctx.root, 'config.env');
  assertUnredirectedPath(configPath);
  if (ctx.config.projectRegistryPath) assertUnredirectedPath(ctx.config.projectRegistryPath, true);
  const live = loadConfig({ configPath, requireExisting: true });
  const registered = live.registeredProjects?.find(p => p.enabled && same(p.workspaceRoot, root));
  if (ctx.config.projectRegistryPath !== live.projectRegistryPath || JSON.stringify(registered) !== JSON.stringify(project))
    throw new Error('changed_project');
  assertUnredirectedPath(root);
  const stat = fs.statSync(root, { bigint: true });
  if (!stat.isDirectory()) throw new Error('invalid_project');
  fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK);
  return JSON.stringify([row.session.id, row.mode, row.session.model, project,
    String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

// Call only for verified rows after removing conflicts. getMessages() can
// compact and archive a session on first read, which a menu must never do.
function topic(ctx: PanelContext, session: BridgeSession): string {
  if (!validId(session.id)) return '暂无主题';
  try {
    const file = path.join(ctx.root, 'data', 'messages', session.id + '.json');
    return sessionTopic(readBoundedIsolationFile(file, 256 * 1024));
  } catch { return '暂无主题'; }
}

export function currentSessionLabel(ctx: PanelContext): string {
  let title = '暂无主题';
  try {
    const state = history(ctx);
    if (state.rememberCurrent) title = topic(ctx, state.session);
  } catch { /* Incomplete provenance must not disable unrelated home controls. */ }
  return title + ' · ' + ctx.request.sessionId.slice(0, 8);
}

function metadata(ctx: PanelContext, row: Row): string {
  const project = projectFor(ctx, row.session);
  return (project?.id ?? '项目未登记') + ' · ' + modes[row.mode] + ' · ' + row.session.id.slice(0, 8);
}

function list(ctx: PanelContext, state: ReturnType<typeof history>, page: number): PanelPage {
  const { previous, current, session } = state;
  const pages = Math.max(1, Math.ceil(previous.length / size));
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) return rejected('页码无效，请重新查看会话。');
  const actions = [{ label: '在当前项目新建', command: 'sessions new' }];
  const title = state.rememberCurrent ? topic(ctx, session) : '暂无主题';
  const lines = ['当前：' + title + '\n' + metadata(ctx, { session, mode: current.mode, at: current.updatedAt })];
  const start = (page - 1) * size;
  if (!previous.length) lines.push('还没有可核验的本人私聊历史会话。');
  for (const [offset, row] of previous.slice(start, start + size).entries()) {
    const index = start + offset + 1;
    const at = new Date(row.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    const name = topic(ctx, row.session);
    lines.push(index + '. ' + name + '\n' + metadata(ctx, row) + ' · ' + at);
    if (projectFor(ctx, row.session)) actions.push({
      label: '切换到 ' + index + ' · ' + shortTopic(name === '暂无主题' ? at : name, 14),
      command: 'sessions switch ' + row.session.id,
    });
  }
  if (page > 1) actions.push({ label: '上一页', command: 'sessions page ' + (page - 1) });
  if (page < pages) actions.push({ label: '下一页', command: 'sessions page ' + (page + 1) });
  return { title: '我的会话' + (pages > 1 ? ' · ' + page + '/' + pages : ''), text: lines.join('\n\n'), actions };
}

export async function sessionsPage(ctx: PanelContext, command: string): Promise<PanelPage> {
  try {
    const state = history(ctx);
    const paging = /^sessions(?: page ([1-9]\d{0,6}))?$/u.exec(command);
    if (paging) return list(ctx, state, Number(paging[1] ?? 1));
    const fresh = command === 'sessions new';
    const requested = /^sessions switch ([a-z0-9_-]{1,128})$/iu.exec(command)?.[1];
    const numbered = !!requested && /^[1-9]\d{0,6}$/u.test(requested);
    const candidates = fresh ? [{ session: state.session, mode: state.current.mode, at: state.current.updatedAt }]
      : numbered ? state.previous.slice(Number(requested) - 1, Number(requested))
        : state.previous.filter(row => row.session.id === requested
          || (requested && requested.length >= 8 && row.session.id.startsWith(requested)));
    if (candidates.length !== 1) return rejected('未找到唯一的本人私聊会话，请从会话列表选择。');
    const row = candidates[0];
    const proof = destination(ctx, row);
    const name = fresh ? '新会话' : topic(ctx, row.session);
    const source = ctx.request;
    let consumed = false;
    return {
      title: fresh ? '在当前项目新建会话？' : '切换到历史会话？',
      text: fresh ? metadata(ctx, row) + '\n新会话没有历史消息，当前会话保留。'
        : name + '\n' + metadata(ctx, row) + '\n继续该会话的历史消息，当前会话保留。',
      confirmLabel: fresh ? '确认新建' : '确认切换',
      commit: async live => {
        if (consumed) return rejected('本次确认已使用，请重新选择。');
        consumed = true;
        const { store, request } = live;
        const id = row.session.id;
        const lock = randomUUID();
        let held = false;
        try {
          if (!live.valid() || live.signal.aborted || ctx.store !== store || ctx.config !== live.config
            || source.bindingId !== request.bindingId || source.sessionId !== request.sessionId
            || source.actor.chatId !== request.actor.chatId || source.actor.userId !== request.actor.userId || !same(source.root, request.root))
            return rejected();
          if (!fresh) {
            held = store.acquireSessionLock(id, lock, 'owner-panel-session', 30);
            if (!held) return rejected('目标会话正在使用，请稍后再试。');
          }
          const latest = history(live);
          const selected = fresh ? { session: latest.session, mode: latest.current.mode, at: latest.current.updatedAt }
            : latest.previous.find(item => item.session.id === id);
          if (!selected || destination(live, selected) !== proof || !live.valid() || live.signal.aborted) return rejected();
          if (latest.active.has(request.sessionId) || latest.active.has(id)) return rejected('会话仍有任务在运行或等待重试，请稍后再试。');
          const target = fresh ? store.createSession('Bridge', latest.current.model || latest.session.model, undefined,
            latest.current.workingDirectory, latest.current.mode) : selected.session;
          if (fresh && latest.session.provider_id) store.updateSessionProviderId(target.id, latest.session.provider_id);
          store.selectPrivateSession(latest.current, request.actor.userId, target, selected.mode, latest.rememberCurrent);
          return { title: fresh ? '已新建会话' : '已切换会话',
            text: name + '\n' + metadata(live, { ...selected, session: target }), actions: [refresh] };
        } catch { return rejected('无法核验会话或保存绑定。请检查工作区和运行状态后重新查看。'); }
        finally { if (held) store.releaseSessionLock(id, lock); }
      },
    };
  } catch { return rejected('无法核验会话来源或项目目录。请核对项目登记与运行状态。'); }
}
