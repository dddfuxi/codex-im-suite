import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isSameOrChildProjectPath,
  isWorkspaceProtectedBasename,
  parseProjectRegistryDocument,
  type RegisteredProject,
} from '@codex-im-suite/contracts';
import type { BridgeStore } from './host.js';
import { isPathWithinAllowedRoots, splitWorkspacePathList, validateWorkingDirectory } from './security/validators.js';

type Settings = Pick<BridgeStore, 'getSetting'>;

function deniedRoots(store: Settings): string[] {
  return [
    process.env.CTI_HOME || path.join(os.homedir(), '.claude-to-im'),
    process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    store.getSetting('bridge_memory_repo_dir'),
    store.getSetting('bridge_upload_cache_dir'),
    ...splitWorkspacePathList(store.getSetting('bridge_project_denied_roots')),
  ].filter((item): item is string => !!item);
}

/** Read the Runtime's merged, versioned catalog, never a directory listing or a second registry file. */
export function readWorkspaceRegistry(store: Settings): RegisteredProject[] {
  const json = store.getSetting('bridge_project_registry_json');
  return json ? parseProjectRegistryDocument(JSON.parse(json), { deniedRoots: deniedRoots(store) }) : [];
}

export type WorkspaceAvailability = 'available' | 'unavailable' | 'restricted';

/** Switching never follows a redirected project root, even when the new destination exists. */
export function inspectWorkspaceRoot(root: string): WorkspaceAvailability {
  if (!validateWorkingDirectory(root) || root.split(/[\\/]/u).some(isWorkspaceProtectedBasename)) return 'restricted';
  try {
    if (!fs.statSync(root).isDirectory()) return 'unavailable';
    if (path.relative(root, fs.realpathSync.native(root)) !== '') return 'restricted';
    fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK);
    return 'available';
  } catch {
    return 'unavailable';
  }
}

// A structured project can be outside the legacy roots. Admit exactly that registered
// directory, never its siblings, a disabled record, or an arbitrary descendant.
export function permitsBoundWorkspace(store: Settings, directory: string): boolean {
  if (!directory || !validateWorkingDirectory(directory)) return false;
  const legacy = splitWorkspacePathList(store.getSetting('bridge_allowed_workspace_roots'));
  try {
    if (deniedRoots(store).some(root => isSameOrChildProjectPath(directory, root))) return false;
    const projects = readWorkspaceRegistry(store);
    const exact = projects.find(project => path.relative(directory, project.workspaceRoot) === '');
    if (exact) return exact.enabled && inspectWorkspaceRoot(exact.workspaceRoot) === 'available';
    if (projects.some(project => isSameOrChildProjectPath(directory, project.workspaceRoot))) return false;
    // An absent upper bound was historically unrestricted for embedders without a registry.
    return (legacy.length > 0 || !projects.length) && isPathWithinAllowedRoots(directory, legacy);
  } catch {
    return false;
  }
}
