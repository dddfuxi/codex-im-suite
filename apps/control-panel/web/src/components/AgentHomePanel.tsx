import { useEffect, useRef, useState } from 'react';
import { BookOpen, ExternalLink, X } from 'lucide-react';
import type { AgentHomeEntry, AgentHomeRequest } from '@codex-im-suite/contracts/control-api';
import type { PageProps } from '../main.js';
import { buildAgentHomeEntries, buildSelfMaintenanceMetrics, readAgentHomePreview, type SelfMaintenanceMetricsInput } from '../memory-page-view-model.js';
import './agent-home.css';

type DocumentRow = ReturnType<typeof buildAgentHomeEntries>[number];
type Props = Pick<PageProps, 'run' | 'pending'> & {
  root: string;
  behaviorOnly?: boolean;
  entries?: AgentHomeEntry[];
  maintenance?: SelfMaintenanceMetricsInput;
  desktop: boolean;
};

function DocumentPreview({ item, run, close }: Pick<Props, 'run'> & { item: DocumentRow; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [content, setContent] = useState('');
  const [failed, setFailed] = useState(false);
  const id = item.id;
  const send = useRef(run);
  useEffect(() => {
    const node = dialog.current!;
    let active = true;
    node.showModal();
    void send.current('memory.previewAgentHome', { id } satisfies AgentHomeRequest)
      .then(data => { if (active) setContent(readAgentHomePreview(id, data)); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; node.close(); };
  }, [id]);
  return <dialog ref={dialog} className="agent-doc-preview" onCancel={close} aria-labelledby="agent-doc-title">
    <header><strong id="agent-doc-title">{item.name}</strong>
      <button className="icon-button" aria-label="关闭预览" onClick={close}><X size={17} /></button></header>
    <p>只读预览 · UTF-8 原文。若这里正常，请将外部编辑器的打开编码设为 UTF-8。</p>
    {failed ? <p role="alert">无法读取此文档，请关闭预览并刷新，核对文件状态。</p>
      : content ? <pre tabIndex={0}>{content}</pre> : <p role="status">正在读取…</p>}
  </dialog>;
}

const timestamp = (at?: string | null) => at && Number.isFinite(Date.parse(at))
  ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '暂无记录';

export function AgentHomePanel({ behaviorOnly, root, entries, maintenance, desktop, run, pending }: Props) {
  const documents = buildAgentHomeEntries(root, entries);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState(false);
  const preview = documents.find(item => item.id === selected && item.canPreview);
  useEffect(() => {
    const reset = () => setSelected('');
    const onHidden = () => { if (document.hidden) reset(); };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', reset);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', reset);
    };
  }, []);
  useEffect(() => { if (!preview || !desktop) setSelected(''); }, [preview?.id, desktop]);

  function row(item: DocumentRow) {
    const { id } = item;
    return <div className="agent-doc-row" key={id}>
      <div className="agent-doc-file">
        <strong title={item.path}>{item.name.replace(/\.md$/u, '')}</strong>
        <small>{({ identity: '名字、职责与沟通方式', safety: '做事原则与边界', tools: '可用工具和环境约定', index: '浏览记忆来源', guide: '了解记忆如何维护' })[item.id]}</small>
        {item.hint && <span>{item.hint}</span>}
      </div>
      <div className="agent-doc-actions">
        <span className={`status-pill ${item.health === 'utf8' ? 'ok' : item.health === 'unknown' ? 'idle' : 'warning'}`}>{item.label}</span>
        {desktop && item.canPreview && <button className="mini-button" aria-label={`预览 ${item.name}`}
          onClick={() => { setError(false); setSelected(id); }}><BookOpen size={14} />预览</button>}
        {desktop && item.canOpen && <button className="mini-button" disabled={pending['memory.openAgentHome']}
          aria-label={`外部打开 ${item.name}`} onClick={() => {
            setError(false);
            void run('memory.openAgentHome', { id } satisfies AgentHomeRequest).catch(() => setError(true));
          }}><ExternalLink size={14} />外部打开</button>}
      </div>
    </div>;
  }

  return <div className="agent-docs">
    <div className="agent-doc-heading">{!behaviorOnly && <h3>行为准则</h3>}<span>仅用于当前机器人。修改文件可以调整行为，不能授予额外权限。</span></div>
    {documents.slice(0, 3).map(row)}
    {!behaviorOnly && <><div className="agent-doc-heading"><h3>阅读入口</h3><span>供你了解目录和查找来源，不会把整份索引发给模型。</span></div>
    {documents.slice(3).map(row)}</>}
    <details className="agent-location"><summary>文件位置</summary><code>{root}</code></details>
    {!desktop && <p className="panel-intro">请在本机桌面面板预览或打开记忆文档。</p>}
    {error && <p role="alert">外部打开失败，请刷新并检查文件状态和默认编辑器。</p>}
    {desktop && preview && <DocumentPreview key={preview.id} item={preview} run={run} close={() => setSelected('')} />}
    {!behaviorOnly && <details className="agent-maintenance">
      <summary>自维护记录<span>最近自维护：{timestamp(maintenance?.lastUpdatedAt)}</span>
        <span>最近统计：{timestamp(maintenance?.metricsUpdatedAt)}</span></summary>
      <p>自维护按实际写入记录；分类器跳过或失败也会更新统计。没有可靠数据的项目显示“未知”。</p>
      <dl>{buildSelfMaintenanceMetrics(maintenance).map(metric =>
        <div key={metric.label}><dt>{metric.label}</dt><dd>{metric.value}</dd></div>)}</dl>
    </details>}
  </div>;
}
