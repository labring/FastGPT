import { type Entry, fromBuffer, type ZipFile } from 'yauzl';

export type ZipPreflightEntryInspector = {
  write: (chunk: Buffer) => void;
  finish: () => void;
};

export type ZipPreflightSummary = {
  entryCount: number;
  regularFileCount: number;
  uncompressedBytes: number;
};

export type PreflightZipArchiveProps = {
  buffer: Buffer;
  maxEntries: number;
  maxUncompressedBytes: number;
  createEntryError?: (kind: 'entries' | 'uncompressedBytes', limit: number) => Error;
  createEntryInspector?: (entry: Entry) => ZipPreflightEntryInspector | undefined;
  onComplete?: (summary: ZipPreflightSummary) => void;
};

const openZip = (buffer: Buffer) =>
  new Promise<ZipFile>((resolve, reject) => {
    fromBuffer(
      buffer,
      {
        lazyEntries: true,
        decodeStrings: true,
        validateEntrySizes: true,
        strictFileNames: true
      },
      (error, zip) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(zip);
      }
    );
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

const defaultEntryError = (kind: 'entries' | 'uncompressedBytes', limit: number) =>
  new Error(
    kind === 'entries'
      ? `ZIP exceeds the maximum entry limit of ${limit}`
      : `ZIP exceeds the maximum uncompressed data limit of ${limit} bytes`
  );

/**
 * 流式扫描 ZIP 归档的条目数与真实解压字节预算，在把压缩包交给整包解压器前阻断解压炸弹。
 * header 中的 uncompressedSize 可被伪造，因此仅用于前置短路，最终以 stream 真实输出字节为准。
 */
export const preflightZipArchive = async ({
  buffer,
  maxEntries,
  maxUncompressedBytes,
  createEntryError = defaultEntryError,
  createEntryInspector,
  onComplete
}: PreflightZipArchiveProps): Promise<ZipPreflightSummary> => {
  const zip = await openZip(buffer);

  return new Promise<ZipPreflightSummary>((resolve, reject) => {
    let entriesRead = 0;
    let regularFileCount = 0;
    let uncompressedBytes = 0;
    let settled = false;

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(error);
    };

    const readArchiveEntry = (entry: Entry) => {
      let inspector: ZipPreflightEntryInspector | undefined;
      try {
        inspector = createEntryInspector?.(entry);
      } catch (inspectError) {
        fail(inspectError);
        return;
      }

      zip.openReadStream(entry, (error, stream) => {
        if (error) {
          fail(error);
          return;
        }

        stream.on('data', (chunk: Buffer) => {
          if (settled) return;

          if (chunk.length > maxUncompressedBytes - uncompressedBytes) {
            stream.destroy(createEntryError('uncompressedBytes', maxUncompressedBytes));
            return;
          }
          uncompressedBytes += chunk.length;
          try {
            inspector?.write(chunk);
          } catch (writeError) {
            stream.destroy(
              writeError instanceof Error ? writeError : new Error(String(writeError))
            );
          }
        });
        stream.once('error', fail);
        stream.once('end', () => {
          if (settled) return;
          try {
            inspector?.finish();
            zip.readEntry();
          } catch (finishError) {
            fail(finishError);
          }
        });
      });
    };

    zip.once('error', fail);
    zip.on('entry', (entry: Entry) => {
      if (settled) return;

      entriesRead += 1;
      if (entriesRead > maxEntries) {
        fail(createEntryError('entries', maxEntries));
        return;
      }

      if (!isRegularZipFile(entry)) {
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
