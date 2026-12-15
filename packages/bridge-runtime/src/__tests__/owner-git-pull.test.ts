import assert from 'node:assert/strict';
import child, { type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runOwnerGitPull } from '../projects/owner-git-pull.js';

const win = process.platform === 'win32';
const binary = win ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
const testEnv = {
  ...(win ? { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' } : {}),
  PATH: win ? 'C:\\Program Files\\Git\\cmd;C:\\Windows\\System32' : '/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: win ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', LC_ALL: 'C',
};
const git = (cwd: string, ...args: string[]) => child.execFileSync(binary, [
  '-c', 'user.name=Offline Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=' + binary,
  ...args,
], { cwd, windowsHide: true, encoding: 'utf8', env: testEnv, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const head = (repo: string) => git(repo, 'rev-parse', 'HEAD');
function commit(repo: string, file: string, text: string) {
  fs.writeFileSync(path.join(repo, file), text);
  git(repo, 'add', '--', file);
  git(repo, 'commit', '-qm', 'offline fixture');
  return head(repo);
}

function fixture(t: TestContext, withSubmodule = false) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cti-git-ff-')));
  const root = path.join(folder, 'working tree'), origin = path.join(folder, 'fake remote');
  t.after(() => {
    assert.equal(path.dirname(folder), fs.realpathSync.native(os.tmpdir()));
    assert.match(path.basename(folder), /^cti-git-ff-[a-zA-Z0-9]+$/u);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 2 });
  });
  fs.mkdirSync(origin);
  git(origin, 'init', '--template=', '-q', '-b', 'main');
  let before = commit(origin, 'sample.txt', 'first\n');
  if (withSubmodule) {
    git(origin, 'update-index', '--add', '--cacheinfo', '160000,' + before + ',vendor/lib');
    before = commit(origin, '.gitmodules', '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://fixture.invalid/sub.git\n');
  }
  git(folder, 'clone', '--template=', '--no-hardlinks', '-q', origin, root);
  git(root, 'remote', 'set-url', 'origin', 'https://fixture.invalid/team/example.git');
  const controller = new AbortController();
  const trace: { fetches: number; merges: number; onFetch?: () => void; simulateLostReceipt?: boolean; failFetch?: boolean } =
    { fetches: 0, merges: 0 };

  // Only the test process redirects fetch to its disposable origin. No testing switch or remote argument
  // is exposed by the production function. Every Git child, even on unexpected paths, is offline.
  const original = child.spawn;
  const mock = t.mock.method(child, 'spawn', (exe: string, args: string[], opts: SpawnOptions) => {
    assert.equal(exe, binary);
    assert.equal(opts.shell, false);
    assert.equal(opts.env?.GIT_ALLOW_PROTOCOL, 'https:ssh');
    assert.equal(opts.env?.GIT_TERMINAL_PROMPT, '0');
    assert.equal(opts.env?.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(opts.env?.GIT_CONFIG_GLOBAL, testEnv.GIT_CONFIG_GLOBAL);
    assert.equal(opts.env?.HOME, undefined);
    assert.equal(opts.env?.SSH_AUTH_SOCK, undefined);
    assert(opts.env?.GIT_SSH_COMMAND?.includes('BatchMode=yes'));
    assert(args.includes('core.sshCommand=' + opts.env?.GIT_SSH_COMMAND));
    assert(args.includes('fetch.recurseSubmodules=false'));
    assert(args.includes('submodule.recurse=false'));
    assert(args.some(x => x.startsWith('core.hooksPath=')));
    assert(args.includes('credential.helper='));
    const safe = { ...opts, env: { ...opts.env, GIT_ALLOW_PROTOCOL: 'file' } };
    if (args.includes('fetch')) {
      trace.fetches++;
      assert.equal(opts.cwd, root);
      assert(args.includes('--no-recurse-submodules'));
      assert(args.includes('--refmap='));
      assert.deepEqual(args.slice(args.indexOf('--')), ['--', 'origin', 'refs/heads/main:refs/remotes/origin/main']);
      const offline = args.slice();
      offline[offline.length - 2] = trace.failFetch ? path.join(folder, 'missing') : origin;
      const proc = original(exe, offline, safe);
      proc.once('close', () => trace.onFetch?.());
      return proc;
    }
    if (args.includes('merge')) {
      trace.merges++;
      assert(args.includes('--ff-only'));
      assert(args.includes('--no-overwrite-ignore'));
      assert.equal(opts.cwd, root);
      if (trace.simulateLostReceipt) {
        // Simulate a write reaching disk followed by the loss of the host receipt.
        git(root, 'merge', '--ff-only', args.at(-1)!);
        return original(exe, ['rev-parse', '--verify', 'no-such-ref'], safe);
      }
    }
    return original(exe, args, safe);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const run = (revalidate = () => true) => runOwnerGitPull({ root, signal: controller.signal, revalidate });
  const preserve = () => runOwnerGitPull({ root, signal: controller.signal, revalidate: () => true, preserveUntracked: true });
  return { root, origin, before, run, preserve, controller, trace, folder };
}

const exactMapping = (branch: string) => 'refs/heads/' + branch + ':refs/remotes/origin/' + branch;
function replaceFetchMappings(root: string) {
  git(root, 'config', '--local', '--unset-all', 'remote.origin.fetch');
  const file = path.join(root, '.git', 'config');
  const base = fs.readFileSync(file, 'utf8');
  return (mappings: string[], extra = '') => {
    const config = base + '\n[remote "origin"]\n' + mappings.map(value => '\tfetch = ' + value + '\n').join('') + extra;
    fs.writeFileSync(file, config);
    return config;
  };
}

test('fifteen individual fetch mappings admit only the current branch, regardless of order and optional force prefixes', async t => {
  const { root, origin, before, run, trace } = fixture(t);
  const after = commit(origin, 'sample.txt', 'upstream\n');
  git(origin, 'branch', 'release/0', after);
  git(root, 'update-ref', 'refs/remotes/origin/release/0', before);
  const mappings = Array.from({ length: 15 }, (_, i) => (i % 2 === 0 ? '+' : '') + exactMapping(i === 7 ? 'main' : 'release/' + i));
  const config = replaceFetchMappings(root)(mappings);
  assert.deepEqual(await run(), { status: 'updated', before, after });
  assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/release/0'), before);
  assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/main'), after);
  assert.equal(head(root), after);
  assert.equal(fs.readFileSync(path.join(root, '.git', 'config'), 'utf8'), config);
  assert.equal(trace.fetches, 1);
  assert.equal(trace.merges, 1);
});

test('ambiguous, mixed or redirected fetch mappings and duplicate identity keys fail before any fetch', async t => {
  const { root, before, run, trace } = fixture(t);
  const set = replaceFetchMappings(root);
  const main = '+' + exactMapping('main'), other = exactMapping('release');
  const cases: [string, string[]][] = [
    ['missing current branch', [other, exactMapping('future')]],
    ['identical current branch', [main, main]],
    ['duplicate other branch with and without force', [main, other, '+' + other]],
    ['case collision', [main, other, exactMapping('Release')]],
    ['mixed wildcard', ['+refs/heads/*:refs/remotes/origin/*', main]],
    ['different remote', [main, 'refs/heads/release:refs/remotes/other/release']],
    ['local branch destination', [main, '+refs/heads/release:refs/heads/release']],
    ['different name', [main, 'refs/heads/release:refs/remotes/origin/elsewhere']],
    ['tag destination', [main, 'refs/heads/release:refs/tags/release']],
    ['negative mapping', [main, '^refs/heads/release']],
  ];
  for (const [name, mappings] of cases) {
    set(mappings);
    const result = await run();
    assert.equal(result.status, 'unsafe_repository', name);
    assert.equal(result.reason, 'tracking', name);
    assert.equal(trace.fetches, 0, name);
  }
  for (const extra of ['[remote "origin"]\n\turl = https://fixture.invalid/team/example.git\n',
    '[branch "main"]\n\tremote = origin\n', '[branch "main"]\n\tmerge = refs/heads/main\n',
    '[core]\n\tbare = false\n']) {
    set([main, other], extra);
    const result = await run();
    assert.equal(result.status, 'unsafe_repository', extra);
    assert.equal(result.reason, 'configuration', extra);
    assert.equal(trace.fetches, 0);
  }
  set([main, other]);
  assert.equal(head(root), before);
  assert.equal(trace.merges, 0);
});

test('only explicit preserve mode can fast-forward beside unrelated untracked files, preserving their bytes', async t => {
  const { root, origin, before, run, preserve, trace } = fixture(t);
  const local = path.join(root, 'assets', 'personal file.bin');
  const bytes = Buffer.from([0, 0xff, 0x81, 10, 13, 0, 42]);
  fs.mkdirSync(path.dirname(local));
  fs.writeFileSync(local, bytes);
  fs.mkdirSync(path.join(origin, 'assets'));
  const after = commit(origin, 'assets/incoming.txt', 'remote\n');
  const strict = await run();
  assert.equal(strict.status, 'dirty');
  assert.equal(strict.reason, 'untracked');
  assert.equal(head(root), before);
  assert.equal(trace.fetches, 0);
  assert.deepEqual(await preserve(), { status: 'updated', before, after });
  assert.equal(head(root), after);
  assert.deepEqual(fs.readFileSync(local), bytes);
  assert.equal(git(root, 'ls-files', '--others', '--exclude-standard', '-z'), 'assets/personal file.bin\0');
  assert.equal(trace.fetches, 1);
  assert.equal(trace.merges, 1);
  assert.equal((await run()).reason, 'untracked', 'one approval cannot change later defaults');
  assert.equal(trace.fetches, 1);
});

for (const [kind, local, incoming] of [
  ['same file', 'local', 'local'],
  ['local directory at incoming file', 'local/keep.txt', 'local'],
  ['local file at incoming parent', 'local', 'local/incoming.txt'],
]) {
  test('preserve mode blocks a collision before merge: ' + kind, async t => {
    const { root, origin, before, preserve, trace } = fixture(t);
    const file = path.join(root, local);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'preserve my work');
    fs.mkdirSync(path.dirname(path.join(origin, incoming)), { recursive: true });
    const target = commit(origin, incoming, 'different bytes');
    const result = await preserve();
    assert.equal(result.status, 'unsafe_repository');
    assert.equal(result.reason, 'local_collision');
    assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/main'), target);
    assert.equal(head(root), before);
    assert.equal(fs.readFileSync(file, 'utf8'), 'preserve my work');
    assert.equal(trace.fetches, 1);
    assert.equal(trace.merges, 0);
  });
}

test('confirmed Owner fast-forward: one tracking branch, no hooks or config edits, exact before/after', async t => {
  const { root, origin, before, run, trace } = fixture(t);
  const after = commit(origin, 'sample.txt', 'second\n');
  const hooks = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'post-merge'), '#!/bin/sh\necho bad > hook-ran\n', { mode: 0o755 });
  git(root, 'config', 'core.hooksPath', '.git/hooks');
  const config = fs.readFileSync(path.join(root, '.git', 'config'));
  const result = await run();
  assert.deepEqual(result, { status: 'updated', before, after });
  assert.equal(head(root), after);
  assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8').trim(), 'second');
  assert.equal(fs.existsSync(path.join(root, 'hook-ran')), false);
  assert.deepEqual(fs.readFileSync(path.join(root, '.git', 'config')), config);
  assert.equal(trace.fetches, 1);
  assert.equal(trace.merges, 1);
  assert.deepEqual(await run(), { status: 'unchanged', before: after, after });
  assert.equal(trace.merges, 1);
});

test('manual staging, local edits, untracked files, and unfinished operations are preserved before network', async t => {
  const { root, before, run, preserve, trace } = fixture(t);
  const file = path.join(root, 'sample.txt');
  const extra = path.join(root, 'local.txt');
  fs.writeFileSync(extra, 'mine');
  assert.equal((await run()).status, 'dirty');
  fs.unlinkSync(extra);
  const marker = path.join(root, '.git', 'MERGE_HEAD');
  fs.writeFileSync(marker, before + '\n');
  assert.equal((await run()).status, 'dirty');
  assert.equal((await preserve()).status, 'dirty');
  fs.unlinkSync(marker);
  fs.writeFileSync(file, 'edited');
  fs.writeFileSync(extra, 'untracked alongside tracked edits');
  for (const attempt of [run, preserve]) {
    const result = await attempt();
    assert.equal(result.status, 'dirty');
    assert.equal(result.reason, 'tracked');
  }
  git(root, 'add', '--', 'sample.txt');
  const index = fs.readFileSync(path.join(root, '.git', 'index'));
  for (const attempt of [run, preserve]) {
    const result = await attempt();
    assert.equal(result.status, 'dirty');
    assert.equal(result.reason, 'tracked');
  }
  assert.deepEqual(fs.readFileSync(path.join(root, '.git', 'index')), index);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited');
  assert.equal(fs.readFileSync(extra, 'utf8'), 'untracked alongside tracked edits');
  assert.equal(head(root), before);
  assert.equal(trace.fetches, 0);
});

test('untracked default, helper transports, rewrites, filters and credential URLs are never dispatched', async t => {
  const { root, origin, before, run, trace } = fixture(t);
  git(root, 'branch', '--unset-upstream');
  assert.equal((await run()).status, 'no_upstream');
  git(root, 'branch', '--set-upstream-to=origin/main');
  for (const value of [origin, 'file:///tmp/invalid', 'ext::invalid', 'http://fixture.invalid/a', 'https://user:dummy@fixture.invalid/repo',
    'https://localhost/fixture', 'ssh://git@127.0.0.1/fixture']) {
    git(root, 'remote', 'set-url', 'origin', value);
    assert.equal((await run()).status, 'unsafe_repository');
  }
  git(root, 'remote', 'set-url', 'origin', 'https://fixture.invalid/a.git');
  for (const [key, value] of [['url.file:///fixture.insteadOf', 'https://'], ['remote.origin.uploadpack', 'arbitrary'],
    ['filter.fixture.process', 'arbitrary'], ['credential.helper', 'arbitrary'],
    ['include.path', 'other.config'], ['core.worktree', '..']]) {
    git(root, 'config', '--local', key, value);
    assert.equal((await run()).status, 'unsafe_repository', key);
    git(root, 'config', '--local', '--unset', key);
  }
  assert.equal(head(root), before);
  assert.equal(trace.fetches, 0);
});

test('SSH tracking with a local-only commit stays unchanged; divergent histories do not merge', async t => {
  const { root, origin, run, trace } = fixture(t);
  git(root, 'remote', 'set-url', 'origin', 'git@fixture.invalid:team/example.git');
  const local = commit(root, 'mine.txt', 'mine');
  assert.deepEqual(await run(), { status: 'unchanged', before: local, after: local });
  commit(origin, 'theirs.txt', 'theirs');
  assert.equal((await run()).status, 'diverged');
  assert.equal(head(root), local);
  assert.equal(trace.merges, 0);
});

test('passive settings and existing submodules are safe, but gitlinks and .gitmodules cannot be updated', async t => {
  const { root, origin, before, run, trace } = fixture(t, true);
  git(root, 'remote', 'set-url', 'origin', 'ssh://git@fixture.invalid:2222/team/example.git');
  for (const [key, value] of [
    ['core.sshCommand', 'invalid-command'], ['core.preloadIndex', 'true'], ['core.untrackedCache', 'true'],
    ['feature.manyFiles', 'true'], ['fetch.showForcedUpdates', 'false'], ['gc.auto', '0'], ['index.version', '4'],
    ['lfs.repositoryformatversion', '0'], ['maintenance.auto', 'false'], ['pull.ff', 'only'],
    ['remote.origin.tagOpt', '--no-tags'], ['submodule.active', '.'], ['submodule.lib.url', 'https://fixture.invalid/sub.git'],
  ]) git(root, 'config', '--local', key, value);
  fs.mkdirSync(path.join(root, '.git', 'modules'), { recursive: true });
  const pointer = git(root, 'ls-files', '--stage', 'vendor/lib');
  const after = commit(origin, 'sample.txt', 'plain update\n');
  assert.deepEqual(await run(), { status: 'updated', before, after });
  git(origin, 'update-index', '--cacheinfo', '160000,' + after + ',vendor/lib');
  git(origin, 'commit', '-qm', 'gitlink update');
  assert.equal((await run()).status, 'unsafe_repository');
  assert.equal(head(root), after);
  assert.equal(git(root, 'ls-files', '--stage', 'vendor/lib'), pointer);
  assert.equal(trace.merges, 1);
  git(root, 'update-index', '--cacheinfo', '160000,' + after + ',vendor/lib');
  assert.equal((await run()).status, 'dirty');
  assert.equal(trace.fetches, 2);
});

test('a .gitmodules-only update is blocked even without gitlink changes', async t => {
  const { root, origin, before, run, trace } = fixture(t, true);
  commit(origin, '.gitmodules', '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://fixture.invalid/other.git\n');
  assert.equal((await run()).status, 'unsafe_repository');
  assert.equal(head(root), before);
  assert.equal(trace.merges, 0);
});

test('identity/approval changes and local edits during fetch block the fast-forward', async t => {
  const { root, origin, run, trace, before } = fixture(t);
  commit(origin, 'sample.txt', 'new');
  assert.equal((await run(() => false)).status, 'denied');
  assert.equal(trace.fetches, 0);
  let valid = true;
  trace.onFetch = () => { valid = false; };
  assert.equal((await run(() => valid)).status, 'denied');
  trace.onFetch = () => fs.writeFileSync(path.join(root, 'sample.txt'), 'edited while fetching');
  assert.equal((await run()).status, 'dirty');
  assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'edited while fetching');
  assert.equal(head(root), before);
  assert.equal(trace.merges, 0);
});

test('physical project root and metadata must not be redirected or borrowed from parent', async t => {
  const { root, folder, origin, run, controller, trace } = fixture(t);
  const alias = path.join(folder, 'alias');
  fs.symlinkSync(root, alias, win ? 'junction' : 'dir');
  const input = { signal: controller.signal, revalidate: () => true };
  assert.equal((await runOwnerGitPull({ root: alias, ...input })).status, 'unsafe_repository');
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  assert.equal((await runOwnerGitPull({ root: nested, ...input })).status, 'unavailable');
  const redirected = path.join(nested, '.git');
  fs.symlinkSync(path.join(origin, '.git'), redirected, win ? 'junction' : 'dir');
  assert.equal((await runOwnerGitPull({ root: nested, ...input })).status, 'unsafe_repository');
  fs.unlinkSync(redirected);
  fs.writeFileSync(redirected, 'gitdir: ' + path.join(origin, '.git'));
  assert.equal((await runOwnerGitPull({ root: nested, ...input })).status, 'unsafe_repository');
  const logLink = path.join(folder, 'outside-log');
  fs.linkSync(path.join(root, '.git', 'logs', 'HEAD'), logLink);
  assert.equal((await run()).status, 'unsafe_repository');
  fs.unlinkSync(logLink);
  fs.symlinkSync(origin, path.join(root, '.git', 'objects', 'redirected'), win ? 'junction' : 'dir');
  assert.equal((await run()).status, 'unsafe_repository');
  assert.equal(trace.fetches, 0);
});

test('upstream would overwrite an ignored local file: keep the local bytes', async t => {
  const { root, origin, before, run, trace } = fixture(t);
  fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'ignored.txt\n');
  fs.writeFileSync(path.join(root, 'ignored.txt'), 'local');
  commit(origin, 'ignored.txt', 'not local');
  assert.equal((await run()).status, 'unsafe_repository');
  assert.equal(head(root), before);
  assert.equal(fs.readFileSync(path.join(root, 'ignored.txt'), 'utf8'), 'local');
  assert.equal(trace.merges, 0);
});

test('failed fetch does not merge; a lost write receipt is unknown and never replayed', async t => {
  const { root, origin, before, run, trace } = fixture(t);
  const after = commit(origin, 'sample.txt', 'new');
  trace.failFetch = true;
  assert.equal((await run()).status, 'failed');
  assert.equal(head(root), before);
  trace.failFetch = false;
  trace.simulateLostReceipt = true;
  assert.deepEqual(await run(), { status: 'unknown', before });
  assert.equal(head(root), after);
  assert.equal(trace.merges, 1);
  assert.equal(trace.fetches, 2);
});

test('cancelled or unverified authorization never starts Git', async () => {
  let called = false;
  const controller = new AbortController();
  controller.abort();
  const result = await runOwnerGitPull({ root: os.tmpdir(), signal: controller.signal, revalidate: () => { called = true; return true; } });
  assert.equal(result.status, 'denied');
  assert.equal(called, false);
});
