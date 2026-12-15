import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Bot, Plus, X } from 'lucide-react';
import type { BotFleetItem, BotFleetSnapshot } from '@codex-im-suite/contracts/control-api';
import { botEditError, botStatus, buildBotEdit, canOpenBot, deepSeekSetup, legacyDeepSeekSetup, harnessLabels, maxBots, miniMaxSetup } from '../bot-fleet-view-model.js';
import type { useBotFleet } from '../use-bot-fleet.js';
import './bot-fleet.css';

type Fleet = ReturnType<typeof useBotFleet>;

function BotEditor({ fleet, snapshot, initial, close }: {
  fleet: Fleet; snapshot: BotFleetSnapshot; initial?: BotFleetItem; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(initial?.name ?? '');
  const [harness, setHarness] = useState<BotFleetItem['harness']>(initial?.harness ?? 'codex');
  const active = snapshot.bots.find(b => b.id === initial?.id);
  const validation = botEditError(snapshot, initial, name, harness);
  const unchanged = initial && name.trim() === initial.name && harness === initial.harness;
  const disabled = fleet.busy || fleet.stale || !!validation || unchanged;
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector('input')?.focus();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="bot-dialog" aria-labelledby="bot-editor-title"
    onCancel={e => { e.preventDefault(); if (!fleet.busy) close(); }}>
    <form onSubmit={async event => {
      event.preventDefault();
      if (disabled) return;
      if (await fleet.change(buildBotEdit(snapshot, initial, name, harness))) close();
    }}>
      <header><h2 id="bot-editor-title">{initial ? '编辑机器人' : '添加机器人'}</h2>
        <button type="button" className="row-action" aria-label="关闭" disabled={fleet.busy} onClick={close}><X size={17}/></button></header>
      <label>机器人名称<input required maxLength={32} autoComplete="off" value={name}
        placeholder="例如：研发助手" onChange={event => setName(event.target.value)}/></label>
      <label>默认执行后端<select value={harness} disabled={active?.running}
        onChange={event => setHarness(event.target.value as BotFleetItem['harness'])}>
        {Object.entries(harnessLabels).filter(([key]) => !['custom', 'deepseek'].includes(key) || initial?.harness === key).map(([key, label]) =>
          <option key={key} value={key}>{label}</option>)}
      </select></label>
      <p>{active?.running ? '运行中仅可改名。切换后端前，请先在该机器人的服务页停止 Bridge。'
        : harness === 'deepseek-harness' ? deepSeekSetup
        : harness === 'deepseek' ? legacyDeepSeekSetup
        : harness === 'minimax' ? '在「配置接入」中填写飞书应用信息。可先保存，启动前再选择命令行入口。'
        : !initial ? '添加后，在「配置接入」中填写独立的飞书应用信息。' : '保存后，请在对应面板的服务页启动 Bridge。'}</p>
      {harness === 'minimax' && <p>{miniMaxSetup}</p>}
      {initial?.harness === 'deepseek' && harness !== initial.harness &&
        <p>保存后将停止使用旧版 DeepSeek API。原密钥保留在本机，不会转给新执行器。</p>}
      {initial && !initial.pinned && harness !== initial.harness &&
        <p>更换后将绑定所选后端，今后只能在「机器人管理」中切换。只改名会保留原来的路由设置。</p>}
      {(fleet.error || (name && validation)) && <p className="bot-error" role="alert">{fleet.error || validation}</p>}
      <footer>
        {fleet.stale && <button type="button" className="row-action" disabled={fleet.busy} onClick={() => void fleet.refresh()}>刷新核对</button>}
        <button type="button" className="row-action" disabled={fleet.busy} onClick={close}>取消</button>
        <button type="submit" className="bot-primary" disabled={disabled}>{initial ? '保存' : '添加'}</button>
      </footer>
    </form>
  </dialog>;
}

export function BotFleetPage({ fleet, services, settings }: { fleet: Fleet; services: () => void; settings: () => void }) {
  const [editor, setEditor] = useState<{ initial?: BotFleetItem }>();
  const { snapshot, busy, error, stale, message, change } = fleet;
  const close = () => setEditor(undefined);
  if (!snapshot) return <p role={error ? 'alert' : 'status'}>{error || '正在读取本机机器人…'}</p>;
  const { bots, currentId, canManage } = snapshot;
  const locked = busy || stale;
  return <section className="bot-fleet" aria-label="本机机器人">
    <header>
      <div>
        <h2>{canManage ? `本机机器人 · ${bots.length}` : '当前机器人'}</h2>
        <p>{canManage ? `${bots.filter(b => b.running).length} 个运行中，${bots.filter(b => b.connected).length} 个已连接飞书`
          : '请在主面板修改名称、接入配置和默认执行后端。'}</p>
      </div>
      {canManage && <button className="bot-primary" disabled={locked || bots.length >= maxBots} onClick={() => setEditor({})}>
        <Plus size={16}/>{bots.length >= maxBots ? '已达 16 个上限' : '添加机器人'}</button>}
    </header>
    {error && <p className="bot-error" role="alert">{error} {stale && '请刷新核对。'}</p>}
    {message && !error && <p className="bot-notice" role="status">{message}</p>}
    <div className="bot-list">
      <div className="bot-row bot-heading" aria-hidden><span>机器人</span><span>默认执行后端</span><span>Bridge</span><span>飞书</span><span>操作</span></div>
      {bots.map(bot => {
        const current = bot.id === currentId;
        const status = botStatus(bot);
        const disabled = locked || !canOpenBot(bot);
        return <article key={bot.id} className="bot-row" aria-label={bot.name}>
          <div className="bot-name">
            <div><Bot size={17}/><strong>{bot.name}</strong>{current && <span>当前窗口</span>}</div>
            {bot.detail && <p>{bot.detail}</p>}
          </div>
          <div><small>默认执行后端</small>{harnessLabels[bot.harness]}
            {canOpenBot(bot) && <p>{bot.harness === 'deepseek' ? 'DeepSeek API · 旧版'
              : bot.pinned ? '已绑定' : '沿用原路由'}</p>}</div>
          <div><small>Bridge</small><span className="bot-indicator" data-ok={bot.running}>{status.bridge}</span></div>
          <div><small>飞书</small><span className="bot-indicator" data-ok={bot.connected}>{status.feishu}</span></div>
          <div className="bot-actions">
            {current ? <button className="row-action" onClick={services}>管理服务</button> :
              <button className="row-action" disabled={disabled} onClick={() => void change({ command: 'botFleet.open', payload: { id: bot.id } })}>
                打开面板<ArrowUpRight size={14}/></button>}
            {canManage ? <>
              <button className="row-action" disabled={disabled || bot.running}
                title={bot.running ? '请先在对应面板停止 Bridge' : '在本机窗口配置接入'}
                onClick={() => void change({ command: 'botFleet.configure', payload: { id: bot.id, revision: bot.revision } })}>配置接入</button>
              <button className="row-action" disabled={disabled} onClick={() => setEditor({ initial: bot })}>编辑</button>
            </> : <button className="row-action" onClick={settings}>执行器与模型</button>}
          </div>
        </article>;
      })}
    </div>
    {canManage && <p>首次接入只需填写飞书 App ID 和 App Secret，点「自动识别」核对应用所有者，也可以手动指定管理员。每个机器人使用独立的飞书应用、会话和权限。请在对应面板的「服务」页停止 Bridge 后再配置接入或更换后端。</p>}
    {canManage && <p>同一机器人可在多个会话中并发使用不同执行器。<button className="row-action" onClick={settings}>设置当前机器人的执行器与模型</button></p>}
    {bots.some(b => b.harness === 'deepseek') && <p>{legacyDeepSeekSetup}</p>}
    {bots.some(b => b.harness === 'deepseek-harness') && <p>{deepSeekSetup}</p>}
    {bots.some(b => b.harness === 'minimax') && <p>MiniMax Code：{miniMaxSetup}</p>}
    {editor && <BotEditor fleet={fleet} snapshot={snapshot} initial={editor.initial} close={close}/>}
  </section>;
}
