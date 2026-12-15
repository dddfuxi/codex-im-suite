// A local byte snapshot, not a release approval, deployment or health check.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveDirectory } from './lib/development-paths.mjs';

if (process.argv.length !== 2) throw new Error('Usage: node scripts/archive-release.mjs');
const repo = fs.realpathSync.native(fileURLToPath(new URL('../', import.meta.url)));
const release = path.join(repo, 'release');
const zip = 'codex-im-suite-portable.zip';
const portable = 'portable/.suite-release.json';
const payload = 'installer/payload/.suite-release.json';
const required = [zip, portable, payload, 'installer/CodexImSuiteInstaller.exe'];

function checked(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink() || path.relative(file, fs.realpathSync.native(file)) !== ''
      || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n))) {
    throw new Error('Rejected linked, redirected or special release entry.');
  }
  return stat;
}

function inventory() {
  const files = new Map();
  function visit(relative) {
    const file = path.join(release, relative);
    const stat = checked(file);
    if (stat.isDirectory()) {
      if (required.includes(relative)) throw new Error('Expected a release file.');
      for (const name of fs.readdirSync(file).sort()) {
        if (/^(?:.*\.WebView2|\.git|\.codex|\.claude-to-im|config\.env|\.env|mcp-credentials)$/iu.test(name)) {
          throw new Error('Unexpected private directory or configuration in installer.');
        }
        visit(relative + '/' + name);
      }
    } else {
      files.set(relative, [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':'));
    }
  }
  checked(release);
  checked(path.join(release, 'portable'));
  for (const entry of [zip, portable, 'installer']) visit(entry);
  for (const name of required) {
    if (!files.has(name) || !checked(path.join(release, name)).size) throw new Error('Missing or empty release file: ' + name);
  }
  return files;
}

function readRunId(relative, target) {
  const file = path.join(release, relative);
  if (checked(file).size > 1024n * 1024n) throw new Error('Oversized release fingerprint.');
  const marker = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
  if (marker.schema !== 'codex-im-suite/release-fingerprint/v1' || marker.targetName !== target
      || marker.targetRole !== 'generated ' + target || typeof marker.releaseRunId !== 'string'
      || !/^[a-z0-9][a-z0-9_.-]{0,127}$/iu.test(marker.releaseRunId)) {
    throw new Error('Invalid release fingerprint.');
  }
  return marker.releaseRunId;
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const before = inventory();
const releaseRunId = readRunId(portable, 'portable artifact');
if (releaseRunId !== readRunId(payload, 'installer payload')) throw new Error('Release batch mismatch.');
const parent = archiveDirectory(repo, 'release-artifacts/' + releaseRunId);
const capturedAt = new Date().toISOString();
const out = fs.mkdtempSync(path.join(parent, capturedAt.replaceAll(':', '-') + '-'));
const entries = [];
for (const relative of before.keys()) {
  const source = path.join(release, relative);
  const target = path.join(out, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  checked(path.dirname(target));
  checked(source);
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  const bytes = Number(checked(target).size);
  const digest = await sha256(target);
  if (digest !== await sha256(source)) throw new Error('Release snapshot verification failed.');
  entries.push({ path: relative, bytes, sha256: digest });
}
const after = inventory();
if (before.size !== after.size || [...before].some(([name, stamp]) => after.get(name) !== stamp)) {
  throw new Error('Release changed during snapshot.');
}
// Only a complete, verified copy gets a manifest.
const manifest = { schema: 'release-artifact-snapshot/v1', releaseRunId, capturedAt, entries };
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ out, releaseRunId, files: entries.length }));
