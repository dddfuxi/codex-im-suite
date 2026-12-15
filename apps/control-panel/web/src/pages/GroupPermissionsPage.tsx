import { confirmAction, trackDraft } from '../panel-feedback.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import {
  GROUP_FEATURES, type GroupFeature, type GroupLimits, type GroupPermissionRead,
} from '@codex-im-suite/contracts/group-permissions';
import {
  GROUP_LABELS, GROUP_PRESETS, groupParticipants, groupPeople, groupPreset, groupSessions, parseGroupResponse, savedGroupSnapshot,
  updateLimits, type GroupPerson, type GroupSession,
} from '../group-permissions-view-model.js';
import type { PermissionIdentity } from '../permission-identity.js';
import { FeishuPersonId } from '../components/FeishuPersonId.js';
import './group-permissions.css';

interface Props {
  sessions: GroupSession[];
  directory: PermissionIdentity[];
  run: (command: string, payload?: Record<string, unknown>) => Promise<unknown>;
}

export function GroupPermissionsPage({ sessions, directory, run }: Props) {
  const [data, setData] = useState<GroupPermissionRead>();
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState<GroupLimits>();
  const [loading, setLoading] = useState(true);
  const [people, setPeople] = useState<GroupPerson[]>([]);
  const [userId, setUserId] = useState('');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [peopleNotice, setPeopleNotice] = useState('');
  const send = useRef(run);
  send.current = run;
  const groups = useMemo(() => groupSessions(sessions, data?.snapshot.groups || []), [sessions, data]);
  const selectedGroup = groups.find(group => group.chatId === selected) || (selected ? undefined : groups[0]);
  const chatId = selectedGroup?.chatId || '';
  const sessionId = selectedGroup?.sessionId || '';
  const baseline = data?.snapshot.groups.find(group => group.chatId === chatId) || { chatId, denied: [], members: [] };
  const group = draft?.chatId === chatId ? draft : baseline;
  const dirty = !!draft && draft.chatId === chatId && JSON.stringify(draft) !== JSON.stringify(baseline);
  const memberDenials = group.members.find(member => member.userId === userId)?.denied || [];
  const permissionSet = userId ? memberDenials : group.denied;
  const preset = groupPreset(group.denied);
  const participants = useMemo(() => groupParticipants(people, group.members, directory, userId, query),
    [people, group.members, directory, userId, query]);

  useEffect(() => dirty ? trackDraft('群聊权限') : undefined, [dirty]);
  async function load() {
    if (dirty && !await confirmAction('重新读取会放弃本群尚未保存的修改，继续吗？')) return;
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const fresh = parseGroupResponse(await send.current('permissions.groups.get'));
      setData(fresh);
      setDraft(undefined);
      setSelected('');
      setUserId('');
      setQuery('');
    } catch {
      setData(undefined);
      setError('无法读取群聊权限。请核对管理权限、面板版本和配置文件。已停止编辑。');
    } finally { setLoading(false); }
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    let current = true;
    setPeople([]);
    setPeopleNotice('');
    if (chatId && sessionId) {
      setPeopleNotice('读取近期成员…');
      void send.current('history.getSessionDetail', { chatId, sessionId, force: false }).then(result => {
        if (!current) return;
        const list = groupPeople(result, { chatId, sessionId, displayName: '', channelType: 'feishu', chatType: 'group' });
        setPeople(list);
        setPeopleNotice(list.length ? '' : '暂无近期成员，可输入成员的飞书 Open ID。');
      }).catch(() => {
        if (current) setPeopleNotice('近期成员不可用，可输入成员的飞书 Open ID。');
      });
    }
    return () => { current = false; };
  }, [chatId, sessionId]);

  async function selectGroup(next: string) {
    if (dirty && !await confirmAction('切换群聊会放弃当前修改，继续吗？')) return;
    setSelected(next);
    setDraft(undefined);
    setUserId('');
    setQuery('');
    setNotice('');
  }

  function change(denied: GroupFeature[]) {
    setDraft(updateLimits(group, userId, denied));
    setNotice('');
  }

  async function save() {
    if (!data || !dirty || loading || !chatId || error) return;
    setLoading(true);
    try {
      const snapshot = savedGroupSnapshot(data, group);
      const result = parseGroupResponse(await run('permissions.groups.save', { expectedRevision: data.revision, snapshot }));
      if (JSON.stringify(snapshot) !== JSON.stringify(result.snapshot)) throw new Error('group_save_mismatch');
      setData(result);
      setDraft(undefined);
      setNotice('已保存。后续操作按新规则核验。');
    } catch (reason) {
      setError(String(reason).includes('json_file_conflict') ? '配置已在其他窗口变更。请重新读取后再编辑。'
        : '未确认保存结果。请重新读取，核对当前配置。');
    } finally { setLoading(false); }
  }

  return <section className="panel group-permissions">
    <div className="group-toolbar">
      <strong>飞书群聊</strong>
      <button className="mini-button" onClick={() => void load()} disabled={loading}><RefreshCw size={14} /> 重新读取</button>
    </div>
    {error && <p role="alert" className="group-error">{error}</p>}
    {!data && loading && <p className="field-hint">正在核对权限…</p>}
    {data && !groups.length && <p className="empty-inline">暂无飞书群聊。群会话出现在会话列表后即可设置。</p>}
    {data && groups.length > 0 && <fieldset disabled={loading || !!error}>
      <label className="group-control">选择群聊
        <select className="role-select" value={chatId} onChange={event => selectGroup(event.target.value)}>
          {!chatId && <option value="">请选择群聊</option>}
          {groups.map(item => <option key={item.chatId} value={item.chatId}>
            {item.displayName} · {item.chatId}{data.snapshot.groups.some(rule => rule.chatId === item.chatId) ? ' · 已设限制' : ''}
          </option>)}
        </select>
      </label>
      {chatId && <>
        <div className="group-toolbar">
          <label className="filter-row"><Search size={14} /><input aria-label="搜索群成员" value={query}
            onChange={event => setQuery(event.target.value)} placeholder="搜索成员名称或输入 Open ID" /></label>
          <select className="role-select" aria-label="编辑范围" value={userId}
            onChange={event => { setUserId(event.target.value); setNotice(''); }}>
            <option value="">全群默认 · {group.members.length} 项成员限制</option>
            {participants.map(({ id, label }) => <option key={id} value={id}>
              {label}{group.members.some(member => member.userId === id) ? ' · 已限制' : ''}
            </option>)}
          </select>
        </div>
        {userId && <FeishuPersonId key={userId} id={userId} />}
        {peopleNotice && <small className="field-hint">{peopleNotice}</small>}
        <div className="group-toolbar">
          {userId ? <strong>成员限制</strong> : <div className="group-presets">
            {Object.entries(GROUP_PRESETS).map(([name, denied]) => <button className="mini-button" key={name}
              aria-pressed={preset === name} onClick={() => change(denied)}>{name}</button>)}
            {preset === '自定义' && <small>自定义</small>}
          </div>}
          <button className="mini-button" disabled={!permissionSet.length} onClick={() => change([])}>
            {userId ? '恢复继承' : '恢复默认'}
          </button>
        </div>
        <div className="group-matrix">
          <div className="group-line"><span>功能</span><span>群默认</span><span>{userId ? '本成员' : '群设置'}</span></div>
          {GROUP_FEATURES.map(feature => {
            const groupBlocked = group.denied.includes(feature);
            const toolsBlocked = feature === 'tools' && (group.denied.includes('documents') || memberDenials.includes('documents'));
            return <div key={feature} className="group-line">
              <label htmlFor={'group-limit-' + feature}>{GROUP_LABELS[feature]}</label>
              <span>{groupBlocked ? '已禁用' : '按原权限'}</span>
              <select className="role-select" id={'group-limit-' + feature} disabled={toolsBlocked}
                value={toolsBlocked ? 'blocked' : permissionSet.includes(feature) ? 'deny' : 'inherit'}
                onChange={event => change(event.target.value === 'deny' ? [...permissionSet, feature] : permissionSet.filter(item => item !== feature))}>
                {toolsBlocked && <option value="blocked">随文档禁用</option>}
                <option value="inherit">{userId ? groupBlocked ? '继承禁用' : '继承' : '按原权限'}</option>
                <option value="deny">禁用</option>
              </select>
            </div>;
          })}
        </div>
        <small className="field-hint">仅收紧原有角色和资源权限。关闭文档读取会同时停用可访问文档的通用工具；仅开启文档读取时不能创建文档。</small>
        <div className="group-toolbar">
          <span role="status">{dirty ? '本群有未保存的修改' : notice || '已与本机配置一致'}</span>
          <button className="primary-button" disabled={!dirty} onClick={() => void save()}>保存本群设置</button>
        </div>
      </>}
    </fieldset>}
  </section>;
}
