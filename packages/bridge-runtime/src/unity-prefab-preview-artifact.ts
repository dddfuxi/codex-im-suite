import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';
import { isCompleteUnityPng } from './unity-screenshot-artifact.js';
import { getWorkspacePathError, type WorkspacePathAccess } from './workspace-path-access.js';

// Leave space in the existing HTTP response budget for FastMCP's text and
// structured copies of the same receipt. Never resize or re-encode the image.
const MAX_BYTES = 1024 ** 2;
const MAX_BASE64 = Math.ceil(MAX_BYTES / 3) * 4;
const MAX_DIMENSION = 2048;
const ARGS = new Set(['action', 'path', 'generate_preview', 'generatePreview', 'artifact_root']);

export function isUnityPrefabPreviewRequest(tool: string, args: Record<string, unknown>): boolean {
  return tool === 'manage_asset' && typeof args.action === 'string' && args.action.trim().toLowerCase() === 'get_info'
    && [args.generate_preview, args.generatePreview].some(value => value !== undefined && value !== false);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unity_prefab_preview_receipt_invalid');
  return value as Record<string, unknown>;
}

function readPreview(payload: unknown, asset: string) {
  const envelope = record(payload);
  if (envelope.success !== true) throw new Error('unity_prefab_preview_receipt_invalid');
  const { path: assetPath, isFolder, previewBase64, previewWidth, previewHeight } = record(envelope.data);
  if (assetPath !== asset || isFolder !== false || typeof previewBase64 !== 'string' || !previewBase64
    || previewBase64.length > MAX_BASE64 || typeof previewWidth !== 'number' || !Number.isInteger(previewWidth)
    || typeof previewHeight !== 'number' || !Number.isInteger(previewHeight)
    || previewWidth < 1 || previewHeight < 1 || previewWidth > MAX_DIMENSION || previewHeight > MAX_DIMENSION) {
    throw new Error('unity_prefab_preview_receipt_invalid');
  }
  return { previewBase64, previewWidth, previewHeight };
}

export function prepareUnityPrefabPreview(project: string, artifactDirectory: string, access: WorkspacePathAccess, args: Record<string, unknown>) {
  const asset = args.path;
  const flags = [args.generate_preview, args.generatePreview].filter(value => value !== undefined);
  if (!Object.keys(args).every(key => ARGS.has(key)) || flags.length !== 1 || flags[0] !== true
    || typeof asset !== 'string' || asset.length > 1024 || !asset.startsWith('Assets/') || !/\.prefab$/iu.test(asset)
    || asset.split('/').some(part => !part || part.trim() !== part || part.endsWith('.')
      || /[<>:"\\|?*\u0000-\u001f\u007f]/u.test(part) || /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?:\.|$)/iu.test(part))) {
    throw new Error('unity_prefab_preview_arguments_invalid');
  }
  const source = path.join(project, ...asset.split('/'));
  function snapshot() {
    assertUnredirectedPath(source);
    assertUnredirectedPath(artifactDirectory);
    if (getWorkspacePathError(source, access)) throw new Error('unity_prefab_preview_asset_outside_workspace');
    const file = fs.lstatSync(source, { bigint: true });
    const directory = fs.lstatSync(artifactDirectory, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || !directory.isDirectory()) throw new Error('unity_prefab_preview_path_invalid');
    return { file, directory };
  }
  const initial = snapshot();
  function checkPaths() {
    const { file, directory } = snapshot();
    if (file.dev !== initial.file.dev || file.ino !== initial.file.ino || file.size !== initial.file.size
      || file.mtimeNs !== initial.file.mtimeNs || file.ctimeNs !== initial.file.ctimeNs
      || directory.dev !== initial.directory.dev || directory.ino !== initial.directory.ino) {
      throw new Error('unity_prefab_preview_path_changed');
    }
  }
  return {
    checkPaths,
    arguments: { action: 'get_info', path: asset, generate_preview: true },
    collect(content: string, structured: unknown, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (content.length > MAX_BASE64 + 64 * 1024) throw new Error('unity_prefab_preview_receipt_invalid');
      const preview = readPreview(content === '[]' && structured !== undefined ? structured : parseStrictJsonObjectText(content, 24), asset);
      if (structured !== undefined && content !== '[]') {
        const other = readPreview(structured, asset);
        if (other.previewBase64 !== preview.previewBase64 || other.previewWidth !== preview.previewWidth
          || other.previewHeight !== preview.previewHeight) throw new Error('unity_prefab_preview_receipt_conflict');
      }
      const bytes = Buffer.from(preview.previewBase64, 'base64');
      if (bytes.length > MAX_BYTES || bytes.toString('base64') !== preview.previewBase64 || !isCompleteUnityPng(bytes)
        || bytes.readUInt32BE(16) !== preview.previewWidth || bytes.readUInt32BE(20) !== preview.previewHeight) {
        throw new Error('unity_prefab_preview_png_invalid');
      }
      checkPaths();
      signal?.throwIfAborted();
      const destination = path.join(artifactDirectory, `cti-prefab-preview-${randomUUID()}.png`);
      fs.writeFileSync(destination, bytes, { flag: 'wx' });
      return destination;
    },
  };
}
