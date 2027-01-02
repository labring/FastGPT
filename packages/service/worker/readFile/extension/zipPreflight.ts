import { crc32 } from 'node:zlib';
import { type Entry, open, fromBuffer, type ZipFile } from 'yauzl';
import { ReadFileFormatError } from '../error';

export type ZipPreflightEntryInspector = {
  write: (chunk: Buffer) => void;
  finish: () => void;
};

export type ZipPreflightSummary = {
  entryCount: number;
  regularFileCount: number;
  uncompressedBytes: number;
};

export type ZipPreflightLimitKind = 'entries' | 'uncompressedBytes' | 'nonRegularEntry';

export type PreflightZipArchiveProps = {
  buffer: Buffer | string;
  signal?: AbortSignal;
  maxEntries: number;
  maxUncompressedBytes: number;
  nonRegularEntryPolicy?: 'skip' | 'reject';
  createEntryError?: (kind: ZipPreflightLimitKind, limit: number) => Error;
  createEntryInspector?: (entry: Entry) => ZipPreflightEntryInspector | undefined;
  onComplete?: (summary: ZipPreflightSummary) => void;
};

const isArchiveDecodeError = (error: unknown, isMemoryBuffer: boolean) =>
  isMemoryBuffer &&
  !(typeof error === 'object' && error !== null && 'code' in error && error.code === 'Z_MEM_ERROR');

const toArchiveFormatError = (error: unknown, isMemoryBuffer: boolean) => {
  if (!isArchiveDecodeError(error, isMemoryBuffer)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ReadFileFormatError(message, { cause: error });
};

const openZip = (source: Buffer | string) =>
  new Promise<ZipFile>((resolve, reject) => {
    const options = {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
      strictFileNames: true
    };
    const isMemoryBuffer = typeof source !== 'string';
    const done = (error: Error | null, zip: ZipFile) =>
      error ? reject(toArchiveFormatError(error, isMemoryBuffer)) : resolve(zip);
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
  createEntryError = defaultEntryError,
  createEntryInspector,
  onComplete
}: PreflightZipArchiveProps): Promise<ZipPreflightSummary> => {
  signal?.throwIfAborted();
  const isMemoryBuffer = typeof buffer !== 'string';
  const zip = await openZip(buffer);

  return new Promise<ZipPreflightSummary>((resolve, reject) => {
    let entriesRead = 0;
    let regularFileCount = 0;
    let uncompressedBytes = 0;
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
    const failArchive = (error: unknown) => fail(toArchiveFormatError(error, isMemoryBuffer));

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
          failArchive(error);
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
        stream.once('error', failArchive);
        stream.once('end', () => {
          if (settled) return;
          try {
            if (typeof buffer === 'string' && checksum !== entry.crc32)
              throw new ReadFileFormatError('Invalid backup ZIP checksum');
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
          failArchive(error);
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
        stream.once('error', failArchive);
        stream.once('end', () => {
          if (settled) return;
          zip.readEntry();
        });
      });
    };

    zip.once('error', failArchive);
    zip.on('entry', (entry: Entry) => {
      if (settled) return;

      entriesRead += 1;
      if (entriesRead > maxEntries) {
        fail(createEntryError('entries', maxEntries));
        return;
      }

      if (nonRegularEntryPolicy === 'reject') {
        if (entry.fileName.endsWith('/')) {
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
        uncompressedBytes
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
