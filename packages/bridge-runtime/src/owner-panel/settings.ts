import path from 'node:path';
import type {
  CodexModelOptionContract, PanelSettingChangeContract, PanelSettingEntryContract,
  PanelSettingsScalar, PanelSettingsSnapshotContract,
} from '@codex-im-suite/contracts/panel-settings';
import { currentOwnerSnapshot } from '../artifacts/workspace-change-approval.js';
import { readBoundedIsolationFile } from '../artifacts/isolation-lease.js';
import { CTI_HOME, loadConfig, readEnvEntries, type Config } from '../config.js';
import { discoverCodexModelCatalog } from '../codex-model-catalog.js';
import type { CodexModelSource, CodexReasoningEffort } from '../codex-execution-profile.js';
import { getLocalRouterMode } from '../local-llm-router.js';
import { createPanelSettingsHost } from '../panel-settings-host.js';
import { changeOwnerModel, ownerModelAvailable, ownerModelChoice, ownerModelKey, type OwnerModelChoice } from './model-selection.js';
import type { PanelContext, PanelPage } from './types.js';

const sources = { official: '官方 Codex', external_api: '外部 API', local_api: '本地 API' };
const efforts: CodexReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const effortNames = ['最低', '低', '中', '高', '最高'];
const styles = new Map([['brief', '简洁、结果优先'], ['steps', '分步骤说明，给出可操作的建议'], ['detail', '详细解释，附上示例'], ['default', '']]);
const presets: Record<string, (string | number | boolean)[]> = {
  replyStyleHint: [...styles.keys()], bridgeProcessingTimeoutMs: [60000, 180000, 300000, 600000, 1800000],
  localAiTimeoutMs: [15000, 45000, 90000, 180000], localAiToolStepLimit: [4, 6, 8, 12],
  memoryOptimizerEnabled: [true, false], memoryOptimizerIntervalDays: [1, 3, 7, 14, 30],
  decisionTimeoutMs: [2000, 5000, 8000, 15000], lightChatRouterTimeoutMs: [500, 1000, 1500, 3000, 5000],
};
const groups = new Map([
  ['routing', { label: '模型路由与故障转移', keys: ['codexRoutingMode', 'codexApiFallbackChain'] }],
  ['memory', { label: '记忆整理', keys: ['memoryOptimizerEnabled', 'memoryOptimizerIntervalDays', 'memoryOptimizerModelSource'] }],
  ['judgment', { label: '判断与轻聊', keys: ['decisionProvider', 'decisionMode', 'decisionResponseMode', 'decisionTimeoutMs',
    'lightChatRouterProvider', 'lightChatRouterMode', 'lightChatRouterTimeoutMs'] }],
]);
const descriptions = new Map(Object.entries({
  manual: '手动指定', auto_failover: '自动故障转移', off: '关闭', shadow: '仅观察', assist: '辅助判断',
  explicit: '明确要求时', auto: '自动判断', jev: 'Jev', coordinator: '内置协调器',
  codex_primary: 'Codex 主来源', local_ai: '本地模型', external_api: '外部 API',
}));
const action = (label: string, command: string) => ({ label, command });
const settings = action('返回设置', 'settings');
const models = action('返回模型', 'models');
const blocked = (text = '权限、会话或设置已变化，请重新查看。'): PanelPage => ({
  title: '未应用更改', text, actions: [models, settings],
});
const isSource = (value: string): value is CodexModelSource => Object.hasOwn(sources, value);
const samePath = (a: string, b: string) => !!a && !!b && path.isAbsolute(a) && path.isAbsolute(b) && !path.relative(a, b);
const scopeKey = ({ request: r }: PanelContext) => ownerModelKey(r.sessionId, r.actor.chatId, r.actor.userId);

/** Capture no authorization callback, input text or panel session in the long-lived choice. */
function bindingGuard({ root, request, store }: PanelContext) {
  const { actor, bindingId, sessionId, root: workspace } = request;
  const permissions = path.join(root, 'data', 'permissions.json');
  return () => {
    const binding = store.getChannelBinding('feishu', actor.chatId);
    return !!binding?.active && binding.channelType === 'feishu' && binding.chatType === 'p2p' && binding.id === bindingId
      && binding.chatId === actor.chatId && binding.codepilotSessionId === sessionId
      && samePath(binding.workingDirectory, workspace) && samePath(store.getSession(sessionId)?.working_directory || '', workspace)
      && !!currentOwnerSnapshot(permissions, actor);
  };
}

function valid(ctx: PanelContext) {
  return !ctx.signal.aborted && ctx.valid() && samePath(ctx.root, CTI_HOME)
    && samePath(ctx.root, process.env.CTI_HOME || CTI_HOME) && bindingGuard(ctx)();
}

async function read(ctx: PanelContext) {
  if (!valid(ctx)) throw new Error('owner_settings_invalid');
  const configPath = path.join(ctx.root, 'config.env');
  const actor = { ...ctx.request.actor, channelType: 'feishu', role: 'owner' as const };
  const host = createPanelSettingsHost({ configPath });
  const snapshot = await host.list({ actor });
  const saved = loadConfig({ configPath, requireExisting: true });
  const env = new Map(readEnvEntries(readBoundedIsolationFile(configPath, 1024 ** 2).toString('utf8')));
  if (!valid(ctx) || (await host.list({ actor })).version !== snapshot.version) throw new Error('owner_settings_changed');
  return { actor, host, snapshot, saved, env, entry: (key: string) => snapshot.settings.find(item => item.key === key)! };
}
type View = Awaited<ReturnType<typeof read>>;

function confirmed(ctx: PanelContext, snapshot: PanelSettingsSnapshotContract, apply: (live: PanelContext, view: View) => Promise<PanelPage>) {
  const { root, config, request } = ctx;
  const key = scopeKey(ctx);
  let consumed = false;
  return async (live: PanelContext): Promise<PanelPage> => {
    if (consumed) return blocked('本次确认已使用，请重新选择。');
    consumed = true;
    try {
      if (live.config !== config || !samePath(root, live.root) || !samePath(live.request.root, request.root)
        || live.request.bindingId !== request.bindingId || scopeKey(live) !== key) return blocked();
      const next = await read(live);
      if (next.snapshot.version !== snapshot.version || !valid(live)) return blocked();
      return await apply(live, next);
    } catch { return { title: '更改未核实', text: '无法核实保存结果，请重新读取设置。', actions: [settings, models] }; }
  };
}

function save(ctx: PanelContext, view: View, changes: PanelSettingChangeContract[], text: string): PanelPage {
  return {
    title: '确认修改全局设置', text: text + '\n影响所有使用此配置的会话。重启 Bridge 后生效。', confirmLabel: '保存全局设置',
    commit: confirmed(ctx, view.snapshot, async (live, { actor, host, snapshot }) => {
      const result = await host.update({ actor, expectedVersion: snapshot.version, changes });
      const after = await host.list({ actor });
      if (!valid(live) || !result.written || !result.ok || result.version !== after.version
        || !changes.every(item => after.settings.some(row => row.key === item.key && row.value === item.value))) {
        return { title: '保存结果未核实', text: '请在本机核对配置后再操作。' };
      }
      return { title: '全局设置已保存', text: text + '\n已回读核对。重启 Bridge 后生效，本次尚未重启。', actions: [settings, models] };
    }),
  };
}

function display(key: string, value: PanelSettingsScalar): string {
  if (key === 'replyStyleHint' && ![...styles.values()].includes(String(value))) return '自定义（仅本机显示）';
  if (typeof value === 'boolean') return value ? '开启' : '关闭';
  if (value === '') return '默认';
  if (key.endsWith('Ms')) return Number(value) / 1000 + ' 秒';
  if (key === 'codexApiFallbackChain') return String(value).split(',').filter(isSource).map(v => sources[v]).join(' → ');
  return descriptions.get(String(value)) ?? String(value);
}

function normalize(row: PanelSettingEntryContract, raw: string): PanelSettingsScalar | undefined {
  if (!row.writable) return;
  if (row.key === 'replyStyleHint') return styles.get(raw) ?? [...styles.values()].find(v => !!v && v === raw);
  if (row.type === 'enum' && row.enumValues?.includes(raw)) return raw;
  if (row.key === 'codexApiFallbackChain') {
    const chain = raw.split(',');
    if (chain.length >= 2 && chain.length <= 3 && chain.every(isSource) && new Set(chain).size === chain.length) return raw;
  }
  if (row.type === 'boolean') {
    if (['true', 'on', '开启'].includes(raw)) return true;
    if (['false', 'off', '关闭'].includes(raw)) return false;
  }
  if (row.type === 'number' && /^[1-9]\d{0,7}$/u.test(raw) && Number(raw) >= row.minimum! && Number(raw) <= row.maximum!) return Number(raw);
}

function serviceOrigin(value?: string, loopback = false) {
  try {
    const url = new URL(value || '');
    if (url.username || url.password || url.hash) return;
    if (loopback && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return;
    if (url.protocol === 'https:' || (loopback && url.protocol === 'http:')) return url.origin;
  } catch { return; }
}

/** These descriptions gate both menu choices and typed commands. An empty
 * string means no service change. Undefined means the choice is inadmissible. */
function impact(ctx: PanelContext, view: View, key: string, value: PanelSettingsScalar): string | undefined {
  const config = view.saved;
  const localOnly = [config, ctx.config].some(c => getLocalRouterMode(c) === 'local_only');
  const admitted = (source: CodexModelSource) => enabled(view, source) && (!localOnly || source === 'local_api');
  const current = config.codexModelSource || 'official';
  const chain = config.codexApiFallbackChain || [];
  const route = (mode: string) => mode === 'manual' ? [current] : chain;
  const describe = (items: CodexModelSource[]) => items.map(item => sources[item]).join(' → ');
  if (key === 'codexRoutingMode' || key === 'codexApiFallbackChain') {
    const order = key === 'codexApiFallbackChain' ? String(value).split(',').filter(isSource) : route(String(value));
    if (!order.every(admitted) || !order.length || (value === 'auto_failover'
      && (order.length < 2 || view.env.get('CTI_CODEX_API_FALLBACK_CHAIN') !== order.join(',')))) return;
    const pending = key === 'codexApiFallbackChain' && config.codexRoutingMode !== 'auto_failover';
    return (pending ? '本次仅保存顺序，启用自动切换需另行确认。' : '重启后按此顺序选择来源。')
      + '\n' + describe(order) + '。' + (order.some(item => item !== 'local_api')
        ? '使用时，私聊和群聊任务的正文及允许的上下文可能外发给上述服务。' : '仅使用本机服务。');
  }
  if (key === 'memoryOptimizerModelSource' || (key === 'memoryOptimizerEnabled' && value === true)) {
    const source = key === 'memoryOptimizerModelSource' ? value : config.memoryOptimizerModelSource;
    const order: CodexModelSource[] = source === 'local_ai' ? ['local_api'] : source === 'external_api' ? ['external_api']
      : route(config.codexRoutingMode || 'manual');
    if (!order.length || !order.every(admitted)) return;
    return '来源偏好：' + describe(order) + '。当前仅在本机按规则生成记忆草稿，不调用模型、不外发记忆。';
  }
  if (['decisionProvider', 'decisionMode', 'decisionResponseMode', 'lightChatRouterProvider', 'lightChatRouterMode'].includes(key)) {
    if (value === 'off' || value === 'coordinator') return '仅保存判断偏好，不修改主模型。';
    const provider = key.endsWith('Provider') ? value : key === 'lightChatRouterMode' ? config.lightChatRouterProvider : config.decisionProvider;
    if (provider === 'coordinator') return '仅保存内置协调器的轻聊偏好。';
    if (localOnly || provider !== 'jev' || !config.decisionApiKey?.trim() || !serviceOrigin(config.decisionBaseUrl)
      || !config.decisionModel?.trim()) return;
    return '来源：已配置的 Jev 服务。启用该服务的执行器可能向其外发待判断的消息和相关上下文。当前仅保存偏好，不代表已接入或已调用。';
  }
  return '';
}

function settingMenu(ctx: PanelContext, view: View, words: string[]): PanelPage {
  const [, op, key, raw] = words;
  const group = op === 'group' && words.length === 3 ? groups.get(key) : undefined;
  if (words.length === 1 || group) {
    const rows = (group?.keys || ['replyStyleHint', 'bridgeProcessingTimeoutMs', 'localAiTimeoutMs', 'localAiToolStepLimit']).map(view.entry);
    const nav = group ? [settings] : [...Array.from(groups, ([name, item]) => action(item.label, 'settings group ' + name)), action('模型与推理', 'models')];
    const edits = rows.map(row => action(row.label.replace(/（.+）/u, ''), 'settings edit ' + row.key));
    if (group) return { title: group.label, text: rows.map(row => row.label + '：' + display(row.key, row.value)).join('\n')
      + (key === 'routing' ? '\n先保存可用来源的顺序，再单独开启自动切换。' : ''), actions: [...edits, ...nav] };
    return { title: '全局设置', text: ['选择一项查看可选值。保存后需重启 Bridge。',
      ...rows.map(row => row.label + '：' + display(row.key, row.value)),
      '模型与服务在「模型」中单独选择。成员和群权限在「管理与服务」。密钥、地址和目录请在本机管理。'].join('\n'),
    actions: [...edits, ...nav] };
  }
  if (!Object.hasOwn(presets, key) && ![...groups.values()].some(item => item.keys.includes(key))) return blocked('此项需在模型菜单或本机中控修改。请勿在聊天中发送密钥。');
  const row = view.entry(key);
  if (op === 'edit' && words.length === 3) {
    const all = Object.keys(sources);
    const choices = presets[key] ?? row.enumValues ?? all.flatMap(a => all.filter(b => b !== a).map(b => a + ',' + b));
    const options = choices.flatMap(value => {
      const normalized = normalize(row, String(value));
      return normalized === undefined || impact(ctx, view, key, normalized) === undefined ? []
        : [action(display(key, normalized), 'settings set ' + key + ' ' + value)];
    });
    return { title: row.label, text: '当前保存：' + display(key, row.value)
      + (key === 'codexApiFallbackChain' ? '\n也可发送 /settings set codexApiFallbackChain 来源1,来源2,来源3。来源：local_api、official、external_api。' : '')
      + (options.length < choices.length ? '\n未配置或受当前策略限制的选项已隐藏。' : '')
      + (row.type === 'number' ? '\n自定义：/panel settings set ' + key + ' 数值（' + row.minimum + '–' + row.maximum + '）' : ''),
    actions: [...options, settings] };
  }
  const value = op === 'set' && words.length === 4 ? normalize(row, raw) : undefined;
  if (value === undefined) return blocked('取值不在允许范围内，请从设置页选择。');
  const note = impact(ctx, view, key, value);
  if (note === undefined) return blocked('模型来源未完整配置、顺序未明确保存，或受仅本地策略限制。请在本机核对。');
  return save(ctx, view, [{ key, value }], row.label + '：' + display(key, row.value) + ' → ' + display(key, value)
    + (note ? '\n' + note : ''));
}

const modelName = (config: Config, source: CodexModelSource) =>
  (source === 'local_api' ? config.localAiModel : config.codexModel)?.trim() || '';

function safeId(value: string, view: View): boolean {
  return /^[a-z0-9][a-z0-9._:-]{0,63}(?:\/[a-z0-9][a-z0-9._:-]{0,63})?$/iu.test(value)
    && !value.includes('..') && !/^(?:[a-z]:|sk-|ghp_|xox[baprs]-)|secret|token|password|api[_-]?key/iu.test(value)
    && ![view.saved.localAiApiKey, view.saved.codexApiKey, view.saved.decisionApiKey].some(s => s && value.includes(s));
}
function label(view: View, id?: string) {
  return !id ? '来源默认' : safeId(id, view) ? id : '仅本机显示';
}

function enabled(view: View, source: CodexModelSource) {
  if (getLocalRouterMode(view.saved) === 'local_only' && source !== 'local_api') return false;
  if (source === 'official') return true;
  if (source === 'external_api') return !!serviceOrigin(view.saved.codexBaseUrl) && !!view.saved.codexApiKey?.trim();
  return !!view.saved.ollamaEnabled && !!serviceOrigin(view.saved.localAiBaseUrl, true)
    && ['CTI_LOCAL_AI_MODEL', 'CTI_OLLAMA_MODEL', 'CTI_LOCAL_AI_BASE_URL', 'CTI_OLLAMA_BASE_URL']
    .some(key => !!view.env.get(key)?.trim());
}

function privateSource(ctx: PanelContext, view: View) {
  const active = ctx.config.codexModelSource ?? 'official';
  if (!ownerModelAvailable(ctx.config) || active === 'local_api' || getLocalRouterMode(ctx.config) === 'local_only'
    || ctx.config.codexRoutingMode === 'auto_failover' || !enabled(view, active)) return;
  if (active === 'external_api' && (ctx.config.codexBaseUrl !== view.saved.codexBaseUrl
    || ctx.config.codexApiKey !== view.saved.codexApiKey)) return;
  return active;
}

function privatePreview(ctx: PanelContext, view: View, choice?: OwnerModelChoice): PanelPage {
  const prior = ownerModelChoice(ctx.config, scopeKey(ctx));
  const summary = choice ? label(view, choice.model) + ' · 推理 ' + choice.effort : '跟随当前运行的默认模型';
  return { title: '只修改当前私聊', text: summary + '\n下次调用当前 Codex 来源时使用新线程；教程推理固定 low。重启后恢复默认。',
    confirmLabel: '确认切换', commit: confirmed(ctx, view.snapshot, async (live, fresh) => {
      const key = scopeKey(live);
      if (ownerModelChoice(live.config, key) !== prior || (choice && privateSource(live, fresh) !== choice.source)) return blocked();
      const guard = bindingGuard(live);
      if (!valid(live)) return blocked();
      live.store.updateChannelBinding(live.request.bindingId, { sdkSessionId: '' });
      if (live.store.getChannelBinding('feishu', live.request.actor.chatId)?.sdkSessionId !== '' || !valid(live)) return blocked();
      changeOwnerModel(live.config, key, choice, guard);
      const current = ownerModelChoice(live.config, key);
      if (current?.source !== choice?.source || current?.model !== choice?.model || current?.effort !== choice?.effort) return blocked();
      return { title: '当前私聊已切换', text: summary + '\n下次调用该 Codex 来源时生效。未发起推理，全局设置不变。', actions: [models] };
    }) };
}

type Discover = typeof discoverCodexModelCatalog;
async function catalog(ctx: PanelContext, view: View, source: CodexModelSource, discover: Discover) {
  if (!valid(ctx) || !enabled(view, source) || (getLocalRouterMode(ctx.config) === 'local_only' && source !== 'local_api')) return [];
  const result = await discover({ source, savedConfig: view.saved, timeoutMs: 10000 }, ctx.signal);
  if (!valid(ctx) || result.status !== 'ready') return [];
  return result.models.filter(row => !row.hidden && safeId(row.id, view));
}

function matchingEfforts(item?: CodexModelOptionContract) {
  const supported = item?.supportedReasoningEfforts;
  return supported?.length ? efforts.filter(level => supported.includes(level)) : efforts;
}

function catalogPage(items: CodexModelOptionContract[], source: CodexModelSource, mode: string, page: number): PanelPage {
  const rows = items.slice(page * 5, page * 5 + 5);
  if (!rows.length) return blocked('未读到可用模型。请核对已保存的服务和登录状态，或重新打开目录。');
  const target = mode === 'list' ? 'use' : mode === 'global' ? 'default' : 'source ' + source;
  const nav = 'models ' + mode + ' ' + source + ' ';
  return { title: sources[source] + ' · ' + (mode === 'list' ? '当前私聊' : '全局默认'),
    text: rows.map((row, index) => (index + 1) + '. ' + row.id
      + (row.supportedReasoningEfforts.length ? ' · ' + matchingEfforts(row).join('/') : '')).join('\n')
      + '\n目录列出不代表已调用。选择后先预览。',
    actions: [...rows.map((row, index) => action((index + 1) + '. ' + row.id.slice(0, 27), 'models ' + target + ' ' + row.id)),
      ...(page ? [action('上一页', nav + (page - 1))] : []), ...(items.length > (page + 1) * 5 ? [action('下一页', nav + (page + 1))] : []), models] };
}

async function modelMenu(ctx: PanelContext, view: View, words: string[], discover: Discover): Promise<PanelPage> {
  const [, op, arg, detail] = words;
  const source = view.saved.codexModelSource ?? 'official';
  const active = ctx.config.codexModelSource ?? 'official';
  const temporary = privateSource(ctx, view);
  const selected = ownerModelChoice(ctx.config, scopeKey(ctx));
  const model = selected?.model ?? modelName(ctx.config, active);
  const effort = selected?.effort ?? ctx.config.codexReasoningEffort ?? 'low';
  const savedEffort = view.saved.codexReasoningEffort || 'low';
  const savedModel = modelName(view.saved, source);
  const manual = view.saved.codexRoutingMode !== 'auto_failover';
  const canBrowse = (target: CodexModelSource) => enabled(view, target)
    && (getLocalRouterMode(ctx.config) !== 'local_only' || target === 'local_api');
  if (!op) {
    const privateActions = temporary ? [action('切换当前私聊模型', 'models list'), action('私聊推理强度', 'models effort')] : [];
    return { title: '模型与推理', text: [
      ownerModelAvailable(ctx.config)
        ? (selected ? '私聊选择' : '启动配置') + '：' + sources[active] + ' · ' + label(view, model) + (active === 'local_api' ? '' : ' · ' + effort)
        : '运行引擎未加载 Codex 主链。',
      '保存的默认值：' + sources[source] + ' · ' + label(view, savedModel) + (source === 'local_api' ? '' : ' · ' + savedEffort),
      manual ? '全局设置需重启。' : '已启用自动切换，顺序见「路由与故障转移」。',
      temporary ? '私聊选择仅保留到 Bridge 重启，不影响群聊。' : '当前路由不支持临时指定 SDK 模型。',
      '实际使用以每轮回执为准。'].join('\n'),
    actions: [...privateActions, ...(selected ? [action('恢复私聊默认', 'models reset')] : []),
      ...(manual && canBrowse(source) ? [action('全局默认模型', 'models global')] : []),
      ...(manual && source !== 'local_api' && canBrowse(source) ? [action('全局推理强度', 'models strength')] : []),
      ...(manual ? [action('切换全局来源', 'models source')] : []), action('路由与故障转移', 'settings group routing'), action('其他设置', 'settings')] };
  }
  if (op === 'reset' && selected && words.length === 2) return privatePreview(ctx, view);
  if ((op === 'effort' && temporary || op === 'strength' && manual && source !== 'local_api' && canBrowse(source)) && words.length <= 3) {
    const local = op === 'effort';
    const target = local ? temporary! : source;
    const id = local ? model : savedModel;
    const rows = await catalog(ctx, view, target, discover);
    const item = rows.find(row => id ? row.id === id : row.isDefault);
    const available = matchingEfforts(item);
    if (!arg) return { title: local ? '当前私聊推理强度' : '全局推理强度',
      text: label(view, id) + ' · ' + (local ? effort : savedEffort) + '\n教程和分类仍使用 low。'
        + (item?.supportedReasoningEfforts.length ? '' : '目录未声明支持范围，实际提交以回执为准。'),
      actions: [...available.map(level => action(effortNames[efforts.indexOf(level)] + ' · ' + level, 'models ' + op + ' ' + level)), models] };
    const next = available.find(level => level === arg);
    if (!next) return blocked('该推理强度不在可选范围内。');
    return local ? privatePreview(ctx, view, { source: temporary!, model: model || undefined, effort: next })
      : save(ctx, view, [{ key: 'codexReasoningEffort', value: next }], '普通任务推理强度：' + savedEffort + ' → ' + next);
  }
  if (op === 'source' && manual && !arg) {
    const targets = (Object.keys(sources) as CodexModelSource[]).filter(value => value !== source && canBrowse(value));
    return { title: '切换全局来源', text: '当前保存：' + sources[source]
      + '\n仅展示已有配置的来源。先选目标服务和模型，再单独确认变更。地址与密钥只在本机管理。',
    actions: [...targets.map(value => action(sources[value], 'models target ' + value)), models] };
  }
  if (['global', 'target', 'list'].includes(op) && words.length <= 4) {
    const target = arg ?? (op === 'list' ? temporary ?? source : source);
    if (!isSource(target) || !canBrowse(target) || (detail && !/^\d{1,4}$/u.test(detail))) return blocked('此来源未配置或不符合当前路由。');
    const mode = op === 'list' && target === temporary ? 'list' : target === source ? 'global' : 'target';
    if (mode !== 'list' && !manual) return blocked('请先在「路由与故障转移」选择手动模式。');
    return catalogPage(await catalog(ctx, view, target, discover), target, mode, Number(detail || 0));
  }
  const switching = op === 'source' && manual && isSource(arg) && arg !== source;
  const target = switching ? arg : op === 'use' ? temporary : op === 'default' && manual ? source : undefined;
  if (!target || !canBrowse(target) || words.length !== (switching && detail ? 4 : 3)) {
    return blocked('请从目录选择。临时切换仅用于当前手动指定的 Codex SDK 来源。');
  }
  const id = switching ? detail : arg;
  if (id && !safeId(id, view)) return blocked('模型名无效，请从目录选择。');
  const rows = await catalog(ctx, view, target, discover);
  // Never carry a model ID from a different service into a new endpoint.
  if (!id) return catalogPage(rows, target, 'target', 0);
  const item = rows.find(row => row.id === id);
  if (!item) return blocked('该模型不在当前可用目录中，请刷新目录后再选。');
  const available = matchingEfforts(item);
  const previous = op === 'use' ? effort : savedEffort;
  const level = available.includes(previous) ? previous : available.find(v => v === item.defaultReasoningEffort) ?? available[0];
  if (!level && target !== 'local_api') return blocked('此模型没有兼容的推理强度。');
  if (op === 'use' && temporary) return privatePreview(ctx, view, { source: temporary, model: id, effort: level });
  const local = target === 'local_api';
  const changes: PanelSettingChangeContract[] = [
    { key: 'codexModelSource', value: target }, { key: local ? 'localAiModel' : 'codexModel', value: id },
  ];
  if (!local && level !== savedEffort) changes.push({ key: 'codexReasoningEffort', value: level });
  return save(ctx, view, changes, sources[source] + ' · ' + label(view, savedModel) + ' → ' + sources[target] + ' · ' + id
    + (local ? (id === view.saved.localAiModel ? '' : '\n将关闭已保存的附件输入，请在本机重新核验。') : ' · ' + level)
    + (switching ? '\n后续任务会交给该来源处理，使用它已保存的连接设置。' : ''));
}

export async function settingsPage(ctx: PanelContext, command: string, discover: Discover = discoverCodexModelCatalog): Promise<PanelPage> {
  try {
    const view = await read(ctx);
    if (command.length > 600 || /[\u0000-\u001F\u007F]/u.test(command)) return blocked();
    const words = command.trim().split(/ +/u);
    if (words[0] === 'models') return await modelMenu(ctx, view, words, discover);
    if (words[0] !== 'settings') return blocked();
    if (words.length === 4 && words[1] === 'set') {
      const modelKey = view.saved.codexModelSource === 'local_api' ? 'localAiModel' : 'codexModel';
      const op = words[2] === modelKey ? 'default' : words[2] === 'codexReasoningEffort' ? 'strength'
        : words[2] === 'codexModelSource' ? 'source' : undefined;
      if (op) return await modelMenu(ctx, view, ['models', op, words[3]], discover);
    }
    return settingMenu(ctx, view, words);
  } catch { return blocked('无法核实配置或模型目录。请在本机检查服务、权限和配置。'); }
}
