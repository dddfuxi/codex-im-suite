import fs from 'node:fs';
import path from 'node:path';
import type { OwnerDevelopmentHost } from 'claude-to-im/host';
import { assertUnredirectedPath, readBoundedIsolationFile } from '../artifacts/isolation-lease.js';
import { getWorkspacePathPolicyError } from '../workspace-path-access.js';
import { runRuntimeProcess, RuntimeProcessError } from '../runtime-process.js';

type Input = { root: string; signal: AbortSignal; revalidate: () => boolean; preserveUntracked?: boolean };
type Result = Awaited<ReturnType<OwnerDevelopmentHost['pull']>>;
type Tracking = { remote: string; source: string; destination: string; ssh: boolean };
const windows = process.platform === 'win32';
const git = windows ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
const ssh = windows ? 'C:/Program Files/Git/usr/bin/ssh.exe' : '/usr/bin/ssh';
const sshCommand = '"' + ssh + '" -F none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ForwardAgent=no';
const nullFile = windows ? 'NUL' : '/dev/null';
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const branchName = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/u;
const inProgress = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'MERGE_AUTOSTASH',
  'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock', 'HEAD.lock', 'config.lock', 'packed-refs.lock'];
const unsupported = ['commondir', 'config.worktree', 'objects/info/alternates', 'objects/info/http-alternates',
  'info/grafts', 'info/sparse-checkout', 'shallow', 'refs/replace', 'remotes'];

function present(file: string): boolean {
  return !!fs.lstatSync(file, { throwIfNoEntry: false });
}
function identity(file: string): string {
  assertUnredirectedPath(file);
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isDirectory()) throw new Error('invalid_directory');
  return String(st.dev) + ':' + st.ino;
}
function regular(file: string): boolean {
  assertUnredirectedPath(file);
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile()) return false;
  if (st.nlink === 1n) return true;
  // Git for Windows ships two names for its launcher. Neither name comes from the repository.
  if (!windows || file !== git || st.nlink !== 2n) return false;
  const other = path.join(path.dirname(git), 'git-lfs.exe');
  assertUnredirectedPath(other);
  const linked = fs.lstatSync(other, { bigint: true });
  return linked.isFile() && linked.dev === st.dev && linked.ino === st.ino;
}

// No user PATH, global/system Git config, helpers, credential prompts, SSH configuration or implicit fetch.
function environment(): Record<string, string> {
  return {
    ...(windows ? { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' } : {}),
    PATH: windows ? 'C:\\Program Files\\Git\\cmd;C:\\Windows\\System32' : '/usr/bin:/bin',
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile, GIT_CONFIG_SYSTEM: nullFile, GIT_ATTR_NOSYSTEM: '1',
    GIT_PROTOCOL_FROM_USER: '0', GIT_ALLOW_PROTOCOL: 'https:ssh', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_SSH_VARIANT: 'ssh',
    GIT_SSH_COMMAND: sshCommand,
  };
}

const fixedOptions = [
  '--no-pager', '-c', 'core.hooksPath=' + git.replaceAll('\\', '/'), // An executable is never a hooks directory.
  '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'credential.interactive=false',
  '-c', 'core.sshCommand=' + sshCommand, '-c', 'core.untrackedCache=false', '-c', 'fetch.recurseSubmodules=false',
  '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'submodule.recurse=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.protectNTFS=true', '-c', 'fetch.fsckObjects=true',
];

// Use Git's own parser but never follow includes. Admit only passive local settings, not executable
// filters, URL rewrites, transport helpers, overrides of file locations, or alternate ref backends.
const localSettings = [
  /^core\.(?:bare|repositoryformatversion|filemode|logallrefupdates|ignorecase|symlinks|autocrlf|eol|longpaths|precomposeunicode|hidedotfiles|protectntfs|hookspath|fsmonitor|sshcommand|preloadindex|untrackedcache)$/u,
  /^(?:user\.(?:name|email)|feature\.manyfiles|fetch\.showforcedupdates|gc\.auto|index\.version|lfs\.repositoryformatversion|maintenance\.auto|pull\.ff|extensions\.objectformat)$/u,
  /^branch\..+\.(?:remote|merge|rebase|vscode-merge-base)$/u,
  /^remote\.[A-Za-z0-9_.-]+\.(?:url|fetch|pushurl|tagopt)$/u,
  /^submodule\.(?:active|.+\.(?:url|active))$/u,
];

function validBranch(name: string): boolean {
  return branchName.test(name) && !/(?:\.\.|\/\/|\/\.|\.lock(?:\/|$)|[/.]$)/iu.test(name);
}

// A narrow clone may have a separate fetch setting per branch. Validate all
// mappings, but never pass this list to fetch: only the current pair is used.
function trackingBranches(remote: string, specs: string[]): Set<string> | undefined {
  const seen = new Set<string>();
  const branches = new Set<string>();
  for (const value of specs) {
    const spec = value.replace(/^\+/u, '');
    if (specs.length === 1 && spec === 'refs/heads/*:refs/remotes/' + remote + '/*') return new Set(['*']);
    const name = spec.slice('refs/heads/'.length, spec.indexOf(':'));
    if (!validBranch(name) || spec !== 'refs/heads/' + name + ':refs/remotes/' + remote + '/' + name
        || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    branches.add(name);
  }
  return branches;
}

function upstream(list: string, branch: string): Tracking | 'unsafe_repository' | 'no_upstream' | 'tracking' {
  const entries = new Map<string, string>();
  const mappings = new Map<string, string[]>();
  for (const item of list.split('\0')) {
    if (!item) continue;
    const split = item.indexOf('\n');
    if (split < 1) return 'unsafe_repository';
    const key = item.slice(0, split), value = item.slice(split + 1);
    if (!localSettings.some(allowed => allowed.test(key)) || (entries.has(key) && key !== 'submodule.active')
        || /[\0\r\n]/u.test(value)) return 'unsafe_repository';
    const fetchKey = /^remote\.([A-Za-z0-9_.-]+)\.fetch$/u.exec(key);
    if (fetchKey) {
      const names = mappings.get(fetchKey[1]) ?? [];
      names.push(value);
      mappings.set(fetchKey[1], names);
    } else entries.set(key, value);
  }
  if (entries.get('core.bare') !== 'false') return 'unsafe_repository';
  const remote = entries.get('branch.' + branch + '.remote');
  const source = entries.get('branch.' + branch + '.merge');
  if (!remote || !source) return 'no_upstream';
  const name = source.slice('refs/heads/'.length);
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/u.test(remote) || !source.startsWith('refs/heads/')
    || !validBranch(name)) return 'unsafe_repository';
  const url = entries.get('remote.' + remote + '.url');
  if (!url || !mappings.has(remote)) return 'no_upstream';
  for (const [id, specs] of mappings) {
    const valid = trackingBranches(id, specs);
    if (!valid || (id === remote && !valid.has('*') && !valid.has(name))) return 'tracking';
  }
  const destination = 'refs/remotes/' + remote + '/' + name;
  const isHttps = /^https:\/\/[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]{1,5})?\/[a-zA-Z0-9_~][a-zA-Z0-9_/~.-]*$/u.test(url);
  const isSsh = /^(?:ssh:\/\/(?:[a-zA-Z0-9_][a-zA-Z0-9_-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]{1,5})?\/|[a-zA-Z0-9_][a-zA-Z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*:)[a-zA-Z0-9_~][a-zA-Z0-9_/~.-]*$/u.test(url);
  if ((!isHttps && !isSsh) || url.length > 2048 || url.includes('..') ||
    /(?:\/\/|@)(?:localhost[.]?|127(?:\.[0-9]+){3}|0\.0\.0\.0)[:/]/iu.test(url)) return 'unsafe_repository';
  return { remote, source, destination, ssh: isSsh };
}

function metadata(root: string, reference?: string): void {
  const gitDir = path.join(root, '.git');
  for (const name of ['objects', 'objects/pack', 'objects/info', 'refs', 'logs', 'info', 'packed-refs', 'index',
    'ORIG_HEAD', 'FETCH_HEAD', 'logs/HEAD', 'objects/info/commit-graphs', 'info/attributes', 'info/exclude',
    'branches', 'worktrees', 'modules', ...(reference ? [reference, 'logs/' + reference] : [])]) {
    const target = path.join(gitDir, name);
    assertUnredirectedPath(target, true);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw new Error('invalid_metadata');
  }
  if (reference) {
    const ref = path.join(gitDir, reference);
    if (present(ref) && !oid.test(readBoundedIsolationFile(ref, 128).toString('utf8').trim())) throw new Error('invalid_ref');
  }
  if (unsupported.some(name => present(path.join(gitDir, name)))) throw new Error('unsupported_layout');
  const submodules = path.join(root, '.gitmodules');
  if (present(submodules) && !regular(submodules)) throw new Error('invalid_submodules');
  // Git writes loose objects beneath the two-character fan-out. A junction here must not redirect a fetch.
  for (const entry of fs.readdirSync(path.join(gitDir, 'objects'), { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('redirected_metadata');
  }
}

function checkChanges(root: string, raw: string): Result['reason'] {
  const parts = raw.split('\0');
  if (parts.pop() !== '' || parts.length % 2) return 'change_scope';
  if (parts.length > 16_384) return 'limit';
  const paths = new Set<string>();
  for (let i = 0; i < parts.length; i += 2) {
    const header = parts[i], file = parts[i + 1];
    if (!/^:(?:000000|100644|100755) (?:000000|100644|100755) [0-9a-f]+ [0-9a-f]+ [AMD]$/u.test(header)
        || !file || /[\\:\0-\x1f]/u.test(file)
        || file.split('/').some(part => !part || /^(?:\.{1,2}|\.git|\.gitmodules)$/iu.test(part) || /[ .]$/u.test(part))) return 'change_scope';
    const absolute = path.join(root, file);
    const key = windows ? absolute.toLowerCase() : absolute;
    if (paths.has(key) || getWorkspacePathPolicyError(absolute, { allowedRoots: [root] })) return 'change_scope';
    paths.add(key);
    if (header.endsWith(' A')) {
      // Do not follow a local link or treat a parent file as a missing child.
      let parent = root;
      for (const component of file.split('/').slice(0, -1)) {
        parent = path.join(parent, component);
        const item = fs.lstatSync(parent, { throwIfNoEntry: false });
        if (!item) break;
        if (!item.isDirectory() || item.isSymbolicLink()) return 'local_collision';
        assertUnredirectedPath(parent);
      }
      if (present(absolute)) return 'local_collision';
    }
    assertUnredirectedPath(absolute, true);
    // In particular, do not overwrite an ignored local file merely because status omitted it.
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (header.endsWith(' A') ? !!stat : !stat?.isFile() || stat.nlink !== 1) return 'change_scope';
  }
}

/**
 * Private Runtime Host operation. The caller claims one live Owner approval and
 * supplies only the admitted project root. No command, URL, credential or ref is accepted from chat.
 */
export async function runOwnerGitPull({ root, signal, revalidate, preserveUntracked = false }: Input): Promise<Result> {
  const limit = Date.now() + 90_000;
  const gitDir = path.join(root, '.git');
  const configFile = path.join(gitDir, 'config'), headFile = path.join(gitDir, 'HEAD');
  let before: string | undefined;
  let writing = false;
  let phase: 'unavailable' | 'unsafe_repository' | 'failed' = 'unavailable';
  const valid = () => {
    try { return !signal.aborted && revalidate() === true && !signal.aborted; }
    catch { return false; }
  };
  if (!valid()) return { status: 'denied' };
  try {
    if (!regular(git)) return { status: 'unavailable' };
    phase = 'unsafe_repository';
    if (!path.isAbsolute(root) || path.resolve(root) !== root || root === path.parse(root).root ||
        root.split(path.sep).some(part => part.toLowerCase() === '.git') ||
        getWorkspacePathPolicyError(root, { allowedRoots: [root] })) return { status: 'unsafe_repository' };
    const rootId = identity(root);
    if (!present(gitDir)) return { status: 'unavailable' };
    const gitId = identity(gitDir);
    const head = readBoundedIsolationFile(headFile, 512);
    const branch = /^ref: refs\/heads\/([^\r\n]+)\r?\n?$/u.exec(head.toString('utf8'))?.[1];
    if (!branch || !validBranch(branch)) return { status: 'no_upstream' };
    const config = readBoundedIsolationFile(configFile, 256 * 1024);
    const activeRef = 'refs/heads/' + branch;
    metadata(root, activeRef);
    const busy = () => inProgress.some(name => present(path.join(gitDir, name)));
    if (busy()) return { status: 'dirty', reason: 'operation' };

    // Parse the already-verified bytes outside the repository before allowing Git to read any local settings.
    const invoke = (args: string[], stdinBytes?: Buffer) => {
      const remaining = limit - Date.now();
      if (remaining <= 0) throw new RuntimeProcessError('timeout');
      return runRuntimeProcess({
        executable: git, cwd: stdinBytes ? path.dirname(git) : root, args: [...fixedOptions, ...args],
        signal, timeoutMs: Math.min(remaining, args[0] === 'fetch' ? 60_000 : 15_000), maxOutputBytes: 2 * 1024 * 1024,
        inheritEnvironment: false, env: environment(), stdinBytes,
      });
    };
    const listing = await invoke(['config', '--file', '-', '--no-includes', '--null', '--list'], config);
    if (listing.exitCode !== 0) return { status: 'unsafe_repository', reason: 'configuration' };
    const remote = upstream(listing.stdout, branch);
    if (remote === 'tracking') return { status: 'unsafe_repository', reason: 'tracking' };
    if (remote === 'unsafe_repository') return { status: remote, reason: 'configuration' };
    if (remote === 'no_upstream') return { status: remote };
    if (remote.ssh && !regular(path.normalize(ssh))) return { status: 'unavailable' };
    const same = () => identity(root) === rootId && identity(gitDir) === gitId &&
      config.equals(readBoundedIsolationFile(configFile, 256 * 1024)) && head.equals(readBoundedIsolationFile(headFile, 512));
    const guard = () => {
      phase = 'unsafe_repository';
      if (!valid()) return false;
      if (!same() || present(path.join(gitDir, 'branches', remote.remote))) throw new Error('changed_repository');
      metadata(root, activeRef);
      metadata(root, remote.destination);
      phase = 'failed';
      return !busy();
    };
    if (!guard()) return { status: 'denied' };
    phase = 'failed';
    const read = async (...args: string[]) => {
      if (!same()) throw new Error('changed_repository');
      const result = await invoke(args);
      if (result.exitCode !== 0) throw new Error('git_read_failed');
      return result.stdout;
    };
    const revision = async (ref: string) => {
      const value = (await read('rev-parse', '--verify', '--end-of-options', ref + '^{commit}')).trim();
      if (!oid.test(value)) throw new Error('invalid_revision');
      return value;
    };
    const localChanges = async (): Promise<Result['reason']> => {
      if (busy()) return 'operation';
      const status = await read('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal',
        '--ignore-submodules=all');
      const rows = status.split('\0');
      if (rows.pop() !== '' || rows.some(row => !row.startsWith('?? ') || row.length < 4)) return 'tracked';
      // Compare the index to HEAD, including staged gitlink changes, without entering any submodule.
      if (await read('diff-index', '--cached', '--raw', '-z', '--ignore-submodules=none', 'HEAD', '--')) return 'tracked';
      if (rows.length && preserveUntracked !== true) return 'untracked';
    };
    const layout = (await read('rev-parse', '--show-toplevel', '--absolute-git-dir')).trimEnd().split(/\r?\n/u);
    if (layout.length !== 2 || identity(path.normalize(layout[0])) !== rootId || identity(path.normalize(layout[1])) !== gitId)
      return { status: 'unsafe_repository' };
    before = await revision('HEAD');
    let reason = await localChanges();
    if (reason) return { status: 'dirty', reason, before };
    // Explicitly limit the default upstream to its single tracking ref. No local heads, tags or other remotes.
    if (!guard()) return { status: 'denied', before };
    writing = true;
    const fetched = await invoke(['fetch', '--atomic', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head',
      '--no-auto-maintenance', '--refmap=', '--', remote.remote, remote.source + ':' + remote.destination]);
    writing = false;
    if (fetched.exitCode !== 0) {
      // Never forward URLs, key names, remote output or the SSH command.
      const diagnostic = fetched.stderr;
      const failure = remote.ssh && /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/u.test(diagnostic)
        ? 'ssh_host' : remote.ssh && /Permission denied \(publickey/u.test(diagnostic) ? 'ssh_auth' : 'fetch';
      return { status: 'failed', reason: failure, before };
    }
    if (!guard()) return { status: 'denied', before };
    const target = await revision(remote.destination);
    if (await revision('HEAD') !== before) return { status: 'denied', before };
    reason = await localChanges();
    if (reason) return { status: 'dirty', reason, before };
    const ancestor = async (a: string, b: string) => {
      const result = await invoke(['merge-base', '--is-ancestor', a, b]);
      if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error('invalid_ancestry');
      return result.exitCode === 0;
    };
    if (target === before || await ancestor(target, before)) return { status: 'unchanged', before, after: before };
    if (!await ancestor(before, target)) return { status: 'diverged', before };
    const changes = await read('diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', before, target, '--');
    reason = await localChanges();
    if (reason) return { status: 'dirty', reason, before };
    if (await revision('HEAD') !== before) return { status: 'denied', before };
    if (await revision(remote.destination) !== target || !guard()) return { status: 'denied', before };
    phase = 'unsafe_repository';
    reason = checkChanges(root, changes);
    if (reason) return { status: 'unsafe_repository', reason, before };
    if (!guard()) return { status: 'denied', before };
    writing = true;
    const merged = await invoke(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-edit', '--no-stat', '--', target]);
    // Once dispatched, no failure (even a late read or cancellation) authorizes another merge.
    if (merged.exitCode !== 0 || !same()) return { status: 'unknown', before };
    const after = await revision('HEAD');
    if (after !== target || await localChanges() || !same() || signal.aborted) return { status: 'unknown', before };
    return { status: 'updated', before, after };
  } catch (error) {
    if (writing) return { status: 'unknown', before };
    if (signal.aborted) return { status: 'denied' };
    if (error instanceof RuntimeProcessError && error.code === 'spawn_failed') return { status: 'unavailable', before };
    if (error instanceof RuntimeProcessError && (error.code === 'timeout' || error.code === 'output_limit')) {
      return { status: 'failed', reason: 'limit', before };
    }
    return phase === 'unsafe_repository' ? { status: phase, reason: 'metadata', before } : { status: phase, before };
  }
}
