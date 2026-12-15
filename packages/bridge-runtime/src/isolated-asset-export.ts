import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';
import type { Config } from './config.js';
import { assertUnredirectedPath, readBoundedIsolationFile } from './artifacts/isolation-lease.js';
import { loadToolRuntimeManifest, prepareToolRuntimes } from './isolated-tool-runtimes.js';
import type { RuntimeTurnStorage } from './turn-storage.js';
import { resolveWindowsIsolationHost } from './windows-isolation-recovery.js';
import { withWindowsIsolationTurn } from './windows-isolation-turn.js';

const FILE_LIMIT = 128 * 1024 ** 2;
const OUTPUT_LIMIT = 256 * 1024 ** 2;
const FBX = 'unity/Model/asset.fbx';
const TEXTURE_ROOT = 'unity/Textures';
const ZIP = 'asset.zip';
const ENTRY = /^[a-z0-9][a-z0-9._-]{0,155}\.png$/iu;
const FBX_MAGIC = Buffer.from('Kaydara FBX Binary  \0\x1a\0');
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

export class IsolatedAssetExportError extends Error {
  constructor(readonly code: 'unavailable' | 'invalid_input' | 'process_failed' | 'invalid_output') {
    super(`isolated_asset_export_${code}`);
  }
}

function fixedExporterScript(): string {
  return fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../../scripts/export-glb-asset-package.py'
    : './export-glb-asset-package.py', import.meta.url));
}

function assetFile(file: string) {
  let stat: fs.BigIntStats;
  try {
    assertUnredirectedPath(file);
    stat = fs.lstatSync(file, { bigint: true });
  } catch {
    throw new IsolatedAssetExportError('invalid_output');
  }
  if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(FILE_LIMIT)) throw new IsolatedAssetExportError('invalid_output');
  return stat;
}

function hasHeader(file: string, header: Buffer): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const actual = Buffer.alloc(header.length);
    return fs.readSync(fd, actual, 0, actual.length, 0) === actual.length && actual.equals(header);
  } finally { fs.closeSync(fd); }
}

async function sha256(file: string, signal?: AbortSignal) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

type OutputFile = { file: string; relative: string; bytes: number; sha256: string };

async function validatePackage(file: string, entries: readonly OutputFile[], signal?: AbortSignal): Promise<void> {
  assetFile(file);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.open(file,
    { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true },
    (error, value) => error || !value ? reject(error) : resolve(value)));
  try {
    const remaining = new Map(entries.map(item => [item.relative, item]));
    if (zip.entryCount !== remaining.size) throw new IsolatedAssetExportError('invalid_output');
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', () => remaining.size ? reject(new IsolatedAssetExportError('invalid_output')) : resolve());
      zip.on('entry', (entry: yauzl.Entry) => {
        void (async () => {
          signal?.throwIfAborted();
          const expected = remaining.get(entry.fileName);
          const kind = (entry.externalFileAttributes >>> 28) & 15;
          if (!expected || entry.uncompressedSize !== expected.bytes || (kind !== 0 && kind !== 8) || (entry.generalPurposeBitFlag & 1))
            throw new IsolatedAssetExportError('invalid_output');
          const stream = await new Promise<NodeJS.ReadableStream>((yes, no) => zip.openReadStream(entry,
            (error, body) => error || !body ? no(error) : yes(body)));
          const hash = crypto.createHash('sha256'); let size = 0;
          for await (const chunk of stream) {
            signal?.throwIfAborted(); size += chunk.length;
            if (size > expected.bytes) throw new IsolatedAssetExportError('invalid_output');
            hash.update(chunk);
          }
          if (size !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new IsolatedAssetExportError('invalid_output');
          remaining.delete(entry.fileName); zip.readEntry();
        })().catch(reject);
      });
      zip.readEntry();
    });
  } finally { zip.close(); }
}

export interface IsolatedAssetExportInput {
  config: Config;
  storage: RuntimeTurnStorage;
  sessionId: string;
  turnId: string;
  source: string;
  packageZip: boolean;
  signal?: AbortSignal;
}

/** Only the trusted caller supplies the managed turn identity. No project roots or model CLI args enter this boundary. */
export async function exportIsolatedAsset(input: IsolatedAssetExportInput,
  testArguments?: (args: { script: string; source: string; output: string }) => string[]) {
  const { signal, config, storage } = input;
  signal?.throwIfAborted();
  if (process.platform !== 'win32' || config.toolIsolationMode !== 'windows_appcontainer' || !config.toolRuntimeManifestPath)
    throw new IsolatedAssetExportError('unavailable');
  const manifest = loadToolRuntimeManifest(config.toolRuntimeManifestPath);
  const blender = manifest.runtimes.find(item => item.id === 'blender' && item.kind === 'executable' && item.entryPoint === 'blender.exe');
  if (!blender) throw new IsolatedAssetExportError('unavailable');
  const turnScope = { sessionId: input.sessionId, turnId: input.turnId };
  const artifactRoot = storage.getArtifactDirectory(turnScope);
  const source = path.resolve(input.source);
  const relative = path.relative(artifactRoot, source);
  const ext = path.extname(source).toLowerCase();
  const sourceSegments = relative.split(path.sep);
  if (path.isAbsolute(relative) || sourceSegments.length !== 3 || sourceSegments[0] !== 'ignis'
      || !/^download-[a-z0-9]+$/iu.test(sourceSegments[1]) || !['.glb', '.gltf'].includes(ext))
    throw new IsolatedAssetExportError('invalid_input');
  const scriptSource = fixedExporterScript();
  const modelBytes = readBoundedIsolationFile(source, FILE_LIMIT);
  if (ext === '.glb' && (modelBytes.length < 20 || modelBytes.toString('ascii', 0, 4) !== 'glTF'
      || modelBytes.readUInt32LE(4) !== 2 || modelBytes.readUInt32LE(8) !== modelBytes.length))
    throw new IsolatedAssetExportError('invalid_input');
  if (!modelBytes.length) throw new IsolatedAssetExportError('invalid_input');
  const scriptBytes = readBoundedIsolationFile(scriptSource, 256 * 1024);
  const sha = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');
  const payloadBytes = modelBytes.length + scriptBytes.length;
  if (payloadBytes >= manifest.maxToolBytes) throw new IsolatedAssetExportError('unavailable');
  const deadline = Date.now() + manifest.preparationTimeoutMs;
  const prepTimeout = AbortSignal.timeout(manifest.preparationTimeoutMs);
  const bundle = await prepareToolRuntimes({ ...manifest, runtimes: [blender], maxToolBytes: manifest.maxToolBytes - payloadBytes },
    signal ? AbortSignal.any([signal, prepTimeout]) : prepTimeout);
  signal?.throwIfAborted();
  if (Date.now() >= deadline) throw new IsolatedAssetExportError('unavailable');
  const executableRelativePath = `${bundle.runtimes[0].relativeRoot}/${blender.entryPoint}`;
  const job = storage.createIsolatedAssetJob(turnScope);
  const staged: OutputFile[] = [];
  const publishedFiles: string[] = [];
  const publishedDirs: string[] = [];
  let registered = false;
  try {
    const outputs = await withWindowsIsolationTurn({ ...resolveWindowsIsolationHost(config), lease: job.lease, signal,
      preparationTimeoutMs: Math.max(1, deadline - Date.now()), maxOutputBytes: 2 * 1024 ** 2, requireDiskCleanup: true,
      projection: { toolFiles: [...bundle.toolFiles,
        { sourcePath: scriptSource, relativePath: 'asset-input/export.py', expectedSha256: sha(scriptBytes) },
        { sourcePath: source, relativePath: `asset-input/model${ext}`, expectedSha256: sha(modelBytes) }],
        toolDirectories: bundle.toolDirectories, runtimes: bundle.runtimes, executableRelativePath, arguments: [],
        limits: { maxEntries: 100000, maxBytes: bundle.totalBytes + payloadBytes,
          maxFileBytes: Math.min(FILE_LIMIT, bundle.totalBytes + payloadBytes), maxDepth: 64 } },
      operation: async turn => {
        if (turn.snapshot.files.some(file => !file.relativePath.replaceAll('\\', '/').startsWith('bin/'))
            || turn.snapshot.directories.some(dir => /^primary[\\/]/u.test(dir))) throw new IsolatedAssetExportError('invalid_input');
        const root = turn.snapshot.projectionDirectory;
        const output = path.join(root, 'home', 'asset-output');
        const mapped = { script: path.join(root, 'bin', 'asset-input', 'export.py'),
          source: path.join(root, 'bin', 'asset-input', 'model' + ext), output };
        const arguments_ = testArguments ? testArguments(mapped) : ['--background', '--factory-startup', '--disable-autoexec',
          '--python-exit-code', '1', '--python', mapped.script, '--', mapped.source, output, 'asset', '--cti-isolated', ...(input.packageZip ? ['--cti-zip'] : [])];
        const result = await turn.run({ executableRelativePath, arguments: arguments_, timeoutMs: 900_000 });
        signal?.throwIfAborted();
        if (result.exitCode !== 0 || result.cleanupConfirmed !== true) throw new IsolatedAssetExportError('process_failed');
        const fbx = path.join(output, ...FBX.split('/'));
        assetFile(fbx);
        if (!hasHeader(fbx, FBX_MAGIC)) throw new IsolatedAssetExportError('invalid_output');
        const textureDirectory = path.join(output, ...TEXTURE_ROOT.split('/'));
        let textures: string[];
        try {
          assertUnredirectedPath(textureDirectory);
          textures = fs.readdirSync(textureDirectory).sort();
        } catch {
          throw new IsolatedAssetExportError('invalid_output');
        }
        if (textures.length < 1 || textures.length > 128 || new Set(textures.map(name => name.toLowerCase())).size !== textures.length
            || textures.some(name => !ENTRY.test(name) || /^(?:nul|con|aux|prn|com[0-9]|lpt[0-9])\./iu.test(name)))
          throw new IsolatedAssetExportError('invalid_output');
        const entries: OutputFile[] = []; let total = 0;
        for (const name of [FBX, ...textures.map(name => `${TEXTURE_ROOT}/${name}`)]) {
          const file = path.join(output, ...name.split('/'));
          const bytes = Number(assetFile(file).size);
          if (name !== FBX && !hasHeader(file, PNG_MAGIC)) throw new IsolatedAssetExportError('invalid_output');
          total += bytes;
          if (total > OUTPUT_LIMIT) throw new IsolatedAssetExportError('invalid_output');
          entries.push({ file, bytes, relative: name, sha256: await sha256(file, signal) });
        }
        const archive = path.join(output, ZIP);
        if (input.packageZip) await validatePackage(archive, entries, signal);
        const handoff: OutputFile[] = input.packageZip ? [{ file: archive, relative: ZIP, bytes: Number(assetFile(archive).size),
          sha256: await sha256(archive, signal) }] : entries;
        for (const src of handoff) {
          signal?.throwIfAborted();
          const dst = path.join(job.directory, String(staged.length).padStart(3, '0') + '-' + path.basename(src.file));
          fs.copyFileSync(src.file, dst, fs.constants.COPYFILE_EXCL);
          staged.push({ ...src, file: dst });
          assetFile(dst);
          if (await sha256(dst, signal) !== src.sha256) throw new IsolatedAssetExportError('invalid_output');
        }
        return { textureCount: textures.length };
      },
    });
    signal?.throwIfAborted();
    assertUnredirectedPath(artifactRoot);
    const published = fs.mkdtempSync(path.join(artifactRoot, 'asset-export-'));
    publishedDirs.push(published);
    if (!input.packageZip) for (const relative of ['unity', 'unity/Model', TEXTURE_ROOT]) {
      const dir = path.join(published, ...relative.split('/'));
      fs.mkdirSync(dir);
      publishedDirs.push(dir);
    }
    for (const file of staged) {
      signal?.throwIfAborted();
      const destination = path.join(published, ...file.relative.split('/'));
      fs.copyFileSync(file.file, destination, fs.constants.COPYFILE_EXCL);
      publishedFiles.push(destination);
      if (Number(assetFile(destination).size) !== file.bytes || await sha256(destination, signal) !== file.sha256)
        throw new IsolatedAssetExportError('invalid_output');
    }
    signal?.throwIfAborted();
    const artifacts = storage.registerArtifacts({ ...turnScope, files: publishedFiles.map(filePath => ({ filePath })),
      source: { kind: 'tool_result', toolName: 'isolated_blender_export' } });
    registered = true;
    return { textureCount: outputs.textureCount, artifacts };
  } finally {
    if (!registered) {
      for (const file of publishedFiles) fs.unlinkSync(file);
      for (const dir of publishedDirs.reverse()) fs.rmdirSync(dir);
    }
    for (const file of staged) fs.unlinkSync(file.file);
    fs.rmdirSync(job.workingDirectory);
    fs.rmdirSync(job.directory);
  }
}
