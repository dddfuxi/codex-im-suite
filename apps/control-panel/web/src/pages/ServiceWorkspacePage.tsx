import type { RuntimeActionContract as Action } from '@codex-im-suite/contracts/control-api';
import type { PageProps } from '../main.js';
import type { PageId, ServiceTabId } from '../panel-navigation.js';
import { useRef, useState, type ReactNode } from 'react';
import { Activity, ArrowRight, Bot, Boxes, CalendarClock, ChevronDown, Database, HardDrive, MessageSquare,
  Monitor, PlugZap, Server, Settings2, Wrench, type LucideIcon } from 'lucide-react';
import { projectTaskState, taskUsage } from '@codex-im-suite/contracts/workflow';
import { SectionTabs } from '../components/PanelShell.js';
import { executorLabel } from '../bot-fleet-view-model.js';
import { dshCredentialStatus } from '../executor-settings.js';
import { connectionStatus } from '../workbench-model.js';
import { taskLabels } from '../workflow-control-view-model.js';
import { executorDirectory, executorModel, scheduleSummary, serviceInventory, visibleNodes,
  type ServiceUnit } from '../service-workspace-model.js';
import './service-workspace.css';

export type ServiceWorkspaceProps = PageProps & {
  activeTab: ServiceTabId;
  setActiveTab(tab: ServiceTabId): void;
  units: ServiceUnit[];
  selectedUnitId: string;
  setSelectedUnitId(id: string): void;
  invokeAction(unit: ServiceUnit, action: Action): Promise<unknown>;
  navigate(page: PageId, unitId?: string): void;
};

const tabs = [['services', '服务'], ['nodes', '节点'], ['executors', '执行器']] as const;
const date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const time = (value?: string) => value && Number.isFinite(Date.parse(value)) ? date.format(Date.parse(value)) : '未上报';
type Props = ServiceWorkspaceProps;

export function ServiceWorkspacePage(props: Props) {
  return <section className="svc-workspace" aria-label="当前机器人的运行环境">
    <div className="svc-heading">
      <SectionTabs items={tabs} active={props.activeTab} select={props.setActiveTab}/>
      <span>{props.activeTab === 'nodes' ? '设备与本机资源' : props.activeTab === 'executors' ? '处理请求的程序与模型' : '当前机器人的连接与依赖'}</span>
    </div>
    {props.activeTab === 'services' && <ServiceList {...props}/>}
    {props.activeTab === 'nodes' && <Nodes {...props}/>}
    {props.activeTab === 'executors' && <Executors {...props}/>}
  </section>;
}

function Row({ icon: Icon, title, note, label, tone, children }: {
  icon: LucideIcon; title: string; note: ReactNode; label: string; tone?: string; children?: ReactNode;
}) {
  return <div className="svc-row">
    <Icon size={18} aria-hidden/>
    <div className="svc-summary"><strong>{title}</strong><span>{note}</span></div>
    <span className="svc-status" data-tone={tone}>{label}</span>
    <div className="svc-actions">{children}</div>
  </div>;
}

function Link({ children, onClick }: { children: ReactNode; onClick(): void }) {
  return <button type="button" className="row-action" onClick={onClick}>{children}<ArrowRight size={14}/></button>;
}

function ServiceList(props: Props) {
  const { state, units, selectedUnitId, navigate, setActiveTab } = props;
  const { bridge, current, optional, legacy } = serviceInventory(state, units);
  const connection = connectionStatus(state.services);
  const running = connection.bridge === '在线';
  const seen = state.services.find(service => service.id === 'bridge')?.lastMessageEventAt;
  const incoming = seen ? '最近收到消息事件：' + time(seen) + '（含补捞）。投递结果见工作台。'
    : '本次启动后还未核实收件。若已发消息，请检查此应用的消息订阅和其他连接。';
  const directory = executorDirectory(state);
  const primary = directory.rows.find(row => row.primary);
  const model = primary && executorModel(primary.id, state.settings, primary.report);
  const schedule = scheduleSummary(state.scheduledTasks);
  const { memory, mcp } = state;
  const mcpError = units.filter(u => u.kind === 'mcp' && u.enabled && u.status === 'error');
  const mcpEnabled = mcp.items.filter(item => item.enabled);
  const target = mcpError[0]?.unitId;
  const grouped = (title: string, items: ServiceUnit[]) => items.length > 0 && (
    <details className="svc-group" open={items.some(item => item.unitId === selectedUnitId)}>
      <summary>{title} · {items.length}</summary>
      {items.map(item => <RuntimeRow key={item.unitId} {...props} unit={item}/>)}
    </details>
  );
  return <>
    <section><h2>消息与任务</h2>
      {bridge ? <RuntimeRow {...props} unit={bridge}/> :
        <Row icon={Server} title="Bridge 进程" label={connection.bridge} note={props.pending['runtime.listUnits'] ? '正在读取控制项…' : '未取得启动和停止操作，请刷新检查。'}/>}
      <Row icon={MessageSquare} title="飞书长连接" label={connection.ws}
        tone={connection.ws === '已连接' ? 'ok' : connection.ws === '已断开' ? 'error' : 'idle'}
        note={!running ? '请先核对 Bridge 进程。' : connection.ws === '已连接' ? incoming : '请检查本机器人的应用配置、订阅方式和连接日志。'}>
        <Link onClick={() => navigate(connection.ws === '已连接' ? 'overview' : 'logs')}>{connection.ws === '已连接' ? '查看任务' : '查看日志'}</Link>
      </Row>
      <Row icon={Bot} title="默认执行器" label={directory.primaryLabel} tone={directory.invalid ? 'warn' : 'idle'}
        note={model ? '已保存：' + model : '按此机器人的配置选择执行器，模型来源单独设置。'}>
        <Link onClick={() => setActiveTab('executors')}>查看执行器</Link>
      </Row>
      <Row icon={CalendarClock} title="计划任务" note={schedule.detail} label={schedule.label} tone={schedule.tone}>
        <Link onClick={() => navigate('scheduledTasks')}>管理计划</Link>
      </Row>
    </section>
    <section><h2>工具与记忆</h2>
      <Row icon={PlugZap} title="MCP 工具" label={mcpError.length ? mcpError.length + ' 项异常' : mcpEnabled.length ? '按需调用' : '未启用'}
        tone={mcpError.length ? 'warn' : 'idle'} note={'清单已启用 ' + mcpEnabled.length + ' / ' + mcp.items.length +
          ' · 检测到 ' + mcp.items.filter(item => item.isRunning).length + ' 个进程，部分工具无需常驻。'}>
        <Link onClick={() => navigate('mcp', target)}>管理 MCP</Link>
      </Row>
      <Row icon={Database} title="记忆索引" label={memory.lastError ? '需检查' : memory.watching ? '监听中' : memory.exists ? '已有索引' : '未生成'}
        tone={memory.lastError ? 'warn' : memory.watching ? 'ok' : 'idle'}
        note={memory.exists ? '索引收录 ' + (memory.itemCount ?? '未知') + ' 条记忆' : '机器人行为文档和记忆来源可在此查看。'}>
        <Link onClick={() => navigate('memory')}>查看记忆</Link>
      </Row>
    </section>
    <section><h2>本机依赖</h2>
      {current.map(item => <RuntimeRow key={item.unitId} {...props} unit={item}/>)}
      {grouped('未使用或未就绪', optional)}
      {grouped('旧版维护工具', legacy)}
      {!current.length && !optional.length && !legacy.length && <p>暂未读到依赖清单。</p>}
    </section>
  </>;
}

const toolNotes: Record<string, string> = {
  'service.codex': '供 Codex 使用的命令行工具；安装情况不代表模型已登录。',
  'tool.larkCli': '按需访问飞书云资源，与机器人接收消息的长连接分开。',
  'service.localLlm': '供 Codex 使用的可选模型来源，服务由对应的本机程序提供。',
  'service.feishuCli': '旧版 Bridge Skill 来源检查，不用于接收消息或切换模型。',
};

function RuntimeRow({ state, unit, selectedUnitId, setSelectedUnitId, pending, invokeAction, navigate }: Props & { unit: ServiceUnit }) {
  const [confirm, setConfirm] = useState('');
  const [notice, setNotice] = useState('');
  const [receipt, setReceipt] = useState('');
  const lock = useRef(false);
  const [busy, setBusy] = useState('');
  const isBridge = unit.unitId === 'service.bridge';
  const bridge = connectionStatus(state.services).bridge;
  const current = state.services.find(s => s.id === 'bridge');
  const label = isBridge ? bridge : !unit.enabled ? '已停用' : unit.status === 'error' ? '需检查'
    : unit.unitId === 'tool.aibridge' ? unit.status === 'ok' ? '已回包' : '待核对'
    : unit.status === 'ok' ? '已检测' : unit.status === 'warning' ? '待检查' : '未确认';
  const note = isBridge ? '接收请求并分派到执行器。重启只加载已保存的设置。'
    : toolNotes[unit.unitId] || unit.detail || unit.description;
  const expanded = selectedUnitId === unit.unitId;
  const visible = unit.actions.filter(action => !isBridge || (action.id !== 'start' || bridge !== '在线')
    && (!['stop','restart'].includes(action.id) || bridge !== '离线'));
  const primary = (id: string) => isBridge ? ['start', 'restart', 'stop'].includes(id) : id === 'check';
  const request = visible.find(action => action.id === confirm && action.enabled);
  const disabled = !!busy || !!pending['runtime.invokeAction'];
  async function invoke(action: Action) {
    if (disabled || lock.current || !action.enabled) return;
    setNotice(''); setReceipt('');
    if (['stop','restart','update'].includes(action.id) && request?.id !== action.id) { setConfirm(action.id); return; }
    setConfirm(''); setBusy(action.id); lock.current = true;
    try {
      const result = await invokeAction(unit, action);
      if (action.id === 'logs') { navigate('logs'); return; }
      if (['check','status','update'].includes(action.id) && typeof result === 'string' && result.trim())
        setReceipt(result.slice(0, 4000));
      else if (action.id !== 'openLocation') setNotice('已收到操作回执，请核对最新状态。');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作结果未确认，请先刷新核对。');
    } finally { lock.current = false; setBusy(''); }
  }
  const button = (action: Action) => <button type="button" key={action.id} className="row-action"
    disabled={disabled || !action.enabled} title={action.reason || action.label} onClick={() => void invoke(action)}>
    {busy === action.id ? '处理中…' : action.id === 'login' ? '在官方 CLI 授权' : action.label}
  </button>;
  return <div className="svc-unit">
    <Row icon={isBridge ? Server : Wrench} title={isBridge ? 'Bridge 进程' : unit.displayName} label={label}
      tone={isBridge ? current?.status : unit.enabled ? unit.status : 'idle'} note={note}>
      {visible.filter(action => primary(action.id)).map(button)}
      <button type="button" className="row-action" aria-expanded={expanded} onClick={() => {
        setSelectedUnitId(expanded ? '' : unit.unitId); setConfirm(''); setReceipt('');
      }}>{expanded ? '收起' : '详情'}<ChevronDown size={13}/></button>
    </Row>
    {request && <div className="svc-confirm" role="group" aria-label="确认操作">
      <span>确认{request.label} {unit.displayName}？{isBridge ? '进行中的任务可能被中断。' : '会影响使用此工具的其他程序。'}</span>
      <button type="button" className="row-action" onClick={() => setConfirm('')}>取消</button>
      <button type="button" className="mini-button" disabled={disabled} onClick={() => void invoke(request)}>确认{request.label}</button>
    </div>}
    {notice && <p className="svc-feedback" role="status">{notice}</p>}
    {receipt && <pre className="svc-detail" role="status">{receipt}</pre>}
    {expanded && <div className="svc-detail">
      <div className="svc-actions">{visible.filter(action => !primary(action.id)).map(button)}</div>
      {!receipt && <p>{(isBridge ? current?.detail : unit.detail) || '暂无检查信息。'}</p>}
      {unit.actions.filter(a => !a.enabled && a.reason && a.reason !== unit.detail).map(a => <p key={a.id}>{a.label}：{a.reason}</p>)}
      {unit.version && <p>组件版本：{unit.version}</p>}
      {!isBridge && unit.cwd && <p>位置：{unit.cwd}</p>}
    </div>}
  </div>;
}

function Nodes({ state, setActiveTab }: Props) {
  const nodes = visibleNodes(state.nodes);
  if (!nodes.length) return <p role="status">还未读取到本机或远程设备，请刷新状态。</p>;
  return <section>
    <h2>运行设备</h2>
    {nodes.map(node => {
      const local = node.kind === 'local' && node.isLocal;
      const active = state.nodes.activeNodeId === node.nodeId;
      const label = node.status === 'online' ? local ? '本机已响应' : '在线'
        : node.status === 'offline' ? '离线' : node.status === 'degraded' ? '部分异常' : '未确认';
      return <article key={node.nodeId} className="svc-node">
        <Row icon={local ? Monitor : HardDrive} title={node.displayName} label={label}
          tone={node.status === 'online' ? 'ok' : node.status === 'offline' ? 'error' : 'idle'}
          note={(active ? '当前节点 · ' : '') + (local ? '本机快照 ' : '最近上报 ') + time(node.lastSeenAt)}>
          {local && active && node.canManage && <Link onClick={() => setActiveTab('services')}>管理服务</Link>}
        </Row>
        <p>{local ? '同一台电脑可运行多个机器人。以下是当前机器人的资源快照。' : node.detail}</p>
        <dl className="svc-facts">{node.capabilities.map(cap =>
          <div key={cap.id}><dt>{cap.displayName}</dt><dd>{cap.detail || '未提供详情'}</dd></div>)}</dl>
        {!node.capabilities.length && <p>此节点没有上报能力。</p>}
      </article>;
    })}
  </section>;
}

const capabilities: Record<string, string> = {
  chat: '对话', code: '编程', file_read: '读取文件', file_write: '修改文件', image_input: '识别图片',
  artifact_delivery: '交付文件', repo_query: '查询仓库', mcp_ops: '调用 MCP',
};

function Executors({ state, navigate }: Props) {
  const { settings, executors } = state;
  const directory = executorDirectory(state);
  const bridgeStatus = state.services.find(s => s.id === 'bridge')?.status;
  const dsh = dshCredentialStatus(settings, executors, bridgeStatus);
  const selected = directory.reports.length ? executors?.lastSelection : undefined;
  const active = directory.rows.filter(row => row.relevant);
  const inactive = directory.rows.filter(row => !row.relevant);
  const runs = [...(state.workflow?.runs ?? [])].filter(r => r.execution?.executorId || r.executorId)
    .sort((a,b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0)).slice(0, 5);
  const item = ({ id, label, primary, report, mention, saved }: typeof directory.rows[number]) => {
    const reported = report?.enabled;
    const disagreement = saved !== undefined && reported !== undefined && saved !== reported && !directory.implicit;
    const note = reported === undefined ? '未收到报告' : reported ? '报告已启用' : '报告未启用';
    const model = executorModel(id, settings, report);
    const declared = Array.isArray(report?.capabilities) ? report.capabilities.map(cap => capabilities[cap] || cap) : [];
    const credential = id === 'deepseek-harness' && (saved || reported);
    return <article key={id} className="svc-executor">
      <Row icon={Bot} title={label} label={primary ? '已保存默认' : saved === undefined ? '沿用原配置' : saved ? '已选用' : '未选用'}
        tone={primary ? 'ok' : 'idle'} note={<>{model} · {note}{disagreement && ' · 请核对配置和重启状态'}</>}>
        {!directory.legacy && saved && <code>{mention}</code>}
      </Row>
      {credential && <p data-tone={dsh.warning ? 'warn' : 'idle'}>{dsh.summary} · {dsh.detail}</p>}
      {declared.length > 0 && <details><summary>能力说明</summary>
        <p>{declared.join('、')}。实际操作还需符合当前会话和工作区权限。</p></details>}
    </article>;
  };
  return <>
    <section>
      <div className="svc-heading"><h2>此机器人的执行器</h2>
        <button type="button" className="mini-button" onClick={() => navigate('settings')}><Settings2 size={15}/>执行器与模型设置</button>
      </div>
      <p>{directory.invalid ? '配置存在冲突，请检查已启用的执行器和默认值。'
        : '默认：' + directory.primaryLabel + '。会话可单独指定执行器。'}
        {directory.reports.length ? ' 最近报告：' + time(executors.updatedAt) + (bridgeStatus === 'ok' ? '。' : '（历史记录）。') : ' 尚未收到运行报告。'}
        启用不代表已调用模型。</p>
      {active.map(item)}
      {inactive.length > 0 && <details className="svc-group"><summary>其他执行器 · {inactive.length}</summary>{inactive.map(item)}</details>}
      {directory.compatibility.length > 0 && <details className="svc-group" open={directory.primary === 'deepseek'}>
        <summary>兼容配置 · {directory.compatibility.length}</summary>
        {directory.compatibility.map(entry => <Row key={entry.id} icon={Boxes} title={executorLabel(entry.id, entry.displayName)}
          label={entry.enabled ? '报告已启用' : '报告未启用'} note="旧版运行报告，不能作为新增执行器选择。"/>)}
      </details>}
    </section>
    <section>
      <div className="svc-heading"><h2>最近执行记录</h2><Link onClick={() => navigate('overview')}>工作台与回执</Link></div>
      {selected && <p>最近选择：{executorLabel(selected.executorId)} · {time(selected.selectedAt)}。选择记录不代表执行成功。</p>}
      {runs.map(run => {
        const task = projectTaskState(run);
        const { total } = taskUsage(run.tokenUsage);
        const e = run.execution;
        const model = e?.submittedModel ? '提交模型：' + e.submittedModel : e?.model ? '记录模型：' + e.model : '模型未上报';
        return <Row key={run.id} icon={Activity} title={run.promptPreview || '未命名任务'}
          label={taskLabels[task.state]} tone={task.state === 'failed' ? 'error' : task.needsAttention ? 'warn' : 'idle'}
          note={executorLabel(e?.executorId || run.executorId || '') + ' · ' + model + ' · Token ' + (total ?? '未知')}>
          <time>{time(run.startedAt)}</time>
        </Row>;
      })}
      {!runs.length && <p>未读到带执行器信息的任务。</p>}
    </section>
  </>;
}
