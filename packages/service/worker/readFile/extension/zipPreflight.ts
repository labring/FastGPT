import { crc32 } from 'node:zlib';
import { type Entry, open, fromBuffer, type ZipFile } from 'yauzl';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserError } from '@fastgpt/global/common/error/utils';
import { normalizeZipEntryFileName } from '../../../common/file/zipEntryPath';

export type ZipPreflightEntryInspector = {
  write: (chunk: Buffer) => void;
  finish: () => void;
};

export type ZipPreflightSummary = {
  entryCount: number;
  regularFileCount: number;
  uncompressedBytes: number;
  /** 当启用本地头分隔符归一化且原始 Buffer 含反斜杠时，返回不修改原输入的新 Buffer。 */
  normalizedBuffer?: Buffer;
};

export type ZipPreflightLimitKind = 'entries' | 'uncompressedBytes' | 'nonRegularEntry';

export type PreflightZipArchiveProps = {
  buffer: Buffer | string;
  signal?: AbortSignal;
  maxEntries: number;
  maxUncompressedBytes: number;
  nonRegularEntryPolicy?: 'skip' | 'reject';
  normalizeLocalHeaderSeparators?: boolean;
  createEntryError?: (kind: ZipPreflightLimitKind, limit: number) => Error;
  createEntryInspector?: (entry: Entry) => ZipPreflightEntryInspector | undefined;
  onComplete?: (summary: ZipPreflightSummary) => void;
};

const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const BACKSLASH_BYTE = 0x5c;
const SLASH_BYTE = 0x2f;

const isNodeFsError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'syscall' in error &&
  typeof error.syscall === 'string';

/**
 * 将 yauzl / zlib 抛出的归档损坏、非法路径或加密错误映射为 422 预期业务错误；
 * 保留本地文件系统 syscall 异常（如 ENOENT/EMFILE）及调用方已构造的 UserError。
 */
export const mapZipArchiveError = (error: unknown): unknown =>
  error instanceof UserError || isNodeFsError(error)
    ? error
    : new UserError(CommonErrEnum.invalidParseFile, undefined, { cause: error });

/** 构造非法 ZIP 条目路径的 422 业务错误，供 Worker 侧 ZIP 预检、PPTX 与 OFD 共享。 */
export const createInvalidZipEntryPathError = (fileName: string) =>
  new UserError(CommonErrEnum.invalidParseFile, undefined, {
    cause: new Error(`Invalid ZIP entry path: ${fileName}`)
  });

/**
 * 在不修改原始 Buffer 的前提下，将 ZIP Local File Header 文件名中的 `\` 字节归一为 `/`，
 * 使直接按本地头路径索引部件的下游解析器（如 SheetJS）与预检看到一致的条目名。
 * 仅在命中反斜杠字节时延迟拷贝整份 Buffer。
 */
const normalizeLocalHeaderEntrySeparators = ({
  source,
  target,
  entry
}: {
  source: Buffer;
  target?: Buffer;
  entry: Entry;
}): Buffer | undefined => {
  const offset = entry.relativeOffsetOfLocalHeader;
  if (
    offset < 0 ||
    offset + 30 > source.length ||
    source.readUInt32LE(offset) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE
  ) {
    return target;
  }
  const nameLength = source.readUInt16LE(offset + 26);
  const nameStart = offset + 30;
  const nameEnd = nameStart + nameLength;
  if (nameEnd > source.length) return target;

  let next = target;
  for (let i = nameStart; i < nameEnd; i++) {
    if (source[i] === BACKSLASH_BYTE) {
      next ??= Buffer.from(source);
      next[i] = SLASH_BYTE;
    }
  }
  return next;
};

const openZip = (source: Buffer | string) =>
  new Promise<ZipFile>((resolve, reject) => {
    const options = {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
      // 关闭 strictFileNames，允许 yauzl 先把 Windows 反斜杠 `\` 归一为 `/` 再执行路径安全校验；
      // 随后在 entry 阶段复用 normalizeZipEntryFileName 补齐空段与控制字符拦截。
      strictFileNames: false
    };
    const done = (error: Error | null, zip: ZipFile) =>
      error ? reject(mapZipArchiveError(error)) : resolve(zip);
    if (typeof source === 'string') open(source, options, done);
    else fromBuffer(source, options, done);
  });

const isRegularZipFile = (entry: Entry) => {
  const createdOnUnix = entry.versionMadeBy >>> 8 === 3;
  const unixMode = entry.externalFileAttributes >>> 16;
  const unixFileType = unixMode & 0xf000;

  return (
    !entry.fileName.endsWith('/') &&
    (!createdOnUnix || unixFileType === 0 || unixFileType === 0x8000)
  );
};

const hasDosDirectoryBit = (entry: Entry) => (entry.externalFileAttributes & 0x0010) !== 0;

const defaultEntryError = (kind: ZipPreflightLimitKind, limit: number) => {
  if (kind === 'entries') {
    return new Error(`ZIP exceeds the maximum entry limit of ${limit}`);
  }
  if (kind === 'nonRegularEntry') {
    return new Error('ZIP contains an unsupported non-regular entry');
  }
  return new Error(`ZIP exceeds the maximum uncompressed data limit of ${limit} bytes`);
};

/**
 * 流式扫描 ZIP 归档的条目数与真实解压字节预算，在把压缩包交给整包解压器前阻断解压炸弹。
 * header 中的 uncompressedSize 可被伪造，因此仅用于前置短路，最终以 stream 真实输出字节为准。
 */
export const preflightZipArchive = async ({
  buffer,
  signal,
  maxEntries,
  maxUncompressedBytes,
  nonRegularEntryPolicy = 'skip',
  normalizeLocalHeaderSeparators = false,
  createEntryError = defaultEntryError,
  createEntryInspector,
  onComplete
}: PreflightZipArchiveProps): Promise<ZipPreflightSummary> => {
  signal?.throwIfAborted();
  const zip = await openZip(buffer);

  return new Promise<ZipPreflightSummary>((resolve, reject) => {
    let entriesRead = 0;
    let regularFileCount = 0;
    let uncompressedBytes = 0;
    let normalizedBuffer: Buffer | undefined;
    let settled = false;

    let active: import('node:stream').Readable | undefined;
    const onAbort = () => fail(signal?.reason);
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      active?.destroy();
      zip.close();
      reject(error);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    const readArchiveEntry = (entry: Entry) => {
      let checksum = 0;
      let inspector: ZipPreflightEntryInspector | undefined;
      try {
        inspector = createEntryInspector?.(entry);
      } catch (inspectError) {
        fail(inspectError);
        return;
      }

      zip.openReadStream(entry, (error, stream) => {
        if (error) {
          fail(mapZipArchiveError(error));
          return;
        }

        if (settled) {
          stream.destroy();
          return;
        }
        active = stream;
        stream.on('data', (chunk: Buffer) => {
          if (settled) return;

          if (chunk.length > maxUncompressedBytes - uncompressedBytes) {
            fail(createEntryError('uncompressedBytes', maxUncompressedBytes));
            return;
          }
          uncompressedBytes += chunk.length;
          try {
            if (typeof buffer === 'string') checksum = crc32(chunk, checksum);
            inspector?.write(chunk);
          } catch (writeError) {
            fail(writeError instanceof Error ? writeError : new Error(String(writeError)));
          }
        });
        stream.on('error', (streamError) => fail(mapZipArchiveError(streamError)));
        stream.once('end', () => {
          if (settled) return;
          try {
            if (typeof buffer === 'string' && checksum !== entry.crc32)
              throw new Error('Invalid backup ZIP checksum');
            inspector?.finish();
            zip.readEntry();
          } catch (finishError) {
            fail(finishError);
          }
        });
      });
    };

    const verifyEmptyDirectoryEntry = (entry: Entry) => {
      if (entry.uncompressedSize > 0) {
        fail(createEntryError('nonRegularEntry', 0));
        return;
      }

      // 空目录使用 DEFLATE 编码时 compressedSize 可为 2 字节；必须按真实解压流验证是否为空。
      zip.openReadStream(entry, (error, stream) => {
        if (error) {
          fail(mapZipArchiveError(error));
          return;
        }

        if (settled) {
          stream.destroy();
          return;
        }
        active = stream;
        stream.on('data', (chunk: Buffer) => {
          if (settled) return;
          if (chunk.length > 0) {
            fail(createEntryError('nonRegularEntry', 0));
          }
        });
        stream.on('error', (streamError) => fail(mapZipArchiveError(streamError)));
        stream.once('end', () => {
          if (settled) return;
          zip.readEntry();
        });
      });
    };

    zip.on('error', (zipError) => fail(mapZipArchiveError(zipError)));
    zip.on('entry', (entry: Entry) => {
      if (settled) return;

      entriesRead += 1;
      if (entriesRead > maxEntries) {
        fail(createEntryError('entries', maxEntries));
        return;
      }

      const normalizedFileName = normalizeZipEntryFileName(entry.fileName);
      if (!normalizedFileName) {
        fail(createInvalidZipEntryPathError(entry.fileName));
        return;
      }

      if (normalizeLocalHeaderSeparators && Buffer.isBuffer(buffer)) {
        normalizedBuffer = normalizeLocalHeaderEntrySeparators({
          source: buffer,
          target: normalizedBuffer,
          entry
        });
      }

      if (nonRegularEntryPolicy === 'reject') {
        if (normalizedFileName.endsWith('/')) {
          verifyEmptyDirectoryEntry(entry);
          return;
        }
        // 严格模式（DOCX）：拒绝 UNIX 特殊文件与无尾部 '/' 的 DOS 目录位项，确保 JSZip 可读条目全部纳入预算。
        if (!isRegularZipFile(entry) || hasDosDirectoryBit(entry)) {
          fail(createEntryError('nonRegularEntry', 0));
          return;
        }
      } else if (!isRegularZipFile(entry)) {
        zip.readEntry();
        return;
      }

      regularFileCount += 1;
      if (entry.uncompressedSize > maxUncompressedBytes - uncompressedBytes) {
        fail(createEntryError('uncompressedBytes', maxUncompressedBytes));
        return;
      }
      readArchiveEntry(entry);
    });
    zip.once('end', () => {
      if (settled) return;
      settled = true;

      signal?.removeEventListener('abort', onAbort);
      const summary: ZipPreflightSummary = {
        entryCount: entriesRead,
        regularFileCount,
        uncompressedBytes,
        normalizedBuffer
      };
      try {
        onComplete?.(summary);
        resolve(summary);
      } catch (completeError) {
        reject(completeError);
      }
    });

    if (zip.entryCount > maxEntries) {
      fail(createEntryError('entries', maxEntries));
      return;
    }
    zip.readEntry();
  });
};
