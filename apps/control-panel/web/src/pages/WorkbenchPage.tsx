import { confirmAction } from '../panel-feedback.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronRight, CircleAlert, Clock3, Inbox, Search, X, CircleDashed, CalendarClock, Ban, MessageSquare } from 'lucide-react';
import { projectTaskState, taskUsage, type WorkflowPanelRunContract as Run } from '@codex-im-suite/contracts/workflow';
import type { PageProps } from '../main.js';
import type { PageId } from '../panel-navigation.js';
import { elapsed, connectionStatus, workbenchItems, type InboxItem } from '../workbench-model.js';
import { serviceAttention } from '../service-workspace-model.js';
import { retryFromPanel, workflowDeliverySummary } from '../workflow-control-view-model.js';
import { SectionTabs } from '../components/PanelShell.js';

type Props = PageProps & { navigate(page: PageId): void; openSession(key: string): void; desktop: boolean };
const tabs = [['all','全部'], ['active','进行中'], ['attention','待处理'], ['scheduled','计划']] as const;
const date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const time = (value: string) => Number.isFinite(Date.parse(value)) ? date.format(Date.parse(value)) : '未知';
const count = (n?: number) => n === undefined ? '未知' : n.toLocaleString('zh-CN');

function TaskIcon({ item }: { item: InboxItem }) {
  const Icon = item.attention ? CircleAlert : item.active ? CircleDashed : item.kind === 'succeeded' ? Check
    : item.kind === 'cancelled' ? Ban : item.run ? Clock3 : CalendarClock;
  return <span className="task-mark" data-kind={item.kind}><Icon size={16}/></span>;
}

function TaskDetails({ item, close, openSession, act, busy, desktop, run: send, now }: Pick<Props,'openSession'|'desktop'|'run'> & {
  item: InboxItem & { run: Run }; close(): void; act(item: InboxItem): void; busy: boolean; now: number;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [thread, setThread] = useState('');
  const r = item.run, e = r.execution, u = taskUsage(r.tokenUsage);
  const action = projectTaskState(r).action;
  const session = item.session;
  const canLink = desktop && item.source === '私聊' && r.channelType === 'feishu' && !!r.recovery?.input?.messageId;
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let active = true;
    if (canLink) void send('workflow.desktopLink', { id: r.id }).then(value => {
      if (active && typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)) setThread(value);
    }).catch(() => {});
    return () => { active = false; };
  }, [r.id, canLink]);
  return <dialog className="work-detail" ref={dialog} onCancel={close} aria-labelledby="task-title"
    onClick={event => { if (event.target === event.currentTarget && event.clientX < event.currentTarget.getBoundingClientRect().left) close(); }}>
    <div className="work-detail-head"><span><TaskIcon item={item}/>{item.label}</span>
      <button aria-label="关闭详情" className="icon-button" onClick={close}><X size={17}/></button></div>
    <div className="work-detail-body">
      <h2 id="task-title">{item.title}</h2>
      <p>{session?.displayName || item.source} · {time(r.startedAt)} · {elapsed(r,now)}</p>
      {item.detail && <div className="work-reason">{item.detail}</div>}
      {r.delivery && <p>{workflowDeliverySummary(r)}</p>}
      <div className="work-actions">
        {action && (action !== 'cancel' || !!r.recovery?.input?.turnId) &&
          <button className="primary-button" disabled={busy} onClick={() => act(item)}>{action === 'cancel' ? '取消任务' : action === 'retry_execution' ? '重新执行' : '仅补交'}</button>}
        {session && <button className="mini-button" onClick={() => openSession(session.chatId+'::'+session.sessionId)}><MessageSquare size={14}/>原会话</button>}
        {thread && <button className="mini-button" onClick={() => void send('workflow.desktopOpen', { id: r.id }).catch(() => setThread(''))}>Codex 会话<ArrowUpRight size={14}/></button>}
      </div>
      <h3>执行与交付</h3>
      <dl className="work-facts">{[
        ['模型', e?.model || e?.submittedModel || '未知'], ['工具成功 / 调用', count(e?.successfulToolResultCount) + ' / ' + count(e?.toolUseCount)],
        ['已核验产物', count(e?.verifiedOutputArtifactCount)], ['投递回执', r.delivery ? r.delivery.sentParts+' / '+r.delivery.totalParts : '无分项记录'],
        ['输入 / 输出', count(u.input) + ' / ' + count(u.output)], ['缓存读 / 写', count(u.read) + ' / ' + count(u.write)],
        ['Token 总计', count(u.total)], ['重试次数', count(r.retry?.attempts)],
      ].map(([name,value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      <h3>处理记录</h3>
      <ol className="work-trace">{r.events?.map(event => <li key={event.id}><time>{time(event.at)}</time>{event.message}</li>)}</ol>
      {!r.events?.length && <p>暂无过程记录</p>}
      <p className="work-id">任务编号 {r.id}</p>
    </div>
  </dialog>;
}

export function WorkbenchPage({ state, run, pending, navigate, openSession, desktop }: Props) {
  const [query,setQuery] = useState('');
  const [filter,setFilter] = useState<typeof tabs[number][0]>('all');
  const [selection,select] = useState('');
  const [notice,setNotice] = useState('');
  const [limit,setLimit] = useState(30);
  const [now, setNow] = useState(Date.now);
  const items = useMemo(() => workbenchItems(state.workflow?.runs ?? [],state.history.sessions,state.scheduledTasks?.items ?? []),
    [state.workflow, state.history.sessions, state.scheduledTasks]);
  const active = items.some(x => x.active);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const selected = items.find(x => x.key === selection);
  const busy = pending['workflow.retryRun'] || pending['workflow.cancelActiveReply'];
  const connection = connectionStatus(state.services);
  const problems = serviceAttention(state);
  const attention = items.filter(i => i.attention);
  const total = problems.length + attention.length;
  const search = query.trim().toLowerCase();
  const priorityItems = attention.slice(0,3);
  const visible = items.filter(i => (filter === 'all' && (search || !priorityItems.includes(i)) || (filter === 'active' && i.active) || (filter === 'attention' && i.attention) ||
    (filter === 'scheduled' && !i.run)) && [i.title,i.session?.displayName,i.run?.id,i.source,i.label].join(' ').toLowerCase().includes(search));
  const open = (item: InboxItem) => item.run ? select(item.key) : navigate('scheduledTasks');
  async function act(item: InboxItem) {
    const r = item.run;
    if (busy || !r) return;
    const cancel = projectTaskState(r).action === 'cancel';
    if (cancel && !await confirmAction('取消「'+item.title.slice(0,60)+'」？已经完成的操作不会撤回。')) return;
    try {
      const submitted = cancel ? run('workflow.cancelActiveReply',{id:r.id}) : (await retryFromPanel(r,run))?.submitted;
      if (!submitted) return;
      const result = await submitted as {disposition?:string};
      setNotice(result?.disposition === 'already_terminal' ? '任务已结束。' : '请求已受理，正在核对结果。');
      select('');
      await run('state.refresh').catch(() => setNotice('请求已受理，刷新失败，请稍后查看任务状态。'));
    } catch (error) { select(''); setNotice(error instanceof Error ? error.message : '操作未确认，请刷新核对。'); }
  }
  function row(i: InboxItem, priority: boolean) {
    const action = i.run && projectTaskState(i.run).action;
    const direct = action === 'retry_delivery' || action === 'deliver_partial' || (action === 'cancel' && i.run?.recovery?.input?.turnId);
    return <li className="work-row" key={i.key}>
      <button className="row-open" onClick={() => open(i)}>
        <TaskIcon item={i}/><span className="work-title"><strong>{i.title}</strong>
          {priority && i.detail && <small>{i.detail}</small>}</span>
        <span className="work-source" title={i.session?.displayName}>{i.session?.displayName || i.source}</span>
        <span className="work-status" data-kind={i.kind}>{i.label}</span>
        <time>{i.run && i.active ? elapsed(i.run, now) : time(i.time)}</time>
      </button>
      {direct ? <button className="row-action" disabled={busy} onClick={() => void act(i)}>{action === 'cancel' ? '取消' : '补交'}</button>
        : <button className="row-action" onClick={() => open(i)}>详情<ChevronRight size={13}/></button>}
    </li>;
  }
  return <div className="workbench">
    {notice && <div className="work-notice" role="status">{notice}<button className="icon-button" aria-label="关闭提示" onClick={() => setNotice('')}><X size={14}/></button></div>}
    <section><header><h2>需要处理 <span>{total}</span></h2>
      {attention.length > 3 && <button className="work-link" onClick={() => { setFilter('attention'); setQuery(''); }}>查看全部 <ChevronRight size={14}/></button>}</header>
      <ul className="work-list urgent">
        {problems.map(p => <li key={p.id}><button className="problem-row" onClick={() => navigate('services')}>
          <CircleAlert size={16}/><strong>{p.title}</strong><span>{p.id === 'bridge' && connection.ws === '已断开' ? '飞书已断开' : p.detail.split('\n')[0]}</span>检查<ChevronRight size={14}/></button></li>)}
        {priorityItems.map(i => row(i,true))}
        {!total && <li className="work-empty"><Check size={16}/>{state.generatedAt === '-' ? '正在读取运行状态…' : '暂时没有待处理事项'}</li>}
      </ul>
    </section>
    <section><header><h2>最近任务</h2><SectionTabs items={tabs} active={filter} select={value => {setFilter(value); setLimit(30);}}/>
      <label className="work-search"><Search size={15}/><input type="search" placeholder="搜索任务或会话" value={query} onChange={e => {setQuery(e.target.value);setLimit(30);}}/></label></header>
      <ul className="work-list">{visible.slice(0,limit).map(i => row(i,false))}
        {!visible.length && <li className="work-empty"><Inbox size={17}/>{items.length ? filter === 'all' && !search ? '其余任务已显示在待处理区' : '没有匹配的任务' : '暂无任务记录'}</li>}</ul>
      {limit < visible.length && <button className="work-link" onClick={() => setLimit(limit+30)}>再显示 30 条</button>}
    </section>
    {selected?.run && <TaskDetails key={selection} item={{...selected,run:selected.run}} close={() => select('')} openSession={openSession} busy={busy}
      run={run} act={act} desktop={desktop} now={now}/>}
  </div>;
}
