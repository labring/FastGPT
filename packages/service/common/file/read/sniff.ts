import { documentFileExtensions, XLSX_CONTENT_TYPE } from '@fastgpt/global/common/file/constants';
import { parseContentDispositionFilename } from '@fastgpt/global/common/file/tools';
import { parseFilenameExtension } from '@fastgpt/global/common/string/tools';
import { fileTypeFromBuffer } from 'file-type';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { type Entry, fromBuffer } from 'yauzl';
import {
  isLegacyV1SignedDownloadAlias,
  isSignedDownloadAliasFilename
} from '../../s3/accessLink/url';
import {
  DEFAULT_CONTENT_TYPE,
  isTextLikeFile,
  normalizeMimeType,
  resolveMimeType
} from '../../s3/utils/mime';
import { normalizeZipEntryFileName } from '../zipEntryPath';
import { isLikelyTextBuffer } from './text';

/** 前置有限流式探测最大字节数（8 KiB），所有来源共用同一上限。 */
export const MAX_FILE_PROBE_BYTES = 8192;

const GENERIC_BINARY_MIMES = new Set([
  '',
  DEFAULT_CONTENT_TYPE,
  'binary/octet-stream',
  'application/binary'
]);
const documentExtensionSet = new Set(
  documentFileExtensions.map((ext) => ext.replace(/^\./, '').toLowerCase())
);
const MAX_SNIFF_ZIP_ENTRIES = 10_000;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const XLSB_MIME = 'application/vnd.ms-excel.sheet.binary.macroenabled.12';

type SniffedFileContent = { ext: string; mime: string };

const IMMEDIATE_ZIP_ENTRIES: ReadonlyMap<string, SniffedFileContent> = new Map([
  ['xl/workbook.bin', { ext: 'xlsb', mime: XLSB_MIME }],
  ['word/document.xml', { ext: 'docx', mime: DOCX_MIME }],
  ['ppt/presentation.xml', { ext: 'pptx', mime: PPTX_MIME }],
  ['ofd.xml', { ext: 'ofd', mime: 'application/ofd' }]
]);

export const isGenericBinaryMimeType = (mime?: string | false): boolean =>
  GENERIC_BINARY_MIMES.has(normalizeMimeType(mime, ''));

export const isSupportedDocumentExtension = (extension: string): boolean =>
  documentExtensionSet.has(extension);

/** 判断文件名后缀是否对应明确非通用 MIME 或受支持文档格式（排除 .bin/.dat/.tmp/.blob/.cfb 等不透明后缀）。 */
export const isConcreteFileExtension = (filename?: string): boolean => {
  if (!filename) return false;
  return (
    !isGenericBinaryMimeType(resolveMimeType([filename], '')) ||
    isSupportedDocumentExtension(parseFilenameExtension(filename))
  );
};

/** 安全销毁流：无 error 监听器时先挂载空处理器，避免响应头早退或中止后的迟到错误触发 ERR_UNHANDLED_ERROR。 */
export const destroyStreamSafely = (stream?: Readable, error?: Error) => {
  if (!stream || typeof stream.destroy !== 'function' || stream.destroyed) return;
  if (
    typeof stream.listenerCount === 'function' &&
    typeof stream.on === 'function' &&
    stream.listenerCount('error') === 0
  ) {
    stream.on('error', () => {});
  }
  stream.destroy(error);
};

/** 仅遍历完整小包（≤8 KiB）ZIP Central Directory 条目名（禁 openReadStream），`xl/workbook.bin` 优先于 `xlsx`。 */
const sniffCompleteZipContainer = (buffer: Buffer): Promise<SniffedFileContent | undefined> =>
  new Promise((resolve) => {
    fromBuffer(
      buffer,
      { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: false },
      (error, zip) => {
        if (error || !zip) return resolve(undefined);
        let settled = false;
        let entriesRead = 0;
        let deferredMatch: SniffedFileContent | undefined;
        const finish = (result: SniffedFileContent | undefined) => {
          if (settled) return;
          settled = true;
          zip.close();
          resolve(result);
        };
        zip.once('error', () => finish(undefined));
        zip.once('end', () => finish(deferredMatch));
        zip.on('entry', (entry: Entry) => {
          if (settled) return;
          if (++entriesRead > MAX_SNIFF_ZIP_ENTRIES) return finish(undefined);
          const normalizedFileName = normalizeZipEntryFileName(entry.fileName);
          if (!normalizedFileName) return finish(undefined);
          const name = normalizedFileName.replace(/^(?:\.\/)+/, '').toLowerCase();
          const immediate = IMMEDIATE_ZIP_ENTRIES.get(name);
          if (immediate) return finish(immediate);
          if (name === 'xl/workbook.xml') deferredMatch = { ext: 'xlsx', mime: XLSX_CONTENT_TYPE };
          else if (!deferredMatch && /^doc_\d+\/document\.xml$/.test(name)) {
            deferredMatch = { ext: 'ofd', mime: 'application/ofd' };
          }
          zip.readEntry();
        });
        if (zip.entryCount > MAX_SNIFF_ZIP_ENTRIES) return finish(undefined);
        zip.readEntry();
      }
    );
  });

/** 从可读流最多读取 `maxBytes`（默认 8 KiB）并精确返回是否截断，绝不拷贝超窗字节。 */
export const readBoundedStreamPrefix = async ({
  stream,
  maxBytes = MAX_FILE_PROBE_BYTES,
  totalBytes,
  knownTruncated = false
}: {
  stream: Readable;
  maxBytes?: number;
  totalBytes?: number;
  knownTruncated?: boolean;
}): Promise<{ buffer: Buffer; isTruncated: boolean }> => {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncatedByStream = false;

  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length === 0) continue;
    const remaining = maxBytes - size;
    if (bytes.length > remaining) {
      chunks.push(Buffer.from(bytes.subarray(0, remaining)));
      size = maxBytes;
      truncatedByStream = true;
      break;
    }
    chunks.push(Buffer.from(bytes));
    size += bytes.length;
    if (size === maxBytes) {
      // 填满探测窗立即退出，绝不等待可能停滞的下一块；未知总长保守按截断处理，已知精确等于窗长保留完整判定。
      truncatedByStream = totalBytes === undefined ? true : totalBytes > maxBytes;
      break;
    }
  }

  return {
    buffer: Buffer.concat(chunks, size),
    isTruncated:
      knownTruncated || truncatedByStream || (totalBytes !== undefined && totalBytes > size)
  };
};

/** 非文档清单内的纯文本嗅探结果（如 `<?xml`、`text/*`）不合成伪后缀，放行纯文本兜底。 */
export const isNonDocumentTextSniff = (sniffed: SniffedFileContent): boolean =>
  !documentExtensionSet.has(sniffed.ext) &&
  isTextLikeFile({ contentType: sniffed.mime, filename: `file.${sniffed.ext}` });

/** 统一前置魔数嗅探核：先守 UTF-16 LE BOM，截断通用 ZIP 返回未决，完整小包扫 CD，截断标准 `xlsx` 直接定案。 */
export const sniffFileContent = async ({
  buffer,
  isTruncated = false
}: {
  buffer: Buffer;
  isTruncated?: boolean;
}): Promise<SniffedFileContent | undefined> => {
  if (buffer.length === 0) return undefined;
  if (
    buffer.length >= 2 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xfe &&
    isLikelyTextBuffer(buffer)
  ) {
    return undefined;
  }
  const detected = await fileTypeFromBuffer(buffer).catch((error) => {
    if (error?.name === 'EndOfStreamError' || error?.message === 'End-Of-Stream') return undefined;
    throw error;
  });
  if (!detected) return undefined;

  const ext = detected.ext.toLowerCase();
  const mime = normalizeMimeType(detected.mime, '');
  if (ext === 'zip' || mime === 'application/zip') {
    if (isTruncated) return undefined;
    return (await sniffCompleteZipContainer(buffer)) ?? { ext: 'zip', mime: 'application/zip' };
  }
  if (ext === 'xlsx' && !isTruncated) {
    return (await sniffCompleteZipContainer(buffer)) ?? { ext, mime };
  }
  return { ext, mime };
};

/** 对通用二进制内容（≤8 KiB 前缀或完整小包）确定前置文档扩展名；未决截断容器与非文档二进制返回空串。 */
export const resolveSniffedDocumentExtension = async ({
  buffer,
  isTruncated = false
}: {
  buffer: Buffer;
  isTruncated?: boolean;
}): Promise<string> => {
  if (buffer.length === 0) return '';
  const sniffed = await sniffFileContent({ buffer, isTruncated });
  if (sniffed) {
    if (documentExtensionSet.has(sniffed.ext)) return sniffed.ext;
    return isNonDocumentTextSniff(sniffed) && isLikelyTextBuffer(buffer) ? 'txt' : '';
  }
  return isLikelyTextBuffer(buffer) ? 'txt' : '';
};

/** 读取 Safe Axios 手动重定向后的绝对 HTTP(S) URL（唯一权威字段为 `response.config.url`）。 */
export const getAxiosResponseFinalUrl = (response: {
  config?: { url?: string };
}): string | undefined => {
  const candidate = typeof response.config?.url === 'string' ? response.config.url : undefined;
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
};

export const sanitizeRemoteFilename = (raw?: string): string => {
  if (!raw) return '';
  const name = path.posix
    .basename(raw.replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return name && name !== '.' && name !== '..' ? name : '';
};

const VALID_EXT_RE = /^(?=[a-z0-9]*[a-z])[a-z0-9]{1,16}$/;
const DYNAMIC_SCRIPT_EXTS = new Set(['php', 'do', 'action', 'asp', 'aspx', 'jsp', 'cgi', 'ashx']);

/** 判断单段扩展名（不含前导点与路径分隔符）是否为有效真实文件后缀（排除动态脚本与纯数字/非 ASCII 伪后缀）。 */
export const isValidFileExtension = (extension?: string): boolean => {
  const normalized = extension?.toLowerCase() ?? '';
  return VALID_EXT_RE.test(normalized) && !DYNAMIC_SCRIPT_EXTS.has(normalized);
};

/** 判断候选文件名是否带有有效真实文件后缀（排除短链凭证、动态脚本端点与中文/数字伪后缀）。 */
export const hasValidFileExtension = ({
  url,
  filename
}: {
  url?: string;
  filename?: string;
}): boolean => {
  const trimmed = filename?.trim();
  if (!trimmed || isLegacyV1SignedDownloadAlias(trimmed)) return false;
  if (url && isSignedDownloadAliasFilename({ url, filename: trimmed })) return false;
  return isValidFileExtension(path.extname(trimmed).slice(1));
};

export const stripUrlHash = (rawUrl: string) => {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return rawUrl;
  }
};

/** 从已通过有效性校验的候选名中按优先级选首个具体格式名，全为不透明后缀时回退首个候选名。 */
const selectConcreteOrFirst = (candidates: (string | undefined)[]): string | undefined => {
  const valid = candidates.filter((filename): filename is string => Boolean(filename));
  return valid.find((filename) => isConcreteFileExtension(filename)) ?? valid[0];
};

/** 从 HTTP(S) URL 按「查询参数 filename → 解码路径」两段式提取有效文件名（具体后缀优先于不透明后缀）。 */
export const extractValidFilenameFromUrl = (rawUrl?: string): string | undefined => {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    let decoded = parsed.pathname;
    try {
      decoded = decodeURIComponent(parsed.pathname);
    } catch {}
    return selectConcreteOrFirst(
      [
        sanitizeRemoteFilename(parsed.searchParams.get('filename') ?? ''),
        decoded.endsWith('/') ? '' : sanitizeRemoteFilename(decoded)
      ].filter((filename) => hasValidFileExtension({ url: rawUrl, filename }))
    );
  } catch {
    return undefined;
  }
};

/** 合并单次响应的 `Content-Disposition` 与 302 最终 URL 文件名：优先首个具体后缀（CD → 302），全未定型再回退首个有效语法/裸 CD 名。 */
export const resolveRemoteResponseFilename = ({
  url,
  finalUrl,
  contentDisposition
}: {
  url: string;
  finalUrl?: string;
  contentDisposition?: string;
}): { filename: string; hasValidExtension: boolean } => {
  const dispositionFilename = sanitizeRemoteFilename(
    parseContentDispositionFilename(contentDisposition ?? '')
  );
  const validDisposition = hasValidFileExtension({ url, filename: dispositionFilename })
    ? dispositionFilename
    : undefined;
  const redirectFilename =
    finalUrl && stripUrlHash(finalUrl) !== stripUrlHash(url)
      ? extractValidFilenameFromUrl(finalUrl)
      : undefined;
  const preferred = selectConcreteOrFirst([validDisposition, redirectFilename]);
  return {
    filename: preferred || dispositionFilename,
    hasValidExtension: Boolean(preferred)
  };
};
