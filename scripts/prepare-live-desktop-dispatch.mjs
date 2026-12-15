// Stage only. A separate PowerShell entry independently verifies every insertion
// against both pinned hashes before it can prepare a single-daemon deployment.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const approvedBefore = 'd077f0dade0ed896abc0356c9a7b0b1f32364420fd12b1246765806fe7d1ada0';
const installed = path.join(homedir(), '.codex/skills/claude-to-im/dist/daemon.mjs');
const stagingRoot = path.resolve(import.meta.dirname, '../tmp');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function checkPlainPath(input, file = false) {
  const root = path.parse(input).root;
  if (!root || root.startsWith('\\\\')) throw new Error('Local plain paths only.');
  let current = root;
  for (const part of input.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatSync(current);
    const regular = file && current === input ? stat.isFile() && stat.nlink === 1 : stat.isDirectory();
    if (!regular || stat.isSymbolicLink()) throw new Error('Redirected or linked deployment input.');
  }
}

function unique(source, anchor) {
  if (typeof anchor !== 'string' || !anchor.trim()) throw new Error('Missing insertion anchor.');
  const index = source.indexOf(anchor);
  if (index === -1 || index !== source.lastIndexOf(anchor)) throw new Error('Missing or ambiguous insertion anchor.');
  return index;
}

export function prepareDesktopDispatchStage({ stage, edits }) {
  const directory = path.resolve(stage);
  const relative = path.relative(stagingRoot, directory);
  if (path.isAbsolute(relative) || relative.split(path.sep).some(part => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u.test(part) || part.endsWith('.'))) {
    throw new Error('Use a new private stage under suite tmp.');
  }
  checkPlainPath(path.dirname(directory));
  checkPlainPath(installed, true);
  const bytes = readFileSync(installed);
  if (digest(bytes) !== approvedBefore) throw new Error('Unexpected installed desktop dispatch baseline.');
  const base = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const core = unique(base, 'async function handleMessage(adapter, msg, internalDispatch) {');
  const command = unique(base, 'async function handleCommand(adapter, msg, text4) {');
  const main = unique(base, 'async function main() {');
  const end = unique(base, 'var isEntryPoint = (() => {');
  if (!Array.isArray(edits) || edits.length < 3 || edits.length > 16) throw new Error('Invalid desktop dispatch insertion count.');
  const inserts = edits.map(({kind, anchor, position, text}) => {
    if (!['before', 'after'].includes(position) || typeof text !== 'string' || !text.trim() || !text.isWellFormed()) {
      throw new Error('Desktop dispatch allows only nonempty insertions.');
    }
    const offset = unique(base, anchor) + (position === 'after' ? anchor.length : 0);
    const inScope = kind === 'module' ? offset === main && text.length <= 524288
      : kind === 'core-observer' ? offset > core && offset < command && text.length <= 16384
      : kind === 'main-wiring' && offset > main && offset < end && text.length <= 16384;
    if (!inScope) throw new Error('Desktop dispatch insertion outside reviewed scope.');
    return { kind, offset, length: text.length, sha256: digest(text), text };
  }).sort((a,b) => a.offset - b.offset);
  if (new Set(inserts.map(row => row.kind)).size !== 3 || new Set(inserts.map(row => row.offset)).size !== edits.length) {
    throw new Error('Each role must be present with unique insertion offsets.');
  }
  let result = base;
  for (const { offset, text } of inserts.toReversed()) {
    result = result.slice(0,offset) + text + result.slice(offset);
  }
  const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: Buffer.from(result), encoding: 'utf8', windowsHide: true, timeout: 20000,
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
  });
  if (syntax.status !== 0) throw new Error('Desktop dispatch candidate failed the Node syntax check.');
  const scope = {
    schema: 'cti-desktop-dispatch-scope/v1', target: 'dist/daemon.mjs',
    before: approvedBefore, after: digest(result),
    edits: inserts.map(({ text, ...entry }) => entry),
  };
  mkdirSync(directory);
  const candidate = path.join(directory, 'candidate/dist/daemon.mjs');
  const scopePath = path.join(directory, 'desktop-dispatch-scope.json');
  mkdirSync(path.dirname(candidate), {recursive: true});
  checkPlainPath(path.dirname(candidate));
  writeFileSync(candidate, result, {flag: 'wx'});
  writeFileSync(scopePath, JSON.stringify(scope,null,2) + '\n', {flag: 'wx'});
  return { candidate, scopePath, before: approvedBefore, after: scope.after };
}
