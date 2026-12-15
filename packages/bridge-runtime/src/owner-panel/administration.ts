import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { BridgeControlHost } from 'claude-to-im/host';
import { GROUP_FEATURES, GROUP_CHAT_ID, GROUP_USER_ID, parseGroupPermissionSnapshot,
  type GroupFeature, type GroupPermissionRead } from '@codex-im-suite/contracts/group-permissions';
import { assertUnredirectedPath } from '../artifacts/isolation-lease.js';
import { runRuntimeProcess } from '../runtime-process.js';
import { parseStrictJsonObjectText } from '../strict-json-record.js';
import { createPanelSettingsHost } from '../panel-settings-host.js';
import { readWorkflowStatus } from '../workflow-status.js';
import type { PanelContext, PanelPage } from './types.js';

const allowed = new Set(['permissions.members.get', 'permissions.members.set', 'permissions.groups.get',
  'permissions.groups.save', 'settings.presets.get']);
const invalid = () => new Error('owner_panel_invalid');
const admin = { label: '管理与服务', command: 'admin' };
const roles = { label: '成员角色', command: 'admin members' };
const groups = { label: '群权限', command: 'admin groups' };
const styles = { label: '回复风格', command: 'admin presets' };
const revision = (v: unknown) => typeof v === 'string' && /^(?:missing|[a-fA-F0-9]{64})$/u.test(v);
type Member = { userId: string; role: 'viewer' | 'operator' };
const feature: Record<GroupFeature, string> = { ask: '提问', documents: '云文档', tools: '工具', attachments: '附件', cancel: '取消', redeliver: '补交' };
const blocked = (): PanelPage => ({ title: '请刷新后操作', text: '当前权限、目标或设置已变化，未提交更改。', actions: [admin] });

/** A same-installation native endpoint. No remote endpoint, raw shell, user path or general Gateway. */
export async function invokePanel(root: string, command: string, payload: Record<string, unknown>, signal: AbortSignal) {
  if (process.platform !== 'win32' || !allowed.has(command) || !path.isAbsolute(root)) throw invalid();
  const dist = path.dirname(fileURLToPath(import.meta.url));
  const executable = path.join(dist, 'control-panel', 'CodexImSuiteControlPanel.exe');
  const stdinBytes = Buffer.from(JSON.stringify({ command, payload }) + '\n', 'utf8');
  if (stdinBytes.length > 128 * 1024 || path.basename(dist) !== 'dist') throw invalid();
  assertUnredirectedPath(root);
  assertUnredirectedPath(executable);
  const result = await runRuntimeProcess({ executable, args: ['--owner-panel-stdio'], cwd: dist, signal, timeoutMs: 15_000,
    maxOutputBytes: 256 * 1024, stdinBytes, env: { CTI_HOME: root } });
  if (result.exitCode !== 0 || signal.aborted || result.stderr.trim()) throw invalid();
  const frame = parseStrictJsonObjectText(result.stdout.trim(), 12);
  if (frame.ok !== true || Object.keys(frame).length !== 2 || !frame.data || typeof frame.data !== 'object') throw invalid();
  return frame.data;
}

function page(title: string, prefix: string, items: { label: string; command: string }[], index = '1', description?: string): PanelPage {
  const n = Number(index);
  if (!Number.isSafeInteger(n) || n < 1 || n > Math.max(1, Math.ceil(items.length / 6))) return blocked();
  const actions = items.slice((n - 1) * 6, n * 6);
  if (n > 1) actions.push({ label: '上一页', command: prefix + ' ' + (n - 1) });
  if (n * 6 < items.length) actions.push({ label: '下一页', command: prefix + ' ' + (n + 1) });
  return { title, text: description ?? (items.length ? '请选择目标。标识仅显示尾号。' : '没有可管理的记录。'), actions: actions.length ? actions : [admin] };
}

function personLabel(userId: string, name: unknown): string {
  const label = typeof name === 'string' && name.length <= 48 ? name.normalize('NFKC').trim() : '';
  const safe = label && !/[\p{C}\p{Zl}\p{Zp}<>@/\\:=]|(?:ou|oc|om|on|cli|sk|ghp)[_-][\w-]+|[a-z0-9_-]{24,}|(?:\d[\s-]*){6}|token|bearer|secret|密码|验证码|密钥/iu.test(label);
  const text = safe ? Array.from(label) : [];
  return (text.length ? text.slice(0, 14).join('') + (text.length > 14 ? '…' : '') : '未获取姓名') + ' · …' + userId.slice(-8);
}

async function members(ctx: PanelContext, display = false) {
  const data = await ctx.control('permissions.members.get', display ? { displayFor: ctx.request.actor.userId } : {}) as {
    revision: string; selfName?: string; members: (Member & { displayName?: string })[];
  };
  if (!revision(data.revision) || !Array.isArray(data.members) || new Set(data.members.map(m => m.userId)).size !== data.members.length ||
    data.members.some(m => typeof m.userId !== 'string' || !GROUP_USER_ID.test(m.userId) || !['viewer', 'operator'].includes(m.role))) throw invalid();
  const configured = (key: string) => (ctx.store.getSetting('bridge_feishu_' + key + '_users') || '').split(/[,;\n|]/u).map(s => s.trim()).filter(Boolean);
  const owners = configured('owner'), users = configured('allowed');
  const excluded = new Set([ctx.request.actor.userId, ...owners, ...(!owners.length && users.length === 1 ? users : [])]);
  const editable = data.members.filter(m => !excluded.has(m.userId));
  // Only the original ID and role roster plus its revision participate in CAS.
  const policy = { revision: data.revision, members: editable.map(({ userId, role }) => ({ userId, role })) };
  const names = new Map(editable.map(m => [m.userId, m.displayName]));
  return { policy, members: policy.members, self: personLabel(ctx.request.actor.userId, data.selfName),
    label: (id: string) => personLabel(id, names.get(id)) };
}

async function rolePage(ctx: PanelContext, words: string[]): Promise<PanelPage> {
  const data = await members(ctx, true);
  const [, op, id] = words;
  if (op === 'members') {
    const description = '本人：' + data.self + ' · Owner（此处不可修改）\n' +
      (data.members.length ? '按姓名和尾号选择要调整的成员。' : '暂无其他可调整角色的成员。');
    return page('已授权用户 · 成员角色', 'admin members', data.members.map(m => ({
      label: data.label(m.userId) + ' · ' + (m.role === 'viewer' ? '查看者' : '操作员'), command: 'admin role ' + m.userId })), id, description);
  }
  const current = data.members.find(m => m.userId === id);
  if (!current || words.length !== 3) return blocked();
  const role = current.role === 'operator' ? 'viewer' : 'operator';
  const change = role === 'viewer' ? '操作员 → 查看者' : '查看者 → 操作员';
  const target = data.label(id);
  return { title: '确认修改成员角色', text: target + '：' + change + '\n影响该成员的飞书权限，群限制继续生效。不会授予 Owner。',
    async commit(live) {
      if (!isDeepStrictEqual(data.policy, (await members(live)).policy) || !live.valid()) return blocked();
      const result = await live.control('permissions.members.set', { expectedRevision: data.policy.revision, userId: id, role }) as Member & { revision: string };
      const check = (await members(live)).policy;
      if (result.userId !== id || result.role !== role || result.revision !== check.revision
        || !check.members.some(m => m.userId === id && m.role === role)) throw invalid();
      return { title: '成员角色已保存', text: target + '：' + change + '。已回读核对。', actions: [roles, admin] };
    } };
}

function snapshot(v: unknown) {
  const data = v as GroupPermissionRead;
  if (!revision(data.revision)) throw invalid();
  return { revision: data.revision, snapshot: parseGroupPermissionSnapshot(data.snapshot) };
}
function boundGroups(ctx: PanelContext) {
  return ctx.store.listChannelBindings('feishu').filter(b => b.active && b.chatType === 'group' && GROUP_CHAT_ID.test(b.chatId));
}
async function groupPage(ctx: PanelContext, words: string[]): Promise<PanelPage> {
  const [, op, id, who, field] = words;
  const targets = boundGroups(ctx);
  const label = (b: typeof targets[number]) => (b.displayName || '群聊').replace(/[\p{C}]/gu, '').slice(0, 14) + ' …' + b.chatId.slice(-8);
  if (op === 'groups') return page('选择已绑定的群', 'admin groups', targets.map(b => ({ label: label(b), command: 'admin group ' + b.chatId })), id);
  const bound = targets.find(b => b.chatId === id);
  if (!bound || words.length > 5) return blocked();
  const data = snapshot(await ctx.control('permissions.groups.get'));
  const rule = data.snapshot.groups.find(g => g.chatId === id) ?? { chatId: id, denied: [], members: [] };
  const command = 'admin group ' + id;
  const summary = label(bound);
  if (op === 'limits') {
    const people = await members(ctx, true);
    const roster = new Set(rule.members.map(m => m.userId));
    for (const m of people.members) roster.add(m.userId);
    return page('成员限制 · ' + summary, 'admin limits ' + id, [...roster].map(uid => ({
      label: people.label(uid) + (rule.members.some(m => m.userId === uid && m.denied.length) ? ' · 有限制' : ''),
      command: command + ' ' + uid })), who);
  }
  const personal = !!who && who !== 'all';
  const member = rule.members.find(m => m.userId === who);
  if (personal && !GROUP_USER_ID.test(who)) return blocked();
  const people = personal ? await members(ctx, true) : undefined;
  if (people && !member && !people.members.some(m => m.userId === who)) return blocked();
  const denied = personal ? member?.denied ?? [] : rule.denied;
  const target = summary + (people ? ' · ' + people.label(who) : ' · 全群');
  const refresh = { label: '查看限制', command: command + ' ' + (who || 'all') };
  if (!field) return { title: target, text: '点击一项预览更改。解除限制仍需符合原角色、项目和工具权限。' +
    (personal ? '\n全群限制优先，不会被成员设置覆盖。' : ''), actions: [
      ...GROUP_FEATURES.map(k => ({ label: feature[k] + ' · ' + (denied.includes(k) ? '已限制' :
        personal && rule.denied.includes(k) ? '继承群限制' : '未限制'), command: refresh.command + ' ' + k })),
      personal ? { label: '全群限制', command } : { label: '按成员限制', command: 'admin limits ' + id }, groups] };
  const key = field as GroupFeature;
  if (!GROUP_FEATURES.includes(key)) return blocked();
  const lifting = denied.includes(key);
  const change = (lifting ? '解除限制：' : '限制：') + feature[key];
  const next = structuredClone(data.snapshot);
  let group = next.groups.find(g => g.chatId === id);
  if (!group) { group = { chatId: id, denied: [], members: [] }; next.groups.push(group); }
  const updated = lifting ? denied.filter(k => k !== key) : [...denied, key];
  if (personal) {
    group.members = group.members.filter(m => m.userId !== who);
    if (updated.length) group.members.push({ userId: who, denied: updated });
  } else group.denied = updated;
  if (!group.members.length && !group.denied.length) next.groups = next.groups.filter(g => g !== group);
  parseGroupPermissionSnapshot(next);
  return { title: '确认修改群权限', text: target + '\n' + change +
      (personal && rule.denied.includes(key) ? '\n全群对此项的限制仍有效。' : ''),
    async commit(live) {
      const before = snapshot(await live.control('permissions.groups.get'));
      if (!isDeepStrictEqual(before, data) || !boundGroups(live).some(b => b.chatId === id && b.id === bound.id) || !live.valid()) return blocked();
      const result = snapshot(await live.control('permissions.groups.save', { expectedRevision: data.revision, snapshot: next }));
      const check = snapshot(await live.control('permissions.groups.get'));
      if (!isDeepStrictEqual(check, result) || !isDeepStrictEqual(check.snapshot, next)) throw invalid();
      return { title: '群权限已保存', text: target + '\n' + change + '。已回读核对。', actions: [refresh, groups] };
    } };
}

async function presetPage(ctx: PanelContext, index?: string): Promise<PanelPage> {
  const data = await ctx.control('settings.presets.get') as { presets: { name: string; value: string }[] };
  if (!Array.isArray(data.presets) || !data.presets.length || data.presets.length > 8 ||
    data.presets.some(p => typeof p.name !== 'string' || !p.name || p.name.length > 50 || typeof p.value !== 'string')) throw invalid();
  if (index === undefined) return { title: '内置回复风格', text: '选择一种风格查看修改范围。', actions:
    data.presets.map((p, i) => ({ label: p.name, command: 'admin presets ' + i })) };
  const selected = data.presets[Number(index)];
  if (!selected || !/^[0-7]$/u.test(index)) return blocked();
  const actor = { ...ctx.request.actor, role: 'owner' as const, channelType: 'feishu' };
  const host = createPanelSettingsHost({ configPath: path.join(ctx.root, 'config.env') });
  const before = await host.list({ actor });
  return { title: '确认修改回复风格', text: '全局回复风格 → ' + selected.name + '。重启 Bridge 后生效。',
    async commit(live) {
      if (!isDeepStrictEqual(data, await live.control('settings.presets.get')) || !live.valid()) return blocked();
      const result = await host.update({ actor, expectedVersion: before.version, changes: [{ key: 'replyStyleHint', value: selected.value }] });
      const after = await host.list({ actor });
      if (!result.ok || result.version !== after.version || !after.settings.some(r => r.key === 'replyStyleHint' && r.value === selected.value)) throw invalid();
      return { title: '回复风格已保存', text: selected.name + '。已回读核对，重启 Bridge 后生效。', actions: [styles, admin] };
    } };
}

export async function administrationPage(ctx: PanelContext, command: string, bridge: BridgeControlHost): Promise<PanelPage> {
  const words = command.split(' ');
  try {
    switch (words[1]) {
      case undefined: return { title: '管理与服务', text: '成员角色与群限制单独管理。修改前会显示对象和影响范围。', actions: [
        roles, groups, styles, { label: '项目与工具', command: 'admin tools' }, { label: '重启 Bridge', command: 'admin restart' }] };
      case 'members': case 'role': return await rolePage(ctx, words);
      case 'groups': case 'group': case 'limits': return await groupPage(ctx, words);
      case 'presets': return await presetPage(ctx, words[2]);
      case 'tools': return { title: '项目与工具', text: [
        '/projects 查看已登记项目，发送“切换工作区”选择。', '/access 核对当前项目的开发权限。',
        '/changes preview 审阅隔离变更。', '/inspect 只读检查电脑状态。', '/ext search 关键词 搜索扩展，安装或移除另行核验。',
        '密钥、服务地址、新项目路径、Owner 归属和版本更新请在电脑中控管理。不要在飞书粘贴凭据。'].join('\n'),
        actions: [admin, { label: '我的会话', command: 'sessions' }] };
      case 'restart': if (command !== 'admin restart') return blocked(); return { title: '确认重启 Bridge', text: '所有会话将短暂断线，加载已保存的全局设置。临时模型选择和未确认卡片会失效。',
        confirmLabel: '重启 Bridge', async commit(live) {
          if (!await live.restartIdle?.() || readWorkflowStatus().runs.some(r => ['running','retrying','retry_pending'].includes(r.status))
            || !live.valid()) return { title: '暂未重启', text: '仍有任务或暂时无法确认空闲。请稍后再试。', actions: [admin] };
          const { chatId, userId, messageId } = live.request.actor;
          const result = await bridge.scheduleRestart({ requestedBy: { channelType: 'feishu', chatId, userId, messageId } });
          return result.ok ? { title: '重启请求已受理', text: '连接将短暂中断。稍后重新发送 /panel 核对连接和设置。' }
            : { title: '未能安排重启', text: '请在本机中控的 Bridge 服务中查看状态。' };
        } };
      default: return blocked();
    }
  } catch {
    return { title: '管理入口暂不可用', text: '未提交更改。请在本机核对同一版本的中控、权限文件与当前状态。', actions: [admin] };
  }
}
