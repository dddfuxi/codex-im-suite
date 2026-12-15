// Never modify Git. Optionally copy the reviewed working-tree bytes, not the index.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { archiveDirectory } from './lib/development-paths.mjs';

const repo = fs.realpathSync.native(fileURLToPath(new URL('../', import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (root, target) => {
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};

function reportDirectory(args) {
  if (args.length === 2 && args[0] === '--snapshot' && /^[0-9]+(?:\.[0-9]+){2}(?:-[a-z0-9-]+)?$/iu.test(args[1])) {
    const tag = args[1] + '-' + new Date().toISOString().replace(/[:.]/gu, '-');
    return path.join(archiveDirectory(repo, 'source-snapshots'), tag);
  }
  if (args.length !== 2 || args[0] !== '--out' || !path.isAbsolute(args[1])) {
    throw new Error('用法：node scripts/inventory-development-changes.mjs --out <仓库外的新目录绝对路径> 或 --snapshot <版本号>');
  }
  const out = path.resolve(args[1]);
  const parent = path.dirname(out);
  const cache = process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const allowed = [os.tmpdir()];
  if (cache && path.isAbsolute(cache)) allowed.push(path.join(cache, 'CodexImSuite', 'development'));
  if (path.relative(parent, fs.realpathSync.native(parent)) !== '' || inside(repo, out)
      || !allowed.some(base => inside(base, parent))
      || (process.env.CTI_HOME && inside(process.env.CTI_HOME, out))
      || out.split(path.sep).some(s => /^(?:\.git|\.codex|\.claude-to-im|skills|runtime|updates)$/i.test(s))
      || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(path.basename(out))) {
    throw new Error('清单须位于仓库外的系统临时目录或 CodexImSuite/development 下，父目录须真实存在。');
  }
  return out;
}

function git(...args) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', ...args],
    { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
}

function version() {
  return {
    head: git('rev-parse', '--verify', 'HEAD').toString().trim(),
    branch: git('branch', '--show-current').toString('utf8').trim() || null,
    indexSha256: sha256(git('ls-files', '--stage', '-z')),
  };
}

const modules = ['apps', 'packages', 'config', 'docs', 'scripts', 'extensions', 'release', '.githooks', '.codex', '.entire'];
const labels = { source: '源码', test: '测试', config: '配置和依赖', docs: '文档', script: '脚本',
  release: '发布产物（仅列状态）', review: '人工判断（仅列状态）' };
function classify(file) {
  if (file.startsWith('release/')) return 'release';
  if (file === 'packages/bridge-runtime/config.env.example') return 'config';
  if (/(?:^|\/)(?:\.codex|\.entire|\.claude-to-im|\.ssh|mcp-credentials)\/|(?:^|\/)(?:[^/]*\.env(?:\..*)?|\.npmrc|(?:credentials?|secrets?|auth|tokens?|api[-_]?keys?)(?:\.[^/]+)?|[^/]*\.(?:key|pem|pfx))$/i.test(file)) return 'review';
  if (!file.includes('/')) {
    if (/^(?:package(?:-lock)?\.json|suite\.manifest\.json|\.gitignore|\.gitattributes)$/.test(file)) return 'config';
    return /^(?:AGENTS|README|publish-summary|release-notes)\.md$/.test(file) ? 'docs' : 'review';
  }
  if (!/\.(?:[cm]?[jt]sx?|cs|csproj|py|ps1|psm1|sh|html|css|md|patch|json|ya?ml|lock|in|txt|props|targets|toml|sln|c|cpp|h)$/i.test(file)) return 'review';
  if (/(?:^|\/)(?:__tests__|tests|ControlPanel\.Tests|fixtures)\/|(?:\.test|Tests)\.[^.]+$/.test(file)) return 'test';
  if (/^docs\/|\.md$/i.test(file)) return 'docs';
  if (/^(?:scripts|\.githooks)\/|\/scripts\//.test(file)) return 'script';
  if (/^config\/|\.(?:json|ya?ml|lock|in|txt|props|targets|toml|csproj|sln)$/i.test(file)) return 'config';
  return 'source';
}

function describe(record) {
  if (!/^[ MADTCU?!]{2} .+/s.test(record)) throw new Error('无法识别 Git 状态。');
  const status = record.slice(0, 2);
  const file = record.slice(3);
  const parts = file.split('/');
  const kind = classify(file);
  const module = parts.length === 1 ? 'root' :
    ['apps', 'packages'].includes(parts[0]) ? parts.slice(0, 2).join('/') : parts[0];
  const entry = { path: file, status, module, kind };
  if (kind === 'release' || kind === 'review') return { ...entry, skipReason: kind };
  if (status[1] === 'D' || status === 'D ') return { ...entry, skipReason: 'deleted' };
  const absolute = path.resolve(repo, file);
  if (!inside(repo, absolute) || parts.includes('..') || file.includes('\\')) throw new Error('Git 返回非规范路径。');
  const stat = fs.lstatSync(absolute, { bigint: true });
  if (!stat.isFile() || path.relative(absolute, fs.realpathSync.native(absolute)) !== '') {
    return { ...entry, skipReason: 'linked-or-special' };
  }
  if (stat.size > 32n * 1024n * 1024n) return { ...entry, skipReason: 'oversize' };
  const hash = sha256(fs.readFileSync(absolute));
  const after = fs.lstatSync(absolute, { bigint: true });
  if (stat.ino !== after.ino || stat.size !== after.size || stat.ctimeNs !== after.ctimeNs) throw new Error('清点期间文件有改动，请重试。');
  // Local pnpm dependencies can share the source inode. Never traverse or recreate those extra names.
  return { ...entry, sha256: hash, bytes: Number(stat.size), ...(stat.nlink > 1n && { hardLinks: Number(stat.nlink) }) };
}

function collect() {
  const roots = new Set(modules);
  for (const f of fs.readdirSync(repo, { withFileTypes: true })) if (f.isFile()) roots.add(f.name);
  // Root-level deletions, including staged ones, no longer have a directory entry.
  for (const item of git('ls-tree', '-z', 'HEAD').toString('utf8').split('\0')) {
    if (/^\d+ blob /.test(item)) roots.add(item.slice(item.indexOf('\t') + 1));
  }
  // Do not traverse temporary checkouts, package-store junctions or recovery data.
  const records = git('status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all',
    '--ignore-submodules=all', '--', ...[...roots].map(name => ':(top,literal)' + name));
  return new TextDecoder('utf-8', { fatal: true }).decode(records).split('\0').filter(Boolean)
    .filter(row => !/(?:^|\/)(?:__pycache__|node_modules|bin|obj|dist|\.pnpm-store|\.cache|tmp)\//.test(row.slice(3)))
    .map(describe);
}

function markdown(report) {
  const quote = value => '<code>' + value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('|', '&#124;').replaceAll('\n', '&#10;').replaceAll('\r', '&#13;') + '</code>';
  const lines = ['# 开发版变更清单', '', report.capturedAt, '',
    '分支：' + quote(report.branch || '(detached)') + '　HEAD：' + report.head, '',
    'Git 索引指纹（ls-files --stage -z）：' + report.indexSha256, '',
    '仅列开发目录、发布目录和根文件。排除缓存、临时副本和恢复账本。', '',
    report.snapshot ? 'source/ 保存下列有哈希的工作树文件。删除只记状态，未包含暂存区独立版本或完整仓库。'
      : '此清单不含源码正文，不能替代备份。', '',
    '状态首位为暂存区，次位为工作树；· 为空，?? 为未跟踪。哈希只对应工作树现有字节，完整值见 inventory.json。', '',
    '| 类别 | 文件数 | 已计算哈希 |', '| --- | ---: | ---: |'];
  for (const [kind, label] of Object.entries(labels)) {
    const group = report.entries.filter(e => e.kind === kind);
    lines.push('| ' + label + ' | ' + group.length + ' | ' + group.filter(e => e.sha256).length + ' |');
  }
  for (const module of [...new Set(report.entries.map(e => e.module))].sort()) {
    lines.push('', '## ' + quote(module), '', '| 状态 | 类别 | 文件 | SHA-256 前缀或跳过原因 |', '| --- | --- | --- | --- |');
    for (const e of report.entries.filter(e => e.module === module)) {
      lines.push('| ' + e.status.replaceAll(' ', '·') + ' | ' + labels[e.kind] + ' | ' + quote(e.path) + ' | ' + (e.sha256?.slice(0, 12) || e.skipReason) + ' |');
    }
  }
  return lines.join('\n') + '\n';
}

function snapshotFiles(out, entries) {
  const target = path.join(out, 'source');
  fs.mkdirSync(target, { mode: 0o700 });
  for (const entry of entries) {
    if (!entry.sha256) continue;
    const src = path.resolve(repo, entry.path);
    const dest = path.resolve(target, entry.path);
    if (!inside(target, dest) || path.relative(src, fs.realpathSync.native(src)) !== '') {
      throw new Error('快照路径发生变化。');
    }
    const bytes = fs.readFileSync(src);
    if (sha256(bytes) !== entry.sha256) throw new Error('快照期间文件有改动，请重试。');
    const parent = path.dirname(dest);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (path.relative(parent, fs.realpathSync.native(parent)) !== '') throw new Error('快照目录已重定向。');
    fs.writeFileSync(dest, bytes, { flag: 'wx', mode: 0o600 });
    if (sha256(fs.readFileSync(dest)) !== entry.sha256) throw new Error('快照回读校验失败。');
  }
}

const snapshot = process.argv[2] === '--snapshot';
const out = reportDirectory(process.argv.slice(2));
if (path.relative(repo, git('rev-parse', '--show-toplevel').toString('utf8').trim()) !== '') throw new Error('不是开发仓库根目录。');
const before = version();
const entries = collect();
if (JSON.stringify(before) !== JSON.stringify(version())) throw new Error('清点期间 Git 版本或暂存区有改动，请重试。');
const report = { schema: 'development-inventory/v1', capturedAt: new Date().toISOString(), ...before, snapshot, entries };
fs.mkdirSync(out, { mode: 0o700 });
if (snapshot) {
  snapshotFiles(out, entries);
  if (JSON.stringify(before) !== JSON.stringify(version()) || JSON.stringify(entries) !== JSON.stringify(collect())) {
    throw new Error('快照期间工作树或索引有改动，未生成完成清单。');
  }
}
// Only a complete snapshot has the JSON manifest.
for (const [file, body] of [['inventory.md', markdown(report)], ['inventory.json', JSON.stringify(report, null, 2) + '\n']]) {
  fs.writeFileSync(path.join(out, file), body, { flag: 'wx', mode: 0o600 });
}
console.log(JSON.stringify({ out, ...before, entries: entries.length, hashed: entries.filter(e => e.sha256).length }));
