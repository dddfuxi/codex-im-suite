import type { ReactNode } from 'react';
import type { BotFleetItem } from '@codex-im-suite/contracts/control-api';
import { botStatus } from '../bot-fleet-view-model.js';
import { Inbox, History, CalendarClock, Boxes, ShieldCheck, Settings, Network, FileText, Search, PlugZap, Bot, BotMessageSquare, GitBranch, Terminal, Power, Map, RefreshCw, Moon, Sun, Download, PanelLeft, PanelsTopLeft } from 'lucide-react';
import { dailyPages, dailyParent, capabilityPages, panelNavigation, panelPageMeta, panelPageAvailable, type PageId, type PanelMode } from '../panel-navigation.js';
import type { PanelState } from '../main.js';
import { connectionStatus } from '../workbench-model.js';
declare const __PANEL_VERSION__: string;

const icons = { overview: Inbox, botFleet: BotMessageSquare, sessions: History, scheduledTasks: CalendarClock, skills: Boxes, permissions: ShieldCheck,
  settings: Settings, architecture: Network, prompts: FileText, memory: Search, mcp: PlugZap, modelsPlugins: Bot,
  release: GitBranch, logs: Terminal, services: Power, blueprint: Map };
type Props = {
  state: PanelState; page: PageId; mode: PanelMode; dark: boolean; refreshing: boolean; updating: boolean;
  desktop: boolean; currentBot?: BotFleetItem;
  navigate(page: PageId): void; changeMode(mode: PanelMode): void; toggleTheme(): void; refresh(): void;
  update?: () => void; restart(): void; children: ReactNode;
};

export function SectionTabs<T extends string>({ items, active, select }: {
  items: readonly (readonly [T, string])[]; active: T; select: (value: T) => void;
}) {
  return <div className="suite-tabs">{items.map(([value, label]) =>
    <button key={value} aria-pressed={active === value} onClick={() => select(value)}>{label}</button>)}</div>;
}

export function PanelShell({ state, page, mode, dark, refreshing, updating, navigate, changeMode, toggleTheme,
  desktop, currentBot, refresh, update, restart, children }: Props) {
  const daily = mode === 'daily';
  const nav = daily ? [{ id: 'daily', label: '', pages: dailyPages }] : panelNavigation;
  const active = daily ? dailyParent(page) : page;
  const title = (id: PageId) => daily && id === 'skills' ? '能力' : panelPageMeta[id].label;
  const bot = page === 'botFleet' && currentBot ? botStatus(currentBot) : undefined;
  const { bridge, ws } = bot
    ? { bridge: currentBot?.running ? '在线' : bot.bridge, ws: bot.feishu }
    : connectionStatus(state.services);
  const live = state.liveSync;
  return <div className="app-shell suite-shell">
    <aside className="sidebar">
      <div className="suite-brand"><span><PanelsTopLeft size={18}/></span><b>Codex IM Suite</b></div>
      <nav className="nav-list" aria-label="主导航">{nav.map(group =>
        <section className="nav-group" key={group.id}>
          {group.label && <div className="nav-group-label">{group.label}</div>}
          {group.pages.filter(id => panelPageAvailable(id, desktop)).map(id => {
            const Icon = icons[id];
            return <button key={id} aria-current={active === id ? 'page' : undefined}
              className={'nav-item' + (active === id ? ' active' : '')} onClick={() => navigate(id)} title={title(id)}>
              <Icon size={17}/><span>{title(id)}</span>
            </button>;
          })}
        </section>)}</nav>
      <div className="sidebar-footer">
        {!daily && <div className="suite-build"><span>{state.suite.branch} · {state.suite.commit}</span>
          <button onClick={restart}>重启面板</button></div>}
        <div className="mode-picker" aria-label="布局">
          <button aria-pressed={daily} title="日常模式" onClick={() => changeMode('daily')}><PanelLeft size={14}/>日常</button>
          <button aria-pressed={!daily} title="专业模式" onClick={() => changeMode('professional')}><PanelsTopLeft size={14}/>专业</button>
        </div>
      </div>
    </aside>
    <main className="workspace">
      <header className="topbar">
        <h1>{title(active ?? page)}</h1>
        {desktop && <button className="suite-current-bot" title={currentBot ? '当前机器人：' + currentBot.name : '查看机器人管理'}
          onClick={() => navigate('botFleet')}><BotMessageSquare size={15}/><span>{currentBot?.name || '核对机器人'}</span></button>}
        <button className="suite-connection" onClick={() => navigate('services')} title="查看连接与服务状态">
          <i data-status={bridge === '在线' && ws === '已连接' ? 'ok' : 'unknown'}/>{bridge} <span>飞书{ws}</span>
        </button>
        <div className="topbar-actions">
          <span className="suite-version" title={live.detail}>面板 {__PANEL_VERSION__}{live.canOpenUpdateCenter && ' · ' + live.summary}</span>
          {update && <button className="suite-update" title={'面板 ' + __PANEL_VERSION__ + ' · ' + live.summary}
            disabled={updating} onClick={update}><Download size={15}/>更新中心</button>}
          <button className="icon-button" aria-label="刷新" title="刷新" onClick={refresh} disabled={refreshing}>
            <RefreshCw size={16} className={refreshing ? 'spin' : ''}/></button>
          <button className="icon-button" aria-label="切换主题" title="切换主题" onClick={toggleTheme}>{dark ? <Sun size={16}/> : <Moon size={16}/>}</button>
        </div>
      </header>
      {daily && active === 'skills' && <SectionTabs items={capabilityPages.map(id => [id, panelPageMeta[id].label] as const)}
        active={page} select={navigate}/>}
      {children}
    </main>
  </div>;
}
