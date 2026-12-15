import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { scratchDirectory } from './lib/development-paths.mjs';

const suite = fileURLToPath(new URL('../', import.meta.url));
const recipe = fileURLToPath(new URL('isolated-git/', import.meta.url));
const upstreamVersion = '2.56.1.windows.1';
const upstreamCommit = '7bda9d349370004e1aec464249d784d18e58c001';
const version = `${upstreamVersion}.cti.1`;
const sdkArchive = 'git-sdk-x86_64-minimal.tar.zst';
const sourceArchive = `git-source-${upstreamCommit}.tar.gz`;
const baseArchive = 'MinGit-2.56.1-64-bit.zip';
const patchedFiles = ['setup.c', 'compat/mingw.c', 'abspath.c', 'path.c'];
const inputs = {
  [sdkArchive]: '2d6aaf9e62310bb3e85fbc9daced93831a463ec044a37b62a426119366ff0b2f',
  [sourceArchive]: 'bf150a41b0c9aa53a72f9df105ae44f828ca6937c44cb4d1580e2ed1c355099c',
  [baseArchive]: '4a92850b6e917da4fd010669b614b55dccf5b0ec333a534cc4be4700dfefdafd',
};
const sha256 = async file => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};

async function run(executable, args, { cwd, env, log }) {
  const output = await open(log, 'wx');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', output.fd, output.fd] });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${path.basename(executable)} failed (${code ?? signal}); see ${log}`));
      });
    });
  } finally { await output.close(); }
}

async function inventory(root, relative = '', entries = []) {
  for (const name of (await readdir(path.join(root, relative))).sort()) {
    const key = relative ? `${relative}/${name}` : name;
    const file = path.join(root, key);
    const info = await lstat(file);
    if (info.isDirectory()) {
      entries.push({ path: key, kind: 'directory' });
      await inventory(root, key, entries);
    } else if (info.isFile() && info.nlink === 1) {
      entries.push({ path: key, kind: 'file', bytes: info.size, sha256: await sha256(file) });
    } else {
      throw new Error(`Unexpected link or special file in the Git runtime: ${key}`);
    }
  }
  return entries;
}

async function main() {
  const [inputDir, jobs = '4', ...extra] = process.argv.slice(2);
  if (process.platform !== 'win32' || process.arch !== 'x64' || !inputDir ||
      !/^(?:[1-9]|1[0-6])$/u.test(jobs) || extra.length) {
    throw new Error('Usage (Windows x64, Node with Zstandard): node scripts/build-isolated-git.mjs <archive-directory> [jobs:1-16]');
  }
  if (typeof zlib.createZstdDecompress !== 'function') throw new Error('Node with Zstandard support is required.');
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Windows SystemRoot is required.');
  const tar = path.join(systemRoot, 'System32', 'tar.exe');
  const scratch = scratchDirectory(suite);
  const work = await mkdtemp(path.join(scratch, 'isolated-git-build-'));
  console.log(`Build workspace and logs: ${work}`);
  const home = path.join(work, 'home');
  const temp = path.join(work, 'temp');
  const sdk = path.join(work, 'sdk');
  const staging = path.join(work, 'runtime-pending');
  const sourceName = `git-${upstreamCommit}`;
  const source = path.join(work, sourceName);
  await Promise.all([home, temp, sdk, staging].map(dir => mkdir(dir)));
  const env = {
    SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.dirname(tar),
    ComSpec: path.join(systemRoot, 'System32', 'cmd.exe'),
    TEMP: temp, TMP: temp, HOME: home, USERPROFILE: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CEILING_DIRECTORIES: work,
  };
  const log = name => path.join(work, `${name}.log`);
  const extract = (stage, args) => run(tar, args, { cwd: work, env, log: log(stage) });

  console.log('Verifying the three pinned input archives...');
  for (const [file, expected] of Object.entries(inputs)) {
    const local = path.join(work, file);
    await copyFile(path.resolve(inputDir, file), local);
    if (await sha256(local) !== expected) throw new Error(`Input SHA-256 mismatch: ${file}`);
  }

  console.log('Extracting SDK, source and MinGit into a clean workspace...');
  await pipeline(createReadStream(path.join(work, sdkArchive)), zlib.createZstdDecompress(),
    createWriteStream(path.join(work, 'sdk.tar'), { flags: 'wx' }));
  await Promise.all([
    extract('extract-sdk', ['-xf', 'sdk.tar', '-C', sdk]),
    // These three upstream symlinks point to release notes or optional GUI subprojects.
    extract('extract-source', ['--exclude=' + `${sourceName}/RelNotes`,
      '--exclude=' + `${sourceName}/subprojects/git-gui`, '--exclude=' + `${sourceName}/subprojects/gitk`, '-xf', sourceArchive]),
    extract('extract-mingit', ['-xf', baseArchive, '-C', staging]),
  ]);

  const patch = path.join(work, 'appcontainer.patch');
  const driver = path.join(work, 'build.sh');
  await copyFile(path.join(recipe, 'appcontainer.patch'), patch);
  await copyFile(path.join(recipe, 'build.sh'), driver);
  const recipeFiles = { patchSha256: await sha256(patch), buildScriptSha256: await sha256(driver),
    driverSha256: await sha256(fileURLToPath(import.meta.url)) };
  const launcher = path.join(staging, 'cmd', 'git.exe');
  const sources = await Promise.all(patchedFiles.map(async file => ({ file, before: await sha256(path.join(source, file)) })));
  await run(launcher, ['apply', '--whitespace=error', patch], { cwd: source, env, log: log('apply-patch') });
  for (const entry of sources) {
    entry.after = await sha256(path.join(source, entry.file));
    if (entry.before === entry.after) throw new Error(`Expected source file did not change: ${entry.file}`);
  }
  await run(launcher, ['apply', '--check', '--reverse', patch], { cwd: source, env, log: log('check-patch') });
  console.log(`Compiling Git with the pinned UCRT64 SDK (${jobs} jobs)...`);
  await run(path.join(sdk, 'usr', 'bin', 'bash.exe'), ['--noprofile', '--norc', driver], {
    cwd: work, log: log('compile-git'), env: { ...env, MSYSTEM: 'UCRT64', MSYS2_PATH_TYPE: 'minimal',
      CTI_GIT_SOURCE: source, CTI_GIT_JOBS: jobs, GIT_VERSION: version, GIT_BUILT_FROM_COMMIT: upstreamCommit },
  });

  const bin = path.join(staging, 'ucrt64', 'bin');
  await copyFile(path.join(source, 'git.exe'), path.join(bin, 'git.exe'));
  await copyFile(path.join(sdk, 'ucrt64', 'bin', 'libz-1.dll'), path.join(bin, 'libz-1.dll'));
  await run(launcher, ['--version'], { cwd: work, env, log: log('candidate-version') });
  if ((await readFile(log('candidate-version'), 'utf8')).trim() !== `git version ${version}`) {
    throw new Error('MinGit launcher did not execute the rebuilt Git version.');
  }
  console.log('Inventorying the complete tool directory...');
  const entries = await inventory(staging);
  const gitRuntimeRoot = path.join(work, 'runtime');
  await rename(staging, gitRuntimeRoot);
  const receipt = path.join(work, 'build-receipt.json');
  await writeFile(receipt, JSON.stringify({ protocol: 'cti-isolated-git-build/v1', upstreamTag: `v${upstreamVersion}`,
    upstreamCommit, version, inputs, recipe: recipeFiles, sources, gitRuntimeRoot, entries }, null, 2) + '\n', { flag: 'wx' });
  console.log(`GitRuntimeRoot: ${gitRuntimeRoot}\nBuild receipt: ${receipt}`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
