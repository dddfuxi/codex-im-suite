import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CTI_HOME, assertRuntimeConfigHome, readEnvEntries } from './config.js';
import type { McpManifestRecord } from './mcp-bridge.js';
import { MAX_MCP_CREDENTIAL_BYTES, readMcpCredentialVault, resolveMcpCredentialVaultRoot } from './mcp-credential-vault.js';
import { resolveRuntimeCatalogLayout } from './runtime-catalog-layout.js';
import { runRuntimeShell } from './runtime-process.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_KEYS_PER_SERVICE = 16;
const MAX_KEYS = 64;
const keyPattern = /^[A-Z][A-Z0-9_]{0,95}$/u;
const deniedNames = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TMP', 'TEMP', 'TMPDIR', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'LANG', 'LC_ALL',
  'PSMODULEPATH', 'ELECTRON_RUN_AS_NODE', 'BASH_ENV', 'ENV', 'IFS', 'LIBPATH', 'SHLIB_PATH',
]);

type CredentialSource = 'user_vault' | 'bridge_config' | 'windows_user';
type CredentialStatus = { name: string } & ({ status: 'available'; source: CredentialSource }
  | { status: 'missing' | 'blocked'; source: null });
type CredentialResolution = CredentialStatus & { value?: string };
type CredentialManifest = Pick<McpManifestRecord, 'id' | 'enabled' | 'launcher' | 'stopLauncher' | 'cwd' | 'env' | 'isolation'
  | 'type' | 'source' | 'registerName' | 'requiredEnvironment'>;
type CredentialPlan = { names: string[]; allowed: boolean };
type ReadUserEnvironment = (names: readonly string[], signal?: AbortSignal) => Promise<ReadonlyMap<string, string | null>>;
type ReadVault = typeof readMcpCredentialVault;

function validName(value: unknown): value is string {
  return typeof value === 'string' && keyPattern.test(value) && !deniedNames.has(value)
    && !/^(?:CTI|CODEX|NODE|NPM|PYTHON|DOTNET|LD|DYLD)_/u.test(value);
}

function declaredNames(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_KEYS_PER_SERVICE || !value.every(validName) || new Set(value).size !== value.length) return null;
  return [...value].sort();
}

function requireNoPathRedirect(file: string): void {
  const canonical = (candidate: string) => process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  if (canonical(fs.realpathSync.native(file)) !== canonical(path.resolve(file))) throw new Error('credential_source_unavailable');
}

// A bounded ordinary file read. Do not open a link, a special file or a replacement
// that differs from the inspected file; do not read through an arbitrary path supplied by a model.
function readBoundedFile(file: string, maxBytes: number): string {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) throw new Error('credential_source_unavailable');
  requireNoPathRedirect(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev || opened.size > maxBytes) {
      throw new Error('credential_source_unavailable');
    }
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = fs.readSync(fd, bytes, size, bytes.length - size, size);
      if (!read) break;
      size += read;
    }
    const after = fs.fstatSync(fd);
    const present = fs.lstatSync(file);
    requireNoPathRedirect(file);
    if (size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
      || !present.isFile() || present.nlink !== 1 || present.ino !== opened.ino || present.dev !== opened.dev) {
      throw new Error('credential_source_unavailable');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally { fs.closeSync(fd); }
}

/** Private Runtime helper for verifying the reviewed catalog bytes before using a local delegation. */
export function readMcpCredentialManifestSnapshot(file: string): string {
  const raw = readBoundedFile(file, MAX_MANIFEST_BYTES);
  parseStrictJsonObjectText(raw, 48);
  return raw;
}

export function readMcpCredentialLauncherSnapshot(file: string): string {
  return readBoundedFile(file, 1024 * 1024);
}

/** Only this Runtime distribution's shipped entries can authorize credential access. */
export function loadShippedMcpCredentialGrants(directory = resolveRuntimeCatalogLayout().mcpDirectory): ReadonlyMap<string, CredentialManifest> {
  const grants = new Map<string, CredentialManifest>();
  const seen = new Set<string>();
  const serviceKeys = new Set<string>();
  let files: string[];
  try {
    requireNoPathRedirect(directory);
    files = fs.readdirSync(directory).filter(name => name.endsWith('.json'));
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return grants;
    throw new Error('mcp_credential_catalog_unavailable');
  }
  try {
    for (const name of files) {
      const record = parseStrictJsonObjectText(readBoundedFile(path.join(directory, name), MAX_MANIFEST_BYTES), 48);
      if (typeof record.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(record.id)) throw new Error();
      const id = record.id.toLowerCase();
      if (seen.has(id)) throw new Error();
      seen.add(id);
      const names = declaredNames(record.requiredEnvironment);
      if (names === null) throw new Error();
      if (!names.length) continue;
      if (record.type !== 'stdio' || record.isolation !== undefined || typeof record.launcher !== 'string' || !record.launcher
        || typeof record.cwd !== 'string' || !record.cwd || Object.keys(record.env ?? {}).some(key => names.includes(key.toUpperCase()))) throw new Error();
      for (const name of names) {
        if (serviceKeys.has(name)) throw new Error();
        serviceKeys.add(name);
      }
      grants.set(record.id, record as CredentialManifest);
    }
    if (serviceKeys.size > MAX_KEYS) throw new Error();
    return grants;
  } catch { throw new Error('mcp_credential_catalog_unavailable'); }
}

export function shippedMcpCredentialNames(configuredSuiteRoot?: string): ReadonlySet<string> {
  const current = resolveRuntimeCatalogLayout().mcpDirectory;
  const selected = resolveRuntimeCatalogLayout(undefined, configuredSuiteRoot).mcpDirectory;
  const records = [...new Set([current, selected])].flatMap(directory => [...loadShippedMcpCredentialGrants(directory).values()]);
  return new Set(records.flatMap(record => declaredNames(record.requiredEnvironment) ?? []));
}

export function getMcpCredentialPlan(manifest: CredentialManifest, grants: ReadonlyMap<string, CredentialManifest>): CredentialPlan {
  const shipped = grants.get(manifest.id);
  const trustedNames = declaredNames(shipped?.requiredEnvironment) ?? [];
  const requested = declaredNames(manifest.requiredEnvironment);
  const sameBinding = shipped !== undefined && (['type', 'launcher', 'stopLauncher', 'cwd', 'env', 'isolation', 'source', 'registerName'] as const)
    .every(property => isDeepStrictEqual(shipped[property], manifest[property]));
  const allowed = requested !== null && ((!trustedNames.length && requested.length === 0)
    || (sameBinding && (manifest.requiredEnvironment === undefined || isDeepStrictEqual(requested, trustedNames))));
  // Extensions cannot publish caller-supplied strings as credential metadata.
  return { names: trustedNames, allowed };
}

/** Only a regular executable owned by the selected resource root may receive the grant. */
export function verifyMcpCredentialLauncher(launcher: string, resourceRoot: string): void {
  try {
    if (!path.isAbsolute(launcher)) throw new Error();
    const relative = path.relative(resourceRoot, launcher);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error();
    const stat = fs.lstatSync(launcher);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error();
    requireNoPathRedirect(launcher);
  } catch { throw new Error('mcp_credential_launcher_unavailable'); }
}

async function readWindowsUserEnvironment(names: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, string | null>> {
  if (!names.length || process.platform !== 'win32') return new Map();
  if (names.length > MAX_KEYS || !names.every(validName)) throw new Error('credential_source_unavailable');
  // The command contains validated *names* only. Values stay in private bounded IPC;
  // literal GetValue rejects implicit expansion and no user profile script is run.
  const list = names.map(name => `'${name}'`).join(',');
  const result = await runRuntimeShell(`$ErrorActionPreference='Stop';$v=@{};` +
    `$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$false);` +
    `try{foreach($n in @(${list})){if($null -eq $k){continue};` +
    `$s=$k.GetValue($n,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);` +
    `if($null -ne $s){if($s -isnot [string]){throw 'invalid_user_environment'};$v[$n]=$s}}}` +
    `finally{if($null -ne $k){$k.Dispose()}};[Console]::Write((ConvertTo-Json -InputObject $v -Compress));`,
  { cwd: path.dirname(process.execPath), powershell: true, timeoutMs: 5000, maxOutputBytes: 512 * 1024, signal });
  if (result.exitCode !== 0 || result.stderr) throw new Error('credential_source_unavailable');
  const value = parseStrictJsonObjectText(result.stdout, 2);
  const entries = Object.entries(value);
  const parsed = new Map<string, string>();
  for (const [key, value] of entries) {
    if (!names.includes(key) || typeof value !== 'string') throw new Error('credential_source_unavailable');
    parsed.set(key, value);
  }
  return parsed;
}

function resolveValue(name: string, value: string | null | undefined, source: CredentialSource): CredentialResolution {
  if (value == null || !value.trim()) return { name, status: 'missing', source: null };
  if (Buffer.byteLength(value, 'utf-8') > MAX_MCP_CREDENTIAL_BYTES || value.includes('\0')) return { name, status: 'blocked', source: null };
  return { name, status: 'available', source, value };
}

function readConfigCredentialValues(names: ReadonlySet<string>, configPath: string): ReadonlyMap<string, string | null> {
  let config: string;
  try { config = readBoundedFile(configPath, MAX_CONFIG_BYTES); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  assertRuntimeConfigHome(config, path.dirname(configPath));
  const values = new Map<string, string | null>();
  for (const [key, value] of readEnvEntries(config)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (!names.has(name)) continue;
    // null marks an ambiguous duplicate; undefined is the only fallback case.
    values.set(name, values.has(name) ? null : value);
  }
  return values;
}

async function readFallbackCredentials(names: readonly string[], configPath: string, signal?: AbortSignal,
  readUser: ReadUserEnvironment = readWindowsUserEnvironment): Promise<Map<string, CredentialResolution>> {
  const resolutions = new Map<string, CredentialResolution>();
  if (!names.length) return resolutions;
  const block = (name: string) => resolutions.set(name, { name, status: 'blocked', source: null });
  try {
    signal?.throwIfAborted();
    const configured = readConfigCredentialValues(new Set(names), configPath);
    for (const name of names) {
      if (!configured.has(name)) continue;
      const value = configured.get(name);
      if (value === null) block(name);
      else resolutions.set(name, resolveValue(name, value, 'bridge_config'));
    }
  } catch { signal?.throwIfAborted(); names.forEach(block); return resolutions; }
  const pending = names.filter(name => !resolutions.has(name));
  if (!pending.length) return resolutions;
  try {
    const values = await readUser(pending, signal);
    signal?.throwIfAborted();
    for (const name of pending) resolutions.set(name, resolveValue(name, values.get(name), 'windows_user'));
  } catch { signal?.throwIfAborted(); pending.forEach(block); }
  return resolutions;
}

async function readVaultCredentials(ctiHome: string, id: string, names: readonly string[], signal?: AbortSignal,
  readVault: ReadVault = readMcpCredentialVault): Promise<Map<string, CredentialResolution>> {
  const resolved = new Map<string, CredentialResolution>();
  for (const name of names) {
    signal?.throwIfAborted();
    try {
      const value = await readVault(ctiHome, id, name, signal);
      signal?.throwIfAborted();
      if (value !== undefined) resolved.set(name, resolveValue(name, value, 'user_vault'));
    } catch { signal?.throwIfAborted(); resolved.set(name, { name, status: 'blocked', source: null }); }
  }
  return resolved;
}

export async function resolveMcpLaunchCredentials(plan: CredentialPlan, id: string, ctiHome: string, signal?: AbortSignal): Promise<Record<string, string>> {
  if (!plan.allowed) throw new Error('mcp_credentials_not_authorized');
  if (!plan.names.length) return {};
  ctiHome = resolveMcpCredentialVaultRoot(ctiHome);
  const resolutions = await readVaultCredentials(ctiHome, id, plan.names, signal);
  const pending = plan.names.filter(name => !resolutions.has(name));
  for (const [name, value] of await readFallbackCredentials(pending, path.join(ctiHome, 'config.env'), signal)) resolutions.set(name, value);
  if ([...resolutions.values()].some(credential => credential.status === 'blocked')) throw new Error('mcp_credentials_unavailable');
  if ([...resolutions.values()].some(credential => credential.status === 'missing')) throw new Error('mcp_credentials_missing');
  return Object.fromEntries([...resolutions].map(([name, credential]) => [name, credential.value!]));
}

export async function listMcpCredentialStatus(manifests: readonly CredentialManifest[], signal?: AbortSignal, options?: {
  grants?: ReadonlyMap<string, CredentialManifest>; ctiHome?: string; readUser?: ReadUserEnvironment; readVault?: ReadVault;
}): Promise<{ protocol: 'cti-mcp-credential-status/v1'; items: { id: string; credentials: CredentialStatus[] }[] }> {
  const ctiHome = resolveMcpCredentialVaultRoot(options?.ctiHome ?? CTI_HOME);
  const grants = options?.grants ?? loadShippedMcpCredentialGrants();
  const entries = manifests.map(manifest => ({ id: manifest.id, plan: getMcpCredentialPlan(manifest, grants) }))
    .filter(({ id, plan }) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(id) && plan.names.length);
  if (entries.length > 128) throw new Error('mcp_credential_catalog_unavailable');
  const seeded = new Map<string, Map<string, CredentialResolution>>();
  const pending = new Set<string>();
  for (const { id, plan } of entries) {
    if (!plan.allowed) continue;
    const resolved = await readVaultCredentials(ctiHome, id, plan.names, signal, options?.readVault);
    seeded.set(id, resolved);
    for (const name of plan.names) if (!resolved.has(name)) pending.add(name);
  }
  const fallback = await readFallbackCredentials([...pending], path.join(ctiHome, 'config.env'), signal, options?.readUser);
  return {
    protocol: 'cti-mcp-credential-status/v1',
    items: entries.map(({ id, plan }) => ({ id, credentials: plan.names.map((name): CredentialStatus => {
      const entry = plan.allowed ? seeded.get(id)?.get(name) ?? fallback.get(name) : undefined;
      return entry?.status === 'available' ? { name, status: entry.status, source: entry.source }
        : { name, status: entry?.status ?? 'blocked', source: null };
    }) })),
  };
}
