import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { StreamChatParams } from 'claude-to-im/host';
import { LocalAgentProvider } from '../local-agent-provider.js';
import { OllamaProvider } from '../local-llm-provider.js';
import { PendingPermissions } from '../permission-gateway.js';
import type { Config } from '../config.js';

test('LocalAgent cancels a pending permission without leaving a permission timer or running Shell', async () => {
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: os.tmpdir() };
  const permissions = new PendingPermissions();
  const provider = new LocalAgentProvider(config, permissions, new OllamaProvider(config), {} as never);
  const parent = new AbortController();
  const events: string[] = [];
  const running = (provider as any).executeShellStep({ enqueue: (value: string) => events.push(value) }, {
    prompt: 'fixture', sessionId: 'permission-fixture', abortController: parent,
  }, os.tmpdir(), { type: 'shell_command', command: 'must-not-run', requiresPermission: true });
  assert.equal(permissions.size, 1);
  parent.abort();
  await assert.rejects(running, { code: 'cancelled' });
  assert.equal(permissions.size, 0);
  assert.equal(events.some((event) => event.includes('tool_use')), false);
});

test('LocalAgent cancels an actual PowerShell child before publishing a successful tool result', { timeout: 12000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-local-process-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'started.json');
  const script = path.join(root, 'wait.cjs');
  fs.writeFileSync(script, "require('fs').writeFileSync(require('path').join(__dirname,'started.json'),JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)", 'utf8');
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: root };
  const provider = new LocalAgentProvider(config, new PendingPermissions(), new OllamaProvider(config), {} as never);
  const parent = new AbortController();
  t.after(() => { parent.abort(); });
  const events: string[] = [];
  const command = process.platform === 'win32' ? `& '${process.execPath.replace(/'/g, "''")}' '${script.replace(/'/g, "''")}'` : `"${process.execPath}" "${script}"`;
  const running = (provider as any).executeShellStep({ enqueue: (value: string) => events.push(value) }, {
    prompt: 'fixture', sessionId: 'shell-fixture', abortController: parent,
  }, root, { type: 'shell_command', command, requiresPermission: false });
  void running.catch(() => {});
  let pid: number | undefined;
  for (let i = 0; i < 200 && !pid; i++) {
    try { pid = (JSON.parse(fs.readFileSync(marker, 'utf8')) as { pid: number }).pid; } catch { /* Wait for complete fixture handshake. */ }
    if (!pid) await delay(20);
  }
  assert.ok(pid);
  parent.abort();
  await assert.rejects(running, { code: 'cancelled' });
  assert.equal(events.some((event) => event.includes('tool_result')), false);
  for (let i = 0; i < 100; i++) { try { process.kill(pid, 0); await delay(20); } catch { break; } }
  assert.throws(() => process.kill(pid!, 0));
});

test('LocalAgent read-only plans reject Shell and writes before execution', () => {
  const config: Config = { runtime: 'codex', enabledChannels: [], defaultMode: 'code', defaultWorkDir: os.tmpdir() };
  const provider = new LocalAgentProvider(config, new PendingPermissions(), new OllamaProvider(config), {} as never);
  const params: StreamChatParams = { prompt: 'fixture', sessionId: 'read-only', workspacePlan: {
    version: 'cti-turn-workspace/v1', primaryWorkspace: { path: os.tmpdir(), accessMode: 'read_only', evidenceIds: [], reason: 'fixture', expiresAfterTurn: true },
    temporaryMounts: [], deniedRoots: [], resolvedFrom: 'session_binding', createdAt: new Date().toISOString(), expiresAfterTurn: true,
  } };
  assert.equal((provider as any).isPlanAllowed({ steps: [{ type: 'shell_command', command: 'echo bad' }] }, params), false);
  assert.equal((provider as any).isPlanAllowed({ steps: [{ type: 'write_file', path: 'bad' }] }, params), false);
});
