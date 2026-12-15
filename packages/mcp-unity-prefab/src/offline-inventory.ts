import fs from 'node:fs';
import path from 'node:path';

type PrefabRow = { path: string; guid: string | null; meta: 'ok' | 'missing' | 'invalid' };
const maxEntries = 25_000;
const maxMetaBytes = 16 * 1024 * 1024;
const maxMetaFile = 16 * 1024;
const maxExportRows = 2_000;
const invalidSegment = /[\x00-\x1f<>:"\\|?*]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu;
const usableSegment = (part: string) => !!part && !part.startsWith('.') && !invalidSegment.test(part);

export class PrefabInventoryError extends Error {}

const fail = (message: string): never => { throw new PrefabInventoryError(message); };

export function runPrefabInventory(root: string, name: string, input: Record<string, unknown>) {
  const exportReport = name === 'export_unity_prefab_inventory';
  if (!exportReport && name !== 'scan_unity_prefab_inventory') fail('Unknown inventory tool.');
  const allowed = exportReport ? ['folder_path', 'path_contains', 'artifact_root'] : ['folder_path', 'path_contains', 'limit', 'artifact_root'];
  if (Object.keys(input).some(key => !allowed.includes(key))) fail('Unexpected inventory argument.');
  const folder = input.folder_path === undefined ? 'Assets' : input.folder_path;
  if (typeof folder !== 'string' || folder.length > 400) return fail('folder_path must be under Assets.');
  const parts = folder.split('/');
  if (parts[0] !== 'Assets' || parts.some(part => !usableSegment(part))) fail('folder_path must be under Assets.');
  const needle = input.path_contains === undefined ? '' : input.path_contains;
  if (typeof needle !== 'string' || needle.length > 100 || /[\x00-\x1f]/u.test(needle)) return fail('Invalid path filter.');
  const filter = needle.toLowerCase();
  const requestedLimit = exportReport ? maxExportRows : input.limit === undefined ? 50 : input.limit;
  if (typeof requestedLimit !== 'number' || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || (!exportReport && requestedLimit > 100)) return fail('Invalid row limit.');
  const limit = requestedLimit;
  let directory = root;
  for (const part of parts) {
    directory = path.join(directory, part);
    let info: fs.Stats;
    try { info = fs.lstatSync(directory); } catch { return fail('Assets folder is unavailable.'); }
    if (info.isSymbolicLink() || !info.isDirectory()) fail('Assets folder is unavailable.');
  }

  const prefabs: PrefabRow[] = [];
  let entries = 0;
  let metaBytes = 0;
  let complete = true;
  const readMeta = (file: string): Pick<PrefabRow, 'guid' | 'meta'> => {
    let fd: number | undefined;
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.nlink !== 1 || info.size > maxMetaFile) return { guid: null, meta: 'invalid' };
      fd = fs.openSync(file, 'r');
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev) return { guid: null, meta: 'invalid' };
      const bytes = Buffer.alloc(maxMetaFile + 1);
      const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
      metaBytes += count;
      if (count > maxMetaFile || count !== info.size) return { guid: null, meta: 'invalid' };
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
      const lines = text.split(/\r?\n/u).filter(line => /^guid\s*:/u.test(line));
      const guid = lines.length === 1 ? /^guid:[ \t]+([a-f\d]{32})[ \t]*$/iu.exec(lines[0])?.[1]?.toLowerCase() : undefined;
      return guid ? { guid, meta: 'ok' } : { guid: null, meta: 'invalid' };
    } catch (error) {
      return { guid: null, meta: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' };
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  };

  function walk(current: string, relative: string, depth: number): boolean {
    if (depth > 48) return false;
    const handle = fs.opendirSync(current);
    const children: fs.Dirent[] = [];
    try {
      for (let child: fs.Dirent | null; (child = handle.readSync()) !== null;) {
        if (++entries > maxEntries) return false;
        if (usableSegment(child.name) && (child.isDirectory() || child.isFile() && /\.prefab$/iu.test(child.name))) children.push(child);
      }
    } finally { handle.closeSync(); }
    children.sort((left, right) => left.name < right.name ? -1 : left.name === right.name ? 0 : 1);
    for (const child of children) {
      const absolute = path.join(current, child.name);
      const assetPath = relative + '/' + child.name;
      if (assetPath.length > 500) return false;
      const info = fs.lstatSync(absolute);
      if (info.isSymbolicLink()) continue;
      if (child.isDirectory() && info.isDirectory()) {
        if (!walk(absolute, assetPath, depth + 1)) return false;
      } else if (child.isFile() && info.isFile() && info.nlink === 1 && assetPath.toLowerCase().includes(filter)) {
        if (prefabs.length >= limit || metaBytes + maxMetaFile + 1 > maxMetaBytes) return false;
        prefabs.push({ path: assetPath, ...readMeta(absolute + '.meta') });
      }
    }
    return true;
  }

  try { complete = walk(directory, folder, 0); } catch { fail('Unable to read Prefab files in the selected folder.'); }
  const inventory = { source: 'project_files', folder, count: prefabs.length, complete, prefabs };
  if (!exportReport) return inventory;
  if (!complete) fail('Inventory exceeded the export budget; narrow the folder or path filter.');
  const artifactRoot = input.artifact_root;
  if (typeof artifactRoot !== 'string' || !path.isAbsolute(artifactRoot)) return fail('Export requires a Runtime artifact directory.');
  const destination = path.join(artifactRoot, 'unity-prefab-inventory.json');
  try {
    const out = fs.lstatSync(artifactRoot);
    if (!out.isDirectory() || out.isSymbolicLink()) fail('Export requires a Runtime artifact directory.');
    fs.writeFileSync(destination, JSON.stringify(inventory, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  } catch { fail('Failed to write inventory to the Runtime artifact directory.'); }
  return { source: inventory.source, folder, count: inventory.count, complete: true, files: [destination] };
}
