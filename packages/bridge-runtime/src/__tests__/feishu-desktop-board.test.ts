import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import type { FeishuDesktopProgress, FeishuDesktopSnapshot as Snapshot } from 'claude-to-im/host';
import { trackDesktopBoard } from '../feishu-desktop-board.js';

const scope = 'ab'.repeat(32);
const start = Date.now() - 90_000;
function source(startedAt = start, initial: Partial<Snapshot> = {}) {
  const listeners = new Set<(s: Snapshot) => void>();
  let snapshot: Snapshot = { stage: 'received', outcome: 'pending', delivery: 'pending', startedAt,
    updatedAt: startedAt, succeeded: 0, failed: 0, active: 0, ...initial };
  const progress: FeishuDesktopProgress = {
    current: () => snapshot,
    isCurrent: () => true,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  function emit(change: Partial<Snapshot>) {
    snapshot = { ...snapshot, updatedAt: snapshot.updatedAt + 1000, ...change };
    for (const listener of listeners) listener(snapshot);
  }
  return { progress, listeners, emit };
}
function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-board-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const root = path.join(home, 'feishu-desktop-dispatch');
  fs.mkdirSync(root);
  const track = (src: ReturnType<typeof source>, allowed = () => true) => trackDesktopBoard(root, scope, src.progress, allowed);
  return { home, root, track };
}
const read = (file: string) => fs.readFileSync(file, 'utf8');

test('coalesces bursts, publishes a bounded timeline, separates execution from delivery and releases immediately', async t => {
  const { track, root } = fixture(t);
  const src = source(start, { text: '<script>unsafe()</script>', chatId: 'oc_private', cwd: 'C:/private' } as Partial<Snapshot>);
  const file = track(src)!;
  assert.equal(path.dirname(file), root);
  const first = read(file);
  assert.match(first, /<title>飞书私聊 · 执行进度<\/title>/u);
  assert.doesNotMatch(first, /unsafe|oc_private|private|https?:|fetch\(|WebSocket|XMLHttpRequest/u);
  assert(!first.includes(scope) && !first.includes(root));
  src.emit({ stage: 'checking' });
  src.emit({ stage: 'thinking' });
  for (let i = 0; i < 10; i++) src.emit({ stage: 'tools', tool: 'search', succeeded: i, active: 1 });
  assert.equal(read(file), first);
  await delay(900);
  assert.match(read(file), /搜索[\s\S]*<small>成功<\/small><strong>9<\/strong>|<strong>9<\/strong>[\s\S]*搜索/u);
  src.emit({ stage: 'tools', tool: 'edit', active: 0, failed: 1 });
  src.emit({ stage: 'tools', tool: 'read', succeeded: 10 });
  src.emit({ stage: 'delivering', outcome: 'incomplete' });
  src.emit({ stage: 'ended', delivery: 'confirmed' });
  const page = read(file);
  assert.equal(src.listeners.size, 0);
  assert.equal((page.match(/<li>/gu) ?? []).length, 6);
  assert.match(page, /<h2>未全部完成<\/h2>/u);
  assert.match(page, /<small>失败<\/small><strong>1<\/strong>/u);
  assert.match(page, /编辑文件[\s\S]*读取文件[\s\S]*投递回复/u);
  assert.match(page, /已确认送达/u);
  assert.deepEqual(fs.readdirSync(root), [path.basename(file)]);
});

test('one page per scope: late callbacks and a delayed registration cannot overwrite the newer task, even after completion', t => {
  const { track } = fixture(t);
  const a = source(), b = source(start + 10_000);
  const file = track(a)!;
  const late = [...a.listeners][0];
  a.emit({ stage: 'thinking' });
  assert.equal(track(b), file);
  assert.equal(a.listeners.size, 0);
  b.emit({ stage: 'ended', outcome: 'executed', delivery: 'unconfirmed' });
  const saved = read(file);
  assert.match(saved, /<h2>已执行<\/h2>[\s\S]*未确认送达/u);
  late({ ...a.progress.current(), stage: 'ended', updatedAt: start + 60_000, outcome: 'failed' });
  assert.equal(track(source(start + 1_000)), undefined);
  assert.equal(read(file), saved);
  const c = source(start + 20_000, { stage: 'ended', outcome: 'unknown', delivery: 'confirmed' });
  assert.equal(track(c), file);
  assert.equal(c.listeners.size, 0);
  assert.match(read(file), /<h2>结果未知<\/h2>[\s\S]*已确认送达/u);
});

test('permissions, current binding, file integrity and invalid host events fail closed without affecting the turn', t => {
  for (const failure of ['revoked', 'stale', 'throw', 'tampered', 'invalid']) {
    const { track } = fixture(t);
    const src = source();
    let permitted = true;
    const file = track(src, () => permitted)!;
    if (failure === 'revoked') permitted = false;
    if (failure === 'stale') src.progress.isCurrent = () => false;
    if (failure === 'throw') src.progress.isCurrent = () => { throw new Error('unavailable'); };
    if (failure === 'tampered') fs.appendFileSync(file, '<script>foreign()</script>');
    const before = read(file);
    src.emit({ stage: 'ended', tool: (failure === 'invalid' ? 'constructor' : 'other') as Snapshot['tool'] });
    assert.equal(src.listeners.size, 0);
    assert.equal(read(file), before);
    if (failure === 'tampered') assert.equal(track(source(start + 50_000)), undefined);
    assert.equal(read(file), before);
  }
});

test('rejects redirected roots, foreign files, hard links, unexpected scopes, invalid metrics and missing permission', t => {
  const { track, root, home } = fixture(t);
  const src = source(start, { stage: 'ended' });
  for (const key of ['../escape', scope.toUpperCase(), scope.slice(1), scope + '\n']) {
    assert.equal(trackDesktopBoard(root, key, src.progress, () => true), undefined);
  }
  assert.equal(track(src, () => false), undefined);
  assert.equal(track(source(start, { active: NaN })), undefined);
  assert.equal(trackDesktopBoard(home, scope, src.progress, () => true), undefined);
  assert.deepEqual(fs.readdirSync(root), []);
  const file = track(src)!;
  const other = path.join(home, 'other');
  const saved = read(file);
  fs.linkSync(file, other);
  assert.equal(track(source(start + 50_000)), undefined);
  assert.equal(read(other), saved);
  fs.unlinkSync(file);
  fs.writeFileSync(file, 'unrelated file');
  assert.equal(track(source(start + 50_000)), undefined);
  assert.equal(read(file), 'unrelated file');
  const target = path.join(home, 'moved');
  fs.renameSync(root, target);
  fs.symlinkSync(target, root, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(trackDesktopBoard(root, 'e'.repeat(64), src.progress, () => true), undefined);
  assert.deepEqual(fs.readdirSync(target), [path.basename(file)]);
});

test('offline page treats stale activity as unknown and still reloads the same file after a terminal result', t => {
  const { track } = fixture(t);
  const src = source();
  const file = track(src)!;
  for (const ended of [false, true]) {
    if (ended) src.emit({ stage: 'ended', outcome: 'failed' });
    const page = read(file);
    const script = page.match(/<script>([\s\S]+?)<\/script>/u)![1];
    const style = page.match(/<style>([\s\S]+?)<\/style>/u)![1];
    for (const value of [style, script]) assert(page.includes("'sha256-" + createHash('sha256').update(value).digest('base64') + "'"));
    assert.match(page, /default-src 'none'/u);
    const age = { textContent: '', classList: { toggle() {} } };
    let reloads = 0;
    runInNewContext(script, {
      document: { querySelector: () => ({ dataset: { at: String(start), ended: String(Number(ended)) } }),
        querySelectorAll: () => [], getElementById: () => age },
      location: { reload() { reloads++; } },
      setInterval() {}, setTimeout(callback: () => void) { callback(); },
    }, { timeout: 1000 });
    assert.match(age.textContent, /未更新/u);
    assert.equal(age.textContent.includes('当前运行状态未知'), !ended);
    assert.equal(reloads, 1);
  }
});
