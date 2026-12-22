import type { AiInlineAttachment } from '../ai/provider.js';
import { AppError } from '../shared/contracts.js';
import { base64UrlDecode } from './d1-store.js';

export const MAX_RAW_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_ATTACHMENT_CHARS = 24576;
export const MAX_MULTIMODAL_BYTES = 1_572_864;

const textDecoder = new TextDecoder('utf-8');

const TEXT_ALLOWLIST_EXACT_MIMES = new Set([
 'application/json',
 'application/csv',
 'application/xml',
 'application/calendar'
]);

const TEXT_ALLOWLIST_EXTENSIONS = ['.md', '.txt', '.csv', '.json', '.ics'];

const MULTIMODAL_MIME_TYPES = new Set([
 'application/pdf',
 'image/png',
 'image/jpeg',
 'image/webp',
 'image/gif'
]);

const EXTENSION_TO_MULTIMODAL_MIME: Record<string, string> = {
 '.pdf': 'application/pdf',
 '.png': 'image/png',
 '.jpg': 'image/jpeg',
 '.jpeg': 'image/jpeg',
 '.webp': 'image/webp',
 '.gif': 'image/gif'
};

export interface GmailAttachmentMeta {
 attachmentId: string;
 filename: string;
 mimeType: string;
 size: number;
}

export type DecodedAttachmentResult =
 | { kind: 'text'; filename: string; mimeType: string; size: number; text: string; truncated: boolean }
 | { kind: 'multimodal'; filename: string; mimeType: string; size: number; attachment: AiInlineAttachment }
 | { kind: 'metadata_only'; filename: string; mimeType: string; size: number; reason: string };

function normalizeMime(raw: string): string {
 return String(raw ?? '')
  .split(';')[0]
  .trim()
  .toLowerCase();
}

function sanitizeFilename(raw: string): string {
 const cleaned = String(raw ?? '')
  .replace(/[\r\n\0]/g, '')
  .trim()
  .slice(0, 255);
 return cleaned || 'attachment';
}

function lowerExtension(filename: string): string {
 const dot = filename.lastIndexOf('.');
 return dot >= 0 ? filename.slice(dot).toLowerCase() : '';
}

function bytesToBase64(bytes: Uint8Array): string {
 const chunks: string[] = [];
 const chunkSize = 0x8000;
 for (let i = 0; i < bytes.length; i += chunkSize) {
  const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
  chunks.push(String.fromCharCode(...slice));
 }
 return btoa(chunks.join(''));
}

function decodeXmlEntities(input: string): string {
 return input.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (full, entity: string) => {
  switch (entity) {
   case 'amp':
    return '&';
   case 'lt':
    return '<';
   case 'gt':
    return '>';
   case 'quot':
    return '"';
   case 'apos':
    return "'";
   default: {
    const isHex = entity.startsWith('#x');
    const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return full;
    try {
     return String.fromCodePoint(codePoint);
    } catch {
     return full;
    }
   }
  }
 });
}

function xmlToPlainText(xml: string): string {
 const structured = xml
  .replace(/<w:tab\b[^>]*\/?>/gi, '\t')
  .replace(/<w:(?:br|cr)\b[^>]*\/?>/gi, '\n')
  .replace(/<\/w:(?:p|tr)>/gi, '\n')
  .replace(/<\/w:tc>/gi, '\t')
  .replace(/<[^>]*>/g, '');
 return decodeXmlEntities(structured)
  .replace(/\r\n/g, '\n')
  .replace(/[ \t]+\n/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
 const minOffset = Math.max(0, bytes.byteLength - 65557);
 for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
  if (view.getUint32(i, true) === 0x06054b50) {
   return i;
  }
 }
 return -1;
}

async function inflateRawBounded(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
 if (typeof DecompressionStream === 'undefined') {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX decompression is unavailable in this runtime');
 }
 const ds = new DecompressionStream('deflate-raw');
 const inputStream = new ReadableStream<Uint8Array>({
  start(controller) {
   controller.enqueue(compressed);
   controller.close();
  }
 });
 const reader = inputStream.pipeThrough(ds as unknown as TransformStream<Uint8Array, Uint8Array>).getReader();
 const chunks: Uint8Array[] = [];
 let total = 0;
 try {
  while (true) {
   const { done, value } = await reader.read();
   if (done) break;
   if (!value) continue;
   total += value.byteLength;
   if (total > maxBytes) {
    await reader.cancel('decompressed size limit exceeded').catch(() => undefined);
    throw new AppError('ATTACHMENT_TOO_LARGE', 'DOCX document.xml exceeds the 2 MB decompressed limit');
   }
   chunks.push(value);
  }
 } catch (error) {
  if (error instanceof AppError) throw error;
  throw new AppError('INVALID_ATTACHMENT', 'DOCX archive could not be decompressed');
 }
 const out = new Uint8Array(total);
 let offset = 0;
 for (const chunk of chunks) {
  out.set(chunk, offset);
  offset += chunk.byteLength;
 }
 return out;
}

async function extractDocxText(zipBytes: Uint8Array): Promise<string> {
 if (zipBytes.byteLength < 22) {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX archive is truncated or corrupt');
 }
 const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
 const eocdOffset = findEocdOffset(zipBytes, view);
 if (eocdOffset < 0) {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX archive is missing its central directory');
 }

 const totalEntries = view.getUint16(eocdOffset + 10, true);
 const cdSize = view.getUint32(eocdOffset + 12, true);
 const cdOffset = view.getUint32(eocdOffset + 16, true);
 if (totalEntries > 10000 || cdOffset + cdSize > zipBytes.byteLength) {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX archive directory bounds are invalid');
 }

 let pos = cdOffset;
 let entryFound:
  | {
     compressionMethod: number;
     compressedSize: number;
     uncompressedSize: number;
     localHeaderOffset: number;
    }
  | undefined;

 for (let i = 0; i < totalEntries; i++) {
  if (pos + 46 > zipBytes.byteLength || view.getUint32(pos, true) !== 0x02014b50) {
   throw new AppError('INVALID_ATTACHMENT', 'DOCX central directory entry is corrupt');
  }
  const compressionMethod = view.getUint16(pos + 10, true);
  const compressedSize = view.getUint32(pos + 20, true);
  const uncompressedSize = view.getUint32(pos + 24, true);
  const fileNameLen = view.getUint16(pos + 28, true);
  const extraLen = view.getUint16(pos + 30, true);
  const commentLen = view.getUint16(pos + 32, true);
  const localHeaderOffset = view.getUint32(pos + 42, true);

  const nameStart = pos + 46;
  const nameEnd = nameStart + fileNameLen;
  if (nameEnd + extraLen + commentLen > zipBytes.byteLength) {
   throw new AppError('INVALID_ATTACHMENT', 'DOCX central directory entry exceeds archive size');
  }
  const entryName = textDecoder.decode(zipBytes.subarray(nameStart, nameEnd));
  if (entryName === 'word/document.xml') {
   entryFound = { compressionMethod, compressedSize, uncompressedSize, localHeaderOffset };
   break;
  }
  pos = nameEnd + extraLen + commentLen;
 }

 if (!entryFound) {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX archive does not contain word/document.xml');
 }
 if (entryFound.uncompressedSize > MAX_RAW_ATTACHMENT_BYTES) {
  throw new AppError('ATTACHMENT_TOO_LARGE', 'DOCX document.xml exceeds the 2 MB decompressed limit');
 }

 const lh = entryFound.localHeaderOffset;
 if (lh + 30 > zipBytes.byteLength || view.getUint32(lh, true) !== 0x04034b50) {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX local file header is invalid');
 }
 const localNameLen = view.getUint16(lh + 26, true);
 const localExtraLen = view.getUint16(lh + 28, true);
 const dataStart = lh + 30 + localNameLen + localExtraLen;
 const dataEnd = dataStart + entryFound.compressedSize;
 if (dataStart > dataEnd || dataEnd > zipBytes.byteLength) {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX entry data bounds are invalid');
 }

 const compressedBytes = zipBytes.subarray(dataStart, dataEnd);
 let xmlBytes: Uint8Array;
 if (entryFound.compressionMethod === 0) {
  if (compressedBytes.byteLength > MAX_RAW_ATTACHMENT_BYTES) {
   throw new AppError('ATTACHMENT_TOO_LARGE', 'DOCX document.xml exceeds the 2 MB limit');
  }
  xmlBytes = compressedBytes;
 } else if (entryFound.compressionMethod === 8) {
  xmlBytes = await inflateRawBounded(compressedBytes, MAX_RAW_ATTACHMENT_BYTES);
 } else {
  throw new AppError('INVALID_ATTACHMENT', 'DOCX uses an unsupported compression method');
 }

 return xmlToPlainText(textDecoder.decode(xmlBytes));
}

export function extractAttachmentManifest(payload: Record<string, unknown>): GmailAttachmentMeta[] {
 const manifest: GmailAttachmentMeta[] = [];
 const seenIds = new Set<string>();
 let visited = 0;

 const visit = (part: unknown, depth: number): void => {
  if (depth > 20 || ++visited > 100 || !part || typeof part !== 'object' || Array.isArray(part)) return;
  const record = part as Record<string, unknown>;
  const body =
   record.body && typeof record.body === 'object' && !Array.isArray(record.body)
    ? (record.body as Record<string, unknown>)
    : undefined;
  const attachmentId = typeof body?.attachmentId === 'string' ? body.attachmentId.trim() : '';
  const rawFilename = typeof record.filename === 'string' ? record.filename : '';
  const mimeType = normalizeMime(typeof record.mimeType === 'string' ? record.mimeType : '') || 'application/octet-stream';
  const size =
   typeof body?.size === 'number' && Number.isFinite(body.size) && body.size >= 0 ? Math.floor(body.size) : 0;

  if (attachmentId && !seenIds.has(attachmentId)) {
   seenIds.add(attachmentId);
   manifest.push({
    attachmentId,
    filename: sanitizeFilename(rawFilename),
    mimeType,
    size
   });
  }

  if (Array.isArray(record.parts)) {
   for (const child of record.parts) {
    visit(child, depth + 1);
   }
  }
 };

 visit(payload, 0);
 return manifest;
}

export async function decodeAttachmentPayload(options: {
 base64UrlData: string;
 mimeType: string;
 filename: string;
 multimodalSupported: boolean;
}): Promise<DecodedAttachmentResult> {
 const rawInput = String(options.base64UrlData ?? '').trim();
 const padding = rawInput.endsWith('==') ? 2 : rawInput.endsWith('=') ? 1 : 0;
 const estimatedBytes = Math.floor((rawInput.length * 3) / 4) - padding;
 if (estimatedBytes > MAX_RAW_ATTACHMENT_BYTES) {
  throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds the 2 MB limit');
 }

 let bytes: Uint8Array;
 try {
  bytes = base64UrlDecode(rawInput);
 } catch {
  throw new AppError('INVALID_ATTACHMENT', 'Attachment payload is not valid base64url data');
 }

 if (bytes.byteLength > MAX_RAW_ATTACHMENT_BYTES) {
  throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds the 2 MB limit');
 }

 const filename = sanitizeFilename(options.filename);
 const mimeType = normalizeMime(options.mimeType) || 'application/octet-stream';
 const ext = lowerExtension(filename);

 const isDocx =
  mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === '.docx';
 if (isDocx) {
  const fullText = await extractDocxText(bytes);
  const truncated = fullText.length > MAX_TEXT_ATTACHMENT_CHARS;
  return {
   kind: 'text',
   filename,
   mimeType,
   size: bytes.byteLength,
   text: truncated ? fullText.slice(0, MAX_TEXT_ATTACHMENT_CHARS) : fullText,
   truncated
  };
 }

 const isTextAllowed =
  mimeType.startsWith('text/') ||
  TEXT_ALLOWLIST_EXACT_MIMES.has(mimeType) ||
  (mimeType === 'application/octet-stream' && TEXT_ALLOWLIST_EXTENSIONS.includes(ext));
 if (isTextAllowed) {
  const fullText = textDecoder.decode(bytes);
  const truncated = fullText.length > MAX_TEXT_ATTACHMENT_CHARS;
  return {
   kind: 'text',
   filename,
   mimeType,
   size: bytes.byteLength,
   text: truncated ? fullText.slice(0, MAX_TEXT_ATTACHMENT_CHARS) : fullText,
   truncated
  };
 }

 const resolvedMultimodalMime = MULTIMODAL_MIME_TYPES.has(mimeType)
  ? mimeType
  : mimeType === 'application/octet-stream' && EXTENSION_TO_MULTIMODAL_MIME[ext]
    ? EXTENSION_TO_MULTIMODAL_MIME[ext]
    : null;
 if (resolvedMultimodalMime) {
  if (bytes.byteLength > MAX_MULTIMODAL_BYTES) {
   return {
    kind: 'metadata_only',
    filename,
    mimeType: resolvedMultimodalMime,
    size: bytes.byteLength,
    reason: 'Attachment exceeds the 1.5 MB inline multimodal limit'
   };
  }
  if (!options.multimodalSupported) {
   return {
    kind: 'metadata_only',
    filename,
    mimeType: resolvedMultimodalMime,
    size: bytes.byteLength,
    reason: 'Active AI provider does not support inline multimodal attachments'
   };
  }
  return {
   kind: 'multimodal',
   filename,
   mimeType: resolvedMultimodalMime,
   size: bytes.byteLength,
   attachment: {
    mimeType: resolvedMultimodalMime,
    filename,
    base64Data: bytesToBase64(bytes)
   }
  };
 }

 return {
  kind: 'metadata_only',
  filename,
  mimeType,
  size: bytes.byteLength,
  reason: `Unsupported attachment type (${mimeType})`
 };
}
