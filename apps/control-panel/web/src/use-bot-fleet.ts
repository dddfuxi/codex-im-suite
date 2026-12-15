import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotFleetSnapshot } from '@codex-im-suite/contracts/control-api';
import { canOpenBot, checkBotReceipt, readFleet, type BotChange } from './bot-fleet-view-model.js';

export function useBotFleet(sendCommand: (command: string, payload?: Record<string, unknown>) => Promise<unknown>,
  ready: boolean, visible: boolean) {
  const [snapshot, setSnapshot] = useState<BotFleetSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [stale, setStale] = useState(false);
  const send = useRef(sendCommand);
  const current = useRef<BotFleetSnapshot | undefined>(undefined);
  const pending = useRef(false);
  send.current = sendCommand;

  const refresh = useCallback(async () => {
    if (!ready || pending.current || document.hidden) return;
    pending.current = true;
    setBusy(true);
    try {
      const old = current.current;
      current.current = readFleet(await send.current('botFleet.list'), old);
      if (old && !old.canManage && old.bots.find(b => b.id === old.currentId)?.revision !== current.current.bots.find(b => b.id === old.currentId)?.revision) {
        void send.current('state.refresh').catch(() => setError('请刷新面板，核对当前机器人的已保存设置。'));
      }
      setSnapshot(current.current);
      setStale(false);
      setError('');
    } catch (err) {
      setStale(true);
      setError(err instanceof Error ? err.message : '未能读取机器人列表，请刷新。');
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    if (visible || !current.current) void refresh();
    // Recheck the active profile when returning to a managed view.
    const onFocus = () => { if (visible || !current.current?.canManage) void refresh(); };
    const timer = visible ? window.setInterval(refresh, 15_000) : undefined;
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('focus', onFocus);
    };
  }, [ready, visible, refresh]);

  const change = async (action: BotChange) => {
    if (!ready || pending.current || stale || !snapshot || snapshot !== current.current) return false;
    if (action.command === 'botFleet.open') {
      const id = action.payload.id;
      if (id === snapshot.currentId || !snapshot.bots.some(bot => bot.id === id && canOpenBot(bot))) return false;
    } else if (!snapshot.canManage) return false;
    pending.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const receipt = checkBotReceipt(snapshot, action, await send.current(action.command, action.payload));
      current.current = receipt.snapshot;
      setSnapshot(receipt.snapshot);
      setMessage(receipt.message);
      return true;
    } catch (err) {
      // Reconcile with a read before offering another write; do not repeat an uncertain operation.
      setStale(true);
      setError(err instanceof Error ? err.message : '操作结果未知，请刷新核对。');
      return false;
    } finally {
      setBusy(false);
      pending.current = false;
    }
  };
  return { snapshot, busy, stale, error, message, refresh, change,
    currentBot: snapshot?.bots.find(b => b.id === snapshot.currentId) };
}
