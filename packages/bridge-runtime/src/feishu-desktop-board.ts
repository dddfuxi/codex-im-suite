import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FeishuDesktopSnapshot as Snapshot, FeishuDesktopProgress } from 'claude-to-im/host';
import { writeUtf8TextAtomic } from './atomic-text-file.js';

const stages = {
  received: '收到任务', checking: '检查权限与环境', thinking: '分析任务', tools: '调用工具',
  delivering: '投递回复', ended: '结束',
} satisfies Record<Snapshot['stage'], string>;
const outcomes = {
  pending: '结果待确认', answered: '已答复', executed: '已执行', incomplete: '未全部完成',
  failed: '执行失败', cancelled: '已取消', authorization: '等待授权', unknown: '结果未知',
  writable: '已核实可写', readonly: '已核实只读',
} satisfies Record<Snapshot['outcome'], string>;
const tools = {
  read: '读取文件', edit: '编辑文件', shell: '运行命令', search: '搜索', mcp: '调用 MCP', other: '使用工具',
} satisfies Record<NonNullable<Snapshot['tool']>, string>;
export const deliveries = {
  pending: '等待回执', confirmed: '已确认送达', unconfirmed: '未确认送达',
} satisfies Record<Snapshot['delivery'], string>;
const MAX_EVENTS = 6;
const WRITE_INTERVAL = 750;

// Copy out primitives only. Neither a host extension field nor a serialized old
// page is ever interpolated as markup, CSS or script.
export function snapshot(input: Snapshot): Snapshot {
  const { stage, outcome, delivery, startedAt, updatedAt, succeeded, failed, active, tool } = input;
  if (typeof stage !== 'string' || !Object.hasOwn(stages, stage)
    || typeof outcome !== 'string' || !Object.hasOwn(outcomes, outcome)
    || typeof delivery !== 'string' || !Object.hasOwn(deliveries, delivery)
    || (tool !== undefined && (typeof tool !== 'string' || !Object.hasOwn(tools, tool)))
    || ![startedAt, updatedAt, succeeded, failed, active].every(n => Number.isSafeInteger(n) && n >= 0)
    || !startedAt || updatedAt < startedAt || updatedAt > 8_640_000_000_000_000) throw new Error('invalid_progress');
  return { stage, outcome, delivery, startedAt, updatedAt, succeeded, failed, active, tool };
}

export function describe(s: Snapshot) {
  if (s.stage === 'ended') return outcomes[s.outcome === 'pending' ? 'unknown' : s.outcome];
  if (s.stage === 'tools' && s.tool) return tools[s.tool];
  return stages[s.stage];
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}

const style = `
:root{color-scheme:light;--ink:#142b34;--soft:#546974;--line:#dee7e9;--accent:#126857;--tint:#e4f4ec}
*{box-sizing:border-box}body{margin:0;background:#f3f7f7;color:var(--ink);font:15px/1.55 system-ui,"Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:700px;padding:clamp(20px,6vw,56px) 18px;margin:auto}header,.row,li{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{margin-bottom:20px}h1,h2,p,ol{margin:0}h1{font-size:18px}h2{font-size:clamp(24px,5vw,32px);letter-spacing:-.03em;margin:6px 0}
small,time,footer{font-size:13px;color:var(--soft)}article{background:white;border:1px solid var(--line);border-radius:18px;box-shadow:0 8px 28px #172a3407}
section{padding:22px 24px}section+section{border-top:1px solid var(--line)}.row{flex-wrap:wrap}b{font-weight:600}
.badge{border-radius:8px;padding:5px 11px;font-size:14px;background:var(--tint);color:var(--accent)}
.warn{color:#975713;background:#fcf2dd}.bad{color:#a23a38;background:#fbeae9}.neutral{color:var(--soft);background:#eef2f4}
.metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:14px}.metrics div{padding:11px 14px;background:#f4f7f8;border-radius:10px}
strong{display:block;font-size:25px;font-weight:600}ol{padding:0;list-style:none;margin-top:10px}
li{justify-content:flex-start;position:relative;padding:6px 0;color:var(--soft)}li:last-child{color:var(--ink);font-weight:600}
li:before{content:"";width:8px;height:8px;border-radius:50%;background:#c5d4d8}li:last-child:before{background:var(--accent)}
li time{width:62px;font-weight:400}.age{margin-top:12px;font-size:13px;color:var(--soft)}.stale{color:#975713}
footer{margin-top:15px;text-align:center}@media(max-width:460px){section{padding:18px}.metrics{gap:6px}.metrics div{padding:10px}.metrics small{font-size:12px}header{flex-wrap:wrap}}
`;
// Keep polling the same local file even after completion. An open page cannot
// infer process liveness from a saved snapshot or the passage of wall time.
const script = `
const last = document.querySelector('article');
const ended = last.dataset.ended === '1';
const age = document.getElementById('age');
for (const item of document.querySelectorAll('time')) {
  const date = new Date(Number(item.dataset.at));
  item.textContent = date.toLocaleTimeString('zh-CN', {hour12:false});
  item.title = date.toLocaleString('zh-CN', {hour12:false});
}
function tick() {
  const seconds = Math.floor((Date.now() - Number(last.dataset.at)) / 1000);
  const delta = seconds < 60 ? seconds + ' 秒' : seconds < 3600 ? Math.floor(seconds / 60) + ' 分钟'
    : seconds < 86400 ? Math.floor(seconds / 3600) + ' 小时' : Math.floor(seconds / 86400) + ' 天';
  const stale = seconds < 0 || (!ended && seconds >= 45);
  age.classList.toggle('stale', stale);
  age.textContent = seconds < 0 ? '本机时钟异常，无法确认记录时间' : seconds >= 45
    ? '已 ' + delta + ' 未更新' + (ended ? '' : ' · 当前运行状态未知') : delta + '前更新';
}
tick();
setInterval(tick, 1000);
setTimeout(() => location.reload(), document.hidden ? 15000 : ended ? 7000 : 2500);
`;
const cspHash = (s: string) => "'sha256-" + createHash('sha256').update(s).digest('base64') + "'";
const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; style-src ${cspHash(style)}; script-src ${cspHash(script)}`;
const marker = '<!--cti-desktop-board/v1:';

function render(events: Snapshot[]) {
  const s = events[events.length - 1];
  const ended = s.stage === 'ended';
  const status = ['failed', 'cancelled'].includes(s.outcome) ? 'bad'
    : ['incomplete', 'authorization'].includes(s.outcome) ? 'warn'
      : ['pending', 'unknown'].includes(s.outcome) ? 'neutral' : '';
  const delivery = ended && s.delivery === 'pending' ? 'unconfirmed' : s.delivery;
  const timeline = events.map(item =>
    `<li><time data-at="${item.updatedAt}">${duration(item.updatedAt - item.startedAt)}</time>${describe(item)}</li>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>飞书私聊 · 执行进度</title><style>${style}</style></head>
${marker}${JSON.stringify(events)}-->
<body><main><header><h1>飞书私聊 · 执行进度</h1><small>本项目 · 最近一次任务</small></header>
<article data-ended="${Number(ended)}" data-at="${s.updatedAt}">
<section><small>${ended ? '任务结果' : '最近记录的阶段'}</small><div class="row"><h2>${describe(s)}</h2>
<span class="badge ${status}">${ended ? '本轮已结束' : outcomes[s.outcome]}</span></div>
<p>截至记录耗时　<b>${duration(s.updatedAt - s.startedAt)}</b></p>
<p id="age" class="age">仅显示上次记录，当前运行状态未知</p></section>
<section><div class="row"><b>工具调用</b><small>截至上次更新</small></div>
<div class="metrics"><div><small>成功</small><strong>${s.succeeded}</strong></div><div><small>失败</small><strong>${s.failed}</strong></div>
<div><small>进行中</small><strong>${s.active}</strong></div></div></section>
<section class="row"><b>飞书投递</b><span class="badge ${delivery === 'confirmed' ? '' : delivery === 'pending' ? 'neutral' : 'warn'}">${deliveries[delivery]}</span></section>
<section><b>最近进度</b><ol>${timeline}</ol></section></article>
<footer>本机自动刷新 · 后续任务会在此更新</footer></main><script>${script}</script></body></html>`;
}

function checkRoot(root: string) {
  if (!path.isAbsolute(root) || path.basename(root) !== 'feishu-desktop-dispatch'
    || root.split(/[\\/]/u).includes('..') || /[\p{Cc}\p{Cf}]/u.test(root)
    || (process.platform === 'win32' && (!/^[a-z]:[\\/]/iu.test(root) || root.slice(2).includes(':')))
    || !fs.lstatSync(root).isDirectory() || path.relative(fs.realpathSync.native(root), root)) throw new Error('invalid_root');
}

function readPage(file: string) {
  checkRoot(path.dirname(file));
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024
    || path.relative(fs.realpathSync.native(file), file)) throw new Error('invalid_board');
  const fd = fs.openSync(file, 'r');
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev
      || opened.ino !== stat.ino || opened.size !== stat.size) throw new Error('changed_board');
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw new Error('changed_board');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, stat.size));
  } finally { fs.closeSync(fd); }
}

// On restart, accept only a byte-for-byte rendering of a bounded, typed history.
// A marker alone never permits replacing another file at the same path.
function priorStart(page: string): number {
  const from = page.indexOf(marker);
  const end = page.indexOf('-->', from);
  if (from < 0 || end < from || end - from > 4096) throw new Error('unknown_board');
  const history: unknown = JSON.parse(page.slice(from + marker.length, end));
  if (!Array.isArray(history) || !history.length || history.length > MAX_EVENTS) throw new Error('unknown_board');
  const events = history.map(snapshot);
  if (render(events) !== page) throw new Error('unknown_board');
  return events[events.length - 1].startedAt;
}

const observers = new Map<string, () => void>();

/** Best-effort, local projection only. It cannot initiate or retry any work. */
export function trackDesktopBoard(
  root: string, scope: string, progress: FeishuDesktopProgress, allowed: () => boolean,
): string | undefined {
  let cleanup: (() => void) | undefined;
  try {
    if (typeof scope !== 'string' || !/^[a-f0-9]{64}$/u.test(scope)) return;
    checkRoot(root);
    const file = path.join(root, `progress-${scope}.html`);
    const first = snapshot(progress.current());
    const previous = readPage(file);
    if (previous !== undefined && priorStart(previous) >= first.startedAt) return;
    const events = [first];
    let saved = render(events);
    const current = () => progress.isCurrent() === true && allowed() === true;
    if (!current() || readPage(file) !== previous) return;
    writeUtf8TextAtomic(file, saved);
    observers.get(file)?.();
    if (first.stage === 'ended') return file;

    let closed = false;
    let lastWrite = Date.now();
    let scheduled: NodeJS.Timeout | undefined;
    let unsubscribe: (() => void) | undefined;
    const guard = setInterval(() => {
      try { if (!current() || Date.now() - lastWrite >= 24 * 60 * 60 * 1000) stop(); }
      catch { stop(); }
    }, 15_000).unref();
    function stop() {
      if (closed) return;
      closed = true;
      clearInterval(guard);
      clearTimeout(scheduled);
      if (observers.get(file) === stop) observers.delete(file);
      try { unsubscribe?.(); } catch { /* Observer only. */ }
    }
    cleanup = stop;
    observers.set(file, stop);
    const write = () => {
      scheduled = undefined;
      try {
        if (closed || !current() || readPage(file) !== saved) return stop();
        const page = render(events);
        if (page !== saved) writeUtf8TextAtomic(file, page);
        saved = page;
        lastWrite = Date.now();
        if (events[events.length - 1].stage === 'ended') stop();
      } catch { stop(); }
    };
    unsubscribe = progress.subscribe(input => {
      if (closed) return;
      try {
        const next = snapshot(input);
        const last = events[events.length - 1];
        if (next.startedAt !== first.startedAt || next.updatedAt < last.updatedAt) return;
        if (describe(next) === describe(last)) events.pop();
        events.push(next);
        if (events.length > MAX_EVENTS) events.shift();
        const delay = lastWrite + WRITE_INTERVAL - Date.now();
        if (next.stage === 'ended' || delay <= 0) {
          clearTimeout(scheduled);
          write();
        } else scheduled ??= setTimeout(write, delay).unref();
      } catch { stop(); }
    });
    if (closed) unsubscribe(); // A source may synchronously emit on subscription.
    return file;
  } catch {
    cleanup?.();
    return;
  }
}
