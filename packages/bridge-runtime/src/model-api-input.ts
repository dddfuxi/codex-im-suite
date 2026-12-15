import type { StreamChatParams } from 'claude-to-im/host';
import { asTextAttachmentMediaType, buildProviderInputEvidenceReceipt, hasPdfFileMarkers, PDF_MEDIA_TYPE } from 'claude-to-im/evidence';
import type { ModelApiImagePart, ModelApiPdfPart } from './model-api-transport.js';
import type { Config } from './config.js';

export function isModelApiPdfConfigured(config: Pick<Config, 'localAiPdfInput' | 'localAiBaseUrl' | 'localAiModel' | 'codexRoutingMode'>): boolean {
  return config.localAiPdfInput === true && config.codexRoutingMode !== 'auto_failover'
    && !!config.localAiBaseUrl?.trim() && !!config.localAiModel?.trim();
}

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BINARY_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_FILES = 4;
const MAX_TEXT_FILE_BYTES = 32 * 1024;
const MAX_TOTAL_TEXT_BYTES = 64 * 1024;
const MAX_PDFS = 2;
const MAX_PDF_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_PDF_BYTES = 8 * 1024 * 1024;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function imageMime(bytes: Buffer): string | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_HEADER)
    && bytes.toString('ascii', 12, 16) === 'IHDR') return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return 'image/jpeg';
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8) return 'image/webp';
  return null;
}

export function prepareModelApiInput(params: StreamChatParams, enabled: { images: boolean; textFiles: boolean; pdfFiles: boolean }, provider: string) {
  const files = params.files ?? [];
  const requirement = params.executionRequirement;
  const requiredIds = requirement?.requiredInputEvidenceIds ?? [];
  const requiredKinds = requirement?.requiredInputEvidenceKinds ?? [];
  const required = requirement?.kind === 'input_evidence_required' || requiredIds.length > 0 || requiredKinds.length > 0;
  if (!files.length && !required) return undefined;
  if ((!enabled.images && !enabled.textFiles && !enabled.pdfFiles) || params.interactionMode === 'classifier' || params.interactionMode === 'response_only') {
    throw new Error('未完成：当前兼容 API 未启用本轮附件输入能力，未发送附件或执行工具。');
  }
  if (!files.length || files.length > MAX_IMAGES + MAX_TEXT_FILES + MAX_PDFS) {
    throw new Error('未完成：兼容 API 附件缺失或数量超过上限，未发送附件或执行工具。');
  }
  const ids = new Set<string>();
  const descriptors: Array<{ id: string; type: string }> = [];
  const binaryParts: Array<ModelApiImagePart | ModelApiPdfPart> = [];
  const textFiles: Array<{ mediaType: string; text: string }> = [];
  let imageCount = 0;
  let pdfCount = 0;
  let totalBinaryBytes = 0;
  let totalTextBytes = 0;
  let totalPdfBytes = 0;
  for (const file of files) {
    const id = file.id.trim();
    const mime = file.type.trim().toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
    const image = mime.startsWith('image/');
    const text = asTextAttachmentMediaType(mime);
    const pdf = mime === PDF_MEDIA_TYPE;
    if ((!image && !text && !pdf) || (image && !enabled.images) || (text && !enabled.textFiles) || (pdf && !enabled.pdfFiles)) {
      throw new Error('未完成：兼容 API 未启用该附件输入能力，或附件类型不受支持，未发送附件或执行工具。');
    }
    if (!id || ids.has(id) || !file.data || !Number.isSafeInteger(file.size) || file.size <= 0
      || (image && (imageCount >= MAX_IMAGES || file.size > MAX_IMAGE_BYTES))
      || ((image || pdf) && totalBinaryBytes + file.size > MAX_TOTAL_BINARY_BYTES)
      || (text && (textFiles.length >= MAX_TEXT_FILES || file.size > MAX_TEXT_FILE_BYTES || totalTextBytes + file.size > MAX_TOTAL_TEXT_BYTES))
      || (pdf && (pdfCount >= MAX_PDFS || file.size > MAX_PDF_BYTES || totalPdfBytes + file.size > MAX_TOTAL_PDF_BYTES))
      || file.data.length !== 4 * Math.ceil(file.size / 3)) {
      throw new Error('未完成：兼容 API 附件标识、编码、数量或大小不符合要求，未发送附件或执行工具。');
    }
    // Only use bytes already supplied with this turn. Never read filePath or fetch a URL.
    const bytes = Buffer.from(file.data, 'base64');
    if (bytes.length !== file.size || bytes.toString('base64') !== file.data) {
      throw new Error('未完成：兼容 API 附件编码不符合要求，未发送附件或执行工具。');
    }
    if (image) {
      if (imageMime(bytes) !== mime) throw new Error('未完成：兼容 API 仅支持实际格式匹配的 PNG、JPEG 或 WebP，未发送附件或执行工具。');
      binaryParts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${file.data}` } });
      imageCount++;
      totalBinaryBytes += bytes.length;
    } else if (pdf) {
      if (!hasPdfFileMarkers(bytes)) throw new Error('未完成：兼容 API PDF 附件的文件头或结束标记不符，未发送附件或执行工具。');
      pdfCount++;
      binaryParts.push({ type: 'file', file: { filename: `attachment-${pdfCount}.pdf`, file_data: `data:${mime};base64,${file.data}` } });
      totalBinaryBytes += bytes.length;
      totalPdfBytes += bytes.length;
    } else {
      try {
        const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (!content.length || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u.test(content)) throw new Error();
        textFiles.push({ mediaType: mime, text: content });
        totalTextBytes += bytes.length;
      } catch {
        throw new Error('未完成：兼容 API 文本附件必须是有效的 UTF-8 文本，未发送附件或执行工具。');
      }
    }
    ids.add(id);
    descriptors.push({ id, type: mime });
  }
  const receipt = buildProviderInputEvidenceReceipt(descriptors, provider, ['image', 'file'])!;
  if (requiredIds.some(id => !ids.has(id)) || requiredKinds.some(kind => !receipt.accepted.some(item => item.kind === kind))) {
    throw new Error('未完成：当前附件无法满足本轮要求的附件证据，未发送附件或执行工具。');
  }
  return { binaryParts, textFiles, receipt };
}
