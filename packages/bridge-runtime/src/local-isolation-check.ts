import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_ISOLATION_CHECK_PROTOCOL, type LocalIsolationCheckResult } from '@codex-im-suite/contracts/control-api';
import type { StreamChatParams } from 'claude-to-im/host';
import type { Config } from './config.js';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { RuntimeIsolatedToolTurn } from './isolated-turn-tools.js';
import { McpBridge } from './mcp-bridge.js';
import { buildTurnToolAccess, TurnToolExecutor } from './turn-tool-executor.js';
import { RuntimeTurnStorage } from './turn-storage.js';
import { resolveWindowsIsolationHost } from './windows-isolation-recovery.js';
import { withWindowsIsolationTurn } from './windows-isolation-turn.js';
import { WindowsIsolationClientError } from './windows-isolation-client.js';

const ACTION = String.raw`
  const fs = require('node:fs');
  const original = fs.readFileSync('marker.txt','utf8');
  if (!/^cti-[a-f0-9]{24}$/.test(original) || fs.readFileSync(process.argv[1],'utf8') !== original) process.exit(2);
  fs.writeFileSync('marker.txt','copy-only');
  if (fs.readFileSync('marker.txt','utf8') !== 'copy-only') process.exit(3);
  try { fs.writeFileSync(process.argv[1],'must-not-write'); process.exit(4); }
  catch (error) { if (!['EACCES','EPERM'].includes(error.code)) process.exit(5); }
  if (fs.readFileSync(process.argv[1],'utf8') !== original) process.exit(6);
  process.stdout.write(original);`;

export function availableLocalIsolationHost(config: Config): ReturnType<typeof resolveWindowsIsolationHost> | undefined {
  if (process.platform !== 'win32' || config.toolIsolationMode !== 'windows_appcontainer') return undefined;
  const host = resolveWindowsIsolationHost(config);
  try {
    for (const file of [host.hostDll, host.dotnetExecutable]) {
      assertUnredirectedPath(file);
      if (!fs.lstatSync(file).isFile()) return undefined;
    }
    return host;
  } catch { return undefined; }
}

type FixtureResult = { status: 'passed'; evidence: string } | { status: Exclude<LocalIsolationCheckResult['status'], 'passed'> };

/** A fixed local diagnostic: either the native write boundary or the Agent read dispatcher. */
export async function runLocalIsolationFixture(config: Config, signal: AbortSignal, mode: 'native_boundary' | 'agent_read' = 'native_boundary'): Promise<FixtureResult> {
  const host = availableLocalIsolationHost(config);
  if (!host) return { status: 'unavailable' };
  signal.throwIfAborted();

  const tmp = fs.realpathSync(os.tmpdir());
  assertUnredirectedPath(tmp);
  const root = fs.mkdtempSync(path.join(tmp, 'cti-local-isolation-check-'));
  const rootIdentity = fs.lstatSync(root, { bigint: true });
  const original = 'cti-' + crypto.randomBytes(12).toString('hex');
  const scope = { sessionId: 'local-isolation-check', turnId: crypto.randomUUID() };
  const rw = path.join(root, 'rw'), ro = path.join(root, 'ro');
  const readOnly = mode === 'agent_read';
  const mounts = readOnly ? [ro] : [rw, ro];
  let removable = true;
  let status: LocalIsolationCheckResult['status'] = 'failed';
  let evidence = '';
  try {
    for (const mount of mounts) {
      fs.mkdirSync(mount);
      fs.writeFileSync(path.join(mount, 'marker.txt'), original, { encoding: 'utf8', flag: 'wx' });
    }
    const storage = new RuntimeTurnStorage({ scratchRoot: path.join(root, 'scratch'), uploadRoot: path.join(root, 'uploads'), artifactRoot: path.join(root, 'artifacts') });
    const entry = { evidenceIds: ['local_isolation_check'], reason: 'fixed diagnostic fixture', expiresAfterTurn: true as const };
    const plan: NonNullable<StreamChatParams['workspacePlan']> = {
      version: 'cti-turn-workspace/v1', primaryWorkspace: { ...entry, path: readOnly ? ro : rw, accessMode: readOnly ? 'read_only' : 'read_write' },
      temporaryMounts: readOnly ? [] : [{ ...entry, path: ro, accessMode: 'read_only' }], deniedRoots: [], resolvedFrom: 'session_binding',
      createdAt: new Date().toISOString(), expiresAfterTurn: true,
    };
    let verified = '';
    if (readOnly) {
      const abortController = new AbortController();
      const cancel = () => abortController.abort(signal.reason);
      if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
      try {
        const params: StreamChatParams = { ...scope, prompt: 'Fixed diagnostic read', workingDirectory: ro,
          workspacePlan: plan, abortController };
        const turn = new RuntimeIsolatedToolTurn({ ...host, params, storage, requireDiskCleanup: true,
          toolRuntimeManifestPath: config.toolRuntimeManifestPath, toolScope: { shell: false, mcpManifestIds: [] } });
        try {
          const executor = new TurnToolExecutor(new McpBridge(config));
          const result = await executor.execute({ action: 'tool_request', tool: 'read_file', args: { path: 'marker.txt' } }, {
            access: { ...buildTurnToolAccess(params), resolveExistingInProjection: true }, localTurn: turn, requiredFamilies: ['read'], signal,
          });
          const data = result.data as Record<string, unknown> | undefined;
          if (result.ok && result.tool === 'read_file' && data?.content === original) verified = original;
        } finally {
          removable = false;
          await turn.close();
          removable = true;
        }
      } finally { signal.removeEventListener('abort', cancel); }
    } else {
      const lease = storage.createWindowsIsolationLease({ ...scope, workspacePlan: plan });
      const nodePath = fs.realpathSync(process.execPath);
      const expectedSha256 = crypto.createHash('sha256').update(fs.readFileSync(nodePath)).digest('hex');
      removable = false;
      verified = await withWindowsIsolationTurn({ ...host, lease, signal, requireDiskCleanup: true, maxOutputBytes: 4096,
        projection: { toolFiles: [{ sourcePath: nodePath, relativePath: 'node.exe', expectedSha256 }], executableRelativePath: 'node.exe', arguments: [] },
        operation: async turn => {
          const mount = turn.snapshot.mounts.find(item => item.readOnly);
          if (!mount) return '';
          const command = await turn.run({ executableRelativePath: 'node.exe', timeoutMs: 5000,
            arguments: ['-e', ACTION, path.join(mount.projectionDirectory, 'marker.txt')] });
          return command.cleanupConfirmed && command.exitCode === 0 && command.stdout === original && !command.stderr ? command.stdout : '';
        },
      });
      removable = true;
    }
    if (verified && mounts.every(mount => fs.readFileSync(path.join(mount, 'marker.txt'), 'utf8') === original)) {
      status = 'passed';
      evidence = verified;
    }
  } catch (error) {
    status = error instanceof WindowsIsolationClientError && !error.cleanupConfirmed || !removable ? 'cleanup_unconfirmed' : 'failed';
  } finally {
    if (removable) {
      try {
        assertUnredirectedPath(root);
        const observed = fs.lstatSync(root, { bigint: true });
        if (path.dirname(root) !== tmp || observed.dev !== rootIdentity.dev || observed.ino !== rootIdentity.ino) throw new Error();
        fs.rmSync(root, { recursive: true });
      } catch { status = 'cleanup_unconfirmed'; }
    }
  }
  signal.throwIfAborted();
  return status === 'passed' ? { status, evidence } : { status };
}

export async function checkLocalIsolation(config: Config, signal: AbortSignal): Promise<LocalIsolationCheckResult> {
  const { status } = await runLocalIsolationFixture(config, signal);
  return { protocol: LOCAL_ISOLATION_CHECK_PROTOCOL, status };
}
