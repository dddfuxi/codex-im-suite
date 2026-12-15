import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FeishuDesktopDispatch, readFeishuDesktopDispatchConfig, type FeishuDesktopTransport, type DesktopView } from './feishu-desktop-dispatch.js';
import { deliveries, describe, duration, snapshot } from './feishu-desktop-board.js';
import { buildRuntimeProcessEnvironment, runRuntimeProcess, terminateRuntimeProcess } from './runtime-process.js';

const title = '飞书私聊 · 自动派送';
const notice = '已收到这条飞书私聊。任务由飞书机器人处理，执行结果和附件请在原私聊查看。';
const wake = '飞书本人已回复联调通知。请只读核对本次联调的真实入站、执行与投递回执，向我说明结果；不要重做原任务或发送额外消息。';
const placeholder = 'cti-local-inbox-no-auth';
const identity = 'codex_im_suite';
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function check(ok: unknown): asserts ok { if (!ok) throw new Error('desktop_receipt_unverified'); }
type Json = Record<string, any>;
type Rpc = { call(method: string, params: Json): Promise<Json>; completed: Promise<Json>; extend(): void };
class DesktopWriterBusy extends Error {}

// A small, single-flight stdio client. No server-initiated tool, approval or auth callback is accepted.
async function session<T>(exe: string, codexHome: string, overrides: string[], work: (rpc: Rpc) => Promise<T>): Promise<T> {
  const args = ['app-server', '--stdio', ...['hooks', 'plugins', 'apps', 'memories', 'shell_tool', 'unified_exec',
    'multi_agent', 'shell_snapshot', 'skill_mcp_dependency_install', 'image_generation'].flatMap(name => ['--disable', name]),
    ...['check_for_update_on_startup=false', 'analytics.enabled=false', 'notify=[]', 'project_doc_max_bytes=0',
      'web_search="disabled"', 'model_auto_compact_token_limit=1000000', ...overrides].flatMap(entry => ['-c', entry])];
  const env = buildRuntimeProcessEnvironment(process.env, { CODEX_HOME: codexHome, NO_PROXY: '127.0.0.1,localhost' });
  const child = spawn(exe, args, { cwd: path.dirname(exe), env, windowsHide: true, shell: false,
    detached: process.platform !== 'win32', stdio: 'pipe' });
  let fail!: (err: Error) => void;
  const failure = new Promise<never>((_, reject) => { fail = reject; });
  const stop = () => fail(new Error('desktop_protocol_unavailable'));
  let done!: (turn: Json) => void;
  const completed = new Promise<Json>(resolve => { done = resolve; });
  let id = 0;
  let pending: { resolve: (result: Json) => void; reject: (error: Error) => void; resumeId?: string } | undefined;
  let end = false;
  const closed = new Promise<void>(resolve => child.once('close', () => { if (!end) stop(); resolve(); }));
  child.once('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stderr.on('error', stop);
  let timer = setTimeout(stop, 25_000);
  const extend = () => {
    check(!end);
    clearTimeout(timer);
    timer = setTimeout(stop, displayLimitMs + 25_000);
  };
  let bytes = 0;
  const budget = (data: Buffer) => { bytes += data.length; if (bytes > 4 * 1024 * 1024) stop(); };
  child.stderr.on('data', budget);
  const decoder = new TextDecoder('utf8', { fatal: true });
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    budget(chunk);
    if (bytes > 4 * 1024 * 1024) return;
    try {
      buffer += decoder.decode(chunk, { stream: true });
      for (;;) {
        const split = buffer.indexOf('\n');
        if (split < 0) break;
        const frame = JSON.parse(buffer.slice(0, split));
        buffer = buffer.slice(split + 1);
        if (frame.method) {
          check(frame.id === undefined);
          if (frame.method === 'turn/completed') done(frame.params);
          if (frame.method === 'error') stop();
          continue;
        }
        check(pending && frame.id === id);
        const request = pending;
        pending = undefined;
        // Only an exact rejection of our own resume RPC is known to precede turn/start.
        // Never infer this from stderr, an event, another thread or a failed turn.
        if (request.resumeId && !('result' in frame) && frame.error?.code === -32600
          && frame.error.message === 'thread ' + request.resumeId + ' already has an active writer') {
          request.reject(new DesktopWriterBusy());
        } else {
          check(!frame.error && frame.result);
          request.resolve(frame.result);
        }
      }
    } catch { stop(); }
  });
  const call = (method: string, params: Json) => new Promise<Json>((resolve, reject) => {
    check(!pending && !end);
    pending = { resolve, reject, resumeId: method === 'thread/resume' ? params.threadId : undefined };
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
  });
  try {
    return await Promise.race([failure, (async () => {
      await call('initialize', { clientInfo: { name: identity, version: '2.0.0' }, capabilities: { experimentalApi: true } });
      child.stdin.write('{"method":"initialized"}\n');
      return work({ call, completed, extend });
    })()]);
  } finally {
    end = true;
    clearTimeout(timer);
    child.stdin.end();
    let grace: NodeJS.Timeout | undefined;
    try {
      const exited = await Promise.race([closed.then(() => true), new Promise<false>(res => { grace = setTimeout(() => res(false), 2500); })]);
      if (!exited) { await terminateRuntimeProcess(child); throw new Error('desktop_cleanup'); }
      check(child.exitCode === 0);
    } finally { clearTimeout(grace); }
  }
}

type Entry = { phase?: 'commentary' | 'final_answer'; text: string };
const maxSteps = 6;
const displayLimitMs = 15 * 60_000;

function boardLink(file?: string) {
  if (!file || !path.isAbsolute(file) || path.basename(path.dirname(file)) !== 'feishu-desktop-dispatch'
    || !/^progress-[a-f0-9]{64}\.html$/u.test(path.basename(file))
    || /[\p{Cc}\p{Cf}<>?#%]/u.test(file)) return '';
  return '\n\n[查看本工作区最新进度](<' + file.replaceAll('\\', '/') + '>)';
}

// This stream is display-only. No model, command, raw tool output or arbitrary reply
// participates in the local Responses protocol. Keep a hard cap even on long tasks.
async function withInbox<T>(use: (url: string, accepted: () => boolean, sent: Entry[]) => Promise<T>,
  view?: DesktopView, allowed: () => boolean = () => true): Promise<T> {
  const route = '/' + randomUUID();
  const sent: Entry[] = [];
  let received = false;
  let release = () => {};
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, maxHeaderSize: 16_384 }, (req, res) => {
    if (req.method !== 'POST' || req.url !== route + '/responses' || received
      || req.headers.authorization !== 'Bearer ' + placeholder) { res.writeHead(404).end(); return; }
    received = true;
    req.resume();
    const id = 'resp_' + randomUUID();
    const output: Json[] = [];
    const send = (event: Json) => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    let ended = false;
    let unsubscribe: (() => void) | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    release = () => {
      ended = true;
      clearInterval(heartbeat);
      clearTimeout(deadline);
      unsubscribe?.();
      unsubscribe = undefined;
    };
    res.once('close', release);
    res.once('error', release);
    const emit = (entry: Entry) => {
      if (ended || res.destroyed) return;
      const item = { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed',
        phase: entry.phase, content: [{ type: 'output_text', text: entry.text, annotations: [] }] };
      sent.push(entry);
      output.push(item);
      send({ type: 'response.output_item.done', output_index: output.length - 1, item });
      if (entry.phase !== 'commentary') {
        send({ type: 'response.completed', response: { id, status: 'completed', output } });
        res.end();
        release();
      }
    };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    send({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
    if (!view) { emit({ text: notice }); return; }
    const link = boardLink(view.board);
    const seen = new Set<string>();
    const refresh = () => {
      if (ended) return;
      try {
        const s = snapshot(view.progress.current());
        const final = s.stage === 'ended';
        const stage = !final && s.outcome === 'authorization' ? '等待授权' : describe(s);
        if (!final && (seen.has(stage) || seen.size >= maxSteps
          || (seen.size === maxSteps - 1 && s.stage !== 'delivering'))) return;
        check(allowed());
        seen.add(stage);
        const elapsed = duration(s.updatedAt - s.startedAt);
        const tools = s.succeeded + s.failed + s.active > 0
          ? '工具成功 ' + s.succeeded + ' 次，失败 ' + s.failed + ' 次' + (s.active ? '，进行中 ' + s.active + ' 次' : '') : '';
        if (!final) {
          emit({ phase: 'commentary', text: elapsed + ' · ' + stage + (tools ? '　' + tools : '') + (sent.length ? '' : link) });
        } else {
          const delivery = deliveries[s.delivery === 'pending' ? 'unconfirmed' : s.delivery];
          emit({ phase: 'final_answer', text: '**' + stage + '** · ' + elapsed + '\n\n'
            + (tools ? tools + '　｜　' : '') + '飞书' + delivery + link });
        }
      } catch {
        emit({ phase: 'final_answer', text: '进度同步已停止，执行和送达情况请在原私聊核对。' });
      }
    };
    try {
      unsubscribe = view.progress.subscribe(refresh);
      if (ended) { unsubscribe(); return; }
      heartbeat = setInterval(() => {
        try { check(allowed()); res.write(': keep-alive\n\n'); }
        catch { emit({ phase: 'final_answer', text: '进度同步已停止，请在原私聊核对。' }); }
      }, 12_000);
      deadline = setTimeout(() => emit({ phase: 'final_answer',
        text: '本轮进度显示已到时限，执行和送达结果待核对。' + link }), displayLimitMs);
      refresh();
    } catch { release(); res.destroy(); }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const addr = server.address();
    check(addr && typeof addr === 'object');
    return await use('http://127.0.0.1:' + addr.port + route, () => received, sent);
  } finally {
    release();
    server.close();
    server.closeAllConnections();
  }
}

async function listed(rpc: Rpc, threadId: string) {
  const { data } = await rpc.call('thread/list', { includedThreadIds: [threadId], currentAccountOnly: true,
    useStateDbOnly: true, archived: false, limit: 1 });
  check(data.length === 1 && data[0].id === threadId && data[0].ephemeral === false && !data[0].parentThreadId);
  return data[0] as Json;
}

async function assertEmptyQueue(rpc: Rpc, threadId: string) {
  const queue = await rpc.call('thread/queue/list', { threadId, limit: 1 });
  check(Array.isArray(queue.data) && queue.data.length === 0 && !queue.nextCursor);
}

async function readTurn(rpc: Rpc, threadId: string, turnId: string) {
  const { data, nextCursor } = await rpc.call('thread/items/list', { threadId, turnId, limit: maxSteps + 3 });
  check(Array.isArray(data) && !nextCursor && data.length >= 2 && data.length <= maxSteps + 2
    && data.every(row => row.turnId === turnId));
  const user = data[0].item;
  check(user.type === 'userMessage' && user.content.length === 1 && user.content[0].type === 'text'
    && typeof user.content[0].text === 'string' && !user.content[0].text_elements?.length);
  const entries = data.slice(1).map(({ item }, i) => {
    check(item.type === 'agentMessage' && typeof item.text === 'string'
      && (i < data.length - 2 ? item.phase === 'commentary' : item.phase === 'final_answer'
        || (i === 0 && item.phase == null && item.text === notice)));
    return { phase: item.phase ?? undefined, text: item.text };
  });
  const text = user.content[0].text as string;
  const proof = createHash('sha256').update(JSON.stringify([threadId, turnId, text, entries])).digest('hex');
  return { entries, text, proof };
}

async function inspectInbox(rpc: Rpc, threadId: string, provider: string, cwd: string, previousProof?: string) {
  const row = await listed(rpc, threadId);
  check(row.originator === identity && row.modelProvider === provider && row.name === title
    && !row.attachedToThreadId && !row.forkedFromId && same(row.cwd, cwd)
    && (row.status.type === 'idle' || row.status.type === 'notLoaded'));
  const latest = await rpc.call('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1, itemsView: 'summary' });
  const turn = latest.data[0];
  check(turn?.status === 'completed' && !turn.error && typeof turn.id === 'string');
  const prior = await readTurn(rpc, threadId, turn.id);
  check(previousProof ? prior.proof === previousProof : prior.entries.length === 1 && prior.entries[0].text === notice);
  await assertEmptyQueue(rpc, threadId);
  return turn.id;
}

async function publish(exe: string, codexHome: string, linkedId: string, cwd: string, text: string,
  existing: string | undefined, stillAllowed: (rotate?: boolean) => boolean, view?: DesktopView) {
  check(!existing || existing !== linkedId);
  // An empty table does not remove inherited MCP entries. Discover only names, disable
  // each as a literal override, then re-read and fail closed before starting a thread.
  const { disabled, provider, headers } = await session(exe, codexHome, [], async rpc => {
    const linked = await listed(rpc, linkedId);
    const { config } = await rpc.call('config/read', { cwd });
    const names = Object.keys(config.mcp_servers ?? {});
    check(names.length <= 128 && names.every(s => /^[a-zA-Z0-9_-]{1,80}$/u.test(s)));
    // Desktop hides threads whose provider ID is not the saved one. Retain that ID
    // only. The receipt client may never inherit the provider's authentication.
    const provider = config.model_provider;
    check(typeof provider === 'string' && /^[a-zA-Z0-9_-]{1,80}$/u.test(provider) && provider === linked.modelProvider);
    const spec = config.model_providers?.[provider];
    check(spec && spec.wire_api === 'responses');
    const headers = Object.keys(spec.http_headers ?? {});
    check(headers.length <= 32 && headers.every(key => /^[a-zA-Z0-9_-]{1,80}$/u.test(key)));
    return { disabled: names.map(name => 'mcp_servers.' + name + '.enabled=false'), provider, headers };
  });
  const prefix = 'model_providers.' + provider + '.';
  return withInbox((url, accepted, sent) => session(exe, codexHome, [
    ...disabled, 'model_provider="' + provider + '"',
    ...['base_url="' + url + '"', 'experimental_bearer_token="' + placeholder + '"', 'requires_openai_auth=false',
      'supports_websockets=false', 'request_max_retries=0', 'stream_max_retries=0',
      ...headers.map(key => 'http_headers.' + key + '="' + placeholder + '"')].map(value => prefix + value),
  ], async rpc => {
    const { config } = await rpc.call('config/read', { cwd });
    const local = config.model_providers?.[provider];
    check(config.model_provider === provider && local?.base_url === url && local.wire_api === 'responses'
      && local.requires_openai_auth === false && local.supports_websockets === false
      && local.experimental_bearer_token === placeholder && Object.values(local.http_headers ?? {}).every(v => v === placeholder)
      && ['env_key', 'auth', 'gateway_oauth', 'aws', 'credential_file', 'model_catalog_url', 'usage_url',
        'query_params', 'env_http_headers', 'project_id', 'location'].every(key => local[key] == null)
      && Object.values(config.mcp_servers ?? {}).every(m => (m as Json).enabled === false)
      && config.features?.hooks === false && config.features?.plugins === false && config.features?.apps === false
      && !config.notify?.length);
    const common = { cwd, runtimeWorkspaceRoots: [], approvalPolicy: 'never', sandbox: 'read-only', modelProvider: provider };
    let resumed: Json | undefined;
    let priorTurn: string | undefined;
    if (existing) {
      priorTurn = await inspectInbox(rpc, existing, provider, cwd, view?.previousProof);
      const waits = view?.previousProof ? [500, 1500] : [500];
      for (let attempt = 0; attempt <= waits.length; attempt++) {
        check(stillAllowed());
        try {
          resumed = await rpc.call('thread/resume', { ...common, threadId: existing, excludeTurns: true });
          break;
        } catch (error) {
          if (!(error instanceof DesktopWriterBusy)) throw error;
          if (attempt < waits.length) await new Promise(resolve => setTimeout(resolve, waits[attempt]));
          check((await inspectInbox(rpc, existing, provider, cwd, view?.previousProof)) === priorTurn);
        }
      }
    }
    const rotate = !!existing && !resumed;
    if (!resumed) check(!(rotate && view?.previousProof) && stillAllowed(rotate));
    const started = resumed ?? await rpc.call('thread/start', { ...common, ephemeral: false, environments: [], historyMode: 'paginated' });
    const threadId = started.thread.id;
    check(typeof threadId === 'string' && threadId !== linkedId && (resumed ? threadId === existing : threadId !== existing)
      && started.modelProvider === provider && started.thread.originator === identity && !started.thread.ephemeral
      && started.thread.status.type === 'idle' && same(started.cwd, cwd) && started.sandbox.type === 'readOnly'
      && !started.sandbox.networkAccess && started.approvalPolicy === 'never');
    // Do not allow receipt creation to consume a user's queued work.
    if (existing) check((await inspectInbox(rpc, existing, provider, cwd, view?.previousProof)) === priorTurn);
    if (!resumed) await assertEmptyQueue(rpc, threadId);
    check(stillAllowed(rotate));
    const result = await rpc.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
    if (view) {
      // Name the new inbox as soon as the first turn exists, not after a long task.
      if (!resumed) await rpc.call('thread/name/set', { threadId, name: title });
      rpc.extend();
    }
    const event = await rpc.completed;
    check(accepted() && event.threadId === threadId && event.turn.id === result.turn.id && event.turn.status === 'completed');
    if (!resumed && !view) await rpc.call('thread/name/set', { threadId, name: title });
    const row = await listed(rpc, threadId);
    check(row.name === title && row.originator === identity && row.modelProvider === provider && same(row.cwd, cwd));
    const stored = await readTurn(rpc, threadId, event.turn.id);
    check(stored.text === text && (view ? JSON.stringify(stored.entries) === JSON.stringify(sent)
      : stored.entries.length === 1 && stored.entries[0].text === notice));
    check(stillAllowed());
    view?.recordProof(stored.proof);
    return threadId;
  }), view, stillAllowed);
}

// Only the local installation may select this binary; neither chat text nor a model can supply a path.
async function executable(home: string) {
  const config = readFeishuDesktopDispatchConfig(home);
  check(config?.codexPath && config.codexSha256);
  const exe = config.codexPath;
  const stat = lstatSync(exe);
  const trustedRoot = path.join(os.homedir(), 'AppData', 'Local', 'CodexImSuite', 'desktop-cli');
  check(/^\d+\.\d+\.\d+[\\/]node_modules[\\/]@openai[\\/]codex-win32-x64[\\/]vendor[\\/]x86_64-pc-windows-msvc[\\/]bin[\\/]codex\.exe$/iu.test(path.relative(trustedRoot, exe))
    && stat.isFile() && stat.nlink === 1
    && stat.size < 768 * 1024 * 1024 && same(realpathSync.native(exe), exe));
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(exe)) hash.update(bytes);
  check(hash.digest('hex') === config.codexSha256);
  return { exe, linkedId: config.threadId };
}

export function createFeishuDesktopDispatch(home: string) {
  const codexHome = path.join(os.homedir(), '.codex');
  const transport: FeishuDesktopTransport = {
    async createThread({ workingDirectory, text }, stillAllowed, view) {
      const { exe, linkedId } = await executable(home);
      return publish(exe, codexHome, linkedId, workingDirectory, text, undefined, stillAllowed, view);
    },
    async projectText({ threadId, workingDirectory, text }, stillAllowed, view) {
      const { exe, linkedId } = await executable(home);
      const target = await publish(exe, codexHome, linkedId, workingDirectory, text, threadId, stillAllowed, view);
      if (target !== threadId) return { kind: 'continued' as const, threadId: target };
    },
    async wakeLinkedThread({ threadId }) {
      const { exe, linkedId } = await executable(home);
      check(threadId === linkedId);
      await session(exe, codexHome, [], async rpc => { await listed(rpc, threadId); });
      // The fixed request can only ask for a receipt check. Never submit the Feishu task again.
      const result = await runRuntimeProcess({ executable: exe, args: ['queue', '--thread', threadId, '--message', wake, '--resume'],
        cwd: path.dirname(exe), env: { CODEX_HOME: codexHome }, timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
      check(result.exitCode === 0 && !/warn|fail|error/iu.test(result.stderr + result.stdout));
    },
  };
  return new FeishuDesktopDispatch({ home, transport });
}
