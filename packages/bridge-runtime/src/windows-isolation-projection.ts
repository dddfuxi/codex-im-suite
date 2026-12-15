import crypto from 'node:crypto';
import path from 'node:path';
import type { TurnWorkspacePlan } from 'claude-to-im/workspace';
import type { ToolRuntimeDefinition } from '@codex-im-suite/contracts/tool-runtimes';
import { WINDOWS_ISOLATION_PROTOCOL, WINDOWS_ISOLATION_TOOL_MAX_FILES, WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES, isWorkspaceProtectedBasename,
  type WindowsIsolationProject, type WindowsProjectionLimits, type WindowsProjectionSnapshot, type WindowsProjectionToolFile,
  type WindowsProjectionToolDirectory } from '@codex-im-suite/contracts/windows-isolation';

/** Trusted Runtime command configuration; never accepted from model JSON. */
export interface WindowsProjectedCommand {
  toolFiles: WindowsProjectionToolFile[];
  toolDirectories?: WindowsProjectionToolDirectory[];
  runtimes?: WindowsProjectedRuntime[];
  executableRelativePath: string;
  arguments: string[];
  workingMount?: number;
  workingRelativeDirectory?: string;
  limits?: WindowsProjectionLimits;
}
export interface WindowsProjectedRuntime extends Pick<ToolRuntimeDefinition, 'kind' | 'entryPoint' | 'pathDirectories'> { relativeRoot: string }
export const ISOLATED_NODE_PATH_FLAGS = ['--preserve-symlinks', '--preserve-symlinks-main'] as const;
function invalid(): never { throw new Error('windows_projection_invalid'); }
const integer = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
const text = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0')
  && Buffer.from(value, 'utf8').toString('utf8') === value;
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const identity = (value: unknown): value is string => typeof value === 'string' && /^[A-F0-9]{8}:[A-F0-9]{16}$/u.test(value);
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
      || keys.some(key => !Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}
function relative(value: unknown): value is string {
  return text(value) && value.length > 0 && value.length <= 32767 && !path.isAbsolute(value) && !value.includes(':')
    && !value.split(/[\\/]/u).some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part));
}

export function validateProjectionSnapshot(value: unknown): WindowsProjectionSnapshot {
  const snapshot = record(value, ['projectionDirectory', 'mounts', 'directories', 'files', 'totalBytes', 'sha256']);
  if (!text(snapshot.projectionDirectory) || !path.isAbsolute(snapshot.projectionDirectory) || !hash(snapshot.sha256)
      || !integer(snapshot.totalBytes, 0, 8 * 1024 ** 3) || !Array.isArray(snapshot.mounts) || snapshot.mounts.length < 1 || snapshot.mounts.length > 17
      || !Array.isArray(snapshot.files) || snapshot.files.length > 100000
      || !Array.isArray(snapshot.directories) || snapshot.directories.length + snapshot.files.length > 100000) invalid();
  const mounts = snapshot.mounts as unknown[], files = snapshot.files as unknown[];
  for (const value of mounts) {
    const mount = record(value, ['sourceDirectory', 'projectionDirectory', 'readOnly']);
    if (!text(mount.sourceDirectory) || !path.isAbsolute(mount.sourceDirectory) || !text(mount.projectionDirectory)
        || !path.isAbsolute(mount.projectionDirectory) || typeof mount.readOnly !== 'boolean') invalid();
  }
  let total = 0, previous = '';
  const unique = new Set<string>();
  const key = (value: string) => value.replaceAll('/', '\\').toLowerCase();
  for (const directory of snapshot.directories) {
    if (!relative(directory) || unique.has(key(directory)) || (previous && previous >= directory)) invalid();
    unique.add(key(directory)); previous = directory;
  }
  const directoryNames = new Set(unique);
  for (const directory of snapshot.directories as string[]) {
    const parts = key(directory).split('\\'); parts.pop();
    if (parts.length && !directoryNames.has(parts.join('\\'))) invalid();
  }
  previous = '';
  for (const value of files) {
    const file = record(value, ['relativePath', 'bytes', 'sha256', 'sourceIdentity', 'projectionIdentity']);
    if (!relative(file.relativePath) || !integer(file.bytes, 0, 8 * 1024 ** 3) || !hash(file.sha256)
        || !identity(file.sourceIdentity) || !identity(file.projectionIdentity) || file.sourceIdentity === file.projectionIdentity
        || unique.has(key(file.relativePath)) || (previous && previous >= file.relativePath)) invalid();
    const parent = key(file.relativePath).split('\\').slice(0, -1).join('\\');
    if (!directoryNames.has(parent)) invalid();
    unique.add(key(file.relativePath)); previous = file.relativePath; total += file.bytes;
  }
  if (total !== snapshot.totalBytes || !Number.isSafeInteger(total)) invalid();
  const result = snapshot as unknown as WindowsProjectionSnapshot;
  if (projectionSnapshotDigest(result) !== result.sha256) invalid();
  return result;
}

export function projectionSnapshotDigest(snapshot: Pick<WindowsProjectionSnapshot, 'mounts' | 'directories' | 'files' | 'totalBytes'>): string {
  const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
  const parts = ['cti-workspace-projection/v2', String(snapshot.mounts.length)];
  for (const mount of snapshot.mounts) parts.push(b64(mount.sourceDirectory), b64(mount.projectionDirectory), mount.readOnly ? '1' : '0');
  parts.push(String(snapshot.directories.length));
  for (const directory of snapshot.directories) parts.push(b64(directory));
  parts.push(String(snapshot.files.length));
  for (const file of snapshot.files) parts.push(b64(file.relativePath), String(file.bytes), file.sha256, file.sourceIdentity, file.projectionIdentity);
  parts.push(String(snapshot.totalBytes));
  return crypto.createHash('sha256').update(parts.join('\n'), 'ascii').digest('hex');
}

export function buildProjectionRequest(requestId: string, plan: TurnWorkspacePlan, command: WindowsProjectedCommand): WindowsIsolationProject {
  const limits = command.limits ?? { maxEntries: 10000, maxBytes: 512 * 1024 ** 2, maxFileBytes: 128 * 1024 ** 2, maxDepth: 64 };
  if (!relative(command.executableRelativePath) || !Array.isArray(command.toolFiles) || command.toolFiles.length < 1 || command.toolFiles.length > WINDOWS_ISOLATION_TOOL_MAX_FILES
      || !Array.isArray(command.arguments) || command.arguments.length > 1024 || command.arguments.some(arg => !text(arg))
      || !integer(command.workingMount ?? 0, 0, plan.temporaryMounts.length)
      || (command.workingRelativeDirectory !== undefined && !relative(command.workingRelativeDirectory))
      || !integer(limits.maxEntries, 1, 100000) || !integer(limits.maxBytes, 1, 8 * 1024 ** 3)
      || !integer(limits.maxFileBytes, 1, limits.maxBytes) || !integer(limits.maxDepth, 1, 128)) invalid();
  const unique = new Set<string>();
  const directories = command.toolDirectories ?? [];
  if (!Array.isArray(directories) || directories.length > WINDOWS_ISOLATION_TOOL_MAX_DIRECTORIES) invalid();
  const directoryNames = new Set<string>();
  for (const directory of directories) {
    record(directory, ['sourcePath', 'relativePath', 'expectedEntriesSha256']);
    if (!text(directory.sourcePath) || !path.isAbsolute(directory.sourcePath) || !relative(directory.relativePath)
        || directory.relativePath.length > 512 || !hash(directory.expectedEntriesSha256)
        || directoryNames.has(directory.relativePath.replaceAll('/', '\\').toLowerCase())) invalid();
    directoryNames.add(directory.relativePath.replaceAll('/', '\\').toLowerCase());
  }
  for (const tool of command.toolFiles) {
    record(tool, ['sourcePath', 'relativePath', 'expectedSha256']);
    if (!text(tool.sourcePath) || !path.isAbsolute(tool.sourcePath) || !relative(tool.relativePath) || tool.relativePath.length > 512 || !hash(tool.expectedSha256)
        || unique.has(tool.relativePath.replaceAll('/', '\\').toLowerCase()) || directoryNames.has(tool.relativePath.replaceAll('/', '\\').toLowerCase())) invalid();
    unique.add(tool.relativePath.replaceAll('/', '\\').toLowerCase());
  }
  for (const name of [...unique, ...directoryNames]) {
    const parts = name.split('\\'); parts.pop();
    while (parts.length) { if (unique.has(parts.join('\\'))) invalid(); parts.pop(); }
    if (name.split('\\').length > limits.maxDepth) invalid();
  }
  if (!unique.has(command.executableRelativePath.replaceAll('/', '\\').toLowerCase())) invalid();
  return { protocol: WINDOWS_ISOLATION_PROTOCOL, type: 'project', requestId,
    mounts: [plan.primaryWorkspace, ...plan.temporaryMounts].map(mount => ({ sourceDirectory: mount.path, readOnly: mount.accessMode === 'read_only' })),
    deniedRoots: plan.deniedRoots.map(root => root.path), toolFiles: structuredClone(command.toolFiles),
    toolDirectories: structuredClone(directories), limits: { ...limits } };
}

export function bindProjectionCommand(snapshot: WindowsProjectionSnapshot, request: WindowsIsolationProject, command: WindowsProjectedCommand) {
  if (snapshot.mounts.length !== request.mounts.length) invalid();
  snapshot.mounts.forEach((mount, index) => {
    const expected = request.mounts[index];
    if (!same(mount.sourceDirectory, expected.sourceDirectory) || mount.readOnly !== expected.readOnly
        || !same(mount.projectionDirectory, path.join(snapshot.projectionDirectory, index === 0 ? 'primary' : `mount-${String(index).padStart(2, '0')}`))) invalid();
  });
  if (snapshot.totalBytes > request.limits.maxBytes || snapshot.files.length + snapshot.directories.length > request.limits.maxEntries) invalid();
  const key = (name: string) => name.replaceAll('/', '\\').toLowerCase();
  const permittedBinDirectories = new Set(['bin']);
  for (const name of [...request.toolFiles.map(file => file.relativePath), ...request.toolDirectories.map(directory => directory.relativePath + '/_')]) {
    const parts = ['bin', ...key(name).split('\\')]; parts.pop();
    while (parts.length) { permittedBinDirectories.add(parts.join('\\')); parts.pop(); }
  }
  const actualDirectories = new Set(snapshot.directories.map(key));
  const expectedTools = new Map(request.toolFiles.map(file => [key(file.relativePath), file]));
  const actualFiles = new Map(snapshot.files.map(file => [key(file.relativePath), file]));
  for (const expected of ['home', ...permittedBinDirectories, ...snapshot.mounts.map(mount => key(path.relative(snapshot.projectionDirectory, mount.projectionDirectory)))]) {
    if (!actualDirectories.has(expected)) invalid();
  }
  for (const directory of snapshot.directories) {
    const [root, ...rest] = directory.split(/[\\/]/u);
    if (rest.length > request.limits.maxDepth) invalid();
    if (root === 'bin') { if (!permittedBinDirectories.has(key(directory))) invalid(); }
    else if (root === 'home') { if (rest.length) invalid(); }
    else if (!snapshot.mounts.some(mount => same(mount.projectionDirectory, path.join(snapshot.projectionDirectory, root)))
        || rest.some(isWorkspaceProtectedBasename)) invalid();
  }
  for (const file of snapshot.files) {
    const [root, ...rest] = file.relativePath.split(/[\\/]/u);
    if (root !== 'bin' && root !== 'home' && rest.some(isWorkspaceProtectedBasename)) invalid();
    if (file.bytes > request.limits.maxFileBytes || rest.length === 0) invalid();
    if (root === 'bin') {
      const tool = expectedTools.get(key(rest.join('\\')));
      if (!tool || tool.expectedSha256 !== file.sha256) invalid();
    } else if (!snapshot.mounts.some(mount => same(mount.projectionDirectory, path.join(snapshot.projectionDirectory, root)))) invalid();
  }
  for (const tool of request.toolFiles) {
    if (actualFiles.get(key('bin/' + tool.relativePath))?.sha256 !== tool.expectedSha256) invalid();
  }
  const workingMount = snapshot.mounts[command.workingMount ?? 0];
  const home = path.join(snapshot.projectionDirectory, 'home');
  const bin = path.join(snapshot.projectionDirectory, 'bin'), pathDirectories = [bin];
  const environment: Record<string, string> = { SystemRoot: process.env.SystemRoot || 'C:\\Windows', HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, PATH: bin };
  // Projected CMD can launch the projected Node. Its loader must not walk
  // host volume ancestors. Use fixed options; never import host NODE_OPTIONS.
  if (command.executableRelativePath.toLowerCase() === 'cmd.exe' && actualFiles.has(key('bin/node.exe'))) {
    environment.NODE_OPTIONS = ISOLATED_NODE_PATH_FLAGS.join(' ');
  }
  const kinds = new Set<string>();
  if (command.runtimes !== undefined && (!Array.isArray(command.runtimes) || command.runtimes.length > 16)) invalid();
  for (const runtime of command.runtimes || []) {
    record(runtime, ['kind', 'relativeRoot', 'entryPoint', 'pathDirectories']);
    if (!['git', 'python', 'executable'].includes(runtime.kind) || !relative(runtime.relativeRoot) || !relative(runtime.entryPoint)
        || !Array.isArray(runtime.pathDirectories) || !runtime.pathDirectories.length || runtime.pathDirectories.length > 16
        || !actualFiles.has(key('bin/' + runtime.relativeRoot + '/' + runtime.entryPoint))
        || (runtime.kind !== 'executable' && kinds.has(runtime.kind))) invalid();
    const root = path.join(bin, runtime.relativeRoot); kinds.add(runtime.kind);
    for (const directory of runtime.pathDirectories) {
      if (directory !== '.' && !relative(directory)) invalid();
      const mapped = path.join(root, directory);
      if (!actualDirectories.has(key(path.relative(snapshot.projectionDirectory, mapped)))) invalid();
      pathDirectories.push(mapped);
    }
    if (runtime.kind === 'python') Object.assign(environment, { PYTHONHOME: root, PYTHONNOUSERSITE: '1', PYTHONSAFEPATH: '1',
      PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
    if (runtime.kind === 'git') Object.assign(environment, { GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_SYSTEM: path.join(home, 'git-system-disabled'), GIT_CONFIG_GLOBAL: path.join(home, 'git-global-disabled'),
      // An elevated Host can create the private mount as BUILTIN\Administrators.
      // Trust exactly this verified projection mount in this process, not a host path or wildcard.
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: workingMount.projectionDirectory.replaceAll('\\', '/') });
  }
  environment.PATH = [...new Set(pathDirectories)].join(path.delimiter);
  return { executable: path.join(snapshot.projectionDirectory, 'bin', command.executableRelativePath), arguments: [...command.arguments],
    workingDirectory: path.join(workingMount.projectionDirectory, command.workingRelativeDirectory ?? ''),
    environment };
}
