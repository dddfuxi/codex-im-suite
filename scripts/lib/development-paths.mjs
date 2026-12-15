import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const windows = process.platform === 'win32';
const key = file => windows ? file.toLowerCase() : file;

function parts(relative) {
  const names = relative.split('/');
  if (names.some(name => !/^[a-z0-9_@-][a-z0-9_@.-]*$/iu.test(name) || name.endsWith('.')
      || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name))) {
    throw new Error('Invalid development path.');
  }
  return names;
}

// Walk from the volume root. Never create a child through a junction, even
// when the final directory has not been created yet.
function directory(target, create = false) {
  let current = path.parse(target).root;
  for (const name of target.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, name);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return false;
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()
        || key(fs.realpathSync.native(current)) !== key(current)) {
      throw new Error('Rejected redirected development directory.');
    }
  }
  return true;
}

export function developmentRoot(repoRoot) {
  const repo = path.resolve(fs.realpathSync.native(repoRoot));
  const cache = windows ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  if (!cache || !path.isAbsolute(cache) || (windows && !/^[a-z]:[\\/]/iu.test(cache))) {
    throw new Error('An absolute local development cache root is required.');
  }
  const id = createHash('sha256').update(key(repo)).digest('hex').slice(0, 12);
  const root = path.resolve(cache, 'CodexImSuite', 'development', id);
  const relative = path.relative(repo, root);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw new Error('The development cache must be outside the checkout.');
  }
  directory(root);
  return root;
}

function ensure(repoRoot, area, relative) {
  const names = relative === '' ? [] : parts(relative);
  const target = path.join(developmentRoot(repoRoot), area, ...names);
  directory(target, true);
  return target;
}

export const archiveDirectory = (repoRoot, relative = '') => ensure(repoRoot, 'archive', relative);
export const scratchDirectory = (repoRoot, relative = '') => ensure(repoRoot, 'scratch', relative);

function checkedFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
      || key(fs.realpathSync.native(file)) !== key(file)) {
    throw new Error('Rejected non-regular or linked archive file.');
  }
  return file;
}

// Only the pinned, pre-migration recipes opt in. An existing version directory
// owns its entire input set: never fill missing files from another copy.
export function archiveInput(repoRoot, relative, { allowLegacy = false } = {}) {
  const names = parts(relative);
  const archive = path.join(developmentRoot(repoRoot), 'archive');
  const legacy = allowLegacy && !directory(path.join(archive, names[0]));
  const root = legacy ? path.join(fs.realpathSync.native(repoRoot), 'tmp') : archive;
  const file = path.join(root, ...names);
  directory(path.dirname(file));
  return checkedFile(file);
}

// Existing candidates and receipts are immutable. A rerun may only confirm
// identical bytes; conflicts and incomplete prior writes require review.
export function putArchive(repoRoot, relative, bytes) {
  const names = parts(relative);
  const name = names.pop();
  const file = path.join(archiveDirectory(repoRoot, names.join('/')), name);
  try { fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!fs.readFileSync(checkedFile(file)).equals(Buffer.from(bytes))) {
      throw new Error('Preserve the conflicting archive file and review it before preparing again.');
    }
  }
  return file;
}
