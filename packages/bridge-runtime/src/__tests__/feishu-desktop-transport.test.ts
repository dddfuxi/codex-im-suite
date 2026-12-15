import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Opt in with the reviewed CLI. Keep private RPC helpers out of the runtime API.
const executable = process.env.CTI_TEST_DESKTOP_CODEX_EXE;
test('native desktop: an opened, idle inbox can continue safely; takeover and pending work forbid redirection', {
  skip: process.platform !== 'win32' || !executable, timeout: 55_000,
}, async t => {
  assert.ok(executable && path.isAbsolute(executable) && path.basename(executable) === 'codex.exe');
  const digest = createHash('sha256');
  for await (const data of fs.createReadStream(executable)) digest.update(data);
  assert.equal(digest.digest('hex'), 'a7e945068d6eee4c2f6ffbaf0e7532fb1f2fbee787f87c967c0303d81a19b03b');
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'cti-inbox-cli-'));
  assert.equal(fs.realpathSync.native(root), root);
  t.after(() => {
    assert.equal(fs.realpathSync.native(root), root);
    assert.equal(path.dirname(root), base);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const home = path.join(root, '.codex');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  const config = path.join(home, 'config.toml');
  const initial = [
    'model_provider="fixture"', '[model_providers.fixture]', 'name="Fixture only"',
    'base_url="http://127.0.0.1:1/v1"', 'wire_api="responses"', 'experimental_bearer_token="fixture-unused"',
  ].join('\n');
  fs.writeFileSync(config, initial);
  const entry = fileURLToPath(new URL('../feishu-desktop-transport.ts', import.meta.url));
  const bundle = await build({ bundle: true, write: false, platform: 'node', format: 'esm', target: 'node20',
    stdin: { resolveDir: path.dirname(entry), loader: 'ts',
      contents: fs.readFileSync(entry, 'utf8') + '\nexport { session, publish, withInbox };' } });
  const { session, publish, withInbox } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
  type Rpc = { call(method: string, params: object): Promise<Record<string, any>>; completed: Promise<Record<string, any>> };
  const common = { cwd, runtimeWorkspaceRoots: [], approvalPolicy: 'never', sandbox: 'read-only', modelProvider: 'fixture' };
  const interact = (work: (rpc: Rpc) => Promise<void>) => session(executable, home, [], work);
  const linked = await withInbox((url: string, accepted: () => boolean) => session(executable, home, [
    'model_providers.fixture.base_url="' + url + '"',
    'model_providers.fixture.experimental_bearer_token="cti-local-inbox-no-auth"',
  ], async (rpc: Rpc) => {
    const { thread } = await rpc.call('thread/start', { ...common, ephemeral: false, environments: [], historyMode: 'paginated' });
    await rpc.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'fixture', text_elements: [] }] });
    assert.equal((await rpc.completed).turn.status, 'completed');
    assert.ok(accepted());
    await rpc.call('thread/name/set', { threadId: thread.id, name: 'Fixture only' });
    return thread.id;
  }));
  const append = (previous?: string, allow = true): Promise<string> =>
    publish(executable, home, linked, cwd, '仅供临时收件测试', previous, (rotate: boolean) => !rotate || allow);
  const first = await append();
  assert.notEqual(first, linked);
  await interact(async rpc => { await rpc.call('thread/read', { threadId: first, includeTurns: false }); });
  assert.equal(await append(first), first);
  // Migrate an existing receipt in place, then verify the entire turn before reuse.
  let proof: string | undefined;
  let listener: (() => void) | undefined;
  let stage = 'checking';
  const start = Date.now();
  const project = (previousProof?: string) => publish(executable, home, linked, cwd, '临时进度', first, () => true, {
    previousProof, recordProof: (value: string) => { proof = value; },
    progress: {
      current: () => ({ stage, startedAt: start, updatedAt: Date.now(), tool: 'read', succeeded: 1, failed: 0, active: 0,
        outcome: stage === 'ended' ? 'executed' : 'pending', delivery: stage === 'ended' ? 'unconfirmed' : 'pending' }),
      subscribe(callback: () => void) {
        listener = callback;
        if (stage !== 'ended') setImmediate(() => {
          stage = 'tools'; callback(); callback();
          stage = 'ended'; callback();
        });
        return () => { listener = undefined; };
      },
    },
  });
  assert.equal(await project(), first);
  assert.match(proof!, /^[a-f0-9]{64}$/u);
  assert.equal(listener, undefined);
  const previous = proof;
  await assert.rejects(project('f'.repeat(64)), /desktop_receipt_unverified/u);
  await assert.rejects(append(first), /desktop_receipt_unverified/u);
  assert.equal(await project(proof), first);
  assert.notEqual(previous, proof);
  const legacy = await append();
  const turns = async (rpc: Rpc, threadId: string) =>
    (await rpc.call('thread/turns/list', { threadId, limit: 8, itemsView: 'summary' })).data.length;
  await interact(async rpc => {
    await rpc.call('thread/resume', { ...common, threadId: first, excludeTurns: true });
    await assert.rejects(project(proof), /desktop_receipt_unverified/u);
    await rpc.call('thread/resume', { ...common, threadId: legacy, excludeTurns: true });
    await assert.rejects(append(legacy, false), /desktop_receipt_unverified/u);
    const next = await append(legacy);
    assert.notEqual(next, legacy);
    assert.notEqual(next, linked);
    assert.equal(await append(next), next);
    await rpc.call('thread/name/set', { threadId: first, name: '已由用户接手' });
    await assert.rejects(project(proof), /desktop_receipt_unverified/u);
    await rpc.call('thread/name/set', { threadId: first, name: '飞书私聊 · 自动派送' });
    assert.equal(await turns(rpc, first), 4);
    assert.equal(await turns(rpc, legacy), 1);
    assert.equal(await turns(rpc, next), 2);
    assert.equal(await turns(rpc, linked), 1);
  });
  fs.writeFileSync(config, initial.replaceAll('fixture', 'alternate'));
  await assert.rejects(project(proof), /desktop_receipt_unverified/u);
  fs.writeFileSync(config, initial);
  // Queue on an unloaded thread: the CLI may start queued work as soon as a writer resumes it.
  await interact(async rpc => {
    await rpc.call('thread/queue/add', { threadId: first, clientUserMessageId: 'fixture-queue',
      input: [{ type: 'text', text: '只留在队列里', text_elements: [] }] });
    await assert.rejects(project(proof), /desktop_receipt_unverified/u);
    assert.equal((await rpc.call('thread/queue/list', { threadId: first, limit: 2 })).data.length, 1);
    assert.equal(await turns(rpc, first), 4);
  });
  assert.equal(fs.readFileSync(config, 'utf8'), initial);
});
