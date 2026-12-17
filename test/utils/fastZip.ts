import { crc32, deflateRawSync } from 'node:zlib';

export type FastZipEntry = {
  path: string;
  content: string | Buffer;
  compression?: 'STORE' | 'DEFLATE';
  level?: number;
  unixPermissions?: number;
  /** 可选复用已预压缩载荷，避免多页同构超大边界 fixture 重复执行压缩。 */
  precompressed?: {
    compressed: Buffer;
    uncompressedSize: number;
    crc: number;
    method: 0 | 8;
  };
};

/** 预先使用原生 C++ zlib 压缩载荷，供多条目复用，避免纯 JS JSZip 压缩大体积测试归档耗时数十秒。 */
export const precompressZipPayload = (
  content: string | Buffer,
  { compression = 'DEFLATE', level = 1 }: { compression?: 'STORE' | 'DEFLATE'; level?: number } = {}
): NonNullable<FastZipEntry['precompressed']> => {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const crc = crc32(raw) >>> 0;
  if (compression === 'STORE') {
    return { compressed: raw, uncompressedSize: raw.length, crc, method: 0 };
  }
  return {
    compressed: deflateRawSync(raw, { level }),
    uncompressedSize: raw.length,
    crc,
    method: 8
  };
};

/**
 * 基于 Node 原生 C++ `node:zlib` 构造标准 ZIP 缓冲区（支持 STORE / DEFLATE、UTF-8 文件名与 UNIX 权限位）。
 * 专为大体积解压限额边界测试（10MiB~100MiB）提速 50x~500x，产出与 yauzl / JSZip 完全兼容的标准归档。
 */
export const createFastZipBuffer = (
  entries: readonly FastZipEntry[],
  defaultOptions: { compression?: 'STORE' | 'DEFLATE'; level?: number } = {}
): Buffer => {
  const defaultCompression = defaultOptions.compression ?? 'DEFLATE';
  const defaultLevel = defaultOptions.level ?? 1;

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    const payload =
      entry.precompressed ??
      precompressZipPayload(entry.content, {
        compression: entry.compression ?? defaultCompression,
        level: entry.level ?? defaultLevel
      });

    // UTF-8 filename flag (bit 11 = 0x0800)
    const generalPurposeBitFlag = 0x0800;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(generalPurposeBitFlag, 6);
    localHeader.writeUInt16LE(payload.method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(payload.crc, 14);
    localHeader.writeUInt32LE(payload.compressed.length, 18);
    localHeader.writeUInt32LE(payload.uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, payload.compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    // version made by: UNIX (3) when unixPermissions is set, else DOS (0)
    const versionMadeBy = entry.unixPermissions !== undefined ? (3 << 8) | 20 : 20;
    const externalAttrs =
      entry.unixPermissions !== undefined ? ((entry.unixPermissions & 0xffff) << 16) >>> 0 : 0;
    centralHeader.writeUInt16LE(versionMadeBy, 4);
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(generalPurposeBitFlag, 8);
    centralHeader.writeUInt16LE(payload.method, 10);
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0, 14); // mod date
    centralHeader.writeUInt32LE(payload.crc, 16);
    centralHeader.writeUInt32LE(payload.compressed.length, 20);
    centralHeader.writeUInt32LE(payload.uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.compressed.length;
  }

  const centralSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // cd start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, ...centralParts, eocd]);
};
