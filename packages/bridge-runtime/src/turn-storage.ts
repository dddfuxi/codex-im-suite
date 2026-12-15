import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type {
  ArtifactPromotionRequest,
  ArtifactPromotionResult,
  RegisteredProject,
  TurnArtifactRecord,
} from '@codex-im-suite/contracts';

import type {
  FileAttachment,
  StoredTurnFile,
  TurnStorageHost,
  TurnStorageScope,
  WorkspaceChangeActor,
  WorkspaceChangeApprovalHost,
  WorkspaceChangeSelection,
} from 'claude-to-im/host';
import { CODEX_HOME, CTI_HOME, type Config } from './config.js';
import { ArtifactStore, getJsonToolArtifactPaths, isAdmittedArtifactSource, type RegisterArtifactsInput } from './artifacts/artifact-store.js';
import { resolveProviderWorkspace } from './provider-workspace.js';
import { buildWorkspaceWritebackInputPlan, previewWorkspaceChangeSelection, validateWorkspaceRecoveryPolicy } from './artifacts/workspace-change-preview.js';
import { createWorkspaceChangeApprovalHost, type WorkspaceChangeApprovalStore } from './artifacts/workspace-change-approval.js';
import { readWorkspaceReviewPanel } from './artifacts/workspace-review-panel.js';
import { dispatchWorkspaceManualClosure, dispatchWorkspaceReconciliation, dispatchWorkspaceRecovery, dispatchWorkspaceRetentionArchive, dispatchWorkspaceTriage, dispatchWorkspaceWriteback, formatWorkspaceWritebackOutcome, inspectWorkspaceWriteback, isWorkspaceWritebackHostAvailable, readWorkspaceReconciliationIntent, readWorkspaceRecoveryIntent, readWorkspaceRetentionArchiveIntent, readWorkspaceReversalIntent, readWorkspaceUnfinishedRecoveryIntent, type WritebackApplyOutcome } from './artifacts/workspace-writeback-owner.js';
import type { TurnWorkspacePlan } from 'claude-to-im/workspace';
import { assertUnredirectedPath, createRuntimeIsolationLease, type RuntimeIsolationLease } from './artifacts/isolation-lease.js';
import { recoverInterruptedWindowsIsolation, resolveWindowsIsolationHost } from './windows-isolation-recovery.js';
import {
  normalizeTurnSegment,
  resolveDefaultTurnScratchRoot,
  resolveTurnDirectory,
  writeAtomic,
  writeAtomicProjection,
} from './artifacts/session-scratch.js';

export interface RuntimeTurnStorageOptions {
  uploadRoot: string;
  artifactRoot: string;
  scratchRoot: string;
  durableInputRoots?: string[];
  registeredProjects?: RegisteredProject[];
  projectRegistryPath?: string;
  writebackHost?: ReturnType<typeof resolveWindowsIsolationHost>;
  permissionsPath?: string;
  deniedRoots?: string[];
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!!relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function sha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function safeFileName(name: string, index: number): string {
  const base = path.basename(name || `attachment-${index + 1}.bin`)
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 120);
  return base && base !== '.' && base !== '..' ? base : `attachment-${index + 1}.bin`;
}

export function normalizeTurnStorageSegment(value: string, fallback: string): string {
  return normalizeTurnSegment(value, fallback);
}

export function resolveRuntimeTurnDirectory(root: string, scope: TurnStorageScope): string {
  return resolveTurnDirectory(root, scope);
}

function writeFileAtomic(filePath: string, data: Buffer): void {
  writeAtomic(filePath, data);
}

function escapeMarkdownCell(value: unknown): string {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ');
}

function renderInputManifestMarkdown(manifest: {
  sessionId: string;
  turnId: string;
  createdAt: string;
  files: StoredTurnFile[];
}): string {
  const lines = [
    '# 输入附件清单',
    '',
    '> 此文件由 Runtime Turn Storage 根据 `输入附件清单.json` 自动生成；请勿手工修改。',
    '',
    `- 会话：${manifest.sessionId}`,
    `- 回合：${manifest.turnId}`,
    `- 创建时间：${manifest.createdAt}`,
    '',
    '| 名称 | 类型 | 大小（字节） | SHA-256 | 受管路径 |',
    '|---|---|---:|---|---|',
  ];
  for (const file of manifest.files) {
    lines.push(`| ${escapeMarkdownCell(file.name)} | ${escapeMarkdownCell(file.type)} | ${file.size} | ${file.sha256} | ${escapeMarkdownCell(file.filePath)} |`);
  }
  if (manifest.files.length === 0) lines.push('| 暂无 |  | 0 |  |  |');
  return `${lines.join('\n')}\n`;
}

function parseToolResultContent(content: unknown): unknown {
  if (typeof content !== 'string') return content;
  const trimmed = content.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed) as unknown; } catch { return null; }
}

function collectArtifactFilePaths(value: unknown, active = false, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectArtifactFilePaths(item, active, out);
    return out;
  }
  if (typeof value === 'string') {
    if (active && path.isAbsolute(value)) out.add(path.resolve(value));
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const artifactField = /^(?:artifacts?|artifactPaths|images|files|filePath|localFiles)$/iu.test(key);
    collectArtifactFilePaths(nested, active || artifactField, out);
  }
  return out;
}

export class RuntimeTurnStorage implements TurnStorageHost {
  private readonly uploadRoot: string;
  private readonly artifactRoot: string;
  private readonly scratchRoot: string;
  private readonly durableInputRoots: string[];
  private readonly artifactStore: ArtifactStore;
  private readonly workspaceChangePreviewConfig: { registryPath?: string; deniedRoots: readonly string[] };
  private readonly workspacePermissionsPath?: string;
  private readonly workspaceChangeApprovalStore?: WorkspaceChangeApprovalStore;
  private readonly writebackHost?: ReturnType<typeof resolveWindowsIsolationHost>;
  readonly workspaceChangeApproval?: WorkspaceChangeApprovalHost;

  constructor(options: RuntimeTurnStorageOptions) {
    this.uploadRoot = path.resolve(options.uploadRoot);
    this.artifactRoot = path.resolve(options.artifactRoot);
    this.scratchRoot = path.resolve(options.scratchRoot);
    this.durableInputRoots = (options.durableInputRoots || []).map((item) => path.resolve(item));
    this.workspaceChangePreviewConfig = { registryPath: options.projectRegistryPath,
      deniedRoots: [this.uploadRoot, this.artifactRoot, this.scratchRoot, ...this.durableInputRoots, ...(options.deniedRoots || [])] };
    this.writebackHost = options.writebackHost;
    this.workspacePermissionsPath = options.permissionsPath ? path.resolve(options.permissionsPath) : undefined;
    if (this.workspacePermissionsPath) {
      const store = createWorkspaceChangeApprovalHost({
        scratchRoot: this.scratchRoot, permissionsPath: this.workspacePermissionsPath,
        preview: selection => this.previewWorkspaceChanges(selection), showWritebackCommand: !!this.writebackHost && process.platform === 'win32',
        buildInputPlan: (selection, digest) => buildWorkspaceWritebackInputPlan(selection, digest,
          { ...this.workspaceChangePreviewConfig, scratchRoot: this.scratchRoot }),
      });
      this.workspaceChangeApprovalStore = store;
      this.workspaceChangeApproval = { prepare: store.prepare, approve: store.approve,
        ...(this.writebackHost && process.platform === 'win32' ? {
          apply: async (scope, actor) => formatWorkspaceWritebackOutcome(await this.applyWorkspaceWriteback(scope, actor), scope),
          status: (scope, actor) => formatWorkspaceWritebackOutcome(this.getWorkspaceWritebackStatus(scope, actor), scope),
          prepareRecovery: (scope, actor) => isWorkspaceWritebackHostAvailable(this.writebackHost!)
            ? store.prepareRecovery(scope, actor, this.validateWorkspaceRecovery) : { text: '当前写回宿主不可用。' },
          recover: async (scope, actor) => {
            const host = this.writebackHost!;
            if (!isWorkspaceWritebackHostAvailable(host)) return { text: '当前写回宿主不可用。' };
            const claim = store.claimRecovery(scope, actor, this.validateWorkspaceRecovery);
            if (!claim) return { text: '恢复确认已失效，或当前权限、会话和事务不再匹配。本次未发起恢复。' };
            const result = await dispatchWorkspaceRecovery(host, this.getWorkspaceWritebackLease(scope), claim);
            return result.status === 'rolled_back' ? { text: '已回滚中断写回事务可核验的变更，恢复回执已保存。' }
              : result.status === 'recovery_required' && result.recovery ? formatWorkspaceWritebackOutcome(result, scope)
              : { text: `暂不能确认恢复结果。现场保留，不会自动再处理。请核对：\n/changes status ${scope.turnId} ${scope.requestId}` };
          },
          prepareReversal: (scope, actor) => isWorkspaceWritebackHostAvailable(this.writebackHost!)
            ? store.prepareRecovery(scope, actor, this.validateWorkspaceReversal, true) : { text: '当前写回宿主不可用。' },
          revert: async (scope, actor) => {
            const host = this.writebackHost!;
            if (!isWorkspaceWritebackHostAvailable(host)) return { text: '当前写回宿主不可用。' };
            const claim = store.claimRecovery(scope, actor, this.validateWorkspaceReversal, true);
            if (!claim) return { text: '撤销确认已失效，或当前权限、会话和提交回执不再匹配。本次未发起撤销。' };
            return formatWorkspaceWritebackOutcome(await dispatchWorkspaceRecovery(host, this.getWorkspaceWritebackLease(scope), claim), scope);
          },
          reconcileRecovery: async (scope, actor) => {
            const host = this.writebackHost!;
            if (!isWorkspaceWritebackHostAvailable(host)) return { text: '当前写回宿主不可用。' };
            const claim = store.readRecoveryFollowupClaim(scope, actor, this.validateWorkspaceReconciliation);
            if (!claim) return { text: '没有可核验的待发布恢复回执，或当前权限、会话和项目不匹配。现场保持不变。' };
            const result = await dispatchWorkspaceReconciliation(host, this.getWorkspaceWritebackLease(scope), claim);
            if (result.status === 'reverted') return { text: '已核验撤销结果并发布回执；本次仅对账，未写入项目。' };
            return result.status === 'rolled_back' ? { text: '已核验回滚结果并发布回执；本次仅对账，未写入项目。' }
              : { text: `回滚结果仍待核对。现场保持不变，请查：\n/changes status ${scope.turnId} ${scope.requestId}` };
          },
          inspectRecovery: async (scope, actor) => {
            const host = this.writebackHost!;
            if (!isWorkspaceWritebackHostAvailable(host)) return { text: '当前写回宿主不可用。' };
            const read = () => store.readRecoveryFollowupClaim(scope, actor, this.validateUnfinishedWorkspaceRecovery);
            const claim = read();
            if (!claim) return { text: '没有可检查的中断恢复或撤销，或当前权限、会话和项目不匹配。' };
            const result = await dispatchWorkspaceTriage(host, this.getWorkspaceWritebackLease(scope), claim);
            return result && read()?.approvalSha256 === claim.approvalSha256 ? result
              : { text: '暂不能核验工作区现场。事务可能仍在运行，或证据、权限和路径已变化；请保留原件。' };
          },
          closeRestoredRecovery: async (scope, actor) => {
            const host = this.writebackHost!;
            if (!isWorkspaceWritebackHostAvailable(host)) return { text: '当前写回宿主不可用。' };
            const claim = store.readRecoveryFollowupClaim(scope, actor, this.validateUnfinishedWorkspaceRecovery);
            if (!claim) return { text: '没有可结案的待核对事务，或当前权限、会话和项目不匹配。' };
            const outcome = await dispatchWorkspaceManualClosure(host, this.getWorkspaceWritebackLease(scope), claim, actor.messageId);
            const current = store.readWritebackClaim(scope, actor);
            return outcome.status === 'manual_restored' && current?.recoveryAuthorizationSha256 === claim.approvalSha256
              ? formatWorkspaceWritebackOutcome(outcome, scope)
              : { text: `未能确认人工恢复结案。项目没有被本命令改动，原记录继续保留；请核对：\n/changes status ${scope.turnId} ${scope.requestId}` };
          },
          archiveWorkspaceRetention: async (scope, actor) => {
            const host = this.writebackHost!;
            if (!isWorkspaceWritebackHostAvailable(host)) return { text: '当前写回宿主不可用。' };
            const read = () => store.readRecoveryFollowupClaim(scope, actor, this.validateWorkspaceRetentionArchive);
            const claim = read();
            if (!claim) return { text: '没有可归档的已结案跨卷事务，或当前权限、会话和项目不匹配。' };
            const archived = await dispatchWorkspaceRetentionArchive(host, this.getWorkspaceWritebackLease(scope), claim, actor.messageId);
            return archived && read()?.approvalSha256 === claim.approvalSha256
              ? { text: `跨卷保留目录已归档：${archived.leaf}。保留 ${archived.count} 个对象，没有删除文件；原写回和恢复记录继续留存。` }
              : { text: '暂不能确认归档。请保留目录和原回执；若中断，请用一条新的原私聊命令核对归档。' };
          },
        } : {}) };
    }
    this.artifactStore = new ArtifactStore({
      artifactRoot: this.artifactRoot,
      scratchRoot: this.scratchRoot,
      registeredProjects: options.registeredProjects || [],
      deniedRoots: options.deniedRoots,
    });
  }

  stageInputFiles(input: TurnStorageScope & { files: FileAttachment[] }): StoredTurnFile[] {
    const turnDirectory = resolveRuntimeTurnDirectory(this.uploadRoot, input);
    const existingTurnFiles = new Set(
      fs.existsSync(turnDirectory)
        ? fs.readdirSync(turnDirectory, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => path.join(turnDirectory, entry.name))
        : [],
    );
    let storedFiles: StoredTurnFile[] = [];
    try {
      storedFiles = input.files.map((file, index) => this.stageInputFile(turnDirectory, file, index));
      const manifest = {
        version: 1,
        sessionId: input.sessionId,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        files: storedFiles,
      };
      writeAtomicProjection({
        machinePath: path.join(turnDirectory, '输入附件清单.json'),
        machineContent: `${JSON.stringify(manifest, null, 2)}\n`,
        humanPath: path.join(turnDirectory, '输入附件清单.md'),
        humanContent: renderInputManifestMarkdown(manifest),
      });
      return storedFiles;
    } catch (error) {
      for (const file of storedFiles) {
        if (!isPathInside(turnDirectory, file.filePath) || existingTurnFiles.has(file.filePath)) continue;
        try { fs.unlinkSync(file.filePath); } catch { /* 投影失败时尽力回滚新暂存文件 */ }
      }
      throw error;
    }
  }

  getArtifactDirectory(input: TurnStorageScope): string {
    return this.artifactStore.getArtifactDirectory(input);
  }

  getScratchDirectory(input: TurnStorageScope): string {
    return this.artifactStore.getScratchDirectory(input);
  }

  createWindowsIsolationLease(input: TurnStorageScope & { workspacePlan: TurnWorkspacePlan; ttlMs?: number }): RuntimeIsolationLease {
    const directory = resolveRuntimeTurnDirectory(this.scratchRoot, input);
    assertUnredirectedPath(directory, true);
    const scratchDirectory = this.getScratchDirectory(input);
    assertUnredirectedPath(scratchDirectory);
    return createRuntimeIsolationLease({ ...input, scratchDirectory });
  }

  /** Private converter staging. This empty CWD is never a conversation workspace or writeback source. */
  createIsolatedAssetJob(scope: TurnStorageScope): { lease: RuntimeIsolationLease; directory: string; workingDirectory: string } {
    const scratch = this.getScratchDirectory(scope);
    assertUnredirectedPath(scratch);
    const directory = fs.mkdtempSync(path.join(scratch, 'asset-job-'));
    const workingDirectory = path.join(directory, 'cwd');
    fs.mkdirSync(workingDirectory);
    try {
      const lease = this.createWindowsIsolationLease({ ...scope, workspacePlan: {
        version: 'cti-turn-workspace/v1', resolvedFrom: 'default', createdAt: new Date().toISOString(), expiresAfterTurn: true,
        primaryWorkspace: { path: workingDirectory, accessMode: 'read_only', evidenceIds: [], reason: 'private_asset_converter_cwd', expiresAfterTurn: true },
        temporaryMounts: [], deniedRoots: [],
      } });
      return { lease, directory, workingDirectory };
    } catch (error) {
      fs.rmdirSync(workingDirectory);
      fs.rmdirSync(directory);
      throw error;
    }
  }

  recoverInterruptedIsolation(config: Config, signal: AbortSignal) {
    return recoverInterruptedWindowsIsolation({ ...resolveWindowsIsolationHost(config), scratchRoot: this.scratchRoot, signal });
  }

  readWorkspaceReviewSummary(scope: TurnStorageScope & { requestId: string }): { total: number } | null {
    const { review } = readWorkspaceReviewPanel(this.scratchRoot, { ...scope, offset: 0 });
    return review ? { total: review.total } : null;
  }

  registerArtifacts(input: RegisterArtifactsInput): TurnArtifactRecord[] {
    return this.artifactStore.registerArtifacts(input);
  }

  registerToolResultArtifacts(input: Parameters<NonNullable<TurnStorageHost['registerToolResultArtifacts']>>[0],
    options: { managedOnly?: boolean } = {}): Array<TurnArtifactRecord & { recoverableManagedOutput?: true }> {
    if (input.isError || !input.toolUseId || !input.toolName) return [];
    const parsed = parseToolResultContent(input.content);
    if (!parsed || typeof parsed !== 'object') return [];
    const payload = parsed as Record<string, unknown>;
    if (payload.ok === false) return [];
    const jsonTool = input.toolName.startsWith('JsonTool:') ? input.toolName.slice('JsonTool:'.length) : undefined;
    const candidates = jsonTool !== undefined ? new Set(payload.ok === true && payload.tool === jsonTool
      ? getJsonToolArtifactPaths(jsonTool, payload.data) : []) : collectArtifactFilePaths({
      artifacts: payload.artifacts,
      artifactPaths: payload.artifactPaths,
      images: payload.images,
      files: payload.files,
      data: payload.data && typeof payload.data === 'object'
        ? {
            artifacts: (payload.data as Record<string, unknown>).artifacts,
            artifactPaths: (payload.data as Record<string, unknown>).artifactPaths,
            images: (payload.data as Record<string, unknown>).images,
            files: (payload.data as Record<string, unknown>).files,
            result: (payload.data as Record<string, unknown>).result,
          }
        : undefined,
    });
    if (!candidates.size) return [];
    const directory = resolveTurnDirectory(this.artifactRoot, input);
    const workspace = resolveProviderWorkspace({ workspacePlan: input.workspacePlan });
    const workspaceAccess = { allowedRoots: workspace.allowedRoots,
      deniedRoots: [...this.workspaceChangePreviewConfig.deniedRoots, ...(input.workspacePlan?.deniedRoots.map(root => root.path) || [])] };
    const managedAccess = { allowedRoots: [directory] };
    const paths: string[] = [];
    const localPaths = new Set<string>();
    for (const file of candidates) {
      const managed = isPathInside(directory, file);
      if (!managed && (options.managedOnly || jsonTool === 'mcp_call' || jsonTool === 'unity_mcp_execute_code')) continue;
      if (!isAdmittedArtifactSource(file, managed ? managedAccess : workspaceAccess)) continue;
      paths.push(file);
      if (managed) localPaths.add(file);
    }
    if (!paths.length) return [];
    return this.registerArtifacts({
      sessionId: input.sessionId,
      turnId: input.turnId,
      files: paths.map((filePath) => ({ filePath })),
      source: { kind: 'tool_result', toolUseId: input.toolUseId, toolName: input.toolName },
    }).map((record) => localPaths.has(record.filePath) ? { ...record, recoverableManagedOutput: true as const } : record);
  }

  resolveTimeoutArtifacts(scope: TurnStorageScope, ids: readonly string[]) {
    return this.artifactStore.resolveTimeoutArtifacts(scope, ids);
  }

  getToolResultArtifactHash(scope: TurnStorageScope, filePath: string, toolName: string): string {
    return this.artifactStore.getToolResultHash(scope, filePath, toolName);
  }

  promoteArtifact(input: ArtifactPromotionRequest): ArtifactPromotionResult {
    return this.artifactStore.promoteArtifact(input);
  }

  previewWorkspaceChanges(input: WorkspaceChangeSelection) {
    return previewWorkspaceChangeSelection(input, { ...this.workspaceChangePreviewConfig, scratchRoot: this.scratchRoot });
  }

  /** Private Runtime handoff. Not a TurnStorageHost method or a model tool. */
  claimWorkspaceWriteback(scope: TurnStorageScope & { requestId: string; nonce: string }, actor: WorkspaceChangeActor): ReturnType<WorkspaceChangeApprovalStore['claimForWriteback']> {
    return this.workspaceChangeApprovalStore?.claimForWriteback(scope, actor) ?? { status: 'unavailable' };
  }

  /** Trusted Runtime only. No workspace or plan data is accepted from callers. */
  async applyWorkspaceWriteback(scope: TurnStorageScope & { requestId: string; nonce: string }, actor: WorkspaceChangeActor, config?: Config,
    signal?: AbortSignal): Promise<WritebackApplyOutcome> {
    if (signal?.aborted) return { status: 'cancelled' };
    const host = config ? resolveWindowsIsolationHost(config) : this.writebackHost;
    if (!host || !isWorkspaceWritebackHostAvailable(host)) return { status: 'unavailable' };
    const claim = this.claimWorkspaceWriteback(scope, actor);
    if (claim.status !== 'claimed') return claim;
    return dispatchWorkspaceWriteback(host, this.getWorkspaceWritebackLease(scope), claim, signal);
  }

  /** Read-only across Runtime restarts. Never dispatches the native host. */
  getWorkspaceWritebackStatus(scope: TurnStorageScope & { requestId: string }, actor: WorkspaceChangeActor): WritebackApplyOutcome {
    const claim = this.workspaceChangeApprovalStore?.readWritebackClaim(scope, actor);
    if (!claim) return { status: 'unavailable' };
    return inspectWorkspaceWriteback(this.getWorkspaceWritebackLease(scope), claim);
  }

  private validateWorkspaceRecovery: Parameters<WorkspaceChangeApprovalStore['prepareRecovery']>[2] = (selection, claim) =>
    this.validateWorkspaceRecoveryPlan(selection, readWorkspaceRecoveryIntent(this.getWorkspaceWritebackLease(selection), claim));

  private validateWorkspaceReconciliation: Parameters<WorkspaceChangeApprovalStore['readRecoveryFollowupClaim']>[2] = (selection, claim) =>
    this.validateWorkspaceRecoveryPlan(selection, readWorkspaceReconciliationIntent(this.getWorkspaceWritebackLease(selection), claim));

  private validateUnfinishedWorkspaceRecovery: Parameters<WorkspaceChangeApprovalStore['readRecoveryFollowupClaim']>[2] = (selection, claim) =>
    this.validateWorkspaceRecoveryPlan(selection, readWorkspaceUnfinishedRecoveryIntent(this.getWorkspaceWritebackLease(selection), claim));

  private validateWorkspaceRetentionArchive: Parameters<WorkspaceChangeApprovalStore['readRecoveryFollowupClaim']>[2] = (selection, claim) =>
    this.validateWorkspaceRecoveryPlan(selection, readWorkspaceRetentionArchiveIntent(this.getWorkspaceWritebackLease(selection), claim).original);

  private validateWorkspaceReversal: Parameters<WorkspaceChangeApprovalStore['prepareRecovery']>[2] = (selection, claim) => {
    const { original, committedSha256 } = readWorkspaceReversalIntent(this.getWorkspaceWritebackLease(selection), claim);
    return { ...this.validateWorkspaceRecoveryPlan(selection, original), committedSha256 };
  };

  private validateWorkspaceRecoveryPlan(selection: WorkspaceChangeSelection, original: Record<string, unknown>) {
    if (!this.workspacePermissionsPath || (original.permissions as { file?: string } | undefined)?.file !== this.workspacePermissionsPath)
      throw new Error('writeback_recovery_unavailable');
    return validateWorkspaceRecoveryPolicy(selection, { ...this.workspaceChangePreviewConfig, scratchRoot: this.scratchRoot }, original);
  }

  private getWorkspaceWritebackLease(scope: TurnStorageScope & { requestId: string }): string {
    return path.join(resolveTurnDirectory(this.scratchRoot, scope), 'isolation', scope.requestId, 'lease');
  }

  private stageInputFile(turnDirectory: string, file: FileAttachment, index: number): StoredTurnFile {
    const existingPath = file.filePath?.trim() ? path.resolve(file.filePath.trim()) : '';
    const existingBuffer = existingPath && fs.existsSync(existingPath) && fs.statSync(existingPath).isFile()
      ? fs.readFileSync(existingPath)
      : null;
    const buffer = existingBuffer || (file.data ? Buffer.from(file.data, 'base64') : null);
    if (!buffer) {
      throw new Error(`附件没有可读取内容：${file.name || file.id}`);
    }
    const digest = sha256(buffer);

    if (existingPath && this.durableInputRoots.some((root) => isPathInside(root, existingPath))) {
      return {
        id: file.id,
        name: file.name,
        type: file.type,
        size: buffer.length,
        filePath: existingPath,
        sha256: digest,
      };
    }

    if (existingPath && isPathInside(turnDirectory, existingPath)) {
      return {
        id: file.id,
        name: file.name,
        type: file.type,
        size: buffer.length,
        filePath: existingPath,
        sha256: digest,
      };
    }

    const fileName = `${String(index + 1).padStart(2, '0')}-${digest.slice(0, 12)}-${safeFileName(file.name, index)}`;
    const filePath = path.join(turnDirectory, fileName);
    if (!fs.existsSync(filePath)) writeFileAtomic(filePath, buffer);
    return {
      id: file.id,
      name: file.name,
      type: file.type,
      size: buffer.length,
      filePath,
      sha256: digest,
    };
  }
}

export function createRuntimeTurnStorage(config: Config): RuntimeTurnStorage {
  return new RuntimeTurnStorage({
    uploadRoot: config.uploadCacheDir || path.join(CTI_HOME, 'runtime', 'uploads'),
    artifactRoot: path.join(CTI_HOME, 'runtime', 'artifacts'),
    scratchRoot: resolveDefaultTurnScratchRoot(CTI_HOME),
    durableInputRoots: config.memoryRepoDir ? [config.memoryRepoDir] : [],
    registeredProjects: config.registeredProjects || [],
    projectRegistryPath: config.projectRegistryPath,
    writebackHost: resolveWindowsIsolationHost(config),
    permissionsPath: path.join(CTI_HOME, 'data', 'permissions.json'),
    deniedRoots: [
      CTI_HOME,
      CODEX_HOME,
      ...(config.memoryRepoDir ? [config.memoryRepoDir] : []),
      ...(config.uploadCacheDir ? [config.uploadCacheDir] : []),
      ...(config.projectDeniedRoots || []),
    ],
  });
}

export function stageProviderInputFiles(
  storage: Pick<TurnStorageHost, 'stageInputFiles'>,
  input: TurnStorageScope & { files?: FileAttachment[] },
): string[] {
  if (!input.files?.length) return [];
  return storage.stageInputFiles({
    sessionId: input.sessionId,
    turnId: input.turnId,
    files: input.files,
  }).map((file) => file.filePath);
}
