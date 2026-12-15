import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { discoverTests } from './test-discovery.mjs';

const args = process.argv.slice(2);
const setupIndex = args.indexOf('--setup');
const setup = setupIndex >= 0 ? args[setupIndex + 1] : undefined;
if (setupIndex >= 0 && (!setup || setup.startsWith('--'))) throw new Error('Missing package test setup file');
if (setupIndex >= 0) args.splice(setupIndex, 2);
const files = args.length ? args.map((file) => path.resolve(file)) : discoverTests(path.resolve('src'));
if (!files.length) throw new Error('No package tests discovered');
// Some Node versions ignore nonexistent positional test files when another
// file matches. A partial run must never look like the requested suite passed.
for (const file of [...files, ...(setup ? [path.resolve(setup)] : [])]) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error('Package test input is missing or is not a regular file');
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-package-tests-'));
try {
  const result = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', '--test-timeout=15000', '--import', import.meta.resolve('tsx'),
    ...(setup ? ['--import', pathToFileURL(path.resolve(setup)).href] : []), ...files,
  ], {
    // The serial Windows suite includes real AppContainer launches and DPAPI
    // round trips. Keep the per-test deadline; scale only the parent watchdog.
    stdio: 'inherit', timeout: process.platform === 'win32'
      ? Math.min(900_000, Math.max(300_000, files.length * 4_000)) : 300_000, killSignal: 'SIGKILL',
    env: {
      ...process.env,
      CTI_TEST_ROOT: root,
      CTI_HOME: path.join(root, 'home'),
      CTI_UPLOAD_CACHE_DIR: path.join(root, 'uploads'),
      CTI_MEMORY_REPO_DIR: path.join(root, 'memory'),
      CODEX_HOME: path.join(root, 'codex'),
    },
  });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
} finally {
  // Windows may briefly retain a just-closed native/PowerShell image handle.
  // Retry this invocation's own directory, then still surface cleanup failure.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
