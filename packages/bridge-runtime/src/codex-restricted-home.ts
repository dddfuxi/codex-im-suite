import fs from 'node:fs';
import path from 'node:path';

function check(value: unknown): asserts value {
  if (!value) throw new Error('restricted_codex_home_invalid');
}

function safePath(value: string): string {
  check(path.isAbsolute(value) && value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value)
    && !value.split(/[\\/]/u).includes('..')
    && (process.platform !== 'win32' || (/^[a-z]:[\\/]/iu.test(value) && !value.slice(2).includes(':')
      && !value.split(/[\\/]/u).some(part => /[. ]$/u.test(part)))));
  return path.resolve(value);
}

function regular(target: string, directory: boolean): fs.BigIntStats {
  const stat = fs.lstatSync(target, { bigint: true });
  check(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)
    && path.relative(target, fs.realpathSync.native(target)) === '');
  return stat;
}

function verifiedDirectory(raw: string, create = false): string {
  const dir = safePath(raw);
  const root = path.parse(dir).root;
  check(dir !== root);
  let current = root;
  for (const segment of path.relative(root, dir).split(path.sep)) {
    current = path.join(current, segment);
    if (create && !fs.lstatSync(current, { throwIfNoEntry: false })) {
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
    }
    regular(current, true);
  }
  return dir;
}

function same(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.ino === b.ino && a.dev === b.dev && a.birthtimeNs === b.birthtimeNs;
}

function readGlobalConfig(globalHome: string): string {
  const file = path.join(verifiedDirectory(globalHome), 'config.toml');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return '';
  const before = regular(file, false);
  check(before.size <= 1024n * 1024n);
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    check(same(stat, before) && stat.nlink === 1n && stat.size === before.size);
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    check(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length - 1);
    const after = regular(file, false);
    check(same(stat, after) && stat.mtimeNs === after.mtimeNs && stat.size === after.size);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, -1));
  } finally { fs.closeSync(fd); }
}

// Parse only single-line TOML. Quoted delimiters never change the active section.
function parts(line: string, delimiter: string): string[] {
  const list: string[] = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (quote === c) quote = '';
    } else if (c === '"' || c === "'") {
      check(line.slice(i, i + 3) !== c.repeat(3));
      quote = c;
    } else if (c === '#') { line = line.slice(0, i); break; }
    else if (c === delimiter) { list.push(line.slice(start, i).trim()); start = i + 1; }
  }
  check(!quote);
  list.push(line.slice(start).trim());
  return list;
}

function literal(raw: string): string {
  check(typeof raw === 'string' && /^(?:"(?:[^"\\]|\\.)*"|'[^']*')$/u.test(raw));
  const value: string = raw.startsWith('"') ? JSON.parse(raw) : raw.slice(1, -1);
  check(!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) && value.length <= 16384);
  return value;
}

const key = (raw: string) => /^[a-zA-Z0-9_-]+$/u.test(raw) ? raw : literal(raw);

function headerTable(input: string): string {
  check(input.startsWith('{') && input.endsWith('}'));
  const names = new Set<string>();
  const fields = input.slice(1, -1).trim();
  if (!fields) return '{}';
  const entries = parts(fields, ',').map(field => {
    const pair = parts(field, '=');
    check(pair.length === 2);
    const name = key(pair[0]);
    check(/^[a-zA-Z0-9_-]+$/u.test(name) && !names.has(name.toLowerCase())
      && !/^(?:host|connection|proxy-authorization|transfer-encoding|content-length)$/iu.test(name));
    names.add(name.toLowerCase());
    return JSON.stringify(name) + ' = ' + JSON.stringify(literal(pair[1]));
  });
  check(entries.length <= 64);
  return '{ ' + entries.join(', ') + ' }';
}

/** A custom endpoint must be complete. Never silently fall back to another provider. */
function providerSettings(text: string): string | undefined {
  const top = new Map<string, string>();
  const providers = new Map<string, Map<string, string>>();
  let selected: Map<string, string> | undefined = top;
  for (const raw of text.split(/\r?\n/u)) {
    const line = parts(raw, '\0')[0];
    if (!line) continue;
    check(!/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(raw));
    if (line.startsWith('[')) {
      check(line.endsWith(']') && !line.startsWith('[['));
      const names = parts(line.slice(1, -1), '.').map(key);
      selected = undefined;
      if (names[0] === 'model_providers') {
        check(names.length === 2 && !providers.has(names[1]));
        selected = new Map();
        providers.set(names[1], selected);
      } else check(!['model_provider', 'model_catalog_json', 'profile'].includes(names[0]));
      continue;
    }
    const [field, ...values] = parts(line, '=');
    check(values.length > 0);
    if (!selected) continue;
    const name = key(field);
    check(!selected.has(name) && values[0]);
    selected.set(name, values.join('='));
  }
  for (const blocked of ['profile', 'model_providers', 'openai_base_url', 'chatgpt_base_url']) check(!top.has(blocked));
  const id = top.has('model_provider') ? literal(top.get('model_provider')!) : 'openai';
  if (id === 'openai' && !providers.has(id)) return;
  check(/^[a-zA-Z0-9_-]{1,128}$/u.test(id));
  const table = providers.get(id);
  check(table && [...table.keys()].every(name => ['name','base_url','wire_api','http_headers',
    'requires_openai_auth','experimental_bearer_token'].includes(name)));
  const name = literal(table.get('name')!);
  const address = literal(table.get('base_url')!);
  const endpoint = new URL(address);
  check(name.trim() && address === address.trim() && /^https?:\/\//iu.test(address) && !address.includes('\\')
    && !endpoint.username && !endpoint.password && !endpoint.hash && literal(table.get('wire_api')!) === 'responses');
  const lines = ['model_provider = ' + JSON.stringify(id)];
  if (top.has('model_catalog_json')) {
    const catalog = safePath(literal(top.get('model_catalog_json')!));
    verifiedDirectory(path.dirname(catalog));
    regular(catalog, false);
    lines.push('model_catalog_json = ' + JSON.stringify(catalog));
  }
  lines.push('[model_providers.' + id + ']', 'name = ' + JSON.stringify(name),
    'base_url = ' + JSON.stringify(address), 'wire_api = "responses"');
  if (table.has('http_headers')) lines.push('http_headers = ' + headerTable(table.get('http_headers')!));
  if (table.has('requires_openai_auth')) {
    const enabled = table.get('requires_openai_auth');
    check(enabled === 'true' || enabled === 'false');
    lines.push('requires_openai_auth = ' + enabled);
  }
  if (table.has('experimental_bearer_token')) {
    const token = literal(table.get('experimental_bearer_token')!);
    check(token.trim() === token && token.length > 0);
    lines.push('experimental_bearer_token = ' + JSON.stringify(token));
  }
  return lines.join('\n') + '\n';
}

export interface RestrictedSdkHome { home: string; providerConfig?: string; cleanup(): void }

/** A fresh Home belongs to one SDK invocation, never to a profile or a conversation. */
export function createRestrictedSdkHome(root: string, profile: string, globalHome: string): RestrictedSdkHome {
  try {
    check(['official','external','primary','local_primary'].includes(profile));
    const providerConfig = profile === 'official' ? providerSettings(readGlobalConfig(globalHome)) : undefined;
    const base = verifiedDirectory(root, true);
    const parent = regular(base, true);
    const home = fs.mkdtempSync(path.join(base, profile + '-'));
    const owned = regular(home, true);
    check(same(parent, regular(base, true)) && path.dirname(home) === base);
    let removed = false;
    const lease = { home, cleanup() {
      if (removed) return;
      try {
        const verifyOwner = () => check(verifiedDirectory(base) === base && same(parent, regular(base, true))
          && same(owned, regular(home, true)));
        verifyOwner();
        const pending: Array<{ target: string; stat: fs.BigIntStats }> = [];
        let count = 0;
        const inspect = (target: string, depth: number) => {
          check(++count <= 16384 && depth <= 64);
          const dir = fs.lstatSync(target).isDirectory();
          const stat = regular(target, dir);
          if (dir) for (const child of fs.readdirSync(target)) inspect(path.join(target, child), depth + 1);
          pending.push({ target, stat });
        };
        // Preflight all descendants. Never recurse through a junction or adopt a replaced Home.
        inspect(home, 0);
        verifyOwner();
        for (const { target, stat } of pending) {
          check(same(stat, regular(target, stat.isDirectory())));
          if (stat.isDirectory()) fs.rmdirSync(target);
          else fs.unlinkSync(target);
        }
        removed = true;
      } catch { throw new Error('restricted_codex_home_cleanup_failed'); }
    } };
    // A diagnostic serialization of the lease must never print a provider header or token.
    if (providerConfig) Object.defineProperty(lease, 'providerConfig', { value: providerConfig, enumerable: false });
    return lease;
  } catch { throw new Error('restricted_codex_home_invalid'); }
}
