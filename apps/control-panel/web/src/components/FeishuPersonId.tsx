import { useState } from 'react';
import { Clipboard } from 'lucide-react';
import { shortOpenId } from '../permission-identity.js';

export function FeishuPersonId({ id }: { id: string }) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setMessage('已复制');
    } catch {
      setMessage('请选中完整 ID 复制');
    }
  }
  return <details className="feishu-person-id" onToggle={() => setMessage('')}>
    <summary title="展开核对完整飞书 Open ID">飞书 · {shortOpenId(id)}</summary>
    <div>
      <code>{id}</code>
      <button type="button" className="mini-button" onClick={() => void copy()}><Clipboard size={13} />复制 ID</button>
      {message && <small role="status">{message}</small>}
    </div>
  </details>;
}
