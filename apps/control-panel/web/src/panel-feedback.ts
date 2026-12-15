// One active decision per WebView. A second action cannot accept a hidden first prompt.
type Prompt = {
  kind: 'message' | 'confirm' | 'text';
  message: string;
  initial?: string;
  accept?: string;
  resolve(value?: string): void;
};
let current: Prompt | undefined;
const listeners = new Set<() => void>();
export const panelFeedback = {
  get: () => current,
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
  finish(prompt: Prompt, value?: string) {
    if (current !== prompt) return;
    current = undefined;
    prompt.resolve(value);
    for (const notify of listeners) notify();
  },
};
function request(kind: Prompt['kind'], message: string, initial?: string, accept?: string) {
  return new Promise<string | undefined>(resolve => {
    if (current || !listeners.size) { resolve(undefined); return; }
    current = { kind, message, initial, accept, resolve };
    for (const notify of listeners) notify();
  });
}
export async function confirmAction(message: string, accept = '确认') {
  return await request('confirm', message, undefined, accept) === 'yes';
}
export const askText = (message: string, initial: string) => request('text', message, initial, '保存');
export function showMessage(message: string) { void request('message', message); }

const drafts = new Set<symbol>();
export function trackDraft(label: string) {
  const entry = Symbol(label);
  drafts.add(entry);
  return () => { drafts.delete(entry); };
}
export function confirmLeave() {
  if (!drafts.size) return true;
  return confirmAction('当前机器人的' + [...drafts].map(d => d.description).join('、') + '尚未保存。离开会放弃这些修改。', '放弃并离开');
}
