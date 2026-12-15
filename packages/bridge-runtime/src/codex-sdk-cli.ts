import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const vendor = 'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc';
const version = 'desktop-cli/0.177.4';
// Match the six fixed entries in suite-update-engine.ps1, not a payload-supplied list.
const bundle = [
  ['bin/codex.exe', 389464880, 'a7e945068d6eee4c2f6ffbaf0e7532fb1f2fbee787f87c967c0303d81a19b03b'],
  ['codex-package.json', 206, 'df2a86a9e92a784b587b1a28211cd24e8a4d50b18f0dff900b5b267548d80174'],
  ['bin/codex-code-mode-host.exe', 67977520, '62e3c8308cdfdb0bfe300108b10ca33fbd8ca1dc9bd6bf8c9d408501f1a85be6'],
  ['codex-path/rg.exe', 4074496, 'a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64'],
  ['codex-resources/codex-command-runner.exe', 2278192, 'b5933ab6a17e6226f36ad45631aa387ae6951d0935a2ab1eeb94f05d23b08a8b'],
  ['codex-resources/codex-windows-sandbox-setup.exe', 8750896, 'f136a2e50461c972a9fd5547aa9a29e5387db9657a4f7088acec691ff3c6a123'],
] as const;
let verified: { file: string; identity: string } | undefined;

function identity(stat: fs.BigIntStats, sizeBytes: number): string {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(sizeBytes)) throw new Error('invalid_file');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function verifyBundle(root: string): string {
  const entries = bundle.map(([relative, size, sha]) => {
    const file = path.join(root, vendor, relative);
    const id = identity(fs.lstatSync(file, { bigint: true }), size);
    if (path.relative(file, fs.realpathSync.native(file))) throw new Error('redirected_file');
    return { file, size, sha, id };
  });
  const file = entries[0].file;
  const signature = entries.map(entry => entry.id).join('|');
  if (verified?.file === file && verified.identity === signature) return file;
  const chunk = Buffer.alloc(1024 * 1024);
  for (const entry of entries) {
    const handle = fs.openSync(entry.file, 'r');
    try {
      if (identity(fs.fstatSync(handle, { bigint: true }), entry.size) !== entry.id) throw new Error('changed_file');
      const hash = createHash('sha256');
      for (let pos = 0; pos < entry.size;) {
        const read = fs.readSync(handle, chunk, 0, Math.min(chunk.length, entry.size - pos), pos);
        if (!read) throw new Error('short_file');
        hash.update(chunk.subarray(0, read));
        pos += read;
      }
      if (hash.digest('hex') !== entry.sha) throw new Error('wrong_version');
    } finally { fs.closeSync(handle); }
  }
  for (const entry of entries) {
    if (identity(fs.lstatSync(entry.file, { bigint: true }), entry.size) !== entry.id ||
        path.relative(entry.file, fs.realpathSync.native(entry.file))) throw new Error('changed_file');
  }
  verified = { file, identity: signature };
  return file;
}

/** The SDK's bundled 0.132 CLI cannot deserialize the current model catalog on Windows x64. */
export function pinnedSdkCli(moduleUrl: string): string | undefined {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  try {
    const runtime = path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..');
    const manifest = path.join(runtime, 'node_modules/@openai/codex-sdk/package.json');
    const metadata = fs.lstatSync(manifest, { throwIfNoEntry: false });
    if (metadata) {
      if (!metadata.isFile() || metadata.size > 128 * 1024) throw new Error('invalid_sdk');
      const sdk = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (sdk.name !== '@openai/codex-sdk' || !/^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(sdk.version)) throw new Error('invalid_sdk');
      if (sdk.version !== '0.132.0') return; // Leave other SDK/CLI pairs under the SDK's own management.
    }
    const bundled = path.join(runtime, version);
    const local = path.join(os.homedir(), 'AppData', 'Local', 'CodexImSuite', version);
    // Once selected, a broken installation must not borrow helpers from a different one.
    if (fs.lstatSync(bundled, { throwIfNoEntry: false })) return verifyBundle(bundled);
    if (fs.lstatSync(path.join(runtime, vendor, bundle[0][0]), { throwIfNoEntry: false })) return verifyBundle(runtime);
    if (fs.lstatSync(local, { throwIfNoEntry: false })) return verifyBundle(local);
    return; // No compatibility installation: allow the SDK to locate its own packaged CLI.
  } catch { throw new Error('codex_sdk_cli_unverified'); }
}
