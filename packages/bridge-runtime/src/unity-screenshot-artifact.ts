import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { parseStrictJsonRecord } from './strict-json-record.js';
import { getWorkspacePathError, type WorkspacePathAccess } from './workspace-path-access.js';

const MAX_PNG_BYTES = 16 * 1024 ** 2;
const WAIT_MS = 5000;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_END = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let i = 0; i < 8; i++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  return byte;
});
const GAME_VIEW_KEYS = new Set(['action', 'capture_source', 'include_image', 'camera', 'screenshot_super_size', 'artifact_root']);

// Alternate capture modes and explicit filenames/folders keep their existing semantics.
export function isManagedUnityGameViewRequest(tool: string, args: Record<string, unknown>): boolean {
  return tool === 'manage_camera' && typeof args.action === 'string' && args.action.toLowerCase() === 'screenshot'
    && (args.capture_source == null || args.capture_source === 'game_view')
    && (args.include_image == null || args.include_image === false)
    && Object.keys(args).every(key => GAME_VIEW_KEYS.has(key));
}

export function isCompleteUnityPng(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE) || !bytes.subarray(-12).equals(PNG_END)) return false;
  let imageData = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) return false;
    if (offset === 8) {
      if (type !== 'IHDR' || size !== 13 || bytes.readUInt32BE(offset + 8) === 0 || bytes.readUInt32BE(offset + 12) === 0) return false;
    } else if (type === 'IHDR') return false;
    let crc = 0xffffffff;
    for (let i = offset + 4; i < end; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    if (((crc ^ 0xffffffff) >>> 0) !== bytes.readUInt32BE(end)) return false;
    if (type === 'IDAT' && size > 0) imageData = true;
    if (type === 'IEND') return imageData && size === 0 && end + 4 === bytes.length;
    offset = end + 4;
  }
  return false;
}

const sameObject = (a: fs.BigIntStats, b?: fs.BigIntStats) => !!b && a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: fs.BigIntStats, b?: fs.BigIntStats) => !!b && sameObject(a, b) && b.isFile() && b.nlink === 1n
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const stat = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const pathText = (value: string) => process.platform === 'win32' ? value.replaceAll('\\', '/').toLowerCase() : value;

export function prepareUnityScreenshot(project: string, artifactDirectory: string, access: WorkspacePathAccess) {
  const temp = path.join(project, 'Temp');
  const filename = `cti-game-view-${randomUUID()}.png`;
  const relative = `Temp/${filename}`;
  const source = path.join(temp, filename);
  const destination = path.join(artifactDirectory, filename);
  assertUnredirectedPath(artifactDirectory);
  assertUnredirectedPath(temp);
  const tempIdentity = stat(temp);
  const destinationIdentity = stat(artifactDirectory);
  if (!tempIdentity?.isDirectory() || !destinationIdentity?.isDirectory()) throw new Error('unity_screenshot_directory_invalid');
  function checkSource() {
    assertUnredirectedPath(source, true);
    if (!sameObject(tempIdentity!, stat(temp)) || getWorkspacePathError(source, access, true)) throw new Error('unity_screenshot_source_invalid');
  }
  function checkFreshSource() {
    checkSource();
    if (stat(source)) throw new Error('unity_screenshot_source_exists');
  }
  checkFreshSource();

  async function readReadyPng(before: fs.BigIntStats, signal?: AbortSignal): Promise<Buffer | undefined> {
    let handle: Awaited<ReturnType<typeof fs.promises.open>>;
    try { handle = await fs.promises.open(source, 'r'); }
    catch (error) {
      // An asynchronous Windows capture may hold the output open while writing it.
      if (['ENOENT', 'EBUSY', 'EAGAIN', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw error;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameObject(before, opened) || !opened.isFile() || opened.nlink !== 1n) throw new Error('unity_screenshot_source_changed');
      if (!sameFile(before, opened)) return undefined;
      const bytes = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < bytes.length;) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return undefined;
        offset += bytesRead;
      }
      checkSource();
      if (sameFile(before, await handle.stat({ bigint: true })) && sameFile(before, stat(source)) && isCompleteUnityPng(bytes)) return bytes;
      return undefined;
    } finally { await handle.close(); }
  }

  return {
    checkFreshSource,
    arguments(args: Record<string, unknown>) {
      const { artifact_root: _ignored, ...capture } = args;
      return { ...capture, screenshot_file_name: filename, output_folder: 'Temp', include_image: false };
    },
    async collect(content: string, options: { signal?: AbortSignal; timeoutMs?: number }) {
      const payload = parseStrictJsonRecord(Buffer.from(content));
      const data = payload.data as Record<string, unknown> | null;
      if (payload.success !== true || !data || data.captureSource !== 'game_view' || typeof data.isAsync !== 'boolean'
        || typeof data.path !== 'string' || pathText(data.path) !== pathText(relative)
        || typeof data.fullPath !== 'string' || pathText(data.fullPath) !== pathText(source.replaceAll(path.sep, '/'))) {
        throw new Error('unity_screenshot_response_unbound');
      }
      const { signal } = options;
      const deadline = performance.now() + Math.min(WAIT_MS, options.timeoutMs ?? WAIT_MS);
      for (;;) {
        signal?.throwIfAborted();
        checkSource();
        const before = stat(source);
        if (before && (!before.isFile() || before.nlink !== 1n || before.size > MAX_PNG_BYTES)) throw new Error('unity_screenshot_source_invalid');
        const bytes = before && before.size >= 45 ? await readReadyPng(before, signal) : undefined;
        if (bytes) {
          signal?.throwIfAborted();
          if (performance.now() >= deadline) throw new Error('unity_screenshot_not_complete');
          assertUnredirectedPath(artifactDirectory);
          if (!sameObject(destinationIdentity, stat(artifactDirectory))) throw new Error('unity_screenshot_destination_changed');
          fs.writeFileSync(destination, bytes, { flag: 'wx' });
          return destination;
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('unity_screenshot_not_complete');
        await delay(Math.min(40, remaining), undefined, { signal });
      }
    },
  };
}
