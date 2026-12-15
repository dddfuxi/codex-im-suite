import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { panelFeedback } from '../panel-feedback.js';
import './panel-feedback.css';

export function PanelFeedback() {
  const request = useSyncExternalStore(panelFeedback.subscribe, panelFeedback.get);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!request || !element) return;
    element.showModal();
    input.current?.select();
    const dismiss = () => panelFeedback.finish(request);
    window.addEventListener('pagehide', dismiss);
    return () => {
      window.removeEventListener('pagehide', dismiss);
      element.close();
    };
  }, [request]);
  if (!request) return null;
  const message = request.kind === 'message';
  const text = request.kind === 'text';
  const cancel = () => panelFeedback.finish(request);
  return <dialog ref={dialog} className="panel-feedback" aria-labelledby="feedback-title" aria-describedby="feedback-description"
    onCancel={e => { e.preventDefault(); cancel(); }}>
    <form onSubmit={e => { e.preventDefault(); panelFeedback.finish(request, text ? input.current?.value : 'yes'); }}>
      <h2 id="feedback-title">{message ? '操作结果' : text ? '修改名称' : '确认操作'}</h2>
      <p id="feedback-description">{request.message}</p>
      {text && <input ref={input} defaultValue={request.initial} maxLength={100} required aria-labelledby="feedback-description"/>}
      <footer>
        {!message && <button type="button" className="row-action" onClick={cancel}>取消</button>}
        <button type="submit">{request.accept ?? '知道了'}</button>
      </footer>
    </form>
  </dialog>;
}
