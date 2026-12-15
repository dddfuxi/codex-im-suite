import { useEffect, useMemo, useRef, useState } from 'react';
import { CONTROL_COMMAND_SCHEMA, type ControlCommandRequest, type ControlCommandResult as HostResult } from '@codex-im-suite/contracts/control-api';
import type { PanelState, ActivityRecord } from './main.js';
import { isOlderSchedule, type ScheduledTaskPanelState } from './scheduled-task-view-model.js';

type HostStateMessage = {
  type: 'state';
  data: PanelState;
};

type HostActivityMessage = {
  type: 'activity';
  level: string;
  title: string;
  message: string;
  timestamp: string;
};

declare global {
  interface Window {
    chrome?: {
      webview?: {
        postMessage: (message: unknown) => void;
        addEventListener: (event: 'message', callback: (event: MessageEvent) => void) => void;
      };
    };
  }
}

const controlApiTokenStorageKey = 'codex-im-suite-control-api-token';
function createRequestId() {
  return `web-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function getControlApiToken() {
  if (typeof window === 'undefined') return '';
  const queryToken = new URLSearchParams(window.location.search).get('token') ?? '';
  if (queryToken) {
    window.localStorage.setItem(controlApiTokenStorageKey, queryToken);
    return queryToken;
  }
  return window.localStorage.getItem(controlApiTokenStorageKey) ?? '';
}

function buildApiUrl(path: string, token: string) {
  if (!token) return path;
  const url = new URL(path, window.location.origin);
  url.searchParams.set('token', token);
  return `${url.pathname}${url.search}`;
}

export function isControlPanelWebViewHost() {
  if (typeof window === 'undefined') return false;
  return window.location.origin === 'https://control-panel.local' && !!window.chrome?.webview;
}

export function useHostBridge(fallbackState: PanelState) {
  const [state, setState] = useState<PanelState>(fallbackState);
  // Full snapshots can arrive after a newer scoped read from the schedule page.
  const installSnapshot = (data: PanelState) => setState(current =>
    data.scheduledTasks?.available && isOlderSchedule(current.scheduledTasks, data.scheduledTasks)
      ? { ...data, scheduledTasks: current.scheduledTasks } : data);
  const updateScheduledTasks = (scheduledTasks: ScheduledTaskPanelState) => setState(current =>
    isOlderSchedule(current.scheduledTasks, scheduledTasks) ? current : { ...current, scheduledTasks });
  const [activities, setActivities] = useState<ActivityRecord[]>([]);
  const requests = useRef(new Map<string, number>());
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [results] = useState(() => new Map<string, { command: string; resolve: (value: unknown) => void; reject: (reason?: unknown) => void }>());
  const pageInstanceIdRef = useRef(createRequestId());
  const isWebViewHost = isControlPanelWebViewHost();
  const controlApiToken = useMemo(() => getControlApiToken(), []);
  const [debug, setDebug] = useState(() => ({
    stateMessageCount: 0,
    activityMessageCount: 0,
    sessionDetailRequestCount: 0,
    sessionDetailResultCount: 0,
  }));

  useEffect(() => {
    if (!isWebViewHost) {
      // The event stream includes the first snapshot. App falls back to a
      // single explicit read if the host does not push one.
      const events = new EventSource(buildApiUrl('/api/events', controlApiToken));
      events.addEventListener('state', (event) => {
        try {
          const message = JSON.parse((event as MessageEvent).data) as HostStateMessage;
          if (message.type === 'state') {
            setDebug((current) => ({ ...current, stateMessageCount: current.stateMessageCount + 1 }));
            installSnapshot(message.data);
            setActivities(message.data.activities ?? []);
          }
        } catch {
          // Ignore malformed event frames.
        }
      });
      events.onerror = () => {
        setActivities((current) => [...current.slice(-220), {
          level: 'warning',
          title: 'Control API',
          message: '事件流已断开，继续使用按需刷新。',
          timestamp: new Date().toLocaleTimeString(),
        }]);
      };
      return () => {
        events.close();
      };
    }
    window.chrome?.webview?.addEventListener('message', (event: MessageEvent) => {
      const message = event.data as HostResult | HostStateMessage | HostActivityMessage;
      if (!message || typeof message !== 'object') return;
      if (message.type === 'state') {
        setDebug((current) => ({ ...current, stateMessageCount: current.stateMessageCount + 1 }));
        installSnapshot(message.data);
        setActivities(message.data.activities ?? []);
        return;
      }
      if (message.type === 'activity') {
        setDebug((current) => ({ ...current, activityMessageCount: current.activityMessageCount + 1 }));
        setActivities((current) => [...current.slice(-220), { level: message.level, title: message.title, message: message.message, timestamp: message.timestamp }]);
        return;
      }
      if (message.type === 'result') {
        const waiter = results.get(message.id);
        if (!waiter) return;
        results.delete(message.id);
        if (waiter.command === 'history.getSessionDetail') {
          setDebug((current) => ({ ...current, sessionDetailResultCount: current.sessionDetailResultCount + 1 }));
        }
        if (message.ok) waiter.resolve(message.data);
        else waiter.reject(new Error(message.error || '命令执行失败'));
      }
    });
  }, [controlApiToken, isWebViewHost, results]);

  const sendCommand = async (command: string, payload: Record<string, unknown> = {}) => {
    if (command.startsWith('botFleet.') && !isWebViewHost) throw new Error('请在本机桌面面板管理机器人。');
    if ((command === 'memory.previewAgentHome' || command === 'memory.openAgentHome') && !isWebViewHost)
      throw new Error('请在本机桌面面板查看记忆文档。');
    const id = createRequestId();
    const request: ControlCommandRequest<Record<string, unknown>> = {
      schema: CONTROL_COMMAND_SCHEMA,
      id,
      type: 'command',
      command,
      payload,
    };
    requests.current.set(command, (requests.current.get(command) ?? 0) + 1);
    setPending((current) => ({ ...current, [command]: true }));
    try {
      if (!isWebViewHost) {
        if (command === 'state.refresh') {
          const response = await fetch(buildApiUrl('/api/state', controlApiToken), {
            cache: 'no-store',
            headers: controlApiToken ? { Authorization: `Bearer ${controlApiToken}` } : undefined,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = (await response.json()) as PanelState;
          installSnapshot(data);
          setActivities(data.activities ?? []);
          return data;
        }
        const response = await fetch(buildApiUrl('/api/commands', controlApiToken), {
          method: 'POST',
          headers: controlApiToken ? { 'Content-Type': 'application/json', Authorization: `Bearer ${controlApiToken}` } : { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        });
        const message = (await response.json()) as HostResult;
        if (!response.ok || !message.ok) throw new Error(message.error || `HTTP ${response.status}`);
        if (command === 'history.getSessionDetail') {
          setDebug((current) => ({ ...current, sessionDetailResultCount: current.sessionDetailResultCount + 1 }));
        } else if (!/^(?:state\.|workflow\.|scheduledTasks\.|runtime\.list|permissions\.groups\.get|settings\.list|history\.status|memory\.(?:search|list))/.test(command)) {
          void fetch(buildApiUrl('/api/state', controlApiToken), {
            cache: 'no-store',
            headers: controlApiToken ? { Authorization: `Bearer ${controlApiToken}` } : undefined,
          })
            .then((stateResponse) => stateResponse.ok ? stateResponse.json() : null)
            .then((nextState: PanelState | null) => {
              if (nextState) {
                installSnapshot(nextState);
                setActivities(nextState.activities ?? []);
              }
            })
            .catch(() => undefined);
        }
        return message.data;
      }
      const data = await new Promise<unknown>((resolve, reject) => {
        results.set(id, { command, resolve, reject });
        if (command === 'history.getSessionDetail') {
          setDebug((current) => ({ ...current, sessionDetailRequestCount: current.sessionDetailRequestCount + 1 }));
        }
        if (!window.chrome?.webview) {
          results.delete(id);
          reject(new Error('当前不在 WebView2 宿主中运行'));
          return;
        }
        window.chrome.webview.postMessage(request);
      });
      if (command === 'state.refresh') {
        const snapshot = data as PanelState;
        installSnapshot(snapshot);
        setActivities(snapshot.activities ?? []);
      } else if (command === 'workflow.listRuns') {
        const next = data as PanelState['workflow'];
        setState(current => current.workflow.protocol === next?.protocol && Array.isArray(next.runs) &&
          (!current.workflow.updatedAt || Date.parse(next.updatedAt) > Date.parse(current.workflow.updatedAt))
          ? { ...current, workflow: next } : current);
      }
      return data;
    } finally {
      const count = (requests.current.get(command) ?? 1) - 1;
      if (count) requests.current.set(command, count); else requests.current.delete(command);
      setPending((current) => {
        if (requests.current.has(command)) return current;
        const next = { ...current };
        delete next[command];
        return next;
      });
    }
  };

  const clearActivities = () => {
    setActivities([]);
    setState((current) => ({ ...current, activities: [] }));
  };

  return { state, activities, pending, sendCommand, updateScheduledTasks, clearActivities, debug, pageInstanceId: pageInstanceIdRef.current };
}

