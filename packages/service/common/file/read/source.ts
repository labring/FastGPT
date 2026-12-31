import { normalizeDocumentFileExtension } from '@fastgpt/global/common/file/utils';
import { parseFilenameExtension } from '@fastgpt/global/common/string/tools';
import { detectFileEncoding } from '@fastgpt/global/common/file/tools';
import type { StorageByteRange } from '@fastgpt-sdk/storage';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { isSignedDownloadAliasFilename } from '../../s3/accessLink/url';
import { readStreamToBuffer } from '../../s3/utils';
import { normalizeMimeType, resolveMimeExtension } from '../../s3/utils/mime';
import { probeHttpFileType } from '../infer/service';
import { readExternalFileBuffer } from './external';
import {
  destroyStreamSafely,
  extractValidFilenameFromUrl,
  hasValidFileExtension,
  isConcreteFileExtension,
  isGenericBinaryMimeType,
  isSupportedDocumentExtension,
  isValidFileExtension,
  MAX_FILE_PROBE_BYTES,
  readBoundedStreamPrefix,
  resolveRemoteResponseFilename,
  resolveSniffedDocumentExtension,
  sanitizeRemoteFilename
} from './sniff';
import { detectUtf16Text } from './text';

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

type FileSourceExtensionProbeResult = {
  extension: string;
  filename?: string;
  contentType?: string;
};

type FileSourceBase = {
  metadata: FileSourceMetadata;
  /** 每次调用都重新打开来源，不能缓存已 transfer 的 Buffer。 */
  materialize: (options: MaterializeFileSourceOptions) => Promise<MaterializedFileSource>;
  /** 可选：前置有限流式探测（≤8 KiB），仅在声明元数据无法确定格式时由解析入口调用，不提前下载整包。 */
  probeExtension?: (options: { signal: AbortSignal }) => Promise<FileSourceExtensionProbeResult>;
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

const UNRESOLVED_EXTENSION_ERROR =
  'Unable to determine a supported file extension from source metadata';

/** 不读取文件内容，仅从来源声明元数据得到初始调度扩展名（排除动态脚本与伪后缀）。 */
export const resolveFileSourceDeclaredExtension = (metadata: FileSourceMetadata) => {
  const explicitExtension = normalizeDocumentFileExtension(metadata.extension);
  if (isValidFileExtension(explicitExtension)) return explicitExtension;

  if (hasValidFileExtension({ filename: metadata.filename })) {
    return parseFilenameExtension(metadata.filename);
  }

  const normalizedContentType = normalizeMimeType(metadata.contentType, '');
  const mimeExtension = resolveMimeExtension(normalizedContentType).replace(/^\./, '');
  if (isSupportedDocumentExtension(mimeExtension)) return mimeExtension;
  if (normalizedContentType.startsWith('text/')) return 'txt';
  return '';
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

/** 从 S3 对象流最多读取 8 KiB 前缀后立即销毁流并中止底层请求，绝不提前下载完整对象。 */
const readS3StreamPrefix = async ({
  getStream,
  sizeBytes,
  signal
}: {
  getStream: (signal: AbortSignal, range?: StorageByteRange) => Promise<Readable>;
  sizeBytes?: number;
  signal: AbortSignal;
}) => {
  if (sizeBytes === 0) return { buffer: Buffer.alloc(0), isTruncated: false };
  signal.throwIfAborted();
  const hasSafeSize =
    typeof sizeBytes === 'number' && Number.isSafeInteger(sizeBytes) && sizeBytes > 0;
  const rangeEnd = hasSafeSize
    ? Math.min(sizeBytes, MAX_FILE_PROBE_BYTES) - 1
    : MAX_FILE_PROBE_BYTES - 1;
  const probeController = new AbortController();
  let stream: Readable | undefined;
  const onAbort = () => {
    probeController.abort(signal.reason);
    const abortError = new Error('File stream reading was aborted');
    abortError.name = 'AbortError';
    destroyStreamSafely(stream, abortError);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    stream = await getStream(probeController.signal, { start: 0, end: rangeEnd });
    signal.throwIfAborted();
    return await readBoundedStreamPrefix({
      stream,
      ...(hasSafeSize ? { totalBytes: sizeBytes } : {})
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
    destroyStreamSafely(stream);
    probeController.abort();
  }
};

/** 创建已鉴权、已知可信大小的 S3 文件来源，支持前置 ≤8 KiB Range/截断流探测。 */
export const createS3FileSource = ({
  sizeBytes,
  metadata,
  getStream
}: {
  sizeBytes: number;
  metadata: FileSourceMetadata;
  getStream: (signal: AbortSignal, range?: StorageByteRange) => Promise<Readable>;
}): S3FileSource => {
  const hasSafeSize = Number.isSafeInteger(sizeBytes) && sizeBytes >= 0;
  const trustedSizeBytes = hasSafeSize ? sizeBytes : 0;
  const probeSizeBytes = hasSafeSize ? sizeBytes : undefined;
  return {
    kind: 's3',
    sizeBytes: trustedSizeBytes,
    metadata,
    probeExtension: async ({ signal }) => ({
      extension: await resolveSniffedDocumentExtension(
        await readS3StreamPrefix({ getStream, sizeBytes: probeSizeBytes, signal })
      )
    }),
    materialize: async ({ signal }) => ({
      buffer: await readStreamToBuffer({
        stream: await getStream(signal),
        signal,
        ...(hasSafeSize ? { expectedSize: sizeBytes } : {})
      }),
      metadata
    })
  };
};

const getUrlQueryFilename = (rawUrl: string): string => {
  try {
    return sanitizeRemoteFilename(new URL(rawUrl).searchParams.get('filename') ?? '');
  } catch {
    return '';
  }
};

/** 创建经过 URL 出站策略校验、大小仍未知的外部 HTTP 文件来源，支持前置 HEAD/≤8 KiB 探测。 */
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
  /** 已授权 File Ref 的有效后缀文件名优先于远端 Content-Disposition。 */
  trustMetadataFilename?: boolean;
}): ExternalHttpFileSource => {
  const explicitExt = normalizeDocumentFileExtension(metadata.extension);
  const validExplicitExt = isValidFileExtension(explicitExt) ? explicitExt : '';
  const hasValidInitialExt = hasValidFileExtension({ url, filename: metadata.filename });
  const dropInvalidExtName =
    !trustMetadataFilename &&
    metadata.filename &&
    (isSignedDownloadAliasFilename({ url, filename: metadata.filename }) ||
      (Boolean(path.extname(metadata.filename)) && !hasValidInitialExt));
  const urlFilename =
    !trustMetadataFilename && !validExplicitExt ? extractValidFilenameFromUrl(url) : undefined;
  const urlExt = urlFilename ? parseFilenameExtension(urlFilename) : '';
  const metadataExt = hasValidInitialExt ? parseFilenameExtension(metadata.filename) : '';
  const urlFromQuery = Boolean(urlFilename && getUrlQueryFilename(url) === urlFilename);
  const canApplyUrlExt =
    Boolean(urlFilename && urlExt && urlExt !== metadataExt) &&
    (!hasValidInitialExt
      ? isConcreteFileExtension(urlFilename) ||
        !resolveFileSourceDeclaredExtension({ contentType: metadata.contentType })
      : isConcreteFileExtension(urlFilename) &&
        (!isConcreteFileExtension(metadata.filename) || urlFromQuery));
  const initialMetadata: FileSourceMetadata = { ...metadata };
  if (metadata.extension && !validExplicitExt) delete initialMetadata.extension;
  if (dropInvalidExtName) initialMetadata.filename = undefined;
  if (canApplyUrlExt) initialMetadata.extension = urlExt;

  return {
    kind: 'externalHttp',
    maxSizeBytes: Math.max(0, maxSizeBytes),
    metadata: initialMetadata,
    probeExtension: async ({ signal }) => {
      const probed = await probeHttpFileType({ url, signal });
      const rawExt = probed.extension.replace(/^\./, '').toLowerCase();
      const probedFilename =
        probed.filename && !isSignedDownloadAliasFilename({ url, filename: probed.filename })
          ? probed.filename
          : undefined;
      return {
        extension: isSupportedDocumentExtension(rawExt)
          ? rawExt
          : probed.isLikelyText
            ? 'txt'
            : rawExt,
        ...(probedFilename ? { filename: probedFilename } : {}),
        contentType: probed.contentType
      };
    },
    materialize: async ({ signal, onReadBytes }) => {
      const response = await readExternalFileBuffer({
        url,
        maxSizeBytes,
        timeoutMs,
        signal,
        onReadBytes
      });
      const remote = resolveRemoteResponseFilename({
        url,
        finalUrl: response.finalUrl,
        contentDisposition: response.contentDisposition
      });
      const filename =
        (trustMetadataFilename ? initialMetadata.filename : undefined) ||
        (remote.hasValidExtension ? remote.filename : undefined) ||
        (hasValidInitialExt ? initialMetadata.filename : undefined) ||
        remote.filename ||
        initialMetadata.filename;
      return {
        buffer: response.buffer,
        metadata: {
          ...initialMetadata,
          filename,
          contentType: response.contentType ?? initialMetadata.contentType
        }
      };
    }
  };
};

/** 统一前置判型门禁：选解析器前确定具体非空后缀；无后缀通用二进制仅做 ≤8 KiB 有限探测，仍未决直接报错。 */
export const resolveFileSourceForParse = async ({
  source,
  signal
}: {
  source: FileSource;
  signal?: AbortSignal;
}): Promise<{ extension: string; source: FileSource }> => {
  const declaredExtension = resolveFileSourceDeclaredExtension(source.metadata);
  if (declaredExtension) return { extension: declaredExtension, source };
  if (!isGenericBinaryMimeType(source.metadata.contentType)) {
    throw new Error(UNRESOLVED_EXTENSION_ERROR);
  }

  const probed = source.probeExtension
    ? await source.probeExtension({ signal: signal ?? new AbortController().signal })
    : undefined;

  const probedExt = normalizeDocumentFileExtension(probed?.extension);
  const mimeExt = resolveFileSourceDeclaredExtension({ contentType: probed?.contentType });
  const resolvedExtension = isSupportedDocumentExtension(probedExt)
    ? probedExt
    : isSupportedDocumentExtension(mimeExt)
      ? mimeExt
      : '';
  if (!resolvedExtension) throw new Error(UNRESOLVED_EXTENSION_ERROR);

  const bareName =
    source.metadata.filename &&
    source.metadata.filename !== 'file' &&
    !path.extname(source.metadata.filename)
      ? source.metadata.filename
      : undefined;
  const resolvedFilename = bareName || probed?.filename || source.metadata.filename;
  const resolvedSource: FileSource = {
    ...source,
    metadata: {
      ...source.metadata,
      ...(resolvedFilename ? { filename: resolvedFilename } : {}),
      ...(probed?.contentType && !isGenericBinaryMimeType(probed.contentType)
        ? { contentType: probed.contentType }
        : {}),
      extension: resolvedExtension
    },
    materialize: async (options) => {
      const materialized = await source.materialize(options);
      const filename =
        (hasValidFileExtension({ filename: materialized.metadata.filename })
          ? materialized.metadata.filename
          : undefined) ||
        resolvedFilename ||
        materialized.metadata.filename;
      return {
        buffer: materialized.buffer,
        metadata: {
          ...materialized.metadata,
          ...(filename ? { filename } : {})
        }
      };
    }
  };
  return { extension: resolvedExtension, source: resolvedSource };
};

/** 供非 readFile 消费者显式物化来源；解析任务应通过 worker loadFile bridge 调用。 */
export const materializeFileSource = (source: FileSource, options: MaterializeFileSourceOptions) =>
  source.materialize(options);
