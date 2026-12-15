import fs from 'node:fs';
import path from 'node:path';
import { CTI_HOME } from '../config.js';
import { assertUnredirectedPath, readBoundedIsolationFile } from '../artifacts/isolation-lease.js';
import { McpBridge, type McpManifestRecord } from '../mcp-bridge.js';
import type { PanelContext, PanelPage } from './types.js';
import {
  blockedBridgeSkills, exists, extensionCatalog, extensionCodexHome, extensionHash, manifestBinding, pluginCacheBinding,
  pluginTables, readExtensionSelections, saveExtensionSelection, skillSource, validExtensionId, verifySkillTarget,
  type ExtensionKind, type Manifest,
} from './extension-state.js';

const labels = { skills: 'Skill', mcp: 'MCP', plugins: 'Plugin' };
const verbs = { enable: '启用', disable: '禁用', start: '启动', stop: '停止', check: '检查' };
type Operation = keyof typeof verbs;
interface Item {
  id: string; status: string; binding?: string; enabled?: boolean; detail?: string;
  operations: Operation[]; manifest?: McpManifestRecord; scriptHashes?: string[];
}
const off = (id: string, status: string, detail?: string): Item => ({ id, status, detail, operations: [] });
const invalid = (): PanelPage => ({ title: '操作已失效', text: '身份、会话、运行目录或扩展内容已变化，请重新查看后确认。' });
const failure = (): PanelPage => ({ title: '扩展状态未确认', text: '清单、目录或设置无法安全核验。请在本机中控检查扩展，核对现状后再操作。' });
const safeId = (id: string) => validExtensionId(id) && !/^(?:sk-|ghp_|xox[baprs]-)|(?:secret|token|password|api[_-]?key)[._-]/iu.test(id);
const skillHomes = (root: string) => [
  process.env.CTI_CODEX_HOME || path.join(root, 'runtime', 'codex-home'),
  process.env.CTI_CODEX_OFFICIAL_HOME || path.join(root, 'runtime', 'codex-home-official'),
  process.env.CTI_CODEX_EXTERNAL_HOME || path.join(root, 'runtime', 'codex-home-external'),
  process.env.CTI_CODEX_LOCAL_PRIMARY_HOME || path.join(root, 'runtime', 'codex-home-local-primary'),
];
const scope = (ctx: PanelContext) => extensionHash(JSON.stringify([ctx.root, ctx.request, ctx.config.runtime,
  ctx.config.codexModelSource, extensionCodexHome(), skillHomes(ctx.root)]));
const current = (ctx: PanelContext) => !ctx.signal.aborted && path.isAbsolute(ctx.root) && !path.relative(ctx.root, CTI_HOME)
  && !path.relative(ctx.root, process.env.CTI_HOME || CTI_HOME) && ctx.valid();

function localHealth(manifest: McpManifestRecord) {
  if (manifest.type !== 'http' || manifest.healthCheck?.kind !== 'http' || manifest.healthCheck.resourceUri) return false;
  try {
    const url = new URL(manifest.healthCheck.url || '');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
      && ['127.0.0.1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

function launcherHash(root: string, value: string | undefined) {
  const relative = /^\$\{SUITE_ROOT\}[\\/]scripts[\\/]([a-zA-Z0-9_-]+\.ps1)$/u.exec(value || '')?.[1];
  if (!relative) return;
  const file = path.join(root, 'scripts', relative);
  assertUnredirectedPath(file, true);
  if (!exists(file)) return;
  const raw = readBoundedIsolationFile(file, 1024 * 1024);
  // Only a shipped, exact launcher is eligible. Legacy scripts that kill by PID/port,
  // bootstrap packages or address a hard-coded user profile remain local-only.
  const script = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (/\b(?:Stop-Process|taskkill|Get-NetTCPConnection|npm\s+(?:install|i|run|ci)|npx|uvx|Invoke-Expression)\b|\.claude-to-im\b/iu.test(script)) return;
  return extensionHash(JSON.stringify([file, extensionHash(raw)]));
}

function mcpItem(source: Manifest, active: McpManifestRecord[], resources: string): Item {
  const { id } = source;
  const matches = active.filter(item => item.id.toLowerCase() === id.toLowerCase());
  const manifest = matches[0];
  if (matches.length !== 1 || manifest.id !== id || path.relative(manifest.manifestPath, source.file)) {
    return off(id, '来源不一致', '本机凭据委托或同名覆盖改变了实际来源，请到中控核对。');
  }
  const enabled = manifest.enabled !== false;
  const status = (enabled ? '已启用' : '已禁用') + (manifest.type === 'stdio' ? ' · 按需加载' : ' · 服务未检查');
  if (manifest.requiredEnvironment?.length || source.data.requiredEnvironment != null) {
    return off(id, status, '此项绑定受管凭据，请在本机中控核对。聊天不能读取、设置或代授权凭据。');
  }
  const operations: Operation[] = [];
  const toggle = enabled ? 'disable' : 'enable';
  if (enabled || source.shipped || source.data.enabled !== false) operations.push(toggle);
  const hints = [source.shipped ? '当前版本内置清单。' : '用户清单。服务脚本请在本机核对。'];
  const scriptHashes: string[] = [];
  if (source.shipped && localHealth(manifest)) {
    operations.push('check');
    for (const action of ['start', 'stop'] as const) {
      const hash = launcherHash(resources, action === 'start' ? manifest.launcher : manifest.stopLauncher);
      if (hash && (enabled || action === 'stop')) { operations.push(action); scriptHashes.push(hash); }
    }
    if (!scriptHashes.length) hints.push('此版本没有适合远程控制的脚本，请在本机核对启停。');
    hints.push('检查只确认本机 HTTP 端点可达性。');
  } else if (manifest.type === 'stdio') {
    hints.push('随工具回合按需连接，没有常驻服务状态；启用不代表已握手。');
  } else {
    hints.push('该项需要专用资源、编辑器或非回环检查，请在本机中控操作。');
  }
  return { id, enabled, status, operations, manifest, scriptHashes, binding: manifestBinding(source), detail: hints.join('\n') };
}

function inventory(ctx: PanelContext, kind: ExtensionKind) {
  const { root } = ctx;
  const catalog = extensionCatalog(root);
  const home = extensionCodexHome();
  const state = readExtensionSelections(root);
  const names = new Map<string, string>();
  const add = (id: string) => {
    if (!safeId(id)) return;
    const key = id.toLowerCase(), old = names.get(key), entry = catalog.index.get(key);
    if (old && old !== id || entry && (entry.kind !== kind || id !== entry.id)) catalog.ambiguous.add(key);
    names.set(key, id);
  };
  for (const entry of catalog.index.values()) if (entry.kind === kind) add(entry.id);
  if (kind === 'skills') {
    for (const dir of [path.join(home, 'skills'), path.join(root, 'extensions', 'disabled', 'skills')]) {
      assertUnredirectedPath(dir, true);
      if (!exists(dir)) continue;
      const children = fs.readdirSync(dir, { withFileTypes: true });
      if (children.length > 1024) throw new Error('skill_limit');
      for (const child of children) if (child.isDirectory() && safeId(child.name)
        && exists(path.join(dir, child.name, 'SKILL.md'))) add(child.name);
    }
  }
  const config = path.join(home, 'config.toml');
  if (kind === 'plugins') assertUnredirectedPath(config, true);
  const plugins = kind === 'plugins' && exists(config)
    ? pluginTables(new TextDecoder('utf-8', { fatal: true }).decode(readBoundedIsolationFile(config, 1024 * 1024))) : [];
  for (const table of plugins) add(table.id);
  const bridge = kind === 'mcp' ? new McpBridge(ctx.config) : undefined;
  const active = bridge?.listManifests() || [];
  const detail = (id: string): Item => {
    const key = id.toLowerCase(), manifest = catalog.index.get(key);
    const choice = state.items.find(row => row.kind === kind && row.id.toLowerCase() === key);
    if (catalog.ambiguous.has(key) || (choice && choice.id !== id)) return off(id, '同名冲突', '请在本机核对清单 ID、大小写和安装目录。');
    if (kind === 'mcp') return mcpItem(manifest!, active, catalog.layout.resourceRoot);
    if (kind === 'plugins') {
      const matches = plugins.filter(p => p.id.toLowerCase() === key);
      if (matches.length > 1) return off(id, '同名冲突', '多个市场或配置使用同名插件，请在本机核对。');
      if (!matches.length) return off(id, '仅有清单', '请先在本机 Codex 安装并启用此插件。目录记录不代表插件已安装。');
      const table = matches[0];
      if (table.enabled !== true) return off(id, '本机未启用', '请先在本机 Codex 启用。飞书只能切换已获本机授权的插件。');
      const binding = pluginCacheBinding(home, table);
      if (!binding) return off(id, '未核实安装', '请在本机 Codex 核对插件缓存和安装状态。');
      const enabled = !choice || (choice.enabled && choice.binding === binding);
      return { id, binding, enabled, status: enabled ? '已启用 · 本机已安装' : 'Bridge 已禁用', operations: [enabled ? 'disable' : 'enable'],
        detail: '仅对普通 Codex 会话生效。插件安装、账户授权及全局配置仍由本机 Codex 管理。' };
    }
    if (blockedBridgeSkills().has(key) || /^(?:claude-to-im(?:-core)?|codex-im-suite)$/iu.test(id)) return off(id, '受本机策略保护');
    const source = skillSource(root, home, id, manifest);
    if (!source) return off(id, '仅有清单', '此版本缺少可核验的本机技能包，请在中控核对。');
    for (const dir of skillHomes(root)) verifySkillTarget(path.join(dir, 'skills'), id, source.dir);
    const enabled = choice ? choice.enabled && choice.binding === source.binding : source.origin === 'installed';
    const origin = { disabled: '本机停用目录', bundled: '内置可加载', installed: '本机已安装' }[source.origin];
    return { id, enabled, binding: source.binding, status: (enabled ? '已启用' : '未启用') + ' · ' + origin,
      operations: [enabled ? 'disable' : 'enable'], detail: '仅更改 Bridge 的技能加载范围。保留原始目录和个人 Codex 设置。' };
  };
  const resolve = (id: string) => {
    try { return detail(id); } catch { return off(id, '无法核验', '存在旧目录、重复安装或不可安全读取的内容。请在本机核对，原文件会保留。'); }
  };
  return { state, bridge, names, resolve, catalog };
}

function applicability(ctx: PanelContext, kind: ExtensionKind) {
  if (kind === 'mcp') return 'Bridge 工具清单 · 工具调用仍须通过当前回合权限与隔离检查。';
  if (ctx.config.runtime === 'claude' || (kind === 'plugins' && ctx.config.codexModelSource === 'local_api')) {
    return '当前引擎不适用，仅保存普通 Codex 会话的加载选项。';
  }
  return (ctx.config.runtime === 'auto' ? '仅自动路由到 Codex 时适用。' : '普通 Codex 会话。') + '开关状态不代表本轮已加载。';
}
const effect = (kind: ExtensionKind) => kind === 'mcp'
  ? '下次重新读取工具清单时生效；已有会话缓存可重启 Bridge 刷新。不会同时启停服务或更改全局注册。'
  : '下次普通 Codex 会话初始化时加载；已打开的会话如未更新，请新建会话。';
const keyFor = (item: Item, catalog: ReturnType<typeof extensionCatalog>, stateHash: string) => extensionHash(JSON.stringify([
  item.binding, item.enabled, item.operations, item.scriptHashes, catalog.index.get(item.id.toLowerCase())?.hash, stateHash,
]));
async function check(bridge: McpBridge, manifest: McpManifestRecord, signal: AbortSignal) {
  const health = await bridge.checkHealth(manifest, { signal, timeoutMs: 5_000, maxOutputBytes: 32 * 1024 });
  return health.ok ? 'HTTP 端点可达，尚未验证 MCP 协议或工具。' : '未确认 HTTP 端点可达，请核对服务和工作区。';
}

export async function extensionsPage(ctx: PanelContext, command: string): Promise<PanelPage> {
  try {
    if (!current(ctx)) return invalid();
    const match = /^(skills|mcp|plugins)(?: (page|show|search|enable|disable|check|start|stop) ([^\s]{1,96}))?$/u.exec(command);
    if (!match) return { title: '扩展命令', text: '请打开 Skill、MCP 或 Plugin 列表，按项目操作。仅接受完整 ID。' };
    const kind = match[1] as ExtensionKind, action = match[2] || 'page', arg = match[3] || '1';
    const view = inventory(ctx, kind);
    const title = labels[kind], scopeText = applicability(ctx, kind);
    const back = [{ label: '返回列表', command: kind }];
    if (action === 'page' || action === 'search') {
      const page = action === 'page' && /^[1-9]\d{0,3}$/u.test(arg) ? Number(arg) : 1;
      const all = [...view.names.values()].filter(id => action === 'page' || id.toLowerCase().includes(arg.toLowerCase())).sort();
      const pages = Math.max(1, Math.ceil(all.length / 6));
      if (page > pages) return { title, text: '本页不存在，请重新打开列表。', actions: back };
      const list = all.slice((page - 1) * 6, page * 6).map(view.resolve);
      const actions = list.map(item => ({ label: item.id, command: kind + ' show ' + item.id }));
      if (action === 'search') actions.push(...back);
      if (page > 1) actions.push({ label: '上一页', command: kind + ' page ' + (page - 1) });
      if (action === 'page' && page < pages) actions.push({ label: '下一页', command: kind + ' page ' + (page + 1) });
      const rows = list.map(item => item.id + ' · ' + item.status);
      return { title: title + ' · ' + all.length + ' 项' + (action === 'page' ? ' · ' + page + '/' + pages : ' · 前 6 项'),
        text: [scopeText, ...rows, ...(!rows.length ? ['暂无匹配项目。'] : [])].join('\n'), actions };
    }
    const id = view.names.get(arg.toLowerCase());
    if (!id || !safeId(arg) || id !== arg) return { title, text: '未找到完全匹配的 ID，请从当前列表选择。', actions: back };
    const item = view.resolve(id);
    const actions = item.operations.map(op => ({ label: verbs[op], command: kind + ' ' + op + ' ' + id }));
    const detail: PanelPage = { title: title + ' · ' + id, text: [item.status, item.detail, scopeText].filter(Boolean).join('\n'),
      actions: [...actions, ...back] };
    if (action === 'show') return detail;
    const verb = action as Operation;
    if (!item.operations.includes(verb) || !item.binding) {
      return { ...detail, text: '当前状态不支持此操作。\n' + detail.text };
    }
    if (verb === 'check') {
      if (!current(ctx) || !item.manifest || !view.bridge) return invalid();
      const status = await check(view.bridge, item.manifest, ctx.signal);
      return current(ctx) ? { ...detail, text: status + '\n' + detail.text } : invalid();
    }
    const before = keyFor(item, view.catalog, view.state.hash), original = scope(ctx);
    const toggle = verb === 'enable' || verb === 'disable';
    const label = verbs[verb] + ' ' + id;
    let used = false;
    return {
      title: '确认' + label, confirmLabel: '确认' + verbs[verb],
      text: [item.status, scopeText, toggle ? effect(kind) : '只运行本机随包服务脚本，并复查 HTTP 可达性。该操作可能影响其他会话。'].join('\n'),
      async commit(live) {
        if (used) return invalid();
        used = true;
        let dispatched = false;
        try {
          if (!current(live) || original !== scope(live)) return invalid();
          const next = inventory(live, kind);
          if (next.names.get(id.toLowerCase()) !== id) return invalid();
          const target = next.resolve(id);
          if (!target.binding || !target.operations.includes(verb) || keyFor(target, next.catalog, next.state.hash) !== before || !current(live)) return invalid();
          if (toggle) {
            saveExtensionSelection(live.root, next.state.hash, { kind, id, enabled: verb === 'enable', binding: target.binding }, () => current(live));
            const saved = inventory(live, kind).resolve(id);
            if (saved.enabled !== (verb === 'enable')) return failure();
            return { title: '已保存 · ' + id, text: [saved.status, applicability(live, kind), effect(kind)].join('\n'), actions: back };
          }
          if (!next.bridge || !target.manifest) return invalid();
          const options = { signal: live.signal, timeoutMs: 30_000, maxOutputBytes: 64 * 1024 };
          dispatched = true;
          const result = verb === 'start' ? await next.bridge.startService(target.manifest, options)
            : await next.bridge.stopService(target.manifest, options);
          if (!result.ok || !current(live)) throw new Error('service_control_failed');
          const health = await check(next.bridge, target.manifest, live.signal);
          return { title: id + ' · ' + verbs[verb] + '脚本已完成', text: health + '\n脚本回执不能证明服务已启动或已停止。', actions: back };
        } catch {
          return dispatched ? { title, text: '服务操作结果未确认，请在本机核对进程和服务，未自动重试。', actions: back } : failure();
        }
      },
    };
  } catch { return failure(); }
}
