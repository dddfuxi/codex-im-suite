import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertUnredirectedPath, readBoundedIsolationFile } from '../artifacts/isolation-lease.js';
import { writeUtf8TextAtomic } from '../atomic-text-file.js';
import { parseStrictJsonRecord } from '../strict-json-record.js';
import { resolveRuntimeCatalogLayout } from '../runtime-catalog-layout.js';

export type ExtensionKind = 'skills' | 'mcp' | 'plugins';
export interface ExtensionSelection { kind: ExtensionKind; id: string; enabled: boolean; binding: string }
const schema = 'cti-bridge-extensions/v1';
export const extensionHash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const validExtensionId = (id: unknown): id is string => typeof id === 'string'
  && /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]{0,94}[a-zA-Z0-9_-])?$/u.test(id)
  && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(id);
const statePath = (root: string) => path.join(root, 'extensions', 'bridge-selection.json');
export const exists = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });

export function readExtensionSelections(root: string) {
  const file = statePath(root);
  assertUnredirectedPath(file, true);
  if (!exists(file)) return { hash: '', items: [] as ExtensionSelection[] };
  const bytes = readBoundedIsolationFile(file, 256 * 1024);
  const data = parseStrictJsonRecord(bytes);
  if (data.schema !== schema || !Array.isArray(data.items) || data.items.length > 1024 || Object.keys(data).length !== 2) {
    throw new Error('invalid_bridge_extensions');
  }
  const seen = new Set<string>();
  for (const item of data.items) {
    if (!item || !validExtensionId(item.id) || !['skills', 'plugins', 'mcp'].includes(item.kind)
      || typeof item.enabled !== 'boolean' || typeof item.binding !== 'string' || !/^[0-9a-f]{64}$/u.test(item.binding)
      || Object.keys(item).length !== 4) throw new Error('invalid_bridge_extension');
    const key = item.kind + ':' + item.id.toLowerCase();
    if (seen.has(key)) throw new Error('ambiguous_bridge_extension');
    seen.add(key);
  }
  return { hash: extensionHash(bytes), items: data.items as ExtensionSelection[] };
}

export function saveExtensionSelection(root: string, previous: string, selection: ExtensionSelection, valid: () => boolean) {
  const file = statePath(root), lock = file + '.lock';
  assertUnredirectedPath(file, true);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assertUnredirectedPath(path.dirname(file));
  const fd = fs.openSync(lock, 'wx', 0o600);
  try {
    const snapshot = readExtensionSelections(root);
    const items = snapshot.items.filter(item => item.kind !== selection.kind || item.id !== selection.id);
    if (snapshot.hash !== previous || items.length >= 1024 || !valid()) throw new Error('bridge_extension_changed');
    items.push(selection);
    const text = JSON.stringify({ schema, items });
    if (Buffer.byteLength(text) > 256 * 1024) throw new Error('bridge_extension_limit');
    writeUtf8TextAtomic(file, text);
    if (readExtensionSelections(root).hash !== extensionHash(text)) throw new Error('bridge_extension_unverified');
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

export const extensionCodexHome = () => process.env.CTI_CODEX_GLOBAL_HOME || path.join(os.homedir(), '.codex');
export function blockedBridgeSkills() {
  const extra = (process.env.CTI_CODEX_BLOCKED_SKILLS || '').split(/[;,\n]/u).map(s => s.trim().toLowerCase()).filter(Boolean);
  return new Set(['github-memory-protocol', ...extra]);
}

export interface Manifest {
  kind: ExtensionKind; id: string; data: Record<string, unknown>; file: string; shipped: boolean; hash: string;
}
const types = { skills: ['skill'], mcp: ['stdio', 'http'], plugins: ['plugin'] };
export function extensionCatalog(root: string) {
  const layout = resolveRuntimeCatalogLayout();
  const index = new Map<string, Manifest>();
  const ambiguous = new Set<string>();
  for (const kind of ['skills', 'mcp', 'plugins'] as const) {
    for (const shipped of [true, false]) {
      const base = shipped ? path.dirname(layout.mcpDirectory) : path.join(root, 'extensions', 'manifests');
      const dir = path.join(base, kind + '.d');
      assertUnredirectedPath(dir, true);
      if (!exists(dir)) continue;
      const names = fs.readdirSync(dir).filter(name => /\.json$/iu.test(name));
      if (names.length > 512) throw new Error('catalog_limit');
      for (const name of names.sort()) {
        const file = path.join(dir, name);
        const raw = readBoundedIsolationFile(file, 256 * 1024);
        const data = parseStrictJsonRecord(raw);
        if (!validExtensionId(data.id) || typeof data.type !== 'string' || !types[kind].includes(data.type)
          || (data.enabled !== undefined && typeof data.enabled !== 'boolean')) throw new Error('invalid_catalog');
        const key = data.id.toLowerCase(), old = index.get(key);
        if (old && !(old.shipped && !shipped && old.kind === kind && old.id === data.id)) ambiguous.add(key);
        index.set(key, { kind, id: data.id, file, shipped, data, hash: extensionHash(raw) });
      }
    }
  }
  return { index, ambiguous, layout };
}

export function skillSource(root: string, home: string, id: string, manifest?: Manifest) {
  if (!validExtensionId(id) || /^(?:claude-to-im(?:-core)?|codex-im-suite)$/iu.test(id) || blockedBridgeSkills().has(id.toLowerCase())) return;
  const installed = path.join(home, 'skills', id);
  const disabled = path.join(root, 'extensions', 'disabled', 'skills', id);
  for (const dir of [installed, disabled]) assertUnredirectedPath(dir, true);
  if (exists(installed) && exists(disabled)) throw new Error('ambiguous_skill');
  let dir: string, origin: 'installed' | 'disabled' | 'bundled';
  if (exists(installed)) { dir = installed; origin = 'installed'; }
  else if (exists(disabled)) { dir = disabled; origin = 'disabled'; }
  else {
    if (manifest?.kind !== 'skills' || !manifest.shipped || manifest.id !== id || manifest.data.installState !== 'bundled'
      || manifest.data.enabled === false || typeof manifest.data.source !== 'string'
      || manifest.data.source.replaceAll('\\', '/') !== '${SUITE_ROOT}/extensions/skills/' + id) return;
    dir = path.join(resolveRuntimeCatalogLayout().resourceRoot, 'extensions', 'skills', id);
    origin = 'bundled';
    assertUnredirectedPath(dir, true);
    if (!exists(dir)) return;
  }
  const file = path.join(dir, 'SKILL.md');
  const contents = readBoundedIsolationFile(file, 1024 * 1024);
  if (!contents.length) return;
  return { dir, origin, binding: extensionHash(JSON.stringify([dir, extensionHash(contents), manifest?.hash])) };
}

// Only a link to the reviewed source can be removed. An old copied folder or an unrelated
// junction belongs to the operator and is never recursively removed or replaced here.
export function verifySkillTarget(targetRoot: string, id: string, source: string) {
  assertUnredirectedPath(targetRoot, true);
  const target = path.join(targetRoot, id);
  const entry = fs.lstatSync(target, { throwIfNoEntry: false });
  if (entry && (!entry.isSymbolicLink() || path.relative(path.resolve(targetRoot, fs.readlinkSync(target)), source))) {
    throw new Error('unmanaged_skill_target');
  }
  return { target, linked: !!entry };
}

export function projectBridgeSkills(root: string, home: string, targetRoot: string, selections: ExtensionSelection[]) {
  const handled = new Set<string>();
  const selected = selections.filter(row => row.kind === 'skills');
  if (!selected.length) return handled;
  const { index, ambiguous } = extensionCatalog(root);
  for (const row of selected) {
    const key = row.id.toLowerCase();
    if (ambiguous.has(key)) throw new Error('ambiguous_skill');
    const source = skillSource(root, home, row.id, index.get(key));
    if (!source) {
      // A removed package must not remain reachable through an earlier Bridge projection.
      handled.add(key);
      assertUnredirectedPath(targetRoot, true);
      const target = path.join(targetRoot, row.id);
      if (exists(target)) {
        const destination = path.resolve(targetRoot, fs.readlinkSync(target));
        const allowed = [path.join(home, 'skills'), path.join(root, 'extensions', 'disabled', 'skills'),
          path.join(resolveRuntimeCatalogLayout().resourceRoot, 'extensions', 'skills')];
        if (!allowed.some(dir => !path.relative(path.join(dir, row.id), destination))) throw new Error('unmanaged_skill_target');
        fs.unlinkSync(target);
      }
      continue;
    }
    const { target, linked } = verifySkillTarget(targetRoot, row.id, source.dir);
    handled.add(key);
    if (!row.enabled || source.binding !== row.binding) {
      if (linked) fs.unlinkSync(target);
    } else if (!linked) {
      fs.mkdirSync(targetRoot, { recursive: true });
      assertUnredirectedPath(targetRoot);
      fs.symlinkSync(source.dir, target, 'junction');
    }
  }
  return handled;
}

interface PluginTable { id: string; market: string; enabled?: boolean; line?: number }
// Only native, explicit plugin table headers and literal booleans are controllable. Never
// copy unrelated TOML (provider settings, credentials, projects) into the IM catalog.
export function pluginTables(content: string) {
  const tables: PluginTable[] = [];
  let current: PluginTable | undefined;
  for (const [i, line] of content.split('\n').entries()) {
    const text = line.trim();
    if (text.startsWith('#')) continue;
    if (/"""|'''/u.test(text)) throw new Error('unsupported_multiline_toml');
    if (text.startsWith('[')) {
      current = undefined;
      const match = /^\[plugins\.(["'])([a-zA-Z0-9_.-]+)@([a-zA-Z0-9_.-]+)\1\]\s*(?:#.*)?$/u.exec(text);
      if (match && validExtensionId(match[2]) && validExtensionId(match[3])) {
        current = { id: match[2], market: match[3] };
        tables.push(current);
      }
    } else if (current && /^enabled\s*=/u.test(text)) {
      const value = /^enabled\s*=\s*(true|false)\s*(?:#.*)?$/u.exec(text);
      if (!value || current.line !== undefined) throw new Error('invalid_plugin_config');
      current.enabled = value[1] === 'true';
      current.line = i;
    }
  }
  return tables;
}

export function pluginCacheBinding(home: string, table: PluginTable) {
  const directory = path.join(home, 'plugins', 'cache', table.market, table.id);
  assertUnredirectedPath(directory, true);
  if (!exists(directory)) return;
  const versions = fs.readdirSync(directory, { withFileTypes: true });
  if (versions.length > 64) return;
  const records: string[] = [];
  for (const entry of versions) {
    if (!(entry.isDirectory() && validExtensionId(entry.name))) continue;
    const file = path.join(directory, entry.name, '.codex-plugin', 'plugin.json');
    assertUnredirectedPath(file, true);
    if (!exists(file)) continue;
    const raw = readBoundedIsolationFile(file, 256 * 1024);
    if (parseStrictJsonRecord(raw).name !== table.id) return;
    records.push(entry.name + ':' + extensionHash(raw));
  }
  if (records.length) return extensionHash(JSON.stringify([directory, records.sort(), table.enabled]));
}

export function projectBridgePlugins(content: string, selections: ExtensionSelection[]) {
  const selected = selections.filter(row => row.kind === 'plugins');
  if (!selected.length) return content;
  const tables = pluginTables(content), lines = content.split('\n');
  for (const row of selected) {
    const matches = tables.filter(table => table.id.toLowerCase() === row.id.toLowerCase());
    if (matches.length > 1 || (matches.length && matches[0].line === undefined)) throw new Error('ambiguous_bridge_plugin');
    if (matches[0]?.line !== undefined && (!row.enabled || row.binding !== pluginCacheBinding(extensionCodexHome(), matches[0]))) {
      lines[matches[0].line] = 'enabled = false';
    }
  }
  return lines.join('\n');
}

export function manifestBinding(manifest: Manifest) {
  return extensionHash(JSON.stringify([manifest.file, manifest.hash]));
}

export function projectBridgeMcp<T extends { id: string; manifestPath: string; enabled?: boolean; requiredEnvironment?: readonly string[] }>(
  root: string, rows: T[],
): T[] {
  const choices = readExtensionSelections(root).items.filter(item => item.kind === 'mcp');
  if (!choices.length) return rows;
  const { index, ambiguous } = extensionCatalog(root);
  return rows.map(row => {
    const key = row.id.toLowerCase();
    const choice = choices.find(item => item.id.toLowerCase() === key);
    if (!choice) return row;
    const manifest = index.get(key);
    const matched = manifest?.kind === 'mcp' && manifest.id === row.id && row.id === choice.id && !ambiguous.has(key)
      && !path.relative(manifest.file, row.manifestPath) && choice.binding === manifestBinding(manifest);
    // User launchers and credential-bearing definitions never become executable via an IM override.
    const enabled = !!(matched && choice.enabled && (row.enabled !== false || (manifest.shipped && !row.requiredEnvironment?.length)));
    return { ...row, enabled };
  });
}
