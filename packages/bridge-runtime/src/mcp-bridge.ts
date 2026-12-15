import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { getWorkspacePathError, type WorkspacePathAccess } from './workspace-path-access.js';
import os from 'node:os';
import path from 'node:path';
import { resolveRuntimeCatalogLayout } from './runtime-catalog-layout.js';
import { projectBridgeMcp } from './owner-panel/extension-state.js';
import { runRuntimePowerShellFile, runRuntimeShell, RuntimeProcessError } from './runtime-process.js';
import { exchangeMcpStdio } from './mcp-stdio-transport.js';
import { createMcpHttpResponseBudget, McpHttpTransportError, readMcpHttpResponse, readMcpHttpRpcReply, type McpHttpResponseBudget } from './mcp-http-transport.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';
import { getMcpCredentialPlan, listMcpCredentialStatus, loadShippedMcpCredentialGrants, readMcpCredentialLauncherSnapshot, readMcpCredentialManifestSnapshot, resolveMcpLaunchCredentials, verifyMcpCredentialLauncher } from './mcp-credentials.js';
import { activateStagedMcpCredential, resolveMcpCredentialVaultRoot } from './mcp-credential-vault.js';
import { readMcpCredentialDelegation, readMcpCredentialDelegationRecord, writeMcpCredentialDelegation, type McpCredentialBinding } from './mcp-credential-delegation.js';

import type { Config } from './config.js';
import type { McpCredentialMaintenanceHost } from 'claude-to-im/host';
import { parseMcpIsolationSpec, type McpIsolationSpec } from '@codex-im-suite/contracts/mcp-isolation';
import type { McpIsolationDefinition } from './mcp-isolation-bundle.js';

type McpType = 'http' | 'stdio';

export interface McpOperationOptions {
  signal?: AbortSignal; timeoutMs?: number; maxOutputBytes?: number;
  /** Trusted turn dispatcher only; never populated from platform/model JSON. */
  stdioExchange?: (method: 'tools/list' | 'tools/call', params: Record<string, unknown>, onToolDispatch?: () => void) => Promise<unknown>;
  /** Trusted dispatcher hook for the requested tool, excluding discovery and preflight. */
  onToolDispatch?: () => void;
}

export class McpOperationError extends Error {
  constructor(readonly code: 'cancelled' | 'timeout') {
    super(code === 'cancelled' ? 'MCP operation cancelled; remote outcome may be unknown' : 'MCP operation timed out; remote outcome may be unknown');
    this.name = code === 'cancelled' ? 'AbortError' : 'TimeoutError';
  }
}

const UNITY_INSTANCES_URI = 'mcpforunity://instances';

export class UnityMcpReadinessError extends Error {
  constructor(readonly code: 'editor_disconnected' | 'invalid_instance_resource') {
    super(code === 'editor_disconnected'
      ? 'Unity MCP 服务在线，但没有连接 Unity Editor。请在本轮所绑定的 Unity 项目里连接 MCP。'
      : 'Unity MCP 未提供可核验的 Editor 实例记录。请检查当前项目的 MCP 连接。');
    this.name = 'UnityMcpReadinessError';
  }
}

function openMcpOperation(options: McpOperationOptions) {
  const controller = new AbortController();
  const cancel = () => controller.abort(new McpOperationError('cancelled'));
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, Math.min(600000, options.timeoutMs!)) : 30000;
  const timer = setTimeout(() => controller.abort(new McpOperationError('timeout')), timeoutMs);
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener('abort', cancel, { once: true });
  return { signal: controller.signal, dispose: () => { clearTimeout(timer); options.signal?.removeEventListener('abort', cancel); } };
}

interface McpHealthCheck {
  kind?: string;
  url?: string;
  resourceUri?: string;
  successRegex?: string;
  failureRegex?: string;
}

interface ExtensionCompatibility {
  protocol?: string;
  suite?: string;
}

export interface McpContextFieldManifest {
  name: string;
  aliases?: string[];
  valuePattern?: string;
  envDefault?: string;
}

/** Reject unsafe metadata before any provider can persist or inject it. */
export function parseMcpContextManifest(value: unknown): { fields: McpContextFieldManifest[] } | undefined {
  if (value === undefined) return undefined;
  const fail = (): never => { throw new Error('invalid_mcp_context_manifest'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const context = value as Record<string, unknown>;
  if (Object.keys(context).some((key) => key !== 'fields') || !Array.isArray(context.fields) || context.fields.length > 16) return fail();
  const names = new Set<string>();
  const sensitive = /token|secret|password|credential|api[_-]?key|cookie/iu;
  const fields = context.fields.map((raw): McpContextFieldManifest => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
    const field = raw as Record<string, unknown>;
    if (Object.keys(field).some((key) => !['name', 'aliases', 'valuePattern', 'envDefault'].includes(key))) return fail();
    if (typeof field.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(field.name) || sensitive.test(field.name) || names.has(field.name)) return fail();
    names.add(field.name);
    if (field.aliases !== undefined && (!Array.isArray(field.aliases) || field.aliases.length > 16
      || field.aliases.some((alias) => typeof alias !== 'string' || !alias.trim() || alias.length > 64 || /[\r\n\0]/u.test(alias) || sensitive.test(alias)))) return fail();
    if (field.valuePattern !== undefined) {
      if (typeof field.valuePattern !== 'string' || field.valuePattern.length > 128) return fail();
      try { new RegExp(field.valuePattern, 'u'); } catch { return fail(); }
    }
    if (field.envDefault !== undefined && (typeof field.envDefault !== 'string' || !/^CTI_[A-Z0-9_]{1,96}$/u.test(field.envDefault) || sensitive.test(field.envDefault))) return fail();
    return { name: field.name,
      ...(field.aliases !== undefined ? { aliases: [...field.aliases as string[]] } : {}),
      ...(field.valuePattern !== undefined ? { valuePattern: field.valuePattern as string } : {}),
      ...(field.envDefault !== undefined ? { envDefault: field.envDefault as string } : {}),
    };
  });
  return { fields };
}

export interface McpManifestRecord {
  id: string;
  displayName?: string;
  type: McpType;
  version?: string;
  compatibility?: ExtensionCompatibility;
  category?: string;
  optional?: boolean;
  installState?: string;
  source?: string;
  aliases?: string[];
  enabled?: boolean;
  launcher?: string;
  stopLauncher?: string;
  cwd?: string;
  registerName?: string;
  env?: Record<string, string>;
  requiredEnvironment?: readonly string[];
  isolation?: McpIsolationSpec;
  healthCheck?: McpHealthCheck;
  description?: string;
  context?: { fields: McpContextFieldManifest[] };
  manifestPath: string;
}

export interface McpHealthStatus {
  ok: boolean;
  message: string;
}

export interface McpStartStopResult {
  ok: boolean;
  message: string;
  stdout?: string;
  stderr?: string;
}

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpToolCallResult {
  ok: boolean;
  content: string;
  structuredContent?: unknown;
  error?: string;
}

interface HttpMcpSession {
  sessionId?: string;
  protocolVersion: string;
  expiresAt: number;
}

interface HttpMcpToolCacheEntry {
  expiresAt: number;
  tools: McpToolInfo[];
}

const HTTP_MCP_SESSION_TTL_MS = 5 * 60_000;
const HTTP_MCP_TOOL_CACHE_TTL_MS = 30_000;
const HTTP_MCP_INIT_VERSION = '2025-11-25';
const HTTP_MCP_SUPPORTED_HANDSHAKES = new Set(['2024-11-05', '2025-03-26', '2025-06-18', HTTP_MCP_INIT_VERSION]);
const HTTP_MCP_HEADERS = { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' };

function httpMcpSessionHeaders(session: Pick<HttpMcpSession, 'sessionId' | 'protocolVersion'>) {
  return { ...HTTP_MCP_HEADERS, 'mcp-protocol-version': session.protocolVersion,
    ...(session.sessionId === undefined ? {} : { 'mcp-session-id': session.sessionId }) };
}

function getSuiteRoot(): string {
  return resolveRuntimeCatalogLayout().resourceRoot;
}

function getCtiHome(): string {
  return process.env.CTI_HOME || path.join(os.homedir(), '.claude-to-im');
}

function getManifestDirs(): string[] {
  const dirs = [
    resolveRuntimeCatalogLayout().mcpDirectory,
    path.join(getCtiHome(), 'extensions', 'manifests', 'mcp.d'),
  ];
  const seen = new Set<string>();
  return dirs
    .map((dir) => path.resolve(dir))
    .filter((dir) => {
      const key = dir.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return fs.existsSync(dir);
    });
}

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type McpCatalogEntry = { manifest: McpManifestRecord; textDigest: string };

function readMcpManifestCatalog() {
  const byId = new Map<string, McpCatalogEntry>();
  const bundled = new Map<string, McpCatalogEntry>();
  const ambiguous = new Set<string>();
  const shippedDir = path.resolve(resolveRuntimeCatalogLayout().mcpDirectory);
  for (const manifestDir of getManifestDirs()) {
    const directoryIds = new Set<string>();
    for (const name of fs.readdirSync(manifestDir).filter((item) => item.endsWith('.json')).sort()) {
      const fullPath = path.join(manifestDir, name);
      const raw = fs.readFileSync(fullPath, 'utf-8');
      const parsed = JSON.parse(raw) as Omit<McpManifestRecord, 'manifestPath'>;
      const entry = { manifest: { ...parsed, context: parseMcpContextManifest(parsed.context), isolation: parseMcpIsolationSpec(parsed.isolation), manifestPath: fullPath }, textDigest: digest(raw) };
      byId.set(parsed.id, entry);
      if (manifestDir === shippedDir) bundled.set(parsed.id, entry);
      if (typeof parsed.id !== 'string') continue;
      const lower = parsed.id.toLowerCase();
      if (directoryIds.has(lower)) ambiguous.add(lower);
      directoryIds.add(lower);
    }
  }
  return { byId, bundled, ambiguous };
}

function inspectCredentialBinding(catalog: ReturnType<typeof readMcpManifestCatalog>, id: string) {
  const bundled = catalog.bundled.get(id);
  const effective = catalog.byId.get(id);
  if (!bundled || !effective || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(id)
    || catalog.ambiguous.has(id.toLowerCase())
    || [...catalog.byId.keys()].some(other => typeof other === 'string' && other !== id && other.toLowerCase() === id.toLowerCase())
    || bundled.manifest.enabled === false) return undefined;
  const grants = loadShippedMcpCredentialGrants();
  const plan = getMcpCredentialPlan(bundled.manifest, grants);
  if (!plan.allowed || !plan.names.length) return undefined;
  for (const entry of new Set([bundled, effective])) {
    if (digest(readMcpCredentialManifestSnapshot(entry.manifest.manifestPath)) !== entry.textDigest) return undefined;
  }
  // A delegation follows a literal script from this distribution; it never approves an override's launcher.
  const relative = /^\$\{SUITE_ROOT\}[\\/]([A-Za-z0-9_.\\/-]+\.ps1)$/iu.exec(bundled.manifest.launcher || '')?.[1];
  if (!relative) return undefined;
  const root = getSuiteRoot();
  const launcher = path.resolve(root, relative);
  verifyMcpCredentialLauncher(launcher, root);
  const launcherHash = digest(readMcpCredentialLauncherSnapshot(launcher));
  const binding: McpCredentialBinding = {
    id,
    bundledDigest: digest(JSON.stringify([bundled.manifest.manifestPath, bundled.textDigest, launcher, launcherHash])),
    effectiveDigest: digest(JSON.stringify([effective.manifest.manifestPath, effective.textDigest])),
  };
  return { binding, manifest: bundled.manifest, names: plan.names };
}

function getCredentialBindingByService(service: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(service)) return undefined;
  const catalog = readMcpManifestCatalog();
  const folded = service.toLowerCase();
  const ids = [...catalog.bundled].filter(([id, { manifest }]) => typeof id === 'string' && (
    id.toLowerCase() === folded || (typeof manifest.registerName === 'string' && manifest.registerName.toLowerCase() === folded)
    || (Array.isArray(manifest.aliases) && manifest.aliases.some(alias => typeof alias === 'string' && alias.toLowerCase() === folded))
  )).map(([id]) => id);
  return ids.length === 1 ? inspectCredentialBinding(catalog, ids[0]!) : undefined;
}

function listEffectiveMcpManifests(): McpManifestRecord[] {
  const catalog = readMcpManifestCatalog();
  const home = getCtiHome();
  if (process.platform !== 'win32' || !path.isAbsolute(home) || !fs.existsSync(path.join(home, 'secrets', 'mcp-credentials'))) {
    return [...catalog.byId.values()].map(entry => entry.manifest);
  }
  return [...catalog.byId].map(([id, entry]) => {
    if (!catalog.bundled.get(id)?.manifest.requiredEnvironment?.length) return entry.manifest;
    try {
      const candidate = inspectCredentialBinding(catalog, id);
      return candidate && readMcpCredentialDelegation(home, candidate.binding) === 'restored' ? candidate.manifest : entry.manifest;
    } catch { return entry.manifest; }
  });
}

/** Invoked only by the local console CLI. Omits both the credential value and the reviewed file bytes. */
export function setLocalMcpCredentialDelegation(id: string, action: 'delegate' | 'revoke'): boolean {
  if (process.platform !== 'win32') return false;
  const home = resolveMcpCredentialVaultRoot(getCtiHome());
  if (action === 'revoke') {
    // Revoke an existing upgrade even if its catalog/launcher is now unavailable or has changed.
    const unset = '0'.repeat(64);
    return writeMcpCredentialDelegation(home, { id, bundledDigest: unset, effectiveDigest: unset }, 'revoke') === 'revoked';
  }
  const candidate = getCredentialBindingByService(id);
  return candidate?.binding.id === id && !!writeMcpCredentialDelegation(home, candidate.binding, 'delegate');
}

export function getMcpCredentialStageScope(id: string, key: string): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const candidate = getCredentialBindingByService(id);
  return candidate?.binding.id === id && candidate.names.length === 1 && candidate.names[0] === key
    ? readMcpCredentialDelegationRecord(getCtiHome(), candidate.binding)?.scopeDigest : undefined;
}

/** Core verifies a current Owner and genuine Feishu private text before calling this Host. */
export function createMcpCredentialMaintenanceHost(): McpCredentialMaintenanceHost {
  return { async maintain({ action, service, requestedBy, signal }) {
    if (process.platform !== 'win32' || requestedBy.channelType !== 'feishu' || !requestedBy.userId || !requestedBy.chatId) return { status: 'not_allowed' };
    try {
      signal?.throwIfAborted();
      const home = resolveMcpCredentialVaultRoot(getCtiHome());
      const candidate = getCredentialBindingByService(service);
      if (!candidate) return { status: 'not_allowed' };
      // Core only dispatches these actions from a fresh, explicit Owner private-chat request.
      // A request can delegate the exact bundled target; it cannot submit a credential or select a launcher.
      if (action === 'delegate') {
        const result = writeMcpCredentialDelegation(home, candidate.binding, 'delegate');
        return { status: result === 'delegated' || result === 'restored' ? 'delegation_granted' : 'unavailable' };
      }
      if (action === 'revoke') {
        const result = writeMcpCredentialDelegation(home, candidate.binding, 'revoke');
        return { status: result === 'revoked' ? 'delegation_revoked' : 'unavailable' };
      }
      const delegated = readMcpCredentialDelegationRecord(home, candidate.binding);
      if (!delegated) return { status: 'delegation_required' };
      const { state, scopeDigest } = delegated;
      if (action === 'status') return { status: state };
      if (action === 'repair') {
        if (state === 'restored') return { status: 'already_restored' };
        const restored = writeMcpCredentialDelegation(home, candidate.binding, 'restore');
        return { status: restored === 'restored' ? 'binding_restored' : 'delegation_required' };
      }
      if (action !== 'rotate' || candidate.names.length !== 1) return { status: 'not_allowed' };
      // Replace a single pre-staged key; a multi-key service needs a separate transactional design.
      if (state !== 'restored') return { status: 'delegated' };
      const { id, bundledDigest, effectiveDigest } = candidate.binding;
      const validate = () => {
        const fresh = getCredentialBindingByService(service);
        if (fresh?.binding.id !== id || fresh.binding.bundledDigest !== bundledDigest || fresh.binding.effectiveDigest !== effectiveDigest) return false;
        const grant = readMcpCredentialDelegationRecord(home, fresh.binding);
        return grant?.state === 'restored' && grant.scopeDigest === scopeDigest;
      };
      const status = await activateStagedMcpCredential(home, id, candidate.names[0]!, validate, signal, scopeDigest);
      return { status };
    } catch { return { status: 'unavailable' }; }
  } };
}

/** Local administration only: a binding grants the exact shipped service and key. */
export function canStoreMcpCredential(id: string, key: string): boolean {
  const matches = listEffectiveMcpManifests().filter(record => record.id.toLowerCase() === id.toLowerCase());
  if (matches.length !== 1 || matches[0]!.id !== id) return false;
  const plan = getMcpCredentialPlan(matches[0]!, loadShippedMcpCredentialGrants());
  return plan.allowed && plan.names.includes(key);
}

export function readMcpCredentialStatus(signal?: AbortSignal): ReturnType<typeof listMcpCredentialStatus> {
  const ctiHome = resolveMcpCredentialVaultRoot(getCtiHome());
  return listMcpCredentialStatus(listEffectiveMcpManifests(), signal, { ctiHome });
}

function requireNoCredentialEcho(result: unknown, environment: Readonly<Record<string, string>>): void {
  const secrets = Object.values(environment);
  if (!secrets.length) return;
  const pending = [result];
  while (pending.length) {
    const value = pending.pop();
    if ((typeof value === 'string' && secrets.some(secret => value.includes(secret)))
      || ((typeof value === 'number' || typeof value === 'boolean') && secrets.includes(String(value)))) {
      throw new Error('mcp_credential_echo_blocked');
    }
    if (value && typeof value === 'object') {
      for (const [key, field] of Object.entries(value)) { pending.push(key, field); }
    }
  }
}

function splitPathList(rawValue?: string | null): string[] {
  if (!rawValue) return [];
  const seen = new Set<string>();
  const values: string[] = [];
  for (const part of rawValue.split(/[,\n;|]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(resolved);
  }
  return values;
}

function expandManifestText(value: string | undefined, config: Config): string {
  if (!value) return '';
  const suiteRoot = getSuiteRoot();
  const map: Record<string, string> = {
    SUITE_ROOT: suiteRoot,
    CTI_HOME: getCtiHome(),
    USERPROFILE: process.env.USERPROFILE || os.homedir(),
    CTI_UNITY_PROJECT_PATH: config.unityProjectPath || '',
    CTI_DEFAULT_WORKDIR: config.defaultWorkDir || process.cwd(),
    CTI_MEMORY_REPO_DIR: config.memoryRepoDir || '',
  };
  let result = value;
  for (const [key, mapped] of Object.entries(map)) {
    result = result.replaceAll(`\${${key}}`, mapped);
  }
  return result;
}

function expandManifestValue(value: string | undefined, config: Config): string {
  const expanded = expandManifestText(value, config);
  return !expanded || /^https?:\/\//i.test(expanded) ? expanded : path.normalize(expanded);
}

function compactStatusText(value: string, maxLength = 260): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

function formatMcpResourceResult(result: unknown): string {
  if (result && typeof result === 'object' && Array.isArray((result as { contents?: unknown }).contents)) {
    const texts = ((result as { contents?: Array<{ text?: unknown }> }).contents || [])
      .map((item) => typeof item?.text === 'string' ? item.text : '')
      .filter(Boolean);
    if (texts.length > 0) return texts.join('\n');
  }
  return JSON.stringify(result);
}

function requireUnityEditorInstance(result: unknown): void {
  let count: number;
  try {
    const contents = (result as { contents?: unknown } | null)?.contents;
    if (!Array.isArray(contents) || contents.length !== 1 || contents[0]?.uri !== UNITY_INSTANCES_URI
      || typeof contents[0].text !== 'string') throw new Error();
    const value = parseStrictJsonObjectText(contents[0].text, 64);
    const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data)
      ? value.data as Record<string, unknown> : undefined;
    if (value.success === false || data?.success === false || (Object.hasOwn(value, 'instance_count') && data && Object.hasOwn(data, 'instance_count'))) {
      throw new Error();
    }
    const instance = Object.hasOwn(value, 'instance_count') ? value : data;
    const rawCount = instance?.instance_count;
    if (typeof rawCount !== 'number' || !Number.isSafeInteger(rawCount) || rawCount < 0
      || (instance?.instances !== undefined && (!Array.isArray(instance.instances) || instance.instances.length !== rawCount))) throw new Error();
    count = rawCount;
  } catch {
    throw new UnityMcpReadinessError('invalid_instance_resource');
  }
  if (count === 0) throw new UnityMcpReadinessError('editor_disconnected');
}

function isPathWithin(baseDir: string, targetDir: string): boolean {
  const baseResolved = path.resolve(baseDir);
  const targetResolved = path.resolve(targetDir);
  const relative = path.relative(baseResolved, targetResolved);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function compactSearchText(value: string): string {
  return normalizeSearchText(value).replace(/\s+/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatMcpToolPayload(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (Array.isArray(payload)) {
    const texts = payload
      .map((item) => {
        if (item && typeof item === 'object' && 'text' in item) {
          return String((item as { text?: unknown }).text || '');
        }
        return '';
      })
      .filter(Boolean);
    if (texts.length > 0) return texts.join('\n');
  }
  return JSON.stringify(payload, null, 2);
}

function getManifestCwd(manifest: McpManifestRecord, config: Config): string {
  const cwd = expandManifestValue(manifest.cwd, config);
  if (!cwd) throw new Error(`MCP manifest 未声明 cwd：${manifest.id || path.basename(manifest.manifestPath || 'unknown')}`);
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved)) throw new Error(`MCP 工作目录不存在: ${resolved}`);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) throw new Error(`MCP 工作目录不是目录: ${resolved}`);
  return resolved;
}

export function isUnityEditorMcpManifest(manifest: McpManifestRecord): boolean {
  // A Unity-related service (such as the prefab catalog) need not implement
  // the Editor's execute_code/project identity protocol.
  return manifest.healthCheck?.resourceUri === UNITY_INSTANCES_URI
    || [manifest.id, manifest.registerName].some(name => !!name && ['unitymcp', 'mcpforunity'].includes(compactSearchText(name)));
}

function normalizeComparablePath(value: string): string {
  return path.resolve(path.normalize(value)).replace(/[\\/]+$/, '');
}

function pathsEqual(left: string, right: string): boolean {
  return normalizeComparablePath(left).toLowerCase() === normalizeComparablePath(right).toLowerCase();
}

function inferUnityProjectRootFromDataPath(rawDataPath: string): string {
  const normalized = normalizeComparablePath(rawDataPath);
  return path.basename(normalized).toLowerCase() === 'assets'
    ? path.dirname(normalized)
    : normalized;
}

function extractUnityDataPathFromExecuteCodeResult(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const record = parsed as Record<string, unknown>;
    const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? record.data as Record<string, unknown>
      : {};
    const result = typeof data.result === 'string'
      ? data.result
      : typeof record.result === 'string'
        ? record.result
        : '';
    return result.trim();
  } catch {
    return '';
  }
}

export class McpBridge {
  private readonly httpSessions = new Map<string, HttpMcpSession>();
  private readonly httpToolDetailsCache = new Map<string, HttpMcpToolCacheEntry>();

  constructor(private readonly config: Config) {}

  private resolveTurnCwd(manifest: McpManifestRecord, workingDirectory?: string): string | undefined {
    if (manifest.type === 'stdio' && manifest.isolation?.cwdMode === 'turn_primary') {
      return workingDirectory && path.isAbsolute(workingDirectory) ? workingDirectory : undefined;
    }
    return expandManifestValue(manifest.cwd, this.config);
  }

  validateTurnWorkspace(manifest: McpManifestRecord, access: WorkspacePathAccess & { workingDirectory?: string }): McpHealthStatus {
    const cwd = this.resolveTurnCwd(manifest, access.workingDirectory);
    if (!cwd) return { ok: false, message: 'MCP manifest 未声明本轮工作目录。' };
    const error = getWorkspacePathError(path.resolve(cwd), access);
    if (error) return { ok: false, message: `MCP 工作目录未挂载到本轮：${error}` };
    try {
      if (fs.statSync(path.resolve(cwd)).isDirectory()) return { ok: true, message: 'MCP 工作目录已绑定本轮。' };
    } catch { /* Directory disappeared or became inaccessible after realpath. */ }
    return { ok: false, message: 'MCP 工作目录不是有效目录。' };
  }

  private validateManifestWorkspace(manifest: McpManifestRecord): McpHealthStatus {
    const manifestCwd = expandManifestValue(manifest.cwd, this.config);
    if (!manifestCwd) {
      // MCP manifests are executable boundaries; an implicit cwd would bypass the workspace allow-list.
      return {
        ok: false,
        message: `MCP manifest 未声明 cwd，拒绝跳过工作区约束：${manifest.id || path.basename(manifest.manifestPath || 'unknown')}`,
      };
    }

    const allowedRoots = splitPathList(this.config.allowedWorkspaceRoots?.join(';'));
    const defaultWorkDir = this.config.defaultWorkDir ? path.resolve(this.config.defaultWorkDir) : '';
    const unityProjectPath = this.config.unityProjectPath ? path.resolve(this.config.unityProjectPath) : '';
    const userExtensionRoot = path.resolve(getCtiHome(), 'extensions');
    const resolvedCwd = path.resolve(manifestCwd);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedCwd);
    } catch {
      return {
        ok: false,
        message: `MCP 工作目录不存在: ${resolvedCwd}`,
      };
    }
    if (!stat.isDirectory()) {
      return {
        ok: false,
        message: `MCP 工作目录不是目录: ${resolvedCwd}`,
      };
    }

    const matchesAllowedRoot = allowedRoots.some((root) => isPathWithin(root, resolvedCwd));
    const matchesDefaultWorkDir = defaultWorkDir ? isPathWithin(defaultWorkDir, resolvedCwd) : false;
    const matchesUnityProject = unityProjectPath ? isPathWithin(unityProjectPath, resolvedCwd) : false;
    const matchesUserExtensions = isPathWithin(userExtensionRoot, resolvedCwd);

    if (matchesAllowedRoot || matchesDefaultWorkDir || matchesUnityProject || matchesUserExtensions) {
      return {
        ok: true,
        message: `工作区匹配：${resolvedCwd}`,
      };
    }

    return {
      ok: false,
      message: `MCP 工作目录不在当前默认工作区内：${resolvedCwd}`,
    };
  }

  listManifests(): McpManifestRecord[] {
    return projectBridgeMcp(getCtiHome(), listEffectiveMcpManifests());
  }

  getIsolationDefinition(manifest: McpManifestRecord, workingDirectory?: string): McpIsolationDefinition | undefined {
    const spec = parseMcpIsolationSpec(manifest.isolation);
    if (manifest.type !== 'stdio' || !spec) return undefined;
    const cwd = this.resolveTurnCwd(manifest, workingDirectory);
    if (!cwd) return undefined;
    return { id: manifest.id, cwd: path.resolve(cwd), environment: manifest.env ? this.expandEnvMap(manifest.env) : {},
      spec: { ...spec, roots: spec.roots.map(root => ({ ...root, sourceDirectory: expandManifestValue(root.sourceDirectory, this.config) })) } };
  }

  requiresStdioIsolation(manifest?: McpManifestRecord): boolean {
    return this.config.toolIsolationMode === 'windows_appcontainer' || manifest?.isolation?.cwdMode === 'turn_primary';
  }

  isDeclaredIsolatedReadOnlyTool(manifest: McpManifestRecord, toolName: string): boolean {
    // Unity project discovery has its own execute_code preflight.
    return this.requiresStdioIsolation(manifest) && manifest.type === 'stdio' && !isUnityEditorMcpManifest(manifest)
      && manifest.isolation?.readOnlyTools?.includes(toolName) === true;
  }

  private getManifestSearchTerms(manifest: McpManifestRecord): string[] {
    const rawTerms = [
      manifest.id,
      manifest.displayName || '',
      manifest.registerName || '',
      manifest.category || '',
      ...(manifest.aliases || []),
      path.basename(manifest.manifestPath, '.json'),
    ];
    const seen = new Set<string>();
    return rawTerms
      .map((item) => normalizeSearchText(item || ''))
      .filter(Boolean)
      .filter((item) => {
        if (seen.has(item)) return false;
        seen.add(item);
        return true;
      })
      .sort((a, b) => b.length - a.length);
  }

  listAvailableManifestNames(): string[] {
    return this.listManifests()
      .filter((manifest) => manifest.enabled !== false)
      .map((manifest) => manifest.displayName || manifest.id)
      .filter(Boolean);
  }

  resolveManifestByHint(hint: string): McpManifestRecord | null {
    const normalized = normalizeSearchText(hint);
    if (!normalized) return null;
    const manifests = this.listManifests();
    const exactIds = manifests.filter(manifest => normalizeSearchText(manifest.id) === normalized);
    if (exactIds.length) return exactIds.length === 1 ? exactIds[0] : null;
    const exactNames = manifests.filter(manifest => this.getManifestSearchTerms(manifest).includes(normalized));
    if (exactNames.length) return exactNames.length === 1 ? exactNames[0] : null;
    const candidates = manifests.filter((manifest) => {
      const haystacks = this.getManifestSearchTerms(manifest);
      return haystacks.some((item) => item.includes(normalized));
    });
    return candidates.length === 1 ? candidates[0] : null;
  }

  resolveManifestFromPrompt(prompt: string): McpManifestRecord | null {
    const normalized = normalizeSearchText(prompt);
    const compact = compactSearchText(prompt);
    const candidates = this.listManifests()
      .filter((manifest) => manifest.enabled !== false)
      .flatMap((manifest) => this.getManifestSearchTerms(manifest).map((term) => ({ manifest, term })))
      .sort((a, b) => b.term.length - a.term.length);
    for (const candidate of candidates) {
      if (candidate.term.length < 3) continue;
      if (normalized.includes(candidate.term) || compact.includes(compactSearchText(candidate.term))) {
        return candidate.manifest;
      }
    }
    return null;
  }

  private collectAllowedWorkspaceRoots(): string[] {
    return splitPathList([
      this.config.defaultWorkDir,
      this.config.unityProjectPath,
      ...(this.config.allowedWorkspaceRoots || []),
      ...(this.config.codexAdditionalDirectories || []),
    ].filter(Boolean).join(';'));
  }

  private getManifestExpectedProjectRoot(manifest: McpManifestRecord): string {
    const manifestCwd = expandManifestValue(manifest.cwd, this.config);
    if (manifestCwd) return path.resolve(manifestCwd);
    return this.config.unityProjectPath ? path.resolve(this.config.unityProjectPath) : '';
  }

  getLocalUnityEditorProjectRoot(manifest: McpManifestRecord): string | undefined {
    if (manifest.type !== 'http' || !isUnityEditorMcpManifest(manifest)) return undefined;
    try {
      const endpoint = new URL(this.getHttpEndpoint(manifest));
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
        || !['127.0.0.1', '[::1]'].includes(endpoint.hostname)) return undefined;
      return getManifestCwd(manifest, this.config);
    } catch { return undefined; }
  }

  private async probeUnityEditorProjectRoot(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<string> {
    const probeOptions = { ...options, onToolDispatch: undefined };
    const result = manifest.type === 'http'
      ? await this.callHttpToolRaw(manifest, 'execute_code', {
        action: 'execute',
        code: 'return UnityEngine.Application.dataPath;',
        compiler: 'auto',
        safety_checks: true,
      }, probeOptions)
      : await this.callStdioToolRaw(manifest, 'execute_code', {
        action: 'execute',
        code: 'return UnityEngine.Application.dataPath;',
        compiler: 'auto',
        safety_checks: true,
      }, probeOptions);
    if (!result.ok) {
      throw new Error(`无法确认当前 Unity Editor 项目：${result.error || result.content || 'execute_code 失败'}`);
    }
    const dataPath = extractUnityDataPathFromExecuteCodeResult(result.content);
    if (!dataPath) {
      throw new Error(`无法从 Unity MCP execute_code 结果读取 Application.dataPath：${compactStatusText(result.content)}`);
    }
    return inferUnityProjectRootFromDataPath(dataPath);
  }

  private async ensureUnityMcpProjectMatchesManifest(manifest: McpManifestRecord, options: McpOperationOptions = {}, instanceVerified = false): Promise<void> {
    if (options.signal?.aborted) throw new McpOperationError('cancelled');
    if (!isUnityEditorMcpManifest(manifest)) return;
    if (!instanceVerified && manifest.type === 'http' && manifest.healthCheck?.resourceUri === UNITY_INSTANCES_URI) {
      requireUnityEditorInstance(await this.sendHttpRequest(manifest, 'resources/read', { uri: UNITY_INSTANCES_URI }, options));
    }
    const expectedRoot = this.getManifestExpectedProjectRoot(manifest);
    const actualRoot = await this.probeUnityEditorProjectRoot(manifest, options);
    if (expectedRoot && !pathsEqual(actualRoot, expectedRoot)) {
      throw new Error([
        'Unity MCP 当前连接项目与 manifest 绑定不一致',
        `当前 Unity 项目：${actualRoot}`,
        `manifest 工作目录：${path.resolve(expectedRoot)}`,
        '请切换到绑定项目，或更新 CTI_UNITY_PROJECT_PATH / CTI_ALLOWED_WORKSPACE_ROOTS 后重启 bridge。',
      ].join(' | '));
    }
    const allowedRoots = this.collectAllowedWorkspaceRoots();
    if (allowedRoots.length > 0 && !allowedRoots.some((root) => isPathWithin(root, actualRoot))) {
      throw new Error([
        'Unity MCP 当前连接项目不在允许工作区内',
        `当前 Unity 项目：${actualRoot}`,
        `允许根：${allowedRoots.join(' ; ')}`,
        '请把该项目加入 CTI_ALLOWED_WORKSPACE_ROOTS / CTI_CODEX_ADDITIONAL_DIRECTORIES，或切换到已允许的 Unity 项目。',
      ].join(' | '));
    }
  }

  async checkHealth(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<McpHealthStatus> {
    const scope = openMcpOperation({ ...options, timeoutMs: options.timeoutMs ?? 5000 });
    try {
      scope.signal.throwIfAborted();
      if (manifest.type === 'stdio' && manifest.isolation?.cwdMode === 'turn_primary') {
        return { ok: false, message: '仅在隔离回合内发现并验证该 stdio MCP。' };
      }
      const workspaceValidation = this.validateManifestWorkspace(manifest);
      if (!workspaceValidation.ok) return workspaceValidation;
      if (manifest.type === 'http') {
        const url = expandManifestValue(manifest.healthCheck?.url || '', this.config);
        if (!url) return { ok: false, message: 'manifest 未配置 http healthCheck.url' };
        if (manifest.healthCheck?.kind === 'mcp-http-resource' || manifest.healthCheck?.resourceUri) {
          const resourceUri = manifest.healthCheck?.resourceUri || '';
          if (!resourceUri) return { ok: false, message: 'manifest 未配置 mcp resource healthCheck.resourceUri' };
          const requestOptions = { ...options, signal: scope.signal };
          const result = await this.sendHttpRequest<unknown>(manifest, 'resources/read', { uri: resourceUri }, requestOptions);
          const verifyUnityInstances = resourceUri === UNITY_INSTANCES_URI;
          if (verifyUnityInstances) requireUnityEditorInstance(result);
          const text = formatMcpResourceResult(result);
          if (manifest.healthCheck?.failureRegex && new RegExp(manifest.healthCheck.failureRegex, 'i').test(text)) {
            return { ok: false, message: 'MCP protocol 在线，但资源健康检查未通过' };
          }
          if (manifest.healthCheck?.successRegex && !new RegExp(manifest.healthCheck.successRegex, 'i').test(text)) {
            return { ok: false, message: 'MCP protocol 在线，但资源健康检查未满足成功条件' };
          }
          try { await this.ensureUnityMcpProjectMatchesManifest(manifest, requestOptions, verifyUnityInstances); }
          catch {
            scope.signal.throwIfAborted();
            return { ok: false, message: 'Unity MCP 当前连接项目核验失败或与配置不匹配' };
          }
          return { ok: true, message: 'MCP resource 健康检查通过' };
        }
        // This is transport reachability only. Never consume an untrusted health
        // body or turn HTTP 401/405 into proof that a tool can execute.
        const response = await fetch(url, { method: 'GET', redirect: 'error', signal: scope.signal });
        void response.body?.cancel().catch(() => {});
        scope.signal.throwIfAborted();
        const reachable = response.ok || [400, 401, 403, 404, 405, 406].includes(response.status);
        return { ok: reachable, message: reachable
          ? 'HTTP 可达 ' + response.status + '；MCP 协议和工具能力未验证'
          : 'HTTP 健康检查失败 (' + response.status + ')' };
      }
      if (manifest.healthCheck?.kind === 'codex-mcp-list' && manifest.registerName) {
        const result = await runRuntimeShell('codex mcp list', {
          cwd: getSuiteRoot(), powershell: true, signal: scope.signal,
          timeoutMs: 5000, maxOutputBytes: options.maxOutputBytes,
        });
        scope.signal.throwIfAborted();
        if (result.exitCode !== 0) return { ok: false, message: 'codex mcp list 执行失败' };
        if (new RegExp('^' + escapeRegExp(manifest.registerName) + '\\s', 'm').test(result.stdout)) {
          return { ok: true, message: '已注册到 Codex，待 Codex 会话握手时加载：' + manifest.registerName };
        }
        return { ok: false, message: '未在 codex mcp list 中发现目标 MCP' };
      }
      return { ok: false, message: '暂不支持的 MCP 健康检查类型' };
    } catch (error) {
      if (error instanceof RuntimeProcessError && error.code === 'cleanup_failed') throw error;
      scope.signal.throwIfAborted();
      if (error instanceof UnityMcpReadinessError) return { ok: false, message: error.message };
      const code = error instanceof RuntimeProcessError || error instanceof McpHttpTransportError ? ' (' + error.code + ')' : '';
      return { ok: false, message: 'MCP 健康检查失败' + code };
    } finally { scope.dispose(); }
  }

  private async controlService(manifest: McpManifestRecord, action: 'start' | 'stop', options: McpOperationOptions): Promise<McpStartStopResult> {
    const scope = openMcpOperation({ ...options, timeoutMs: options.timeoutMs ?? 60000 });
    try {
      scope.signal.throwIfAborted();
      if (manifest.type === 'stdio') {
        const credentials = getMcpCredentialPlan(manifest, loadShippedMcpCredentialGrants());
        if (!credentials.allowed || credentials.names.length) return { ok: false, message: '该 stdio MCP 仅由 Agent 按需启动。' };
      }
      if (manifest.type === 'stdio' && manifest.isolation?.cwdMode === 'turn_primary') {
        return { ok: false, message: '该 stdio MCP 由隔离回合按需启动。' };
      }
      const workspaceValidation = this.validateManifestWorkspace(manifest);
      if (!workspaceValidation.ok) return workspaceValidation;
      const launcher = expandManifestValue(action === 'start' ? manifest.launcher : manifest.stopLauncher, this.config);
      if (!launcher || !fs.statSync(launcher).isFile()) return { ok: false, message: 'MCP 服务控制脚本不可用' };
      const result = await runRuntimePowerShellFile(launcher, {}, {
        cwd: getManifestCwd(manifest, this.config), signal: scope.signal,
        timeoutMs: options.timeoutMs ?? 60000, maxOutputBytes: options.maxOutputBytes,
        env: { ...this.expandEnvMap(manifest.env || {}), CODEX_IM_SUITE_ROOT: getSuiteRoot(), CTI_UNITY_PROJECT_PATH: this.config.unityProjectPath || '' },
      });
      scope.signal.throwIfAborted();
      // A control script may hand a long-running service to its own supervisor.
      // Its exit is a control receipt, never proof of service health or shutdown.
      return result.exitCode === 0
        ? { ok: true, message: action === 'start' ? 'MCP 启动脚本已完成；服务可用性须另行检查' : 'MCP 停止脚本已完成；服务停止状态须另行核验' }
        : { ok: false, message: 'MCP 服务控制脚本失败 (exit=' + result.exitCode + ')' };
    } catch (error) {
      if (error instanceof RuntimeProcessError && error.code === 'cleanup_failed') throw error;
      scope.signal.throwIfAborted();
      return { ok: false, message: 'MCP 服务控制失败' + (error instanceof RuntimeProcessError ? ' (' + error.code + ')' : '') };
    } finally { scope.dispose(); }
  }

  async startService(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<McpStartStopResult> {
    return this.controlService(manifest, 'start', options);
  }

  async stopService(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<McpStartStopResult> {
    return this.controlService(manifest, 'stop', options);
  }

  async listHttpToolDetails(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<McpToolInfo[]> {
    const workspaceValidation = this.validateManifestWorkspace(manifest);
    if (!workspaceValidation.ok) {
      throw new Error(workspaceValidation.message);
    }
    // tools/list 会把可用能力暴露给 agent；Unity MCP 也要先确认当前 Editor
    // 没有误连到别的项目，避免后续基于错项目继续规划操作。
    await this.ensureUnityMcpProjectMatchesManifest(manifest, options);
    const endpoint = this.getHttpEndpoint(manifest);
    const cacheKey = `${manifest.id}|${endpoint}`;
    const cached = this.httpToolDetailsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.tools.map((tool) => ({ ...tool }));
    }
    const result = await this.sendHttpRequest<{ tools?: Array<{ name?: string; title?: string; description?: string; inputSchema?: unknown }> }>(manifest, 'tools/list', {}, options);
    const tools = (result.tools || [])
      .map((tool) => ({
        name: String(tool.name || '').trim(),
        title: typeof tool.title === 'string' ? tool.title : undefined,
        description: typeof tool.description === 'string' ? tool.description : undefined,
        inputSchema: tool.inputSchema,
      }))
      .filter((tool) => tool.name);
    this.httpToolDetailsCache.set(cacheKey, {
      expiresAt: Date.now() + HTTP_MCP_TOOL_CACHE_TTL_MS,
      tools,
    });
    return tools.map((tool) => ({ ...tool }));
  }

  async listHttpTools(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<string[]> {
    return (await this.listHttpToolDetails(manifest, options)).map((tool) => tool.name);
  }

  async listToolDetails(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<McpToolInfo[]> {
    if (manifest.type === 'http') return this.listHttpToolDetails(manifest, options);
    return this.listStdioToolDetails(manifest, options);
  }

  async listTools(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<string[]> {
    return (await this.listToolDetails(manifest, options)).map((tool) => tool.name);
  }

  private async callHttpToolRaw(manifest: McpManifestRecord, toolName: string, args: Record<string, unknown>, options: McpOperationOptions = {}): Promise<McpToolCallResult> {
    const result = await this.sendHttpRequest<{ isError?: boolean; content?: unknown; structuredContent?: unknown; structured_content?: unknown; error?: unknown }>(manifest, 'tools/call', {
      name: toolName,
      arguments: args,
    }, options);
    const structuredContent = result.structuredContent ?? result.structured_content;
    const payload = result.content ?? structuredContent ?? result;
    const content = formatMcpToolPayload(payload);
    const error = typeof result.error === 'string' ? result.error : undefined;
    return { ok: result.isError !== true && !error, content,
      ...(structuredContent !== undefined ? { structuredContent } : {}), ...(error ? { error } : {}) };
  }

  async callHttpTool(manifest: McpManifestRecord, toolName: string, args: Record<string, unknown>, options: McpOperationOptions = {}): Promise<McpToolCallResult> {
    const workspaceValidation = this.validateManifestWorkspace(manifest);
    if (!workspaceValidation.ok) {
      throw new Error(workspaceValidation.message);
    }
    await this.ensureUnityMcpProjectMatchesManifest(manifest, options);
    options.signal?.throwIfAborted();
    return this.callHttpToolRaw(manifest, toolName, args, options);
  }

  async callTool(manifest: McpManifestRecord, toolName: string, args: Record<string, unknown>, options: McpOperationOptions = {}): Promise<McpToolCallResult> {
    if (options.signal?.aborted) throw new McpOperationError('cancelled');
    if (manifest.type === 'http') return this.callHttpTool(manifest, toolName, args, options);
    return this.callStdioTool(manifest, toolName, args, options);
  }

  private async listStdioToolDetails(manifest: McpManifestRecord, options: McpOperationOptions = {}): Promise<McpToolInfo[]> {
    this.assertStdioWorkspace(manifest, options);
    await this.ensureUnityMcpProjectMatchesManifest(manifest, options);
    const result = await this.sendStdioRequest<{ tools?: Array<{ name?: string; title?: string; description?: string; inputSchema?: unknown }> }>(
      manifest,
      'tools/list',
      {},
      options,
    );
    return (result.tools || [])
      .map((tool) => ({
        name: String(tool.name || '').trim(),
        title: typeof tool.title === 'string' ? tool.title : undefined,
        description: typeof tool.description === 'string' ? tool.description : undefined,
        inputSchema: tool.inputSchema,
      }))
      .filter((tool) => tool.name);
  }

  private async callStdioToolRaw(manifest: McpManifestRecord, toolName: string, args: Record<string, unknown>, options: McpOperationOptions = {}): Promise<McpToolCallResult> {
    const result = await this.sendStdioRequest<{ isError?: boolean; content?: unknown; structuredContent?: unknown; structured_content?: unknown; error?: unknown }>(
      manifest,
      'tools/call',
      { name: toolName, arguments: args },
      options,
    );
    const structuredContent = result.structuredContent ?? result.structured_content;
    const payload = result.content ?? structuredContent ?? result;
    const content = formatMcpToolPayload(payload);
    const error = typeof result.error === 'string' ? result.error : undefined;
    return { ok: result.isError !== true && !error, content,
      ...(structuredContent !== undefined ? { structuredContent } : {}), ...(error ? { error } : {}) };
  }

  private async callStdioTool(manifest: McpManifestRecord, toolName: string, args: Record<string, unknown>, options: McpOperationOptions = {}): Promise<McpToolCallResult> {
    this.assertStdioWorkspace(manifest, options);
    await this.ensureUnityMcpProjectMatchesManifest(manifest, options);
    return this.callStdioToolRaw(manifest, toolName, args, options);
  }

  private expandEnvMap(values: Record<string, string>): Record<string, string> {
    // Environment values are data, including tokens and URL/query fragments.
    // Only known placeholders expand; filesystem normalization belongs to paths.
    return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, expandManifestText(value, this.config)]));
  }

  private assertStdioWorkspace(manifest: McpManifestRecord, options: McpOperationOptions): void {
    if (manifest.isolation?.cwdMode === 'turn_primary') {
      if (!options.stdioExchange) throw new Error('isolated_mcp_turn_owner_required');
      return;
    }
    const workspaceValidation = this.validateManifestWorkspace(manifest);
    if (!workspaceValidation.ok) throw new Error(workspaceValidation.message);
  }

  private async sendStdioRequest<T>(manifest: McpManifestRecord, method: string, params: Record<string, unknown>, options: McpOperationOptions = {}): Promise<T> {
    if (options.stdioExchange) {
      if (method !== 'tools/list' && method !== 'tools/call') throw new Error('isolated_mcp_method_unavailable');
      return await options.stdioExchange(method, params, options.onToolDispatch) as T;
    }
    if (this.requiresStdioIsolation(manifest)) throw new Error('isolated_mcp_turn_owner_required');
    if (options.signal?.aborted) throw new McpOperationError('cancelled');
    const workspaceValidation = this.validateManifestWorkspace(manifest);
    if (!workspaceValidation.ok) throw new Error(workspaceValidation.message);
    const launcher = expandManifestValue(manifest.launcher, this.config);
    if (!launcher || !fs.existsSync(launcher)) throw new Error('MCP stdio launcher unavailable');
    const scope = openMcpOperation(options);
    const prefix = "$OutputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=$OutputEncoding;[Console]::OutputEncoding=$OutputEncoding;$ErrorActionPreference='Stop';";
    const command = prefix + "& '" + launcher.replaceAll("'", "''") + "'";
    try {
      const credentialPlan = getMcpCredentialPlan(manifest, loadShippedMcpCredentialGrants());
      if (credentialPlan.names.length && manifest.enabled === false) throw new Error('mcp_service_disabled');
      const recheckBinding = () => {
        const current = listEffectiveMcpManifests().filter(row => typeof row.id === 'string' && row.id.toLowerCase() === manifest.id.toLowerCase());
        if (current.length !== 1 || current[0]!.id !== manifest.id || current[0]!.enabled === false
          || current[0]!.manifestPath !== manifest.manifestPath || !getMcpCredentialPlan(current[0]!, loadShippedMcpCredentialGrants()).allowed) {
          throw new Error('mcp_credentials_not_authorized');
        }
        verifyMcpCredentialLauncher(launcher, getSuiteRoot());
      };
      if (credentialPlan.allowed && credentialPlan.names.length) recheckBinding();
      const credentials = await resolveMcpLaunchCredentials(credentialPlan, manifest.id, getCtiHome(), scope.signal);
      if (credentialPlan.names.length) recheckBinding();
      const result = await exchangeMcpStdio<T>({
        executable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
        cwd: getManifestCwd(manifest, this.config), env: { ...this.expandEnvMap(manifest.env ?? {}), ...credentials },
        method, params, signal: scope.signal, maxOutputBytes: options.maxOutputBytes, onToolDispatch: options.onToolDispatch,
      });
      requireNoCredentialEcho(result, credentials);
      return result;
    } finally { scope.dispose(); }
  }

  private getHttpEndpoint(manifest: McpManifestRecord): string {
    const endpoint = expandManifestValue(manifest.healthCheck?.url || manifest.launcher || '', this.config);
    if (!endpoint) throw new Error('HTTP MCP 缺少 endpoint');
    return endpoint;
  }

  private async getHttpSession(manifest: McpManifestRecord, endpoint: string, signal?: AbortSignal,
    budget: McpHttpResponseBudget = createMcpHttpResponseBudget()): Promise<HttpMcpSession> {
    signal?.throwIfAborted();
    const cacheKey = `${manifest.id}|${endpoint}`;
    const cached = this.httpSessions.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached;

    const initId = randomUUID();
    const initResponse = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: HTTP_MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: HTTP_MCP_INIT_VERSION,
          capabilities: {},
          clientInfo: { name: 'codex-im-suite-local-agent', version: '0.1.0' },
        },
      }),
    });
    const reply = await readMcpHttpRpcReply<Record<string, unknown>>(initResponse, initId, budget, signal);
    if ('errorCode' in reply) throw new McpHttpTransportError('rpc_error');
    const { protocolVersion, capabilities } = reply.result;
    if (typeof protocolVersion !== 'string' || !HTTP_MCP_SUPPORTED_HANDSHAKES.has(protocolVersion)
      || !capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
      throw new McpHttpTransportError('protocol_error');
    }
    const sessionId = initResponse.headers.get('mcp-session-id') ?? undefined;
    if (sessionId !== undefined && !/^[\x21-\x7e]{1,4096}$/u.test(sessionId)) throw new McpHttpTransportError('protocol_error');
    const session = { protocolVersion, sessionId, expiresAt: Date.now() + HTTP_MCP_SESSION_TTL_MS };
    signal?.throwIfAborted();
    const notificationResponse = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: httpMcpSessionHeaders(session),
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    });
    const acknowledgement = await readMcpHttpResponse(notificationResponse, budget, signal);
    if (notificationResponse.status !== 202 || acknowledgement !== '') throw new McpHttpTransportError('protocol_error');
    signal?.throwIfAborted();
    this.httpSessions.set(cacheKey, session);
    return session;
  }

  private async sendHttpRequestOnce<T>(
    manifest: McpManifestRecord,
    endpoint: string,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    budget: McpHttpResponseBudget = createMcpHttpResponseBudget(),
    onToolDispatch?: () => void,
  ): Promise<T> {
    signal?.throwIfAborted();
    const session = await this.getHttpSession(manifest, endpoint, signal, budget);
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const bodyText = JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params });
    if (method === 'tools/call') onToolDispatch?.();
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: httpMcpSessionHeaders(session),
      body: bodyText,
    });
    const invalidateSession = (): never => {
      // A late response must not discard a different session installed by a concurrent call.
      const key = `${manifest.id}|${endpoint}`;
      if (this.httpSessions.get(key) === session) this.httpSessions.delete(key);
      throw new McpHttpTransportError('session_error');
    };
    const reply = await readMcpHttpRpcReply<T>(response, requestId, budget, signal).catch(error => {
      if (session.sessionId !== undefined && error instanceof McpHttpTransportError && error.code === 'http_error' && error.status === 404) {
        return invalidateSession();
      }
      throw error;
    });
    if ('errorCode' in reply) {
      // Some older SDK servers send their session-not-found code with HTTP 200.
      if (session.sessionId !== undefined && reply.errorCode === -32001) return invalidateSession();
      throw new McpHttpTransportError('rpc_error');
    }
    return reply.result;
  }

  private async sendHttpRequest<T>(manifest: McpManifestRecord, method: string, params: Record<string, unknown>, options: McpOperationOptions = {}): Promise<T> {
    const endpoint = this.getHttpEndpoint(manifest);
    const scope = openMcpOperation(options);
    const budget = createMcpHttpResponseBudget(options.maxOutputBytes);
    try {
      scope.signal.throwIfAborted();
      return await this.sendHttpRequestOnce<T>(manifest, endpoint, method, params, scope.signal, budget, options.onToolDispatch);
    } catch (error) {
      if (scope.signal.aborted) throw scope.signal.reason;
      if (!(error instanceof McpHttpTransportError) || error.code !== 'session_error') throw error;
      // A tools/call may already have produced effects before its reply failed.
      // Only read-only discovery/resource requests may renew and replay.
      if (method !== 'tools/list' && method !== 'resources/read') throw error;
      return await this.sendHttpRequestOnce<T>(manifest, endpoint, method, params, scope.signal, budget);
    } finally {
      scope.dispose();
    }
  }
}
