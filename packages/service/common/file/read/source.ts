import { documentFileExtensions } from '@fastgpt/global/common/file/constants';
import { normalizeDocumentFileExtension } from '@fastgpt/global/common/file/utils';
import { parseFilenameExtension } from '@fastgpt/global/common/string/tools';
import {
  detectFileEncoding,
  parseContentDispositionFilename
} from '@fastgpt/global/common/file/tools';
import type { Readable } from 'node:stream';
import { readStreamToBuffer } from '../../s3/utils';
import {
  isGenericBinaryMimeType,
  normalizeMimeType,
  resolveMimeExtension
} from '../../s3/utils/mime';
import { detectOfficeDocumentMime } from '../../s3/uploadPolicy/utils';
import { readExternalFileBuffer } from './external';
import { isLikelyTextBuffer, detectUtf16Text } from './text';

const documentExtensionSet = new Set(
  documentFileExtensions.map((extension) => extension.replace(/^\./, '').toLowerCase())
);

const PDF_MAGIC_PREFIX = Buffer.from('%PDF-', 'ascii');

const isAsciiDigit = (byte: number) => byte >= 0x30 && byte <= 0x39;

/** 识别标准 PDF 文件头（%PDF-x.y），避免纯 ASCII PDF 落入纯文本兜底。 */
const isPdfBuffer = (buffer: Buffer) =>
  buffer.length >= 8 &&
  buffer.subarray(0, 5).equals(PDF_MAGIC_PREFIX) &&
  isAsciiDigit(buffer[5]) &&
  buffer[6] === 0x2e &&
  isAsciiDigit(buffer[7]);

const isZipBuffer = (buffer: Buffer) =>
  buffer.length >= 4 &&
  buffer[0] === 0x50 &&
  buffer[1] === 0x4b &&
  buffer[2] === 0x03 &&
  buffer[3] === 0x04;

/** 基于确定性魔数识别文档格式（PDF 与 OOXML ZIP 容器）；普通非 OOXML ZIP 与旧版 OLE/CFB 不做猜测。 */
const detectDocumentExtensionFromBuffer = (buffer: Buffer) => {
  if (isPdfBuffer(buffer)) return 'pdf';

  const officeFormat = detectOfficeDocumentMime({ buffer });
  if (officeFormat) {
    const extension = officeFormat.extension.replace(/^\./, '');
    if (documentExtensionSet.has(extension)) return extension;
  }

  return '';
};

export type FileSourceMetadata = {
  filename?: string;
  contentType?: string;
  extension?: string;
  encoding?: string;
};

export type MaterializedFileSource = {
  buffer: Buffer;
  metadata: FileSourceMetadata;
};

export type MaterializeFileSourceOptions = {
  signal: AbortSignal;
  /** 在当前累计字节进入 chunks 前同步执行，可抛出硬限制错误终止读取。 */
  onReadBytes?: (readBytes: number) => void;
};

type FileSourceBase = {
  metadata: FileSourceMetadata;
  /** 每次调用都重新打开来源，不能缓存已 transfer 的 Buffer。 */
  materialize: (options: MaterializeFileSourceOptions) => Promise<MaterializedFileSource>;
};

type SizedFileSource = FileSourceBase & {
  /** 来源已知的可信文件大小。 */
  sizeBytes: number;
};

export type S3FileSource = SizedFileSource & { kind: 's3' };

export type ExternalHttpFileSource = FileSourceBase & {
  kind: 'externalHttp';
  /** 已鉴权业务入口计算的单文件上限，单位为字节。 */
  maxSizeBytes: number;
};

export type FileSource =
  | S3FileSource
  | (SizedFileSource & { kind: 'localFile' })
  | ExternalHttpFileSource;

/** 不读取文件内容，仅从来源声明元数据得到初始调度扩展名。 */
export const resolveFileSourceDeclaredExtension = (metadata: FileSourceMetadata) => {
  const explicitExtension = normalizeDocumentFileExtension(metadata.extension);
  if (explicitExtension) return explicitExtension;

  const filenameExtension = parseFilenameExtension(metadata.filename);
  if (filenameExtension) return filenameExtension;

  const normalizedContentType = normalizeMimeType(metadata.contentType, '');
  const mimeExtension = resolveMimeExtension(normalizedContentType).replace(/^\./, '');
  if (documentExtensionSet.has(mimeExtension)) return mimeExtension;
  if (normalizedContentType.startsWith('text/')) return 'txt';
  return '';
};

/**
 * 根据最终响应元数据和内容确定 readFile worker 使用的扩展名。
 *
 * 判定优先级：显式 extension → 文件名后缀 → 明确 MIME →（仅无后缀且空/通用二进制 MIME 时）
 * 确定性魔数嗅探（PDF、OOXML docx/xlsx/pptx）→ 轻量文本兜底（txt）→ 空串。
 * 显式但不支持的扩展名或明确非文档 MIME 原样保留/拒绝，不被内容嗅探覆盖；
 * 普通非 OOXML ZIP 与旧版 OLE/CFB（doc/xls/ppt 共享头）不做猜测。
 */
export const resolveFileSourceExtension = ({
  metadata,
  buffer
}: {
  metadata: FileSourceMetadata;
  buffer: Buffer;
}) => {
  const declaredExtension = resolveFileSourceDeclaredExtension(metadata);
  if (declaredExtension) return declaredExtension;

  const normalizedContentType = normalizeMimeType(metadata.contentType, '');
  if (normalizedContentType && !isGenericBinaryMimeType(normalizedContentType)) {
    return '';
  }

  // 先做确定性魔数嗅探再走文本兜底，防止纯 ASCII 结构的 PDF 或无 NUL 字节的普通 ZIP 被误判为 txt。
  const detectedExtension = detectDocumentExtensionFromBuffer(buffer);
  if (detectedExtension) return detectedExtension;
  if (isZipBuffer(buffer)) return '';

  return isLikelyTextBuffer(buffer) ? 'txt' : '';
};

/** 根据显式编码、响应 charset 和内容探测依次确定解析编码。 */
export const resolveFileSourceEncoding = ({
  metadata,
  buffer
}: {
  metadata: FileSourceMetadata;
  buffer: Buffer;
}) => {
  if (metadata.encoding) return metadata.encoding;

  const charset = /charset=([^;]+)/i.exec(metadata.contentType ?? '')?.[1]?.trim();
  if (charset) return charset;

  // 文本判定已经按 UTF-16 识别时，编码探测必须复用同一结论：无 BOM 的 UTF-16
  // 会被通用探测判成 utf-8，文件被按 txt 收下后解析出乱码。
  return detectUtf16Text(buffer)?.encoding || detectFileEncoding(buffer);
};

/** 创建已鉴权、已知可信大小的 S3 文件来源。 */
export const createS3FileSource = ({
  sizeBytes,
  metadata,
  getStream
}: {
  sizeBytes: number;
  metadata: FileSourceMetadata;
  getStream: (signal: AbortSignal) => Promise<Readable>;
}): S3FileSource => {
  const trustedSizeBytes = Math.max(0, sizeBytes);
  const expectedSize = Number.isSafeInteger(trustedSizeBytes) ? trustedSizeBytes : undefined;
  return {
    kind: 's3',
    sizeBytes: trustedSizeBytes,
    metadata,
    materialize: async ({ signal }) => {
      const stream = await getStream(signal);
      const buffer = await readStreamToBuffer({
        stream,
        signal,
        ...(expectedSize === undefined ? {} : { expectedSize })
      });
      return { buffer, metadata };
    }
  };
};

/** 创建经过 URL 出站策略校验、大小仍未知的外部 HTTP 文件来源。 */
export const createExternalHttpFileSource = ({
  url,
  maxSizeBytes,
  metadata,
  timeoutMs,
  trustMetadataFilename = false
}: {
  url: string;
  maxSizeBytes: number;
  metadata: FileSourceMetadata;
  timeoutMs?: number;
  /** 已授权 File Ref 的 filename 优先于远端 Content-Disposition。 */
  trustMetadataFilename?: boolean;
}): ExternalHttpFileSource => ({
  kind: 'externalHttp',
  maxSizeBytes: Math.max(0, maxSizeBytes),
  metadata,
  materialize: async ({ signal, onReadBytes }) => {
    const response = await readExternalFileBuffer({
      url,
      maxSizeBytes,
      timeoutMs,
      signal,
      onReadBytes
    });
    const filename =
      (trustMetadataFilename ? metadata.filename : undefined) ||
      parseContentDispositionFilename(response.contentDisposition ?? '') ||
      metadata.filename;
    return {
      buffer: response.buffer,
      metadata: {
        ...metadata,
        filename,
        contentType: response.contentType ?? metadata.contentType
      }
    };
  }
});

/** 供非 readFile 消费者显式物化来源；解析任务应通过 worker loadFile bridge 调用。 */
export const materializeFileSource = (source: FileSource, options: MaterializeFileSourceOptions) =>
  source.materialize(options);
