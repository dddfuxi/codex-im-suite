import fs from 'node:fs';
import path from 'node:path';
import { findRegisteredProjectForPath, isAbsoluteProjectPath } from '@codex-im-suite/contracts';
import { getWorkspacePlanRoots, resolveTurnWorkspacePlan, type TurnWorkspacePlan } from 'claude-to-im/workspace';
import type { BridgeStore } from 'claude-to-im/host';
import { CODEX_HOME, CTI_HOME, type Config } from './config.js';
import { getWorkspacePathError } from './workspace-path-access.js';
import type { WorkflowRun } from './workflow-status.js';

export type WorkflowRecoveryWorkspaceResult =
  | { ok: true; workspacePlan: TurnWorkspacePlan }
  | { ok: false; error: string };

/** Recovery is a new admission, never a restoration of expired directory grants. */
export function resolveWorkflowRecoveryWorkspace(options: {
  run: Pick<WorkflowRun, 'sessionId' | 'recovery'>;
  store: Pick<BridgeStore, 'getSession'>;
  loadCurrentConfig: () => Config;
}): WorkflowRecoveryWorkspaceResult {
  const blocked = (): WorkflowRecoveryWorkspaceResult => ({
    ok: false, error: '恢复工作区不可用或权限已变化，请在当前项目会话中重新发起请求。',
  });
  try {
    // Reload the registry and configuration for every attempt, including retries
    // in a daemon that has been running since before the registry was edited.
    const config = options.loadCurrentConfig();
    const saved = options.run.recovery?.input?.workingDirectory?.trim();
    const bound = options.store.getSession(options.run.sessionId)?.working_directory?.trim();
    if (!saved || !bound || !isAbsoluteProjectPath(saved) || !isAbsoluteProjectPath(bound)) return blocked();
    const projects = config.registeredProjects || [];
    const allProjects = projects.map((project) => ({ ...project, enabled: true }));
    const savedProject = findRegisteredProjectForPath(allProjects, saved);
    const boundProject = findRegisteredProjectForPath(allProjects, bound);
    if (!savedProject || !boundProject || savedProject.id !== boundProject.id
      || !projects.find((project) => project.id === boundProject.id)?.enabled) return blocked();
    const normalize = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (normalize(saved) !== normalize(bound)) return blocked();
    const deniedPaths = [
      process.env.CTI_HOME?.trim() || CTI_HOME,
      process.env.CODEX_HOME?.trim() || CODEX_HOME,
      ...(config.memoryRepoDir ? [config.memoryRepoDir] : []),
      ...(config.uploadCacheDir ? [config.uploadCacheDir] : []),
      ...(config.projectDeniedRoots || []),
    ];
    const access = { allowedRoots: [boundProject.workspaceRoot], deniedRoots: deniedPaths };
    if (getWorkspacePathError(bound, access) || !fs.statSync(bound).isDirectory()) return blocked();
    const kind = options.run.recovery?.input?.executionRequirement?.kind;
    // Legacy inputs without a requirement cannot prove that writes are unnecessary.
    const requiresWrite = kind !== 'none' && kind !== 'local_read_required';
    const plan = resolveTurnWorkspacePlan({
      prompt: '', // Historical paths cannot renew temporary mounts from an earlier turn.
      currentWorkingDirectory: bound,
      registeredProjects: projects,
      deniedRoots: deniedPaths.map((value) => ({ path: value, reason: 'recovery denied root' })),
      requiresWrite,
    });
    if (plan.primaryWorkspace.projectId !== boundProject.id || plan.temporaryMounts.length > 0
      || normalize(plan.primaryWorkspace.path) !== normalize(saved)) return blocked();
    for (const root of getWorkspacePlanRoots(plan)) {
      if (getWorkspacePathError(root, access) || !fs.statSync(root).isDirectory()) return blocked();
    }
    return { ok: true, workspacePlan: plan };
  } catch {
    // Filesystem/config/registry failures must not leak paths or select a fallback project.
    return blocked();
  }
}
