import type { BotFleetCommands, BotFleetItem, BotFleetSnapshot } from '@codex-im-suite/contracts/control-api';
import type { PanelSettingsStateContract } from '@codex-im-suite/contracts/panel-settings';

export const harnessLabels = {
  codex: 'Codex',
  'deepseek-harness': 'DeepSeek Harness',
  deepseek: '旧版模型配置',
  minimax: 'MiniMax Code',
  claude: 'Claude',
  custom: '自定义配置',
} satisfies Record<BotFleetItem['harness'], string>;
export const miniMaxSetup = 'MCode CLI 0.8.x 支持纯文字问答；兼容的 Mavis 仅支持 Owner 在单个可写工作区的开发任务。不会自动改发 Codex。';
export const deepSeekSetup = '使用本机 DeepSeek Harness。在对应机器人的「设置 → 执行器与模型」中配置模型接入。不会使用桌面应用的登录信息。';
export const legacyDeepSeekSetup = '此机器人沿用旧版 DeepSeek API 模型配置。要使用 DeepSeek Harness，请先停止 Bridge，再在主机器人的「机器人管理 → 编辑」中切换。旧密钥不会自动迁移。';

// Existing installations and historical snapshots use this stable executor id for both CLI generations.
export function executorLabel(id: string, displayName?: string) {
  if (id === 'deepseek') return 'DeepSeek API（旧版）';
  if (id === 'deepseek-harness') return harnessLabels[id];
  if (id === 'codex') return harnessLabels.codex;
  if (id === 'claude-cli') return 'Claude CLI';
  return id === 'mavis-agent' ? harnessLabels.minimax : displayName || id;
}

export function executorHint(id: string, description?: string) {
  if (id === 'deepseek') return legacyDeepSeekSetup;
  if (id === 'deepseek-harness') return description || deepSeekSetup;
  return id === 'mavis-agent' ? miniMaxSetup : description || '暂无说明。';
}

// Do not issue a Codex catalog request while the desktop is still resolving the active bot.
export function modelSettingsView(desktop: boolean, ready: boolean, current: BotFleetItem | undefined,
  stale: boolean, savedExecutor?: string) {
  if (!ready) return { kind: 'pending' } as const;
  if (current?.harness === 'deepseek' || savedExecutor === 'deepseek') {
    const verified = !stale && current?.harness === 'deepseek' && canOpenBot(current);
    return {
      kind: 'deepseek',
      status: verified ? current.configured ? '已配置' : '待接入' : '待核对',
      detail: verified ? current.detail : '请在本机主机器人的面板核对接入状态。',
    } as const;
  }
  if (desktop && (stale || !current)) return { kind: stale ? 'unavailable' : 'pending' } as const;
  return { kind: 'standard' } as const;
}

const preferenceFields = ['defaultWorkDir', 'allowedRoots', 'memoryRepo', 'safetyPolicyProfile', 'replyStyleHint'] as const;
export function botPreferenceChanges(settings: Pick<PanelSettingsStateContract, typeof preferenceFields[number]>, touched: ReadonlySet<string>) {
  return Object.fromEntries(preferenceFields.filter(key => touched.has(key)).map(key => [key, settings[key]]));
}

export const maxBots = 16;
export type BotChange = {
  [K in Exclude<keyof BotFleetCommands, 'botFleet.list'>]: { command: K; payload: BotFleetCommands[K] }
}[Exclude<keyof BotFleetCommands, 'botFleet.list'>];

function validName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= 32 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}#=<>"']/u.test(name);
}

export function readFleet(value: unknown, previous?: BotFleetSnapshot): BotFleetSnapshot {
  const data = value as BotFleetSnapshot | null;
  const bad = new Error('机器人列表与当前面板不匹配，请刷新核对。');
  if (!data || !Array.isArray(data.bots) || !data.bots.length || data.bots.length > maxBots ||
      typeof data.canManage !== 'boolean' || (data.canManage ? data.currentId !== 'default' : data.currentId === 'default' && data.bots.length !== 1) ||
      (previous && (data.currentId !== previous.currentId || data.canManage !== previous.canManage))) throw bad;
  const ids = new Set<string>();
  for (const bot of data.bots) {
    if (!bot || typeof bot.id !== 'string' || !/^(default|[0-9a-f]{32})$/u.test(bot.id) || ids.has(bot.id) ||
        !validName(bot.name) || typeof bot.harness !== 'string' || !Object.hasOwn(harnessLabels, bot.harness) ||
        typeof bot.pinned !== 'boolean' || typeof bot.running !== 'boolean' || typeof bot.configured !== 'boolean' || typeof bot.connected !== 'boolean' ||
        typeof bot.detail !== 'string' || typeof bot.revision !== 'string') throw bad;
    ids.add(bot.id);
  }
  if (!ids.has(data.currentId) || (ids.size > 1 && !ids.has('default'))) throw bad;
  return data;
}

export function botStatus(bot: BotFleetItem) {
  const available = canOpenBot(bot);
  return { bridge: bot.running ? '运行中' : available ? '未见运行' : '未确认',
    feishu: bot.connected ? '已连接' : !available ? '未确认' : !bot.configured ? '待接入' : '未确认' };
}

export function canOpenBot(bot: BotFleetItem) {
  return !!bot.revision && bot.revision !== 'unavailable';
}

export function harnessReadOnly(desktop: boolean, snapshot: BotFleetSnapshot | undefined, stale: boolean) {
  return !desktop || stale || !snapshot?.canManage || snapshot.bots.find(bot => bot.id === snapshot.currentId)?.pinned !== false;
}

export function botEditError(fleet: BotFleetSnapshot, initial: BotFleetItem | undefined, rawName: string, harness: BotFleetItem['harness']) {
  if (!fleet.canManage) return '请切回主机器人管理机器人。';
  const current = fleet.bots.find(b => b.id === initial?.id);
  if (initial && (!canOpenBot(initial) || current?.revision !== initial.revision)) return '配置已变化或不可用，请关闭后重新编辑。';
  if (!initial && fleet.bots.length >= maxBots) return '本机最多可添加 16 个机器人。';
  const name = rawName.trim().normalize();
  if (!validName(name) || /\p{Cc}/u.test(rawName)) return '名称需为 1 至 32 个字符，不能包含 #、=、尖括号、引号或控制字符。';
  if (fleet.bots.some(b => b.id !== initial?.id && b.name.trim().normalize().toLowerCase() === name.toLowerCase())) return '该名称已被使用，请换一个。';
  if (!Object.hasOwn(harnessLabels, harness) || (harness === 'custom' && current?.harness !== 'custom')) return '请选择可用的默认执行器。';
  if (harness === 'deepseek' && current?.harness !== 'deepseek') return 'DeepSeek API 是模型来源，请选择 DeepSeek Harness 执行器。';
  if (current?.running && current.harness !== harness) return '请先切换到对应机器人，在「服务与执行器」页停止 Bridge，再切换执行器。';
  return '';
}

export function buildBotEdit(fleet: BotFleetSnapshot, initial: BotFleetItem | undefined, rawName: string, harness: BotFleetItem['harness']): BotChange {
  const error = botEditError(fleet, initial, rawName, harness);
  if (error) throw new Error(error);
  const name = rawName.trim().normalize();
  if (initial) return { command: 'botFleet.edit', payload: { id: initial.id, revision: initial.revision, name, harness } };
  if (harness === 'custom' || harness === 'deepseek') throw new Error('新机器人需要指定默认执行器。');
  return { command: 'botFleet.create', payload: { name, harness } };
}

export function checkBotReceipt(before: BotFleetSnapshot, change: BotChange, value: unknown) {
  const mismatch = new Error('无法确认操作结果，请刷新列表核对后再操作。');
  if (change.command === 'botFleet.open') {
    if (value !== 'opened') throw mismatch;
    return { snapshot: before, message: '正在切换机器人…' };
  }
  const snapshot = readFleet(value, before);
  if (change.command === 'botFleet.create') {
    const matches = snapshot.bots.filter(b => !before.bots.some(old => old.id === b.id) &&
      b.name === change.payload.name && b.harness === change.payload.harness);
    if (matches.length !== 1 || !matches[0].pinned) throw mismatch;
    return { snapshot, message: `已添加「${matches[0].name}」。请先「配置接入」，再点名称切换机器人并启动服务。` };
  }
  const bot = snapshot.bots.find(b => b.id === change.payload.id);
  if (!bot) throw mismatch;
  if (change.command === 'botFleet.configure') {
    if (!canOpenBot(bot)) throw mismatch;
    return { snapshot, message: bot.revision === change.payload.revision ? '接入配置没有变化。' :
      bot.configured ? `「${bot.name}」已配置。请切换到对应机器人，在服务页启动 Bridge，核对飞书连接。` :
        `「${bot.name}」的接入配置尚未齐全，请核对列表提示。` };
  }
  const original = before.bots.find(b => b.id === bot.id);
  if (!original || bot.name !== change.payload.name || bot.harness !== change.payload.harness ||
      bot.pinned !== (original.pinned || original.harness !== bot.harness)) throw mismatch;
  return { snapshot, message: `已更新「${bot.name}」。${bot.configured ? '' : '请继续配置接入。'}` };
}
