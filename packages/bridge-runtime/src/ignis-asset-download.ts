import fs from 'node:fs/promises';
import path from 'node:path';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';

const CDN = 'https://cdn-asia.funplus-marketing.ai/ultra/';
const FILE_ID = /^[a-z0-9_-]{4,160}\.(?:png|jpe?g|webp|gif|mp4|mov|glb|gltf|fbx|obj|zip|pdf|md|wav|mp3)$/iu;
const IMAGE = /\.(?:png|jpe?g|webp|gif)$/iu;
const MAX_FILES = 8;
const MAX_FILE_BYTES = 128 * 1024 ** 2;
const MAX_BATCH_BYTES = 256 * 1024 ** 2;
const DEADLINE_MS = 60_000;

export interface IgnisDownloadedAssets {
  images: string[];
  files: string[];
  links: string[];
  localFiles: string[];
  managedArtifactIds?: string[];
}

/** MCP result strings cannot pick another host, a nested route, or a disk name. */
export function resolveIgnisAssetReference(input: string): { id: string; url: string } | undefined {
  const id = input.startsWith(CDN) ? input.slice(CDN.length) : input;
  return id === id.trim() && FILE_ID.test(id) && !/^(?:com|lpt)[0-9]\./iu.test(id) ? { id, url: CDN + id } : undefined;
}

/** Store only complete, bounded responses in a private directory for this batch. */
export async function downloadIgnisAssets(input: {
  fileIds: readonly string[];
  assetDirectory: string;
  deliveryLimit: number;
  signal?: AbortSignal;
}, deps: { fetch?: typeof fetch; maxFileBytes?: number; maxBatchBytes?: number; deadlineMs?: number } = {}): Promise<IgnisDownloadedAssets> {
  const assets: IgnisDownloadedAssets = { images: [], files: [], links: [], localFiles: [] };
  input.signal?.throwIfAborted();
  const references = new Map<string, { id: string; url: string }>();
  for (const id of input.fileIds) {
    const ref = resolveIgnisAssetReference(id);
    if (ref && !references.has(ref.id.toLowerCase())) references.set(ref.id.toLowerCase(), ref);
    if (references.size === MAX_FILES) break;
  }
  if (!references.size) return assets;
  const maxFileBytes = deps.maxFileBytes ?? MAX_FILE_BYTES;
  const maxBatchBytes = deps.maxBatchBytes ?? MAX_BATCH_BYTES;
  const deadline = AbortSignal.timeout(deps.deadlineMs ?? DEADLINE_MS);
  const signal = input.signal ? AbortSignal.any([deadline, input.signal]) : deadline;
  let charged = 0;
  const requests = deps.fetch ?? fetch;
  assertUnredirectedPath(input.assetDirectory, true);
  await fs.mkdir(input.assetDirectory, { recursive: true });
  assertUnredirectedPath(input.assetDirectory);
  const root = await fs.mkdtemp(path.join(input.assetDirectory, 'download-'));
  try {
    for (const { id, url } of references.values()) {
      input.signal?.throwIfAborted();
      if (signal.aborted || charged >= maxBatchBytes) { assets.links.push(url); continue; }
      const output = path.join(root, id);
      let created = false, kept = false;
      try {
        const response = await requests(url, { signal, redirect: 'error' });
        const declared = response.headers.get('content-length');
        const budget = Math.min(maxFileBytes, maxBatchBytes - charged);
        if (response.status !== 200 || !response.body || (declared && /^\d+$/u.test(declared) && Number(declared) > budget)) {
          void response.body?.cancel().catch(() => {});
          throw new Error('ignis_asset_response_rejected');
        }
        const reader = response.body.getReader();
        let size = 0;
        try {
          const file = await fs.open(output, 'wx', 0o600);
          created = true;
          try {
            for (;;) {
              signal.throwIfAborted();
              const chunk = await reader.read();
              signal.throwIfAborted();
              if (chunk.done) break;
              charged += chunk.value.byteLength;
              size += chunk.value.byteLength;
              if (size > budget) throw new Error('ignis_asset_size_limit');
              for (let offset = 0; offset < chunk.value.byteLength;) {
                const result = await file.write(chunk.value, offset);
                if (!result.bytesWritten) throw new Error('ignis_asset_write_failed');
                offset += result.bytesWritten;
              }
            }
            if (!size) throw new Error('ignis_asset_empty');
          } finally { await file.close(); }
        } finally {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        signal.throwIfAborted();
        kept = true;
        assets.localFiles.push(output);
        if (size > input.deliveryLimit) assets.links.push(url);
        else if (IMAGE.test(id)) assets.images.push(output);
        else assets.files.push(output);
      } catch {
        input.signal?.throwIfAborted();
        assets.links.push(url);
      } finally {
        if (created && !kept) await fs.unlink(output);
      }
    }
    return assets;
  } finally {
    if (!assets.localFiles.length) await fs.rmdir(root);
  }
}
