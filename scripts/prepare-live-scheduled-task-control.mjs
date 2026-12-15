import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

// This script prepares candidates only. Pin the two reviewed installed bundles so
// later installations, rebuilds, or hotfixes cannot silently become a new baseline.
const PINNED = {
  'daemon.mjs': '4cc222f40032e924fc7ceec736505591a48fc34638885f030eda4fa984dd60c2',
  'scheduled-task-cli.mjs': '4069e5ad6c512a580a936da11d152cd0e221b486de763cf82c3b36d4c4622b96',
};
const runtimeSourceRoot = 'packages/bridge-runtime/src';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const repo = fileURLToPath(new URL('../', import.meta.url));
const scope = '__ctiScheduledTaskControlRelease';
const ipc = './scheduled-task-control.js';
const strictJson = './strict-json-record.js';
const planSchema = 'codex-im-suite/scheduled-task-control-candidate/v1';
const hashPattern = /^[0-9a-f]{64}$/u;
const maxBundleBytes = 32 * 1024 * 1024;

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

async function regularFile(file, maxBytes = maxBundleBytes) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || !samePath(await fs.realpath(file), path.resolve(file))) {
    throw new Error(`Expected a regular, non-redirected file: ${file}`);
  }
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size !== stat.size || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error(`File changed during verification: ${file}`);
    }
    const bytes = await handle.readFile();
    if (bytes.length !== opened.size) throw new Error(`File size changed during verification: ${file}`);
    return bytes;
  } finally { await handle.close(); }
}

async function releaseFingerprint(liveRuntime) {
  const bytes = await regularFile(path.join(liveRuntime, '.suite-release.json'), 64 * 1024);
  const marker = JSON.parse(utf8.decode(bytes));
  if (marker.schema !== 'codex-im-suite/release-fingerprint/v1' || marker.targetName !== 'live runtime skill'
    || marker.targetRole !== 'runtime copy generated from suite' || marker.suite?.name !== 'codex-im-suite') {
    throw new Error('Live Runtime release marker does not identify the installed suite');
  }
  return digest(bytes);
}

export function createBundleEdits(original) {
  const edits = [];
  function add(name, start, end, replacement) {
    if (edits.some(item => item.name === name) || start < 0 || end < start || end > original.length
      || original.slice(start, end) === replacement) throw new Error(`Invalid or empty edit: ${name}`);
    edits.push({ name, start, end, replacement });
  }
  function exact(name, anchor, replacement) {
    const start = original.indexOf(anchor);
    if (start < 0 || original.lastIndexOf(anchor) !== start) throw new Error(`Expected one baseline anchor: ${name}`);
    add(name, start, start + anchor.length, replacement);
  }
  function functionRange(name) {
    const starts = [...original.matchAll(new RegExp(`^(?:async )?function ${name}\\(`, 'gmu'))];
    if (starts.length !== 1) throw new Error(`Expected one baseline function: ${name}`);
    const start = starts[0].index;
    const close = /^\}/mu.exec(original.slice(start));
    if (!close) throw new Error(`Expected a top-level function end: ${name}`);
    const end = start + close.index + 1;
    const declaration = parseSource(`${name}.js`, original.slice(start, end), ts.ScriptKind.JS);
    if (declaration.statements.length !== 1 || !ts.isFunctionDeclaration(declaration.statements[0])
      || declaration.statements[0].name?.text !== name) throw new Error(`Unexpected baseline function boundary: ${name}`);
    return { start, end };
  }
  return {
    add, exact, functionRange,
    replaceFunction(name, replacement) {
      const { start, end } = functionRange(name);
      add(name, start, end, replacement);
    },
    finish() {
      let cursor = 0;
      let contents = '';
      const hunks = [];
      const lineAt = index => original.slice(0, index).split(/\r?\n/u).length;
      for (const edit of edits.sort((a, b) => a.start - b.start)) {
        if (edit.start < cursor) throw new Error(`Overlapping baseline edit: ${edit.name}`);
        const before = original.slice(edit.start, edit.end);
        const preceding = original.slice(cursor, edit.start);
        const byteStart = Buffer.byteLength(contents + preceding);
        contents += preceding + edit.replacement;
        cursor = edit.end;
        hunks.push({ name: edit.name, beforeLine: lineAt(edit.start), beforeEndLine: lineAt(edit.end),
          beforeStart: Buffer.byteLength(original.slice(0, edit.start)), beforeLength: Buffer.byteLength(before),
          afterStart: byteStart, afterLength: Buffer.byteLength(edit.replacement),
          beforeHash: digest(before), afterHash: digest(edit.replacement) });
      }
      if (!hunks.length) throw new Error('No prepared scheduled-task control edits');
      return { contents: contents + original.slice(cursor), hunks };
    },
  };
}

function parseSource(file, source, kind = ts.ScriptKind.TS) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, kind);
  if (tree.parseDiagnostics.length) throw new Error(`Cannot parse ${file}: ${ts.flattenDiagnosticMessageText(tree.parseDiagnostics[0].messageText, ' ')}`);
  return tree;
}

function compile(file, source, module = ts.ModuleKind.ESNext) {
  const result = ts.transpileModule(source, { fileName: file.replace(/\.js$/u, '.ts'), reportDiagnostics: true, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module, esModuleInterop: true, removeComments: true,
  } });
  const error = result.diagnostics?.find(item => item.category === ts.DiagnosticCategory.Error);
  if (error) throw new Error(`Cannot compile ${file}: ${ts.flattenDiagnosticMessageText(error.messageText, ' ')}`);
  return result.outputText.trimEnd();
}

function functionFromSource(file, source, name, ambient = '') {
  const tree = parseSource(file, source);
  const declarations = tree.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (declarations.length !== 1 || !declarations[0].body) throw new Error(`Expected one source function: ${name}`);
  const decl = declarations[0];
  const code = decl.getText(tree).replace(/^export\s+/u, '');
  if (!ambient) return compile(file, code);
  const bodyOffset = decl.body.getStart(tree) - decl.getStart(tree) - (decl.getText(tree).length - code.length);
  if (code[bodyOffset] !== '{') throw new Error(`Cannot bind source function: ${name}`);
  return compile(file, `${code.slice(0, bodyOffset + 1)}\n${ambient}\n${code.slice(bodyOffset + 1)}`);
}

function moduleFactory(file, source, mapping) {
  const code = compile(file, source, ts.ModuleKind.CommonJS);
  const awaits = /\bimport\s*\(|\bimport\.meta\b/u;
  if (awaits.test(code)) throw new Error(`Unexpected lazy import in ${file}`);
  const imports = [...code.matchAll(/\brequire\("([^"]+)"\)/gu)].map(match => match[1]);
  if (imports.length !== [...code.matchAll(/\brequire\s*\(/gu)].length
    || imports.some(name => !Object.hasOwn(mapping, name) && (!name.startsWith('node:') || !['node:fs', 'node:fs/promises', 'node:crypto', 'node:path', 'node:os', 'node:net', 'node:timers/promises'].includes(name)))) {
    throw new Error(`Unexpected dependency in ${file}: ${imports.join(', ')}`);
  }
  const cases = [...new Set(imports)].map(name => `case ${JSON.stringify(name)}: return ${mapping[name] ?? `__nodeRequire(${JSON.stringify(name)})`};`);
  return `((__nodeRequire) => {\nconst exports = {};\nconst require = name => { switch (name) { ${cases.join(' ')} default: throw new Error('Unexpected scheduled-task-control dependency'); } };\n${code}\nreturn exports;\n})(require)`;
}

function buildIpc(sources) {
  const parser = moduleFactory(strictJson, sources[strictJson], {});
  const control = moduleFactory(ipc, sources[ipc], { [strictJson]: 'strict' });
  return `const ${scope} = (() => {\nconst strict = ${parser};\nreturn ${control};\n})();\n`;
}

function sourceBetween(source, start, end, label) {
  const a = source.indexOf(start);
  const b = a < 0 ? -1 : source.indexOf(end, a + start.length);
  if (a < 0 || b < 0 || source.lastIndexOf(start) !== a) throw new Error(`Expected one source anchor: ${label}`);
  return source.slice(a + start.length, b);
}

function buildReplacements(originals, sources) {
  const daemon = createBundleEdits(utf8.decode(originals['daemon.mjs']));
  const cli = createBundleEdits(utf8.decode(originals['scheduled-task-cli.mjs']));
  const from = (module, name, ambient) => functionFromSource(module, sources[module], name, ambient);
  const ipcCode = buildIpc(sources);
  const ipcAnchor = '// src/scheduled-task-host.ts\nimport fs44 from "node:fs";';
  daemon.exact('daemon control module', ipcAnchor, `${ipcCode}\n${ipcAnchor}`);

  const service = './scheduled-tasks/service.ts';
  const serviceName = 'createScheduledTaskService';
  const serviceCode = ['isVersionConflict', 'scheduledTaskCancelledResult', serviceName].map(name => (
    from(service, name, name === serviceName ? 'const crypto = crypto44;' : '')
  )).join('\n');
  daemon.replaceFunction(serviceName, serviceCode);

  const executors = './scheduled-tasks/executors.ts';
  const delivery = 'retryScheduledTaskDelivery';
  daemon.replaceFunction(delivery, [
    from(executors, 'waitForRetry', 'const delay = delay2;'),
    from(executors, delivery, 'const retryDelay = retryDelay2;'),
  ].join('\n'));
  daemon.replaceFunction('executeScheduledTaskRun', from(executors, 'executeScheduledTaskRun', 'const retryDelay = retryDelay2;'));

  const host = './scheduled-task-host.ts';
  for (const name of ['runWithTimeout', 'createScheduledTaskRunExecutor', 'createScheduledTaskScheduler', 'createScheduledTaskHost', 'createBridgeScheduledTaskActionHost']) {
    daemon.replaceFunction(name, from(host, name));
  }

  const main = sources['./main.ts'].replace(/\r\n/gu, '\n');
  const hook = sourceBetween(main, '    execute: scheduledTaskExecute,\n', '  });\n', 'service error hook').trimEnd();
  if (!/^    onBackgroundError: [^\n]+,$/u.test(hook)) throw new Error('Unexpected scheduled-task service error hook');
  const baselineHook = '    execute: scheduledTaskExecute\n  });';
  daemon.exact('main service error hook', baselineHook, `    execute: scheduledTaskExecute,\n${hook}\n  });`);
  const firstTick = '    backgroundFirstTick: true,\n';
  const schedulerFactory = '  const scheduledTaskScheduler = createScheduledTaskScheduler({\n    service: scheduledTaskService,\n';
  if (!main.includes(firstTick)) throw new Error('Expected scheduled-task background startup tick');
  daemon.exact('main scheduler startup option', schedulerFactory, schedulerFactory + firstTick);

  const mainStart = sourceBetween(main,
    '  const activeReplyControlService = startActiveReplyControlService({ cancelActiveReply: bridgeManager.cancelActiveReply });\n',
    '    console.log(`[claude-to-im] Scheduled tasks: enabled, root=', 'control startup');
  const startCode = mainStart.replace(/: ReturnType<typeof startScheduledTaskControlService> \| undefined/u, '')
    .replace(/\bconfig\b/gu, 'config2')
    .replace(/\bCTI_HOME\b/gu, 'CTI_HOME2')
    .replace(/\bstartScheduledTaskControlService\b/gu, `${scope}.startScheduledTaskControlService`);
  if (!startCode.includes(`${scope}.startScheduledTaskControlService({`) || !startCode.includes('await scheduledTaskScheduler.start();')) {
    throw new Error('Unexpected scheduled-task control startup');
  }
  const activeReply = '  const activeReplyControlService = startActiveReplyControlService({ cancelActiveReply });\n';
  daemon.exact('main control startup', `${activeReply}  if (config2.scheduledTasksEnabled !== false) {\n    await scheduledTaskScheduler.start();\n`, `${activeReply}${startCode}`);

  for (const [label, reason, anchor] of [
    ['shutdown', 'reason', 'scheduledTaskRuntimeAbort.abort(reason);'],
    ['exception', "'uncaught exception'", 'scheduledTaskRuntimeAbort.abort(`uncaughtException: ${err.message}`);'],
    ['exit', "'process exit'", 'scheduledTaskRuntimeAbort.abort(`process exit: ${code2}`);'],
  ]) {
    const added = `    scheduledTaskControlService?.stop();\n    scheduledTaskService.stopActiveRuns(${reason});\n`;
    if (!main.includes(added)) throw new Error(`Expected scheduled-task control ${label} hook`);
    const baseline = `    scheduledTaskScheduler.stop();\n    ${anchor}`;
    daemon.exact(`main control ${label}`, baseline, added + baseline);
  }

  const cliName = 'executeScheduledTaskCli';
  cli.replaceFunction(cliName, `${ipcCode}\n${from('./scheduled-task-cli.ts', cliName,
    `const fs = fs6, path = path9; const { isScheduledTaskControlReady, requestScheduledTaskControl } = ${scope};`)}`);
  return { 'daemon.mjs': daemon.finish(), 'scheduled-task-cli.mjs': cli.finish() };
}

export function verifyBundleEdits(before, after, hunks) {
  let oldEnd = 0;
  let newEnd = 0;
  for (const hunk of hunks) {
    const { name, beforeStart, beforeLength, afterStart, afterLength, beforeHash, afterHash } = hunk;
    if (![beforeStart, beforeLength, afterStart, afterLength].every(value => Number.isSafeInteger(value) && value >= 0)
      || beforeStart < oldEnd || afterStart < newEnd || beforeStart + beforeLength > before.length || afterStart + afterLength > after.length
      || !before.subarray(oldEnd, beforeStart).equals(after.subarray(newEnd, afterStart))
      || digest(before.subarray(beforeStart, beforeStart + beforeLength)) !== beforeHash
      || digest(after.subarray(afterStart, afterStart + afterLength)) !== afterHash) throw new Error(`Candidate byte verification failed: ${name}`);
    oldEnd = beforeStart + beforeLength;
    newEnd = afterStart + afterLength;
  }
  if (!before.subarray(oldEnd).equals(after.subarray(newEnd))) throw new Error('Candidate changed bytes outside the declared hunks');
}

export async function prepareScheduledTaskControl({ suiteRoot = repo, liveRuntime, outputParent }) {
  liveRuntime = path.resolve(liveRuntime);
  const releaseFingerprintHash = await releaseFingerprint(liveRuntime);
  const originals = {};
  const sources = {};
  for (const [name, hash] of Object.entries(PINNED)) {
    const bytes = await regularFile(path.join(liveRuntime, 'dist', name));
    if (digest(bytes) !== hash) throw new Error(`Installed baseline does not match the reviewed bundle: ${name}`);
    originals[name] = bytes;
  }
  const files = Object.keys(PINNED).map(name => ({ name, relative: `dist/${name}` }));
  for (const file of [ipc, strictJson, './scheduled-tasks/service.ts', './scheduled-tasks/executors.ts', './scheduled-task-host.ts', './scheduled-task-cli.ts', './main.ts']) {
    const sourcePath = file === ipc || file === strictJson ? file.replace(/\.js$/u, '.ts') : file;
    sources[file] = utf8.decode(await regularFile(path.join(suiteRoot, runtimeSourceRoot, sourcePath)));
  }
  const replacements = buildReplacements(originals, sources);
  const outputRoot = await fs.mkdtemp(path.join(await fs.realpath(outputParent), 'cti-scheduled-task-control-'));
  for (const file of files) {
    const { name, relative } = file;
    const before = originals[name];
    const after = Buffer.from(replacements[name].contents, 'utf8');
    verifyBundleEdits(before, after, replacements[name].hunks);
    const candidate = path.join(outputRoot, 'candidate', relative);
    const backup = path.join(outputRoot, 'before', relative);
    await fs.mkdir(path.dirname(candidate), { recursive: true });
    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.writeFile(candidate, after, { flag: 'wx' });
    await fs.writeFile(backup, before, { flag: 'wx' });
    const result = spawnSync(process.execPath, ['--check', candidate], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    if (result.status !== 0) throw new Error(`Candidate syntax check failed: ${name}: ${result.stderr || result.error}`);
    Object.assign(file, { beforeHash: digest(before), afterHash: digest(after), hunks: replacements[name].hunks });
  }
  const plan = {
    schema: planSchema, generatedAt: new Date().toISOString(), liveRuntime, releaseFingerprintHash,
    sources: Object.fromEntries(Object.entries(sources).map(([name, text]) => [name, digest(text)])), files,
  };
  const planFile = path.join(outputRoot, 'plan.json');
  const planHash = digest(JSON.stringify(plan));
  await fs.writeFile(planFile, JSON.stringify({ ...plan, planHash }, null, 2), { flag: 'wx' });
  return { planFile, planHash, outputRoot, files };
}

async function optionalRegularFile(file, maxBytes) {
  try { return await regularFile(file, maxBytes); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Like the existing scoped live-deployment guard, reject a live daemon or
// supervisor PID. Treat malformed/unreadable state and process queries as blockers.
export async function assertScheduledTaskBridgeStopped(ctiHome, { checkWindowsService = process.platform === 'win32' } = {}) {
  const runtime = path.join(ctiHome, 'runtime');
  if (!path.isAbsolute(ctiHome) || !(await fs.lstat(runtime)).isDirectory() || !samePath(await fs.realpath(runtime), runtime)) {
    throw new Error('Cannot verify the default Bridge runtime directory');
  }
  const pids = new Set();
  for (const name of ['bridge.pid', 'bridge-supervisor.pid']) {
    const bytes = await optionalRegularFile(path.join(runtime, name), 128);
    if (!bytes) continue;
    const text = utf8.decode(bytes).replace(/^\uFEFF/u, '').trim();
    if (!/^[1-9][0-9]{0,9}$/u.test(text) || Number(text) > 0xffffffff) throw new Error(`Invalid Bridge process state: ${name}`);
    pids.add(Number(text));
  }
  const status = await optionalRegularFile(path.join(runtime, 'status.json'), 64 * 1024);
  if (status) {
    const state = JSON.parse(utf8.decode(status).replace(/^\uFEFF/u, ''));
    if (!state || typeof state !== 'object' || Array.isArray(state) || typeof state.running !== 'boolean'
      || (state.running && (!Number.isInteger(state.pid) || state.pid <= 0 || state.pid > 0xffffffff))) {
      throw new Error('Invalid Bridge status; cannot confirm shutdown');
    }
    if (Number.isInteger(state.pid) && state.pid > 0 && state.pid <= 0xffffffff) pids.add(state.pid);
  }
  for (const pid of pids) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') continue; throw new Error('Could not confirm that Bridge and its supervisor are stopped', { cause: error }); }
    throw new Error('Bridge or supervisor is running; stop it through daemon.ps1 before proceeding');
  }
  if (checkWindowsService) {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Cannot locate the Windows Service Control program');
    const query = spawnSync(path.join(systemRoot, 'System32', 'sc.exe'), ['query', 'ClaudeToIMBridge'], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 8192, windowsHide: true,
    });
    if (query.status !== 1060 && (query.status !== 0 || !/^\s*STATE\s*:\s*1\s+STOPPED\s*$/mu.test(query.stdout))) {
      throw new Error('Windows Bridge service is running or its stopped state could not be verified');
    }
  }
}

async function atomicBundleReplace(file, previousHash, bytes) {
  const temporary = `${file}.scheduled-task-control.${randomUUID()}.tmp`;
  const mode = (await fs.stat(file)).mode & 0o777;
  let created = false;
  try {
    const handle = await fs.open(temporary, 'wx', mode);
    created = true;
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    if (digest(await regularFile(file)) !== previousHash) throw new Error('Runtime target changed during deployment');
    await fs.rename(temporary, file);
    created = false;
  } finally { if (created) await fs.unlink(temporary); }
}

async function publishDeploymentReceipt(file, receipt) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    created = true;
    try { await handle.writeFile(JSON.stringify(receipt, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temporary, file);
    created = false;
  } finally { if (created) await fs.unlink(temporary); }
}

async function loadDeploymentPlan({ planFile, reviewedPlanHash, liveRuntime }) {
  if (!hashPattern.test(reviewedPlanHash ?? '')) throw new Error('A reviewed plan SHA-256 is required');
  const { planHash, ...plan } = JSON.parse(utf8.decode(await regularFile(path.resolve(planFile), 128 * 1024)));
  if (plan.schema !== planSchema || planHash !== reviewedPlanHash || digest(JSON.stringify(plan)) !== reviewedPlanHash
    || typeof plan.liveRuntime !== 'string' || !samePath(plan.liveRuntime, liveRuntime)
    || await releaseFingerprint(liveRuntime) !== plan.releaseFingerprintHash
    || !Array.isArray(plan.files) || plan.files.length !== Object.keys(PINNED).length) throw new Error('Candidate plan does not match the reviewed live Runtime');
  const root = path.dirname(path.resolve(planFile));
  const entries = [];
  for (const [name, beforeHash] of Object.entries(PINNED)) {
    const relative = `dist/${name}`;
    const item = plan.files.find(item => item?.name === name);
    if (!item || item.relative !== relative || item.beforeHash !== beforeHash || !hashPattern.test(item.afterHash ?? '')
      || item.afterHash === beforeHash || !Array.isArray(item.hunks) || item.hunks.length === 0) throw new Error('Unexpected candidate target');
    const before = await regularFile(path.join(root, 'before', relative));
    const after = await regularFile(path.join(root, 'candidate', relative));
    if (digest(before) !== beforeHash || digest(after) !== item.afterHash) throw new Error('Candidate or rollback backup hash changed');
    verifyBundleEdits(before, after, item.hunks);
    entries.push({ item, target: path.join(liveRuntime, relative), before, after });
  }
  return { root, entries, releaseFingerprintHash: plan.releaseFingerprintHash };
}

export async function deployScheduledTaskControl({ operation, planFile, reviewedPlanHash, liveRuntime, ctiHome,
  assertStopped = assertScheduledTaskBridgeStopped }) {
  if (!['apply', 'rollback'].includes(operation)) throw new Error('Invalid scheduled-task control deployment operation');
  liveRuntime = path.resolve(liveRuntime);
  const { root, entries, releaseFingerprintHash } = await loadDeploymentPlan({ planFile, reviewedPlanHash, liveRuntime });
  for (const stateRoot of [liveRuntime, ctiHome]) {
    const relativeRoot = path.relative(stateRoot, root);
    if (!relativeRoot || relativeRoot !== '..' && !relativeRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeRoot)) {
      throw new Error('Keep the reviewed plan and its receipts outside the Runtime and state directories');
    }
  }
  const lockPath = path.join(liveRuntime, '.scheduled-task-control-deployment.lock');
  const operationId = randomUUID();
  const confirmStopped = async () => {
    await assertStopped(ctiHome);
    if (await releaseFingerprint(liveRuntime) !== releaseFingerprintHash) throw new Error('Installed Runtime marker changed');
  };
  await confirmStopped();
  let lock;
  try { lock = await fs.open(lockPath, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('A deployment lock already exists; verify its recorded process before any manual recovery');
    throw error;
  }
  const lockContents = `${JSON.stringify({ operation, operationId, pid: process.pid, reviewedPlanHash })}\n`;
  try {
    await lock.writeFile(lockContents);
    await lock.sync();
    const pending = [];
    for (const entry of entries) {
      const currentHash = digest(await regularFile(entry.target));
      const { beforeHash, afterHash } = entry.item;
      if ((operation === 'apply' && currentHash !== beforeHash) || (operation === 'rollback' && currentHash !== afterHash && currentHash !== beforeHash)) {
        throw new Error(`Installed target has an unrecognized hash: ${entry.item.relative}`);
      }
      const targetHash = operation === 'apply' ? afterHash : beforeHash;
      pending.push({ ...entry, currentHash, targetHash, changed: currentHash !== targetHash });
    }
    if (!pending.some(entry => entry.changed)) throw new Error('Both installed targets already match the original backup');
    const receiptFile = path.join(root, `${operation}-receipt-${operationId}.json`);
    const written = [];
    try {
      for (const entry of pending) {
        if (!entry.changed) continue;
        await confirmStopped();
        written.push(entry);
        await atomicBundleReplace(entry.target, entry.currentHash, operation === 'apply' ? entry.after : entry.before);
      }
      for (const entry of pending) {
        if (digest(await regularFile(entry.target)) !== entry.targetHash) throw new Error('Installed output hash verification failed');
      }
      const receipt = { schema: 'codex-im-suite/scheduled-task-control-deployment/v1', operation, operationId,
        completedAt: new Date().toISOString(), reviewedPlanHash, liveRuntime, ctiHome, releaseFingerprintHash,
        planFile: path.resolve(planFile), backupRoot: path.join(root, 'before'),
        files: pending.map(({ item, currentHash, targetHash, changed }) => ({ relative: item.relative, fromHash: currentHash, toHash: targetHash, changed })) };
      await publishDeploymentReceipt(receiptFile, receipt);
      return { receiptFile, ...receipt };
    } catch (error) {
      const failures = [];
      for (const entry of written.reverse()) {
        try {
          const actual = digest(await regularFile(entry.target));
          if (actual === entry.currentHash) continue;
          if (actual !== entry.targetHash) throw new Error('Concurrent edit blocks restoration');
          await confirmStopped();
          await atomicBundleReplace(entry.target, entry.targetHash, operation === 'apply' ? entry.before : entry.after);
          if (digest(await regularFile(entry.target)) !== entry.currentHash) throw new Error('Restoration hash verification failed');
        } catch (rollbackError) { failures.push(rollbackError); }
      }
      if (failures.length) throw new AggregateError([error, ...failures], 'Deployment failed; restoration needs attention. Review the retained backups before starting Bridge.');
      throw error;
    }
  } finally {
    await lock.close();
    const savedLock = await optionalRegularFile(lockPath, 1024);
    if (savedLock && utf8.decode(savedLock) === lockContents) await fs.unlink(lockPath);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const liveRuntime = path.join(os.homedir(), '.codex', 'skills', 'claude-to-im');
    const [command = 'prepare', planFile, reviewedPlanHash, ...extra] = process.argv.slice(2);
    if (command === 'prepare' && !planFile) {
      const result = await prepareScheduledTaskControl({ liveRuntime, outputParent: os.tmpdir() });
      console.log(JSON.stringify({ planFile: result.planFile, planHash: result.planHash,
        files: result.files.map(({ relative, beforeHash, afterHash }) => ({ relative, beforeHash, afterHash })) }));
    } else if (['apply', 'rollback'].includes(command) && planFile && reviewedPlanHash && extra.length === 0) {
      const ctiHome = path.join(os.homedir(), '.claude-to-im');
      if (process.env.CTI_HOME && (!path.isAbsolute(process.env.CTI_HOME) || !samePath(path.resolve(process.env.CTI_HOME), ctiHome))) {
        throw new Error('Deployment accepts only the default CTI_HOME');
      }
      console.log(JSON.stringify(await deployScheduledTaskControl({ operation: command, planFile, reviewedPlanHash, liveRuntime, ctiHome })));
    } else throw new Error('Usage: prepare | apply <plan.json> <reviewed-plan-sha256> | rollback <plan.json> <reviewed-plan-sha256>');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
