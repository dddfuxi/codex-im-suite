import { useState } from 'react';
import { ChevronRight, KeyRound } from 'lucide-react';
import type { PanelSettingsStateContract as Settings } from '@codex-im-suite/contracts/panel-settings';
import { miniMaxSetup } from '../bot-fleet-view-model.js';
import { editExecutor, executorChoices, executorSelection, sessionExecutorReceipt, type dshCredentialStatus, type ExecutorId } from '../executor-settings.js';
import type { PageProps } from '../main.js';
import './executor-settings.css';

export function ExecutorPicker({ settings, locked, local, selected, pick, change, reports, dshStatus }: {
  settings: Settings;
  locked: boolean;
  local: boolean;
  selected: ExecutorId;
  pick: (id: ExecutorId) => void;
  change: (next: ReturnType<typeof editExecutor>) => void;
  reports: { id: string; enabled: boolean }[];
  dshStatus: ReturnType<typeof dshCredentialStatus>;
}) {
  const { enabled, selected: primary, invalid, legacy } = executorSelection(settings);
  const readOnly = !local || invalid;
  return <div className="executor-picker">
    <p>勾选本机器人可用的执行器，保存并重启后生效。不同会话可并发，在「会话详情」中可单独指定执行器。</p>
    <div className="executor-grid">
      {executorChoices.map(({ id, label, mention }) => {
        const checked = enabled.includes(id);
        const isDefault = primary === id;
        const runtime = reports.find(row => row.id === id);
        return <div className="executor-choice" key={id} data-selected={id === selected}>
          <label title={isDefault ? '请先更换默认执行器' : checked ? '停用后保留模型设置' : '允许此机器人使用'}>
            <input type="checkbox" checked={checked} aria-label={'启用 ' + label}
              disabled={readOnly || isDefault || (checked && enabled.length === 1)}
              onChange={event => {
                change(editExecutor(settings, id, event.target.checked ? 'enable' : 'disable'));
                if (event.target.checked) pick(id);
              }}/>
            <strong>{label}</strong>
          </label>
          <code>{mention}</code>
          {id === 'deepseek-harness'
            ? <small data-warning={dshStatus.warning}>{dshStatus.summary}</small>
            : <small>{!runtime ? '未收到运行报告' : runtime.enabled ? '运行报告：已启用' : '运行报告：未启用'}</small>}
          {isDefault ? <span className="default-mark">默认</span> :
            <button type="button" className="row-action" aria-label={'设为默认：' + label}
              disabled={readOnly || locked || !checked} onClick={() => change(editExecutor(settings, id, 'default'))}>设为默认</button>}
          <button className="row-action executor-choose" type="button" aria-label={label + ' 模型设置'}
            aria-pressed={selected === id} onClick={() => pick(id)}>模型设置<ChevronRight size={14}/></button>
        </div>;
      })}
    </div>
    {invalid ? <p role="alert">执行器列表无法核实，请重新读取本机配置。</p>
      : !local ? <p>请在本机桌面面板选择执行器并配置 DeepSeek Harness。</p>
      : locked ? <p>默认执行器已绑定。请在主机器人的面板「机器人管理 → 编辑」中更换。</p>
      : legacy ? <p>当前沿用原路由。改动列表后，仅允许已勾选的执行器；保存并重启后生效。</p>
      : !primary && <p role="alert">请选择一个已启用的执行器作为默认。</p>}
    <p>启用多个执行器后，Owner 在飞书私聊开头加对应指令，可只为本轮指定执行器。例如 <code>@dsh 解释这段代码</code>。</p>
  </div>;
}

export function ExternalModelSettings({ selected, settings, local, busy, updateModel, configure, openFleet, dshStatus }: {
  selected: Exclude<ExecutorId, 'codex'>;
  settings: Settings;
  local: boolean;
  busy: boolean;
  updateModel: (model: string) => void;
  configure: () => void;
  dshStatus: ReturnType<typeof dshCredentialStatus>;
  openFleet?: () => void;
}) {
  if (selected === 'deepseek-harness') {
    return <div className="executor-model">
      <label className="stack-field">
        <span>DeepSeek Harness 模型</span>
        <select disabled={!local || busy} value={settings.dshModel ?? ''} onChange={event => updateModel(event.target.value)}>
          <option value="">跟随默认（Flash）</option>
          <option value="deepseek-flash">DeepSeek Flash</option>
          <option value="deepseek-v4-pro">DeepSeek V4 Pro</option>
        </select>
      </label>
      <div className="executor-actions">
        <button type="button" className="mini-button" onClick={configure} disabled={!local || busy}>
          <KeyRound size={14}/>{settings.dshApiKeySet ? '管理本机凭证' : '配置模型接入'}
        </button>
        <span>{settings.dshApiKeySet ? '本机已加密保存' : settings.dshApiKeySet === false ? '本机未保存凭证' : '凭证状态待核实'}</span>
      </div>
      <p role="status" data-warning={dshStatus.warning}>{dshStatus.detail}</p>
    </div>;
  }
  return <div className="executor-model">
    {selected === 'mavis-agent' ? <>
      <p>模型跟随 MiniMax Code 客户端。{miniMaxSetup}</p>
      <p>在主机器人的面板「机器人管理 → 配置接入」中选择命令行程序。
        {openFleet && <button type="button" className="row-action" onClick={openFleet}>机器人管理</button>}
      </p>
    </> : <p>模型跟随本机 Claude CLI。请在客户端完成登录并选择模型；Codex 的 API 设置不会应用到 Claude。</p>}
  </div>;
}

export function SessionExecutor({ settings, sessionId, saved, local, run, pending }: {
  settings: Settings; sessionId: string; saved: string | null; local: boolean;
} & Pick<PageProps, 'run' | 'pending'>) {
  const { enabled, invalid, selected } = executorSelection(settings);
  const [draft, setDraft] = useState<string>();
  const [message, setMessage] = useState('');
  if (!settings.enabledExecutorIds || !selected || invalid || !sessionId) return null;
  if (saved === null) return <small role="status">无法核实会话执行器，请刷新核对。</small>;
  if (enabled.length < 2 && !saved) return null;
  const choice = draft ?? saved;
  const available = executorChoices.filter(item => enabled.includes(item.id));
  const valid = !choice || (enabled.length > 1 && available.some(item => item.id === choice));
  const busy = pending['executor.setSessionDefault'];
  const apply = async () => {
    if (!local || !valid || busy || choice === saved) return;
    setMessage('');
    try {
      const receipt = await run('executor.setSessionDefault', { sessionId, executorId: choice });
      sessionExecutorReceipt(receipt, sessionId, choice);
      await run('state.refresh');
      setDraft(undefined);
      setMessage('已保存。若刚修改启用列表，请先重启 Bridge。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '未确认设置结果，请刷新核对。');
    }
  };
  return <div className="session-executor">
    <label>会话执行器
      <select disabled={!local || busy} value={choice} onChange={event => { setDraft(event.target.value); setMessage(''); }}>
        <option value="">跟随机器人（{available.find(item => item.id === selected)?.label}）</option>
        {!valid && <option value={choice} disabled>{executorChoices.find(item => item.id === choice)?.label}（请重新选择）</option>}
        {available.length > 1 && available.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </label>
    {local && <button type="button" className="row-action" disabled={!valid || busy || choice === saved} onClick={() => void apply()}>仅保存此会话</button>}
    {!valid && <small role="status">原绑定不再可选，请改为跟随机器人或其他已启用的执行器。</small>}
    {message && <small role="status">{message}</small>}
  </div>;
}
