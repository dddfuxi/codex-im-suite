import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isSameOrChildProjectPath, parseProjectRegistryDocument } from '@codex-im-suite/contracts';
import type { BridgeStore, LLMProvider, OwnerDevelopmentHost, OwnerProjectRequest, OwnerProjectAccess } from 'claude-to-im/host';
import { currentOwnerSnapshot } from '../artifacts/workspace-change-approval.js';
import { readBoundedIsolationFile, assertUnredirectedPath } from '../artifacts/isolation-lease.js';
import { parseStrictJsonRecord } from '../strict-json-record.js';
import { loadConfig, type Config } from '../config.js';
import { collectRestrictedProviderText } from '../restricted-model-host.js';
import { runOwnerGitPull } from './owner-git-pull.js';

interface Options {
  root: string;
  config: Config;
  store: Pick<BridgeStore, 'getChannelBinding' | 'getSession' | 'acquireSessionLock' | 'releaseSessionLock'>;
  provider: LLMProvider;
  signal: AbortSignal;
}

const same = (a: string, b: string) => !!a && !!b && path.isAbsolute(a) && path.isAbsolute(b) && !path.relative(a, b);
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
function projectPolicy(config: Config) {
  return digest([config.projectRegistryPath, config.registeredProjects, config.projectDeniedRoots, config.memoryRepoDir,
    config.uploadCacheDir, config.codexSandboxMode, config.allowedWorkspaceRoots, config.runtime]);
}

// A saved legacy allow-root is not a new Owner grant. Require an explicit structured registration.
export function createOwnerDevelopmentHost(options: Options): OwnerDevelopmentHost {
  const { root, store, signal } = options;
  const startup = projectPolicy(options.config);
  const inspect = (input: OwnerProjectRequest, forPull = false): OwnerProjectAccess => {
    try {
      const { actor, sessionId, bindingId } = input;
      const owner = currentOwnerSnapshot(path.join(root, 'data/permissions.json'), actor);
      if (!owner || signal.aborted || !sessionId || !bindingId) return { status: 'denied' };
      const binding = store.getChannelBinding('feishu', actor.chatId);
      const session = store.getSession(sessionId);
      if (!binding?.active || binding.channelType !== 'feishu' || binding.chatType !== 'p2p' || binding.chatId !== actor.chatId
        || binding.id !== bindingId || binding.codepilotSessionId !== sessionId || session?.id !== sessionId
        || !same(input.root, binding.workingDirectory) || !same(input.root, session.working_directory)) return { status: 'changed' };
      if (binding.mode !== 'code') return { status: 'mode' };
      const registry = options.config.projectRegistryPath;
      if (!registry || !fs.existsSync(registry)) return { status: 'unregistered' };
      const projects = parseProjectRegistryDocument(parseStrictJsonRecord(readBoundedIsolationFile(registry, 1024 ** 2)));
      const configPath = path.join(root, 'config.env');
      readBoundedIsolationFile(configPath, 1024 ** 2);
      const current = loadConfig({ configPath, requireExisting: true });
      if (startup !== projectPolicy(current)) return { status: 'changed' };
      if (current.codexSandboxMode === 'read-only' || process.env.CTI_CODEX_SANDBOX_MODE === 'read-only') return { status: 'restricted' };
      const match = projects.filter(p => same(p.workspaceRoot, input.root));
      if (match.length !== 1 || !match[0].enabled) return { status: 'unregistered' };
      const project = match[0];
      if (!current.registeredProjects?.some(p => p.id === project.id && digest(p) === digest(project))) return { status: 'changed' };
      if (project.accessMode !== 'read_write') return { status: 'read_only' };
      const denied = [root, path.join(os.homedir(), '.codex'), process.env.CODEX_HOME, current.memoryRepoDir, current.uploadCacheDir, ...current.projectDeniedRoots || [],
        ...projects.filter(p => !p.enabled || p.accessMode !== 'read_write').map(p => p.workspaceRoot)];
      if (denied.some(d => d && (isSameOrChildProjectPath(input.root, d) || isSameOrChildProjectPath(d, input.root)))) return { status: 'restricted' };
      assertUnredirectedPath(input.root);
      const stat = fs.lstatSync(input.root, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || !same(input.root, fs.realpathSync.native(input.root))
        || path.parse(input.root).root === path.resolve(input.root)) return { status: 'unavailable' };
      let repository: string | undefined;
      if (forPull) {
        const git = path.join(input.root, '.git');
        assertUnredirectedPath(git);
        const folder = fs.lstatSync(git, { bigint: true });
        if (!folder.isDirectory()) return { status: 'unavailable' };
        repository = createHash('sha256').update(String(folder.dev) + ':' + folder.ino + ':')
          .update(readBoundedIsolationFile(path.join(git, 'HEAD'), 512)).update('\0')
          .update(readBoundedIsolationFile(path.join(git, 'config'), 256 * 1024)).digest('hex');
      }
      return { status: 'writable', projectId: project.id, fingerprint: digest([input, startup, owner.sha256, project, repository,
        String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]) };
    } catch { return { status: 'unavailable' }; }
  };
  return {
    inspect,
    async classifyPull(text, parent) {
      let completed = false;
      const result = await collectRestrictedProviderText(options.provider, {
        sessionId: 'pull-intent-' + randomUUID(), interactionMode: 'classifier', permissionMode: 'plan',
        prompt: text, systemPrompt: '只判断用户是否现在要求快进拉取当前 Git 仓库。是则只输出 PULL，否则只输出 OTHER。不可执行操作。',
      }, 15_000, AbortSignal.any([parent, signal]), undefined, event => { if (event.type === 'result') completed = true; });
      return completed && result === 'PULL';
    },
    async pull(input, fingerprint, parent, preserveUntracked = false) {
      const abort = AbortSignal.any([parent, signal, AbortSignal.timeout(90_000)]);
      const revalidate = () => {
        const state = inspect(input, true);
        return !abort.aborted && state.status === 'writable' && state.fingerprint === fingerprint;
      };
      if (!revalidate()) return { status: 'denied' };
      const lock = randomUUID();
      if (!store.acquireSessionLock(input.sessionId, lock, 'owner-git-pull', 120)) return { status: 'busy' };
      try {
        if (!revalidate()) return { status: 'denied' };
        return await runOwnerGitPull({ root: input.root, signal: abort, revalidate, preserveUntracked });
      } finally { store.releaseSessionLock(input.sessionId, lock); }
    },
  };
}
