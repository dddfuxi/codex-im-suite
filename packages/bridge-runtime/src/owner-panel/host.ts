import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { BridgeControlHost, OwnerPanelHost, OwnerPanelScreen, OwnerProjectRequest, ScheduledTaskActionHost } from 'claude-to-im/host';
import { currentOwnerSnapshot } from '../artifacts/workspace-change-approval.js';
import { CTI_HOME } from '../config.js';
import { currentSessionLabel, sessionsPage } from './sessions.js';
import { extensionsPage } from './extensions.js';
import { settingsPage } from './settings.js';
import { administrationPage, invokePanel } from './administration.js';
import { tasksPage } from './tasks.js';
import type { PanelContext, PanelPage } from './types.js';

type Options = Pick<PanelContext, 'config' | 'root' | 'store' | 'registry' | 'lifecycle' | 'restartIdle'> & {
  signal: AbortSignal;
  bridge: BridgeControlHost;
  tasks?: ScheduledTaskActionHost;
};
const homeActions = [
  ['我的会话', 'sessions'], ['模型与推理', 'models'], ['技能 Skill', 'skills'], ['MCP 服务', 'mcp'],
  ['插件', 'plugins'], ['面板设置', 'settings'], ['计划任务', 'tasks'], ['管理与服务', 'admin'],
].map(([label, command]) => ({ label, command }));
const changed = () => new Error('owner_panel_context_changed');
const same = (a: string, b: string) => !!a && !!b && path.isAbsolute(a) && path.isAbsolute(b) && !path.relative(a, b);

async function route(ctx: PanelContext, command: string, deps: Options): Promise<PanelPage> {
  if (command === 'home') {
    const binding = ctx.store.getChannelBinding('feishu', ctx.request.actor.chatId)!;
    const project = ctx.config.registeredProjects?.find(p => p.enabled && same(p.workspaceRoot, ctx.request.root));
    return { title: '我的中控 · Owner', text: '当前项目：' + (project?.id || '未匹配登记') +
      ' · ' + ({ code: '开发', ask: '问答', plan: '计划' })[binding.mode] +
      '\n会话：' + currentSessionLabel(ctx) +
      '\n选择要管理的内容。修改前会列出影响范围，请以最新卡片为准。切项目请发送“切换工作区”。',
      actions: homeActions };
  }
  switch (command.split(' ', 1)[0]) {
    case 'sessions': return sessionsPage(ctx, command);
    case 'skills': case 'mcp': case 'plugins': return extensionsPage(ctx, command);
    case 'settings': case 'models': return settingsPage(ctx, command);
    case 'tasks': return tasksPage(ctx, command, deps.tasks);
    case 'admin': return administrationPage(ctx, command, deps.bridge);
    default: return { title: '未识别中控操作', text: '发送 /panel 选择操作，请勿在飞书输入密钥或凭证。' };
  }
}

export function createOwnerPanelHost(opts: Options): OwnerPanelHost {
  let applying = false;
  const { root, store } = opts;
  // Bind both live policy and the exact current conversation. The role cached by
  // the adapter alone is never sufficient. Re-evaluate after any async wait.
  function identity(input: OwnerProjectRequest) {
    if (opts.signal.aborted || !same(root, CTI_HOME) || !same(root, process.env.CTI_HOME || CTI_HOME)) throw changed();
    const { actor } = input;
    const owner = currentOwnerSnapshot(path.join(root, 'data', 'permissions.json'), actor);
    const b = store.getChannelBinding('feishu', actor.chatId);
    const s = store.getSession(input.sessionId);
    if (!owner || !b?.active || b.channelType !== 'feishu' || b.chatType !== 'p2p' || b.chatId !== actor.chatId
      || b.id !== input.bindingId || b.codepilotSessionId !== input.sessionId || s?.id !== input.sessionId
      || !same(b.workingDirectory, input.root) || !same(s.working_directory, input.root)) throw changed();
    return { role: owner.sha256, binding: JSON.stringify([b.id, b.codepilotSessionId, b.workingDirectory, b.mode, b.model,
      b.toolingFingerprint, b.bridgeFingerprint, s.model, s.provider_id]) };
  }
  function guard(input: OwnerProjectRequest, proof: ReturnType<typeof identity>) {
    return () => {
      try {
        const live = identity(input);
        return live.role === proof.role && live.binding === proof.binding;
      } catch { return false; }
    };
  }
  function context(request: OwnerProjectRequest, check: () => boolean, cancel: AbortSignal): PanelContext {
    const signal = AbortSignal.any([cancel, opts.signal]);
    const valid = () => !signal.aborted && check();
    // A successful role CAS changes the permission hash. Permit only one readback
    // of that exact postimage; no other request may use this exception.
    const binding = identity(request).binding;
    let postimage: string | undefined;
    return { ...opts, request, signal, valid, control: async (command, payload = {}) => {
      if (postimage && command === 'permissions.members.get' && !Object.keys(payload).length) {
        const after = identity(request);
        if (signal.aborted || after.binding !== binding || after.role !== postimage) throw changed();
        postimage = undefined;
      } else if (!valid()) throw changed();
      const data = await invokePanel(root, command, payload, signal);
      if (command === 'permissions.members.set' && 'revision' in data && typeof data.revision === 'string') {
        postimage = data.revision.toLowerCase();
      }
      return data;
    } };
  }
  function output(page: PanelPage, current: () => boolean): OwnerPanelScreen {
    if (!page.text || !page.title || page.title.length > 120 || page.text.length > 3600 || (page.actions?.length ?? 0) > 8) throw changed();
    return { title: page.title, text: page.text, actions: page.actions, current };
  }
  return {
    async open(input, command, signal) {
      if (!command || command.length > 600 || /[\x00-\x1f\x7f\u2028\u2029]/u.test(command)) throw changed();
      const request = { ...input, actor: { ...input.actor } };
      const initial = identity(request);
      const current = guard(request, initial);
      const ctx = context(request, current, signal);
      if (!ctx.valid()) throw changed();
      const page = await route(ctx, command, opts);
      if (!ctx.valid()) throw changed();
      const result = output(page, current);
      const commit = page.commit;
      if (commit) {
        const deadline = Date.now() + 300_000;
        let used = false;
        result.confirm = { label: page.confirmLabel || '确认更改', async run(cancel) {
          if (used || cancel.aborted || Date.now() >= deadline || !current()) throw changed();
          used = true;
          const lock = randomUUID();
          if (applying || !store.acquireSessionLock(request.sessionId, lock, 'feishu-owner-panel', 100)) {
            return output({ title: '未执行', text: '会话或中控正忙，请稍后重新选择。' }, current);
          }
          applying = true;
          try {
            const live = context(request, current, cancel);
            if (!live.valid()) throw changed();
            const value = await commit(live);
            if (live.signal.aborted || value.commit) throw changed();
            // Only the session domain may deliberately replace the original binding.
            const next = store.getChannelBinding('feishu', request.actor.chatId);
            if (!next) throw changed();
            const after = command.startsWith('sessions ') ? { ...request, bindingId: next.id,
              sessionId: next.codepilotSessionId, root: next.workingDirectory } : request;
            const proof = identity(after);
            if (proof.role !== initial.role && !command.startsWith('admin role ')) throw changed();
            return output(value, guard(after, proof));
          } finally {
            applying = false;
            store.releaseSessionLock(request.sessionId, lock);
          }
        } };
      }
      return result;
    },
  };
}
