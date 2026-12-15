import { confirmAction } from '../panel-feedback.js';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CalendarClock, History, Pause, Play, RefreshCw, RotateCw, Trash2 } from 'lucide-react';

import {
  createScheduleSync,
  describeScheduledTaskAction,
  describeScheduledTaskSchedule,
  executionLabel,
  formatDateTime,
  nextRunLabel,
  getScheduledTaskCapability,
  getScheduledTaskRunControls,
  type ScheduledTaskPanelItem,
  type ScheduledTaskPanelState,
  type ScheduledTaskRun,
} from '../scheduled-task-view-model.js';

type ScheduledTasksPageProps = {
  state: ScheduledTaskPanelState;
  run: (command: string, payload?: Record<string, unknown>) => Promise<unknown>;
  publish: (next: ScheduledTaskPanelState) => void;
  refreshRevision: number;
  pending: Record<string, boolean>;
};

const emptyCounts = { total: 0, enabled: 0, paused: 0, running: 0, failed: 0, quarantined: 0 };

function deliveryLabel(value?: string): string {
  if (value === 'delivered') return '已投递';
  if (value === 'failed') return '投递失败';
  if (value === 'pending') return '等待投递';
  if (value === 'not_requested') return '无需投递';
  if (value === 'unknown') return '投递结果未知';
  return value || '尚无记录';
}

export function ScheduledTasksPage({ state: initial, run, publish, refreshRevision, pending }: ScheduledTasksPageProps) {
  const [snapshot, setSnapshot] = useState<ScheduledTaskPanelState>();
  const state = snapshot ?? initial;
  const send = useRef(run);
  send.current = run;
  const [sync] = useState(() => createScheduleSync((command, payload) => send.current(command, payload), initial, next => {
    setSnapshot(next);
    publish(next);
  }));
  const [verified, setVerified] = useState(false);
  const [history, setHistory] = useState<{ taskId: string; taskName: string; runs: ScheduledTaskRun[] } | null>(null);
  const [localError, setLocalError] = useState('');
  const counts = state.status?.counts ?? emptyCounts;
  const capabilities = state.status?.capabilities ?? {};
  const runNow = getScheduledTaskCapability(capabilities, 'runNow');
  const cancelRun = getScheduledTaskCapability(capabilities, 'cancelRun');
  const retryDelivery = getScheduledTaskCapability(capabilities, 'retryDelivery');
  const busy = Object.keys(pending).some(command => command.startsWith('scheduledTasks.'));
  const runControlsBusy = busy || !verified;
  const unavailableRunActions = [!runNow.enabled && '立即运行', !cancelRun.enabled && '取消运行'].filter(Boolean).join('、');

  const refresh = async (action?: { command: string; payload: Record<string, unknown> }) => {
    const result = await sync(action);
    if (!result) return;
    setVerified(result.verified);
    setLocalError(result.notice);
    if (action && history?.taskId === action.payload.taskId) setHistory(null);
  };
  const mutate = (command: string, payload: Record<string, unknown>) => {
    if (!runControlsBusy) return refresh({ command, payload });
  };
  useEffect(() => { void refresh(); }, [refreshRevision]);
  useEffect(() => {
    const update = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', update);
    const timer = counts.running && verified ? window.setInterval(update, 5000) : undefined;
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.clearInterval(timer);
    };
  }, [counts.running, verified]);

  const loadHistory = async (item: ScheduledTaskPanelItem) => {
    setLocalError('');
    try {
      const result = await run('scheduledTasks.history', { taskId: item.task.id, limit: 50 }) as { taskId?: string; runs?: ScheduledTaskRun[] };
      if (result.taskId !== item.task.id || !Array.isArray(result.runs)) throw new Error('未能核验计划任务历史。');
      setHistory({ taskId: item.task.id, taskName: item.task.name, runs: result.runs });
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    }
  };

  if (!state.available) {
    return (
      <section className="panel scheduled-task-unavailable">
        <AlertTriangle size={24} />
        <div>
          <h2>计划任务运行态不可用</h2>
          <p>{localError || state.error || '未能读取计划任务 CLI。面板不会展示或启用未经验证的入口。'}</p>
        </div>
        <button className="command-button" disabled={busy} onClick={() => void refresh()}><RefreshCw size={15} />重试</button>
      </section>
    );
  }

  return (
    <section className="content-stack scheduled-tasks-page">
      <div className="summary-grid scheduled-task-summary">
        {Object.entries({ 总数: counts.total, 启用: counts.enabled, 暂停: counts.paused, 运行中: counts.running, 上次失败: counts.failed, 隔离: counts.quarantined }).map(([label, value]) => (
          <article className="metric compact" key={label}><span>{label}</span><strong>{value}</strong></article>
        ))}
      </div>

      {(localError || counts.quarantined > 0) && (
        <div className="scheduled-task-warning">
          <AlertTriangle size={16} />
          <span>{localError || `隔离区中有 ${counts.quarantined} 个损坏记录，请先查看 runtime 日志后再处理。`}</span>
        </div>
      )}

      {unavailableRunActions && (
        <div className="scheduled-task-capability-note">
          当前面板无法连接支持「{unavailableRunActions}」的 Bridge。请检查 Bridge 运行状态后刷新。
        </div>
      )}

      <section className="panel">
        <div className="section-header">
          <div>
            <h2>统一计划任务</h2>
            <p className="panel-intro">任务定义、运行账本和投递状态分开保存；执行成功但飞书投递失败时不会重新运行 Agent。</p>
          </div>
          <button className="command-button" onClick={() => void refresh()} disabled={busy}>
            <RefreshCw size={15} className={busy ? 'spin' : ''} />刷新
          </button>
        </div>

        {state.items.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon"><CalendarClock size={26} /></div>
            <strong>还没有计划任务</strong>
            <span>可在飞书中用自然语言创建，例如“工作日 10:30 给我发送动态日报”。</span>
          </div>
        ) : (
          <div className="scheduled-task-list">
            {state.items.map((item) => {
              const controls = getScheduledTaskRunControls(capabilities, item, runControlsBusy);
              const toggle = item.task.enabled ? 'pause' : 'resume';
              return (
                <article className="scheduled-task-card" key={item.task.id}>
                  <div className="scheduled-task-card-head">
                    <div>
                      <div className="scheduled-task-title-row">
                        <h3>{item.task.name}</h3>
                        <span className={`status-pill ${item.task.enabled ? 'ok' : 'idle'}`}>{item.task.enabled ? '已启用' : '已暂停'}</span>
                        {item.state?.runningRunId && <span className="status-pill ok">运行中</span>}
                      </div>
                      <div className="scheduled-task-meta">{describeScheduledTaskSchedule(item.task.schedule)} · {describeScheduledTaskAction(item.task.action)}</div>
                    </div>
                    <code>{item.task.id}</code>
                  </div>

                  <div className="scheduled-task-facts">
                    <div><span>下次运行</span><strong>{nextRunLabel(item)}</strong></div>
                    <div><span>上次执行</span><strong>{executionLabel(item.state?.lastExecutionStatus || item.state?.lastRunStatus)}</strong></div>
                    <div><span>上次投递</span><strong>{deliveryLabel(item.state?.lastDeliveryStatus)}</strong></div>
                    <div><span>最近运行</span><strong>{formatDateTime(item.state?.lastRunAt ?? '')}</strong></div>
                  </div>
                  {item.state?.lastError && <p className="scheduled-task-error">上次记录：{item.state.lastError}</p>}

                  <div className="scheduled-task-actions">
                    <button className="mini-button" disabled={runControlsBusy || capabilities[toggle] !== true} onClick={() => void mutate('scheduledTasks.' + toggle, { taskId: item.task.id, expectedVersion: item.task.version })}>
                      {item.task.enabled ? <Pause size={14} /> : <Play size={14} />}{item.task.enabled ? '暂停' : '恢复'}
                    </button>
                    <button className="mini-button" disabled={!controls.runNow.enabled} title={controls.runNow.reason} onClick={() => void mutate('scheduledTasks.runNow', { taskId: item.task.id, expectedVersion: item.task.version })}>
                      <Play size={14} />立即运行
                    </button>
                    <button className="mini-button" disabled={!controls.cancelRun.enabled} title={controls.cancelRun.reason} onClick={() => void mutate('scheduledTasks.cancelRun', { taskId: item.task.id, runId: item.state?.runningRunId })}>
                      <Pause size={14} />取消运行
                    </button>
                    <button className="mini-button" disabled={runControlsBusy || capabilities.history !== true} onClick={() => void loadHistory(item)}><History size={14} />历史</button>
                    <button className="mini-button danger" disabled={runControlsBusy || capabilities.delete !== true} onClick={async () => {
                      if (await confirmAction(`永久删除计划任务“${item.task.name}”？`)) void mutate('scheduledTasks.delete', { taskId: item.task.id, expectedVersion: item.task.version });
                    }}><Trash2 size={14} />删除</button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {history && (
        <section className="panel scheduled-task-history">
          <div className="section-header">
            <div><h2>{history.taskName} · 运行历史</h2><p className="panel-intro">执行状态与投递状态独立记录。</p></div>
            <button className="mini-button" onClick={() => setHistory(null)}>关闭</button>
          </div>
          {history.runs.length === 0 ? <div className="empty-inline">暂无运行记录。</div> : history.runs.map((runItem) => (
            <article className="scheduled-task-run" key={runItem.runId}>
              <div><strong>{formatDateTime(runItem.scheduledFor)}</strong><span>{runItem.trigger}</span></div>
              <div><span>执行</span><strong>{executionLabel(runItem.executionStatus)}</strong></div>
              <div><span>投递</span><strong>{deliveryLabel(runItem.deliveryStatus)}</strong></div>
              {runItem.deliveryStatus === 'failed' && (
                <button className="mini-button" disabled={runControlsBusy || !retryDelivery.enabled} title={retryDelivery.reason} onClick={() => void mutate('scheduledTasks.retryDelivery', { taskId: history.taskId, runId: runItem.runId })}>
                  <RotateCw size={14} />仅重试投递
                </button>
              )}
              {runItem.error && <p className="scheduled-task-error">{runItem.error}</p>}
              {runItem.summary && <p style={{ whiteSpace: 'pre-line' }}>{runItem.summary}</p>}
            </article>
          ))}
        </section>
      )}
    </section>
  );
}
