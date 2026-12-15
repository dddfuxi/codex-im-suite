import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  parseArtifactPromotionRequest,
  type ArtifactPromotionRequest,
  type ArtifactPromotionResult,
  type ArtifactSource,
  type RegisteredProject,
  type TurnArtifactManifestV1,
  type TurnArtifactRecord,
} from '@codex-im-suite/contracts';
import {
  ensureTurnDirectory,
  resolveTurnDirectory,
  TURN_STORAGE_METADATA_BASENAMES,
  writeAtomicProjection,
  type TurnScope,
} from './session-scratch.js';
import { assertUnredirectedPath } from './isolation-lease.js';
import { isWorkspaceProtectedBasename } from '@codex-im-suite/contracts/windows-isolation';
import { parseStrictJsonRecord } from '../strict-json-record.js';
import { getWorkspacePathError, getWorkspacePathPolicyError, type WorkspacePathAccess } from '../workspace-path-access.js';

export interface ArtifactStoreOptions {
  artifactRoot: string;
  scratchRoot: string;
  registeredProjects: readonly RegisteredProject[];
  deniedRoots?: readonly string[];
}

export interface RegisterArtifactsInput extends TurnScope {
  files: Array<{ filePath: string; mediaType?: string; expected?: { sha256: string; sizeBytes: number } }>;
  source: ArtifactSource;
}

const MANIFEST_NAME = '产物清单.json';
const MANIFEST_MARKDOWN_NAME = '产物清单.md';
const PROMOTION_LEDGER_NAME = '提升记录.jsonl';
const PROMOTION_MARKDOWN_NAME = '提升记录.md';
const WRITE_LOCK_NAME = '.artifact-write.lock';
export const ARTIFACT_DENIED_BASENAMES: ReadonlySet<string> = new Set([
  ...TURN_STORAGE_METADATA_BASENAMES,
  MANIFEST_NAME, MANIFEST_MARKDOWN_NAME, PROMOTION_LEDGER_NAME, PROMOTION_MARKDOWN_NAME, WRITE_LOCK_NAME,
].map(name => name.toLowerCase()));

/** Executor-selected outputs; never inspect raw tool replies or stdout here. */
export function getJsonToolArtifactPaths(tool: string, data: unknown): string[] {
  if (tool !== 'mcp_call' && tool !== 'unity_mcp_execute_code' && tool !== 'shell_artifact') return [];
  const outputs = (data as { artifacts?: unknown } | undefined)?.artifacts;
  return Array.isArray(outputs)
    ? outputs.slice(0, 12).filter((file): file is string => typeof file === 'string' && path.isAbsolute(file))
    : [];
}

/** Candidate admission only; registration and delivery still recheck bytes. */
export function isAdmittedArtifactSource(file: string, access: WorkspacePathAccess): boolean {
  try {
    const policy = { ...access, deniedBasenames: ARTIFACT_DENIED_BASENAMES };
    if (!path.isAbsolute(file) || getWorkspacePathPolicyError(file, policy)) return false;
    assertUnredirectedPath(file);
    if (getWorkspacePathError(file, policy)) return false;
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.nlink === 1;
  } catch { return false; }
}

function commitMachineAndHumanProjection(input: {
  machinePath: string;
  machineContent: string;
  humanPath: string;
  humanContent: string;
}): void {
  writeAtomicProjection(input);
}

function escapeMarkdownCell(value: unknown): string {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ');
}

function renderArtifactManifestMarkdown(manifest: TurnArtifactManifestV1): string {
  const lines = [
    '# 回合产物清单',
    '',
    '> 此文件由 Artifact Store 根据 `产物清单.json` 自动生成；请勿手工修改。',
    '',
    `- 会话：${manifest.sessionId}`,
    `- 回合：${manifest.turnId}`,
    `- 更新时间：${manifest.generatedAt}`,
    '',
    '| 产物 ID | 文件 | 相对路径 | 大小（字节） | SHA-256 | 来源 |',
    '|---|---|---|---:|---|---|',
  ];
  for (const artifact of manifest.artifacts) {
    const source = [artifact.source.kind, artifact.source.toolName, artifact.source.toolUseId].filter(Boolean).join(' / ');
    lines.push(`| ${escapeMarkdownCell(artifact.id)} | ${escapeMarkdownCell(artifact.fileName)} | ${escapeMarkdownCell(artifact.relativePath)} | ${artifact.sizeBytes} | ${artifact.sha256} | ${escapeMarkdownCell(source)} |`);
  }
  if (manifest.artifacts.length === 0) lines.push('| 暂无 |  |  | 0 |  |  |');
  return `${lines.join('\n')}\n`;
}

function parsePromotionLedger(content: string): ArtifactPromotionResult[] {
  return content.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).map((line) => {
    const parsed = JSON.parse(line) as ArtifactPromotionResult;
    if (parsed.ok !== true || !parsed.artifactId || !parsed.targetProjectId || !parsed.targetPath) {
      throw new Error('artifact_promotion_ledger_corrupt');
    }
    return parsed;
  });
}

function renderPromotionMarkdown(records: ArtifactPromotionResult[]): string {
  const lines = [
    '# 产物提升记录',
    '',
    '> 此文件由 Artifact Store 根据 `提升记录.jsonl` 自动生成；请勿手工修改。',
    '',
    '| 时间 | 产物 ID | 目标项目 | 目标路径 | SHA-256 |',
    '|---|---|---|---|---|',
  ];
  for (const record of records) {
    lines.push(`| ${record.promotedAt} | ${record.artifactId} | ${record.targetProjectId} | ${escapeMarkdownCell(record.targetPath.replace(/\\/gu, '/'))} | ${record.sha256} |`);
  }
  if (records.length === 0) lines.push('| 暂无 |  |  |  |  |');
  return `${lines.join('\n')}\n`;
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function sha256File(filePath: string, expectedBytes?: number): string {
  if (expectedBytes !== undefined) {
    const descriptor = fs.openSync(filePath, 'r');
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== expectedBytes) throw new Error('artifact_source_changed');
      const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
      for (let left = expectedBytes; left > 0;) {
        const bytes = fs.readSync(descriptor, buffer, 0, Math.min(left, buffer.length), null);
        if (!bytes) throw new Error('artifact_source_changed');
        hash.update(buffer.subarray(0, bytes)); left -= bytes;
      }
      if (fs.readSync(descriptor, buffer, 0, 1, null)) throw new Error('artifact_source_changed');
      return hash.digest('hex');
    } finally { fs.closeSync(descriptor); }
  }
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function safeFileName(filePath: string): string {
  const base = path.basename(filePath).normalize('NFKC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/_{2,}/gu, '_')
    .replace(/^\.+|\.+$/gu, '')
    .slice(0, 120);
  return base || 'artifact.bin';
}

function inferMediaType(filePath: string): string | undefined {
  const extension = path.extname(filePath).toLowerCase();
  return ({
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.json': 'application/json', '.pdf': 'application/pdf', '.zip': 'application/zip', '.txt': 'text/plain', '.md': 'text/markdown',
  } as Record<string, string>)[extension];
}

function readManifest(manifestPath: string, scope: TurnScope, mustExistBounded = false): TurnArtifactManifestV1 {
  if (!mustExistBounded && !fs.existsSync(manifestPath)) {
    return {
      schema: 'codex-im-suite/turn-artifacts/v1',
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      generatedAt: new Date().toISOString(),
      artifacts: [],
    };
  }
  try {
    let parsed: TurnArtifactManifestV1;
    if (mustExistBounded) {
      assertUnredirectedPath(manifestPath);
      const descriptor = fs.openSync(manifestPath, 'r');
      try {
        const stat = fs.fstatSync(descriptor);
        const limit = 1024 * 1024;
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('invalid');
        const bytes = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < bytes.length) {
          const read = fs.readSync(descriptor, bytes, length, bytes.length - length, null);
          if (!read) break;
          length += read;
        }
        if (length > limit || length !== stat.size) throw new Error('invalid');
        parsed = parseStrictJsonRecord(bytes.subarray(0, length)) as unknown as TurnArtifactManifestV1;
      } finally {
        fs.closeSync(descriptor);
      }
    } else {
      parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as TurnArtifactManifestV1;
    }
    if (
      parsed.schema !== 'codex-im-suite/turn-artifacts/v1'
      || parsed.sessionId !== scope.sessionId
      || parsed.turnId !== scope.turnId
      || !Array.isArray(parsed.artifacts)
    ) throw new Error('invalid');
    return parsed;
  } catch {
    throw new Error('artifact_manifest_corrupt');
  }
}

function withManifestLock<T>(turnDirectory: string, action: () => T): T {
  const lockPath = path.join(turnDirectory, WRITE_LOCK_NAME);
  let descriptor: number;
  try {
    descriptor = fs.openSync(lockPath, 'wx');
  } catch {
    throw new Error('artifact_store_locked');
  }
  try {
    return action();
  } finally {
    try { fs.closeSync(descriptor); } catch { /* already closed */ }
    try { fs.unlinkSync(lockPath); } catch { /* lock cleanup is best effort */ }
  }
}

function makeArtifactId(scope: TurnScope, relativePath: string, digest: string): string {
  const value = `${scope.sessionId}\0${scope.turnId}\0${relativePath}\0${digest}`;
  return `artifact-${crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24)}`;
}

function assertNoSymlinkPath(root: string, targetParent: string): void {
  const resolvedRoot = path.resolve(root);
  const relative = path.relative(resolvedRoot, path.resolve(targetParent));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('artifact_target_outside_project');
  let current = resolvedRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (!fs.existsSync(current)) continue;
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('artifact_target_symlink_denied');
  }
}

export class ArtifactStore {
  readonly artifactRoot: string;
  readonly scratchRoot: string;
  private readonly registeredProjects: readonly RegisteredProject[];
  private readonly deniedRoots: readonly string[];

  constructor(options: ArtifactStoreOptions) {
    this.artifactRoot = path.resolve(options.artifactRoot);
    this.scratchRoot = path.resolve(options.scratchRoot);
    this.registeredProjects = options.registeredProjects;
    this.deniedRoots = (options.deniedRoots || []).map((item) => path.resolve(item));
  }

  getArtifactDirectory(scope: TurnScope): string {
    return ensureTurnDirectory(this.artifactRoot, scope, 'artifact');
  }

  getScratchDirectory(scope: TurnScope): string {
    return ensureTurnDirectory(this.scratchRoot, scope, 'scratch');
  }

  /** Require a registered tool receipt for a caller-selected path in this turn. */
  getToolResultHash(scope: TurnScope, filePath: string, toolName: string): string {
    const directory = resolveTurnDirectory(this.artifactRoot, scope);
    const manifest = readManifest(path.join(directory, MANIFEST_NAME), scope, true);
    const pathsEqual = (value: string) => path.relative(filePath, value) === '';
    const matches = manifest.artifacts.filter(record => record?.source?.toolName === toolName
      && typeof record.filePath === 'string' && pathsEqual(record.filePath));
    if (matches.length !== 1) throw new Error('artifact_receipt_invalid');
    const [receipt] = this.resolveTimeoutArtifacts(scope, [matches[0].id]);
    if (!pathsEqual(receipt.filePath)) throw new Error('artifact_receipt_invalid');
    return receipt.sha256;
  }

  /** Resolve opaque receipts from exactly this turn; never scan other manifests. */
  resolveTimeoutArtifacts(scope: TurnScope, ids: readonly string[]): Array<{ filePath: string; sha256: string }> {
    if (!ids.length || ids.length > 12 || new Set(ids).size !== ids.length
      || ids.some((id) => !/^artifact-[a-f0-9]{24}$/u.test(id))) throw new Error('timeout_artifact_selection_invalid');
    const directory = resolveTurnDirectory(this.artifactRoot, scope);
    const manifestPath = path.join(directory, MANIFEST_NAME);
    const manifest = readManifest(manifestPath, scope, true);
    const seenPaths = new Set<string>();
    return ids.map((id) => {
      const matches = manifest.artifacts.filter((record) => record?.id === id);
      const record = matches[0];
      if (matches.length !== 1 || record.sessionId !== scope.sessionId || record.turnId !== scope.turnId
        || record.source?.kind !== 'tool_result' || !record.source.toolUseId || !record.source.toolName
        || !/^[a-f0-9]{64}$/u.test(record.sha256) || typeof record.filePath !== 'string'
        || !path.isAbsolute(record.filePath)) throw new Error('timeout_artifact_receipt_invalid');
      const filePath = path.resolve(record.filePath);
      const relative = path.relative(directory, filePath).replace(/\\/gu, '/');
      const pathKey = process.platform === 'win32' ? relative.toLowerCase() : relative;
      if (!relative || !isPathInside(directory, filePath) || record.relativePath !== relative || record.fileName !== path.basename(filePath)
        || relative.split('/').some((part) => isWorkspaceProtectedBasename(part) || ARTIFACT_DENIED_BASENAMES.has(part.toLowerCase())) || seenPaths.has(pathKey)
        || makeArtifactId(scope, relative, record.sha256) !== id) throw new Error('timeout_artifact_receipt_invalid');
      assertUnredirectedPath(filePath);
      const file = fs.lstatSync(filePath);
      if (!file.isFile() || file.nlink !== 1 || file.size !== record.sizeBytes) throw new Error('timeout_artifact_receipt_invalid');
      seenPaths.add(pathKey);
      return { filePath, sha256: record.sha256 };
    });
  }

  registerArtifacts(input: RegisterArtifactsInput): TurnArtifactRecord[] {
    const turnDirectory = this.getArtifactDirectory(input);
    return withManifestLock(turnDirectory, () => {
      const manifestPath = path.join(turnDirectory, MANIFEST_NAME);
      const markdownPath = path.join(turnDirectory, MANIFEST_MARKDOWN_NAME);
      const manifest = readManifest(manifestPath, input);
      const records: TurnArtifactRecord[] = [];
      const createdManagedPaths: string[] = [];
      try {
        for (const file of input.files) {
          const sourcePath = path.resolve(file.filePath);
          const blocked = (file: string) => file.split(path.sep).some(name => isWorkspaceProtectedBasename(name) || ARTIFACT_DENIED_BASENAMES.has(name.toLowerCase()));
          if (blocked(sourcePath) || !fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()
            || fs.lstatSync(sourcePath).isSymbolicLink() || blocked(fs.realpathSync.native(sourcePath))) {
            throw new Error('artifact_source_invalid');
          }
          if (file.expected) assertUnredirectedPath(sourcePath);
          const digest = sha256File(sourcePath, file.expected?.sizeBytes);
          if (file.expected && digest !== file.expected.sha256) throw new Error('artifact_source_changed');
          let managedPath = sourcePath;
          if (!isPathInside(turnDirectory, sourcePath)) {
            managedPath = path.join(turnDirectory, `${digest.slice(0, 12)}-${safeFileName(sourcePath)}`);
            if (!fs.existsSync(managedPath)) {
              const temporaryPath = `${managedPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
              try {
                fs.copyFileSync(sourcePath, temporaryPath, fs.constants.COPYFILE_EXCL);
                if (file.expected && sha256File(temporaryPath, file.expected.sizeBytes) !== digest) throw new Error('artifact_source_changed');
                fs.renameSync(temporaryPath, managedPath);
                createdManagedPaths.push(managedPath);
              } finally {
                if (fs.existsSync(temporaryPath)) {
                  try { fs.unlinkSync(temporaryPath); } catch { /* 原始错误优先 */ }
                }
              }
            } else if (sha256File(managedPath, file.expected?.sizeBytes) !== digest) {
              throw new Error('artifact_target_collision');
            }
          } else {
            assertNoSymlinkPath(turnDirectory, path.dirname(sourcePath));
          }
          const relativePath = path.relative(turnDirectory, managedPath).replace(/\\/gu, '/');
          const record: TurnArtifactRecord = {
            id: makeArtifactId(input, relativePath, digest),
            sessionId: input.sessionId,
            turnId: input.turnId,
            fileName: path.basename(managedPath),
            relativePath,
            filePath: managedPath,
            ...(file.mediaType || inferMediaType(managedPath) ? { mediaType: file.mediaType || inferMediaType(managedPath) } : {}),
            sizeBytes: fs.statSync(managedPath).size,
            sha256: digest,
            source: input.source,
            createdAt: new Date().toISOString(),
          };
          const existingIndex = manifest.artifacts.findIndex((item) => item.id === record.id);
          if (existingIndex >= 0) manifest.artifacts[existingIndex] = record;
          else manifest.artifacts.push(record);
          records.push(record);
        }
        manifest.generatedAt = new Date().toISOString();
        commitMachineAndHumanProjection({
          machinePath: manifestPath,
          machineContent: `${JSON.stringify(manifest, null, 2)}\n`,
          humanPath: markdownPath,
          humanContent: renderArtifactManifestMarkdown(manifest),
        });
        return records;
      } catch (error) {
        for (const filePath of createdManagedPaths) {
          try { fs.unlinkSync(filePath); } catch { /* 事务回滚尽力完成 */ }
        }
        throw error;
      }
    });
  }

  promoteArtifact(rawRequest: ArtifactPromotionRequest): ArtifactPromotionResult {
    const request = parseArtifactPromotionRequest(rawRequest);
    const project = this.registeredProjects.find((item) => item.enabled && item.id === request.targetProjectId);
    if (!project) throw new Error('artifact_target_project_not_found');
    if (project.accessMode !== 'read_write') throw new Error('project_read_only');
    if (this.deniedRoots.some((root) => isPathInside(root, project.workspaceRoot))) throw new Error('artifact_target_project_denied');
    const found = this.findArtifact(request.artifactId);
    if (!found) throw new Error('artifact_not_found');
    const { turnDirectory } = found;
    return withManifestLock(turnDirectory, () => {
      const artifact = this.readArtifactFromTurn(turnDirectory, request.artifactId);
      if (!artifact) throw new Error('artifact_not_found');
      const actualDigest = sha256File(artifact.filePath);
      if (
        actualDigest !== artifact.sha256
        || makeArtifactId(artifact, artifact.relativePath, actualDigest) !== artifact.id
        || (request.expectedSha256 && request.expectedSha256 !== actualDigest)
      ) {
        throw new Error('artifact_hash_mismatch');
      }
      const targetPath = path.resolve(project.workspaceRoot, ...request.targetRelativePath.split('/'));
      if (!isPathInside(project.workspaceRoot, targetPath)) throw new Error('artifact_target_outside_project');
      if (this.deniedRoots.some((root) => isPathInside(root, targetPath))) throw new Error('artifact_target_project_denied');
      if (fs.existsSync(targetPath)) throw new Error('artifact_target_exists');
      assertNoSymlinkPath(project.workspaceRoot, path.dirname(targetPath));
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      assertNoSymlinkPath(project.workspaceRoot, path.dirname(targetPath));
      const temporaryPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.copyFileSync(artifact.filePath, temporaryPath, fs.constants.COPYFILE_EXCL);
        fs.renameSync(temporaryPath, targetPath);
        const result: ArtifactPromotionResult = {
          ok: true,
          artifactId: artifact.id,
          targetProjectId: project.id,
          targetPath,
          sha256: actualDigest,
          promotedAt: new Date().toISOString(),
        };
        const ledgerPath = path.join(turnDirectory, PROMOTION_LEDGER_NAME);
        const markdownPath = path.join(turnDirectory, PROMOTION_MARKDOWN_NAME);
        const existing = fs.existsSync(ledgerPath) && fs.lstatSync(ledgerPath).isFile()
          ? fs.readFileSync(ledgerPath, 'utf8').trimEnd()
          : '';
        const ledgerContent = `${existing ? `${existing}\n` : ''}${JSON.stringify(result)}\n`;
        commitMachineAndHumanProjection({
          machinePath: ledgerPath,
          machineContent: ledgerContent,
          humanPath: markdownPath,
          humanContent: renderPromotionMarkdown(parsePromotionLedger(ledgerContent)),
        });
        return result;
      } catch (error) {
        if (fs.existsSync(temporaryPath)) {
          try { fs.unlinkSync(temporaryPath); } catch { /* 原始错误优先 */ }
        }
        if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isFile()) {
          try { fs.unlinkSync(targetPath); } catch { /* 原始错误优先 */ }
        }
        throw error;
      }
    });
  }

  private readArtifactFromTurn(turnDirectory: string, artifactId: string): TurnArtifactRecord | undefined {
    const manifestPath = path.join(turnDirectory, MANIFEST_NAME);
    let manifest: TurnArtifactManifestV1;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as TurnArtifactManifestV1;
      if (manifest.schema !== 'codex-im-suite/turn-artifacts/v1' || !Array.isArray(manifest.artifacts)) throw new Error('invalid');
    } catch {
      throw new Error('artifact_manifest_corrupt');
    }
    const record = manifest.artifacts.find((item) => item.id === artifactId);
    if (!record) return undefined;
    const resolvedFilePath = path.resolve(record.filePath);
    const relativePath = path.relative(turnDirectory, resolvedFilePath).replace(/\\/gu, '/');
    try {
      if (
        record.sessionId !== manifest.sessionId
        || record.turnId !== manifest.turnId
        || !isPathInside(turnDirectory, resolvedFilePath)
        || relativePath !== record.relativePath
        || !fs.existsSync(resolvedFilePath)
        || !fs.lstatSync(resolvedFilePath).isFile()
        || fs.lstatSync(resolvedFilePath).isSymbolicLink()
      ) throw new Error('invalid');
      assertNoSymlinkPath(turnDirectory, path.dirname(resolvedFilePath));
    } catch {
      throw new Error('artifact_manifest_corrupt');
    }
    return { ...record, filePath: resolvedFilePath };
  }

  private findArtifact(artifactId: string): { artifact: TurnArtifactRecord; turnDirectory: string } | undefined {
    if (!fs.existsSync(this.artifactRoot)) return undefined;
    for (const sessionEntry of fs.readdirSync(this.artifactRoot, { withFileTypes: true })) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionPath = path.join(this.artifactRoot, sessionEntry.name);
      for (const turnEntry of fs.readdirSync(sessionPath, { withFileTypes: true })) {
        if (!turnEntry.isDirectory()) continue;
        const manifestPath = path.join(sessionPath, turnEntry.name, MANIFEST_NAME);
        if (!fs.existsSync(manifestPath)) continue;
        const record = this.readArtifactFromTurn(path.dirname(manifestPath), artifactId);
        if (record) return { artifact: record, turnDirectory: path.dirname(manifestPath) };
      }
    }
    return undefined;
  }
}

export function resolveArtifactTurnDirectory(root: string, scope: TurnScope): string {
  return resolveTurnDirectory(root, scope);
}
