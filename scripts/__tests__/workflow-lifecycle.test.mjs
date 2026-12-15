import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('Windows daemon defers active or unreadable workflows and requires a start receipt', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('../test-workflow-drain.ps1', import.meta.url));
  const command = "$OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding=$OutputEncoding; [Console]::OutputEncoding=$OutputEncoding; "
    + `& '${script.replaceAll("'", "''")}'`;
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    timeout: 60_000, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Workflow drain checks passed\./u);
});
