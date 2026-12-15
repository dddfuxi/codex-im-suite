import { useRef, useState } from 'react';
import {
  formatWorkspaceChangePreviewCommand, formatWorkspaceChangeQueryCommand, WORKSPACE_CHANGE_SELECTION_LIMIT, WORKSPACE_REVIEW_PANEL_PROTOCOL,
  type WorkspaceReviewPanelRequest, type WorkspaceReviewPanelResult,
} from '@codex-im-suite/contracts/control-api';
import type { ProjectRegistrySnapshotContract } from '@codex-im-suite/contracts/project-registry';

const changeLabel = (before: string | null, after: string | null) => {
  if (!before) return after === 'directory' ? '新增目录' : '新增文件';
  if (!after) return before === 'directory' ? '删除目录' : '删除文件';
  if (before !== after) return after === 'directory' ? '文件转目录' : '目录转文件';
  return '修改文件';
};

export function WorkspaceReviewPanel({ sessionId, turnId, run, projectRegistry, ownerHandoffAvailable }: {
  sessionId: string;
  turnId: string;
  run: (command: string, payload: Record<string, unknown>) => Promise<unknown>;
  projectRegistry: ProjectRegistrySnapshotContract;
  ownerHandoffAvailable: boolean;
}) {
  const [result, setResult] = useState<WorkspaceReviewPanelResult>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [projectId, setProjectId] = useState('');
  const [copyState, setCopyState] = useState<{ command: string; message: string }>();
  const requestSequence = useRef(0);
  const load = async (requestId: string | null, offset = 0) => {
    const sequence = ++requestSequence.current;
    const previousPage = result?.review;
    setLoading(true);
    setError(false);
    setCopyState(undefined);
    try {
      const query: WorkspaceReviewPanelRequest = { sessionId, turnId, requestId, offset };
      const reply = await run('workflow.inspectWorkspaceReview', { ...query }) as WorkspaceReviewPanelResult | undefined;
      if (sequence !== requestSequence.current) return;
      if (reply?.protocol !== WORKSPACE_REVIEW_PANEL_PROTOCOL) throw new Error();
      if (requestId === null || previousPage?.requestId !== reply.review?.requestId
          || previousPage?.reviewSha256 !== reply.review?.reviewSha256) {
        setSelected([]);
        setProjectId('');
      }
      setResult(reply);
    } catch {
      if (sequence !== requestSequence.current) return;
      setError(true);
      setResult(undefined);
      setSelected([]);
      setProjectId('');
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  };
  const page = result?.review;
  const projects = ownerHandoffAvailable && projectRegistry.exists && !projectRegistry.error
    ? projectRegistry.projects.filter(project => project.enabled && project.accessMode === 'read_write')
    : [];
  const canDraft = ownerHandoffAvailable && projects.length > 0;
  const command = !loading && page && canDraft && projects.some(project => project.id === projectId)
    ? formatWorkspaceChangePreviewCommand({ turnId, requestId: page.requestId, reviewSha256: page.reviewSha256, projectId, displayIndices: selected })
    : null;
  const queryScope = !loading && page && page.total > 0 && ownerHandoffAvailable ? { turnId, requestId: page.requestId } : null;
  const statusCommand = queryScope && formatWorkspaceChangeQueryCommand('status', queryScope);
  const inspectCommand = queryScope && formatWorkspaceChangeQueryCommand('inspect', queryScope);
  const copyCommand = async (value: string) => {
    const sequence = requestSequence.current;
    let message = '命令已复制。';
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      message = '无法访问剪贴板，请手动选中命令复制。';
    }
    if (sequence === requestSequence.current) setCopyState({ command: value, message });
  };
  return (
    <div className="workspace-review-panel">
      <div className="command-band tight">
        <button type="button" disabled={loading} onClick={() => void load(null)}>
          {loading ? '正在核验…' : result ? '刷新隔离变更' : '查看隔离变更'}
        </button>
      </div>
      {error && <p role="alert">无法核验隔离审阅。请检查 Runtime 版本或稍后刷新。</p>}
      {result && !result.requestIds.length && <p>此回合没有可读取的已提交变更审阅。</p>}
      {result && result.requestIds.length > 1 && (
        <label>隔离审阅
          <select value={page?.requestId ?? ''} disabled={loading} onChange={event => void load(event.currentTarget.value)}>
            <option value="" disabled>选择审阅</option>
            {result.requestIds.map(id => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
      )}
      {page && (
        <>
          <p>已核验 {page.total} 项隔离副本变更。{ownerHandoffAvailable
            ? '勾选后可生成飞书预检命令；Owner 需回到原私聊批准并发起写回。'
            : '此处只可查看。交接只在运行记录与当前绑定的飞书私聊一致时可用。'}</p>
          <dl className="workflow-run-meta">
            <div><dt>原消息 ID</dt><dd><code>{turnId}</code></dd></div>
            <div><dt>审阅请求 ID</dt><dd><code>{page.requestId}</code></dd></div>
            <div><dt>审阅 SHA-256</dt><dd><code>{page.reviewSha256}</code></dd></div>
          </dl>
          <ol start={page.offset + 1}>
            {page.changes.map(change => (
              <li key={change.index}>
                <label>
                  {canDraft && (
                    <input type="checkbox" checked={selected.includes(change.index)}
                      disabled={loading || (selected.length >= WORKSPACE_CHANGE_SELECTION_LIMIT && !selected.includes(change.index))}
                      onChange={event => {
                        const checked = event.currentTarget.checked;
                        setCopyState(undefined);
                        setSelected(current => checked
                          ? current.includes(change.index) || current.length >= WORKSPACE_CHANGE_SELECTION_LIMIT ? current : [...current, change.index]
                          : current.filter(index => index !== change.index));
                      }}
                    />
                  )}
                  {' '}{changeLabel(change.before, change.after)} · {change.mountIndex === 0 ? '主工作区' : `临时挂载 ${change.mountIndex}`} · <code>{change.relativePath}</code>
                </label>
              </li>
            ))}
          </ol>
          {page.total > page.changes.length && (
            <div className="command-band tight">
              <button type="button" disabled={loading || page.offset === 0} onClick={() => void load(page.requestId, Math.max(0, page.offset - 32))}>上一页</button>
              <span>{page.offset + 1}–{page.offset + page.changes.length} / {page.total}</span>
              <button type="button" disabled={loading || page.offset + page.changes.length >= page.total} onClick={() => void load(page.requestId, page.offset + page.changes.length)}>下一页</button>
            </div>
          )}
          {ownerHandoffAvailable && !canDraft && <p>当前没有可选的已启用可写项目；可继续查看隔离差异。</p>}
          {canDraft && page.total > 0 && (
            <>
              <label className="stack-field">
                <span>写回目标项目</span>
                <select value={projects.some(project => project.id === projectId) ? projectId : ''} disabled={loading}
                  onChange={event => { setProjectId(event.currentTarget.value); setCopyState(undefined); }}>
                  <option value="">选择项目</option>
                  {projects.map(project => <option key={project.id} value={project.id}>{project.displayName}（{project.id}）</option>)}
                </select>
              </label>
              <div className="command-band tight">
                <span>已选 {selected.length} / {WORKSPACE_CHANGE_SELECTION_LIMIT} 项{selected.length > 0 && `：${[...selected].sort((a, b) => a - b).join('、')}`}</span>
                <button type="button" disabled={loading || !selected.length} onClick={() => { setSelected([]); setCopyState(undefined); }}>清空选择</button>
              </div>
              {command && (
                <>
                  <label className="stack-field">
                    <span>预检命令</span>
                    <textarea className="text-area compact" readOnly value={command} />
                  </label>
                  <div className="command-band tight">
                    <button type="button" onClick={() => void copyCommand(command)}>复制预检命令</button>
                    <span role="status">{copyState?.command === command ? copyState.message : ''}</span>
                  </div>
                  <ol>
                    <li>在产生变更的飞书私聊发送预检命令，核对机器人列出的目标项目和变更。</li>
                    <li>确认无误后，由 Owner 在原私聊发送机器人给出的批准命令。批准只记录选择。</li>
                    <li>确定现在要修改项目时，再发送机器人给出的写回命令。结果未知时先查状态。</li>
                  </ol>
                </>
              )}
            </>
          )}
          {statusCommand && inspectCommand && (
            <details>
              <summary>查询写回与恢复</summary>
              <p>把查询命令发到原飞书私聊。写回结果未知时先查状态；恢复或撤销仍待核对时，可只读检查现场。</p>
              {([
                { value: statusCommand, label: '查询写回状态' },
                { value: inspectCommand, label: '检查恢复现场' },
              ]).map(({ value, label }) => (
                <div key={value}>
                  <code>{value}</code>
                  <div className="command-band tight">
                    <button type="button" onClick={() => void copyCommand(value)}>复制{label}命令</button>
                    <span role="status">{copyState?.command === value ? copyState.message : ''}</span>
                  </div>
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  );
}
