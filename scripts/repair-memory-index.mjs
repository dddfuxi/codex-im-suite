// One historical failure only: a NUL-filled title followed by an intact generated index.
// No Runtime import, configuration lookup, service control or generic recoding.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TITLE = '# 记忆总索引';
const MAX = 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const samePath = (a, b) => path.relative(a, b) === '';
class RepairError extends Error {}
function requireThat(ok, code) {
  if (!ok) throw new RepairError(code);
}

function parse(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    requireThat(['--root', '--action', '--sha256', '--stopped-watcher'].includes(key) && !values.has(key)
      && typeof value === 'string' && value.length > 0 && !value.startsWith('--'), 'invalid_arguments');
    values.set(key, value);
  }
  const raw = values.get('--root'), action = values.get('--action') ?? 'Check';
  const sha = values.get('--sha256');
  requireThat(['Check', 'Apply', 'Rollback'].includes(action), 'invalid_action');
  requireThat(action === 'Check' ? sha === undefined : /^[a-f0-9]{64}$/u.test(sha ?? ''), 'original_sha256_required');
  requireThat(raw && path.isAbsolute(raw) && !raw.includes('\0')
    && !raw.split(/[\\/]/u).some(part => /[. ]$/u.test(part))
    && (process.platform !== 'win32' || (/^[a-z]:[\\/]/iu.test(raw) && !raw.slice(2).includes(':'))), 'invalid_root');
  const root = path.resolve(raw);
  requireThat(root !== path.parse(root).root, 'invalid_root');
  const stopped = values.get('--stopped-watcher');
  requireThat(stopped === undefined || /^[1-9]\d{0,9}:[a-f0-9]{64}$/u.test(stopped), 'invalid_stopped_watcher');
  return { action, root, sha, stopped };
}

// Verify each parent before descending, including pre-existing backup directories.
function directory(dir, mode = 'require') {
  const parent = path.dirname(dir);
  if (parent !== dir && !directory(parent, mode === 'create' ? 'require' : mode)) return false;
  let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && mode === 'optional') return false;
  if (!stat && mode === 'create') {
    fs.mkdirSync(dir, { mode: 0o700 });
    stat = fs.lstatSync(dir);
  }
  requireThat(stat?.isDirectory() && !stat.isSymbolicLink() && samePath(dir, fs.realpathSync.native(dir)), 'unsafe_directory');
  return true;
}

function read(file, optional = false) {
  if (!directory(path.dirname(file), optional ? 'optional' : 'require')) return null;
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (optional && !stat) return null;
  requireThat(stat?.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= BigInt(MAX)
    && samePath(file, fs.realpathSync.native(file)), 'unsafe_file');
  const matches = actual => actual.isFile() && actual.nlink === 1n && actual.ino === stat.ino
    && actual.dev === stat.dev && actual.mtimeNs === stat.mtimeNs && actual.size === stat.size;
  const fd = fs.openSync(file, 'r');
  try {
    requireThat(matches(fs.fstatSync(fd, { bigint: true })), 'file_changed');
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let pos = 0;
    while (pos < bytes.length) {
      const count = fs.readSync(fd, bytes, pos, bytes.length - pos, pos);
      if (!count) break;
      pos += count;
    }
    requireThat(pos === Number(stat.size) && matches(fs.fstatSync(fd, { bigint: true }))
      && matches(fs.lstatSync(file, { bigint: true })), 'file_changed');
    return bytes.subarray(0, pos);
  } finally { fs.closeSync(fd); }
}

function strictText(bytes) {
  let text;
  try { text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new RepairError('invalid_utf8'); }
  requireThat(!/[\u0000\uFFFD\uFEFF]/u.test(text), 'invalid_text');
  return text;
}

function watcherActive(root, stopped) {
  const bytes = read(path.join(root, '.cti-index', 'status.json'), true);
  if (stopped) requireThat(bytes && stopped.endsWith(':' + digest(bytes)), 'watcher_changed');
  if (!bytes) return false;
  let status;
  try { status = JSON.parse(strictText(bytes)); } catch { throw new RepairError('invalid_watcher_status'); }
  requireThat(status?.schema === 'codex-im-suite/knowledge-index-status/v1'
    && typeof status.watching === 'boolean'
    && (status.memoryRoot === undefined || (typeof status.memoryRoot === 'string'
      && path.isAbsolute(status.memoryRoot) && samePath(status.memoryRoot, root))), 'invalid_watcher_status');
  // A Windows service stop can leave watching=true on disk. Only accept the
  // exact status pinned after shutdown, and prove the PID is gone on every read.
  if (stopped) {
    requireThat(status.memoryRoot && Number.isSafeInteger(status.watcherPid)
      && status.watcherPid > 0 && status.watcherPid <= 0x7fffffff
      && stopped === status.watcherPid + ':' + digest(bytes), 'watcher_changed');
  } else if (status.watching) return true;
  if (status.watcherPid === undefined) return false;
  requireThat(Number.isSafeInteger(status.watcherPid) && status.watcherPid > 0, 'invalid_watcher_status');
  try { process.kill(status.watcherPid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function repairedBytes(original) {
  let offset = 0;
  while (original[offset] === 0) offset++;
  requireThat(offset > 0 && original.length - offset + Buffer.byteLength(TITLE) <= MAX, 'not_nul_title');
  const tail = original.subarray(offset);
  const lines = strictText(tail).split('\n');
  if (lines.at(-1) === '') lines.pop();
  let i = 0;
  const expect = expected => requireThat(lines[i++] === expected, 'unexpected_index_layout');
  expect(''); expect(''); expect('<!-- cti-memory-index:start -->');
  requireThat(/^生成时间：\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(lines[i++]), 'unexpected_generation_time');
  expect('');
  expect('本文件只保存真实源文件引用、状态计数和更新时间，不复制具体事实，不是第二事实源。');
  expect('');
  requireThat(/^总计：已确认 \d+ \/ 候选 \d+ \/ 已归档 \d+ \/ 兼容项 \d+$/u.test(lines[i++]), 'unexpected_totals');
  expect('');
  for (const heading of ['用户印象', '群聊记忆', '公共长期记忆', '待迁移旧记忆']) {
    expect('## ' + heading); expect('');
    if (lines[i] === '暂无。') i++;
    else {
      const first = i;
      while (lines[i]?.startsWith('- ')) {
        const row = lines[i++];
        requireThat(!/[\u0000-\u001F]|<!--|-->/u.test(row)
          && /^- .+ → \x60(?:memory|data\/memory\/v2)\/(?:users|groups|long-term)\/[^\x60]+\.md\x60（已确认 \d+ \/ 候选 \d+ \/ 已归档 \d+ \/ 兼容项 \d+；更新：(?:未知|[0-9TZ:.+ -]+)）$/u.test(row),
        'unexpected_source_row');
      }
      requireThat(i > first, 'unexpected_source_section');
    }
    expect('');
  }
  expect('<!-- cti-memory-index:end -->');
  requireThat(i === lines.length, 'unexpected_trailing_content');
  return Buffer.concat([Buffer.from(TITLE), tail]);
}

function createVerified(file, bytes) {
  directory(path.dirname(file));
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  requireThat(read(file).equals(bytes), 'write_verification_failed');
}

/** The optional stopped watcher pin is not a substitute for a dead PID. */
export function repairMemoryIndex(args) {
  const { root, action, sha, stopped } = parse(args);
  directory(root);
  const target = path.join(root, '记忆总索引.md');
  const active = watcherActive(root, stopped);
  requireThat(action === 'Check' || !active, 'watcher_active');
  const current = read(target);
  const before = digest(current);
  if (action === 'Apply') requireThat(before === sha, 'source_changed');
  const backups = path.join(root, 'backups');
  const folder = path.join(backups, 'agent-home-index');
  const backup = path.join(folder, (sha ?? before) + '.bin');
  const original = action === 'Rollback' ? read(backup) : current;
  const originalSha256 = digest(original);
  requireThat(action === 'Check' || originalSha256 === sha, 'backup_changed');
  const fixed = repairedBytes(original);
  const repairedSha256 = digest(fixed);
  const report = { action, originalSha256, repairedSha256, watcherActive: active };
  if (action === 'Check') return { ...report, changed: false, repairable: true };
  const rollback = action === 'Rollback';
  requireThat(!rollback || current.equals(fixed), 'source_changed');
  const next = rollback ? original : fixed;
  directory(backups, 'create');
  directory(folder, 'create');
  const lock = path.join(folder, '.repair.lock');
  const owner = Buffer.from(randomUUID());
  const temp = path.join(root, '.cti-index-repair-' + randomUUID() + '.tmp');
  createVerified(lock, owner);
  try {
    requireThat(!watcherActive(root, stopped), 'watcher_active');
    requireThat(read(target).equals(current), 'source_changed');
    if (!rollback && !read(backup, true)) createVerified(backup, original);
    requireThat(read(backup).equals(original), 'backup_changed');
    createVerified(temp, next);
    requireThat(read(lock).equals(owner), 'lock_changed');
    requireThat(read(backup).equals(original), 'backup_changed');
    requireThat(!watcherActive(root, stopped), 'watcher_active');
    requireThat(read(target).equals(current), 'source_changed');
    fs.renameSync(temp, target);
    requireThat(read(target).equals(next), 'write_verification_failed');
    return { ...report, changed: true, backupVerified: true, currentSha256: digest(next) };
  } finally {
    // Never remove another writer's file or an uncertain lock.
    try { if (read(temp, true)?.equals(next)) fs.unlinkSync(temp); } catch { /* preserve evidence */ }
    try { if (read(lock)?.equals(owner)) fs.unlinkSync(lock); } catch { /* preserve evidence */ }
  }
}

if (process.argv[1] && samePath(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  try { console.log(JSON.stringify(repairMemoryIndex(process.argv.slice(2)))); }
  catch (error) {
    console.error(JSON.stringify({ error: error instanceof RepairError ? error.message : 'file_operation_failed' }));
    process.exitCode = 1;
  }
}
