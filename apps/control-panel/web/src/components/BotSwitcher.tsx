import { useEffect, useRef, useState } from 'react';
import { BotMessageSquare, Check, ChevronDown, Settings2 } from 'lucide-react';
import { botStatus, canOpenBot, harnessLabels } from '../bot-fleet-view-model.js';
import type { useBotFleet } from '../use-bot-fleet.js';
import type { BotFleetItem } from '@codex-im-suite/contracts/control-api';
import './bot-switcher.css';

export type BotNavigation = {
  fleet: ReturnType<typeof useBotFleet>;
  choose(bot: BotFleetItem): void;
};

export function BotSwitcher({ fleet, choose, manage }: BotNavigation & { manage(): void }) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const { currentBot, snapshot, busy, stale, error } = fleet;
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!host.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return <div ref={host} className="bot-switcher"
    onKeyDown={event => {
      if (event.key === 'Escape' && open) { setOpen(false); toggle.current?.focus(); }
    }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button className="suite-current-bot" ref={toggle} aria-expanded={open} aria-controls={open ? 'bot-choices' : undefined}
      title="切换机器人或打开设置" onClick={() => { if (!open) void fleet.refresh(); setOpen(!open); }}>
      <BotMessageSquare size={15}/><span>{currentBot?.name || '选择机器人'}</span><ChevronDown size={14}/>
    </button>
    {open && <section id="bot-choices" aria-label="切换机器人" className="bot-choices">
      <div className="bot-choices-title">选择机器人 <span>{busy ? '正在核对…' : '进入设置'}</span></div>
      <div className="bot-choices-list">
        {snapshot?.bots.map(bot => <button key={bot.id} type="button" aria-current={bot.id === currentBot?.id}
          disabled={busy || stale || !canOpenBot(bot)} onClick={() => { setOpen(false); choose(bot); }}>
          <i data-online={bot.running && bot.connected}/>
          <span><strong>{bot.name}{bot.id === 'default' && <small>主机器人</small>}</strong>
            <span>{harnessLabels[bot.harness]} · {bot.running ? '飞书' + botStatus(bot).feishu : botStatus(bot).bridge}</span></span>
          {bot.id === currentBot?.id && <Check size={16}/>}
        </button>)}
      </div>
      {error && <p role="alert">{error} <button className="row-action" onClick={() => void fleet.refresh()}>重试</button></p>}
      <button type="button" onClick={() => { setOpen(false); manage(); }}><Settings2 size={15}/>机器人管理</button>
    </section>}
  </div>;
}
