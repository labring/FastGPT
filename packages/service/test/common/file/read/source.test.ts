import { documentFileExtensions } from '@fastgpt/global/common/file/constants';
import { readFileRawText } from '@fastgpt/service/worker/readFile/extension/rawText';
import { createFastZipBuffer } from '@test/utils/fastZip';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockReadExternalFileBuffer } = vi.hoisted(() => ({
  mockReadExternalFileBuffer: vi.fn()
}));

vi.mock('@fastgpt/service/common/file/read/external', () => ({
  readExternalFileBuffer: mockReadExternalFileBuffer
}));

const {
  createExternalHttpFileSource,
  createS3FileSource,
  materializeFileSource,
  resolveFileSourceDeclaredExtension,
  resolveFileSourceEncoding,
  resolveFileSourceForParse
} = await import('@fastgpt/service/common/file/read/source');

describe('common/file/read/source', () => {
  beforeEach(() => {
    mockReadExternalFileBuffer.mockReset();
  });

  it('S3 source 只保存可信大小，真正物化时才打开对象流', async () => {
    const getStream = vi.fn(async () => Readable.from([Buffer.from('hello')]));
    const source = createS3FileSource({
      sizeBytes: 5,
      metadata: { filename: 'hello.txt', contentType: 'text/plain' },
      getStream
    });

    expect(source).toMatchObject({ kind: 's3', sizeBytes: 5 });
    expect('maxSizeBytes' in source).toBe(false);
    expect(getStream).not.toHaveBeenCalled();

    const controller = new AbortController();
    const materialized = await materializeFileSource(source, { signal: controller.signal });
    expect(materialized).toEqual({
      buffer: Buffer.from('hello'),
      metadata: { filename: 'hello.txt', contentType: 'text/plain' }
    });
    expect(materialized.buffer.byteOffset).toBe(0);
    expect(materialized.buffer.byteLength).toBe(materialized.buffer.buffer.byteLength);
    expect(getStream).toHaveBeenCalledWith(controller.signal);
  });

  it('S3 source 物化拒绝与 HEAD 声明大小不一致的流', async () => {
    const source = createS3FileSource({
      sizeBytes: 5,
      metadata: { filename: 'hello.txt' },
      getStream: async () => Readable.from([Buffer.from('hello!')])
    });

    await expect(source.materialize({ signal: new AbortController().signal })).rejects.toThrow(
      'File stream exceeded expected size (6 > 5 bytes)'
    );
  });

  it('External source 入队时不下载，物化时透传业务字节上限和读取进度', async () => {
    mockReadExternalFileBuffer.mockResolvedValue({
      buffer: Buffer.from('content'),
      contentType: 'text/plain; charset=utf-8',
      contentDisposition: 'attachment; filename="response.md"'
    });
    const source = createExternalHttpFileSource({
      url: 'https://example.com/input',
      maxSizeBytes: 123,
      timeoutMs: 456,
      metadata: { filename: 'input' }
    });

    expect(source).toMatchObject({ kind: 'externalHttp', maxSizeBytes: 123 });
    expect(mockReadExternalFileBuffer).not.toHaveBeenCalled();

    const controller = new AbortController();
    const onReadBytes = vi.fn();
    await expect(source.materialize({ signal: controller.signal, onReadBytes })).resolves.toEqual({
      buffer: Buffer.from('content'),
      metadata: {
        filename: 'response.md',
        contentType: 'text/plain; charset=utf-8'
      }
    });
    expect(mockReadExternalFileBuffer).toHaveBeenCalledWith({
      url: 'https://example.com/input',
      maxSizeBytes: 123,
      timeoutMs: 456,
      signal: controller.signal,
      onReadBytes
    });
  });

  it('可信 File Ref filename 优先于远端 Content-Disposition', async () => {
    mockReadExternalFileBuffer.mockResolvedValue({
      buffer: Buffer.from('content'),
      contentType: 'text/plain',
      contentDisposition: 'attachment; filename="remote.pdf"'
    });
    const source = createExternalHttpFileSource({
      url: 'https://example.com/input',
      maxSizeBytes: 100,
      metadata: { filename: 'trusted.md' },
      trustMetadataFilename: true
    });

    const result = await source.materialize({ signal: new AbortController().signal });
    expect(result.metadata.filename).toBe('trusted.md');
    expect(resolveFileSourceDeclaredExtension(result.metadata)).toBe('md');
  });

  it.each(documentFileExtensions)('共享文档格式 %s 可由 filename 识别', (extension) => {
    expect(resolveFileSourceDeclaredExtension({ filename: `file${extension}` })).toBe(
      extension.replace(/^\./, '').toLowerCase()
    );
  });

  it('统一处理 markdown/htm alias、MIME、文本探测和未知二进制', async () => {
    expect(resolveFileSourceDeclaredExtension({ filename: 'README.markdown' })).toBe('md');
    expect(resolveFileSourceDeclaredExtension({ filename: 'page.htm' })).toBe('html');
    expect(resolveFileSourceDeclaredExtension({ contentType: 'text/plain' })).toBe('txt');
    const s3 = (buffer: Buffer) =>
      createS3FileSource({
        sizeBytes: buffer.length,
        metadata: { contentType: 'application/octet-stream' },
        getStream: async () => Readable.from([buffer])
      });
    expect(
      (await resolveFileSourceForParse({ source: s3(Buffer.from('plain text without extension')) }))
        .extension
    ).toBe('txt');
    await expect(
      resolveFileSourceForParse({ source: s3(Buffer.from([0, 1, 2, 3, 0, 255])) })
    ).rejects.toThrow('Unable to determine a supported file extension');
  });

  it('编码按显式值、Content-Type charset、内容探测排序', () => {
    expect(
      resolveFileSourceEncoding({
        metadata: { encoding: 'gbk', contentType: 'text/plain; charset=utf-8' },
        buffer: Buffer.from('hello')
      })
    ).toBe('gbk');
    expect(
      resolveFileSourceEncoding({
        metadata: { contentType: 'text/plain; charset=iso-8859-1' },
        buffer: Buffer.from('hello')
      })
    ).toBe('iso-8859-1');
    expect(resolveFileSourceEncoding({ metadata: {}, buffer: Buffer.from('hello') })).toBeTruthy();
  });

  it('无 BOM 的 UTF-16 文本在类型判定、编码探测和最终解析上保持一致', async () => {
    const text = 'hello world';
    const utf16be = (() => {
      const buffer = Buffer.from(text, 'utf16le');
      buffer.swap16();
      return buffer;
    })();
    const metadata = { contentType: 'application/octet-stream' };

    for (const [encoding, buffer] of [
      ['utf-16le', Buffer.from(text, 'utf16le')],
      ['utf-16be', utf16be]
    ] as const) {
      // 文本判定按 txt 收下，编码探测必须得到同一个结论，否则解析出来是乱码。
      const source = createS3FileSource({
        sizeBytes: buffer.length,
        metadata,
        getStream: async () => Readable.from([buffer])
      });
      expect((await resolveFileSourceForParse({ source })).extension).toBe('txt');
      expect(resolveFileSourceEncoding({ metadata, buffer })).toBe(encoding);

      const { rawText } = await readFileRawText({
        extension: 'txt',
        buffer,
        encoding: resolveFileSourceEncoding({ metadata, buffer })
      });
      expect(rawText).toBe(text);
    }
  });

  it('AbortSignal 会终止 S3 流物化', async () => {
    const stream = new Readable({ read() {} });
    const source = createS3FileSource({
      sizeBytes: 10,
      metadata: { filename: 'slow.txt' },
      getStream: async () => stream
    });
    const controller = new AbortController();
    const pending = source.materialize({ signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(stream.destroyed).toBe(true);
  });

  it('前置判型：S3 仅读 ≤8 KiB Range/截断流且不整包读入；守卫非法 sizeBytes 与 abort 销毁；排除动态脚本与伪后缀', async () => {
    expect([
      resolveFileSourceDeclaredExtension({ filename: 'download.php' }),
      resolveFileSourceDeclaredExtension({ filename: '1. 需求说明书' }),
      resolveFileSourceDeclaredExtension({ filename: 'archive.zip' })
    ]).toEqual(['', '', 'zip']);

    // S3 无后缀大 PDF：透传 Range 0-8191；即使下游忽略 Range 返回 32 KiB 多块流也于 8 KiB 销毁流并中止信号。
    const bigPdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(32768, 0x20)]);
    const ranges: Array<{ start: number; end: number } | undefined> = [];
    let probeStream!: Readable;
    let probeSignal!: AbortSignal;
    let chunksPulled = 0;
    const s3Pdf = createS3FileSource({
      sizeBytes: bigPdf.length,
      metadata: { filename: 'manual', contentType: 'application/octet-stream' },
      getStream: async (signal, range) => {
        ranges.push(range);
        probeSignal = signal;
        let offset = 0;
        probeStream = new Readable({
          read() {
            if (offset >= bigPdf.length) return this.push(null);
            chunksPulled += 1;
            const slice = bigPdf.subarray(offset, offset + 4096);
            offset += 4096;
            this.push(slice);
          }
        });
        return probeStream;
      }
    });
    const resolvedS3 = await resolveFileSourceForParse({ source: s3Pdf });
    expect([resolvedS3.extension, resolvedS3.source.metadata.extension]).toEqual(['pdf', 'pdf']);
    expect(ranges).toEqual([{ start: 0, end: 8191 }]);
    expect([probeStream.destroyed, probeSignal.aborted]).toEqual([true, true]);
    expect(chunksPulled).toBeLessThanOrEqual(3);

    // 截断通用 ZIP 与非文档 MIME 前置直接报错。
    const bigZip = createFastZipBuffer([
      { path: 'pad/b', content: Buffer.alloc(12288, 0x61), compression: 'STORE' },
      { path: 'word/document.xml', content: '<w/>' }
    ]);
    const s3Zip = createS3FileSource({
      sizeBytes: bigZip.length,
      metadata: { filename: 'opaque', contentType: 'application/octet-stream' },
      getStream: async (_s, r) => Readable.from([r ? bigZip.subarray(r.start, r.end + 1) : bigZip])
    });
    await expect(resolveFileSourceForParse({ source: s3Zip })).rejects.toThrow(
      'Unable to determine a supported file extension'
    );
    await expect(
      resolveFileSourceForParse({
        source: createS3FileSource({
          sizeBytes: 8,
          metadata: { filename: 'opaque', contentType: 'image/png' },
          getStream: vi.fn()
        })
      })
    ).rejects.toThrow('Unable to determine a supported file extension');

    // sizeBytes=0 直接短路（0 次 getStream）；undefined / NaN / 0.5 绝不传出 NaN 或负 end。
    const zeroGetStream = vi.fn();
    await expect(
      resolveFileSourceForParse({
        source: createS3FileSource({
          sizeBytes: 0,
          metadata: { filename: 'empty', contentType: 'application/octet-stream' },
          getStream: zeroGetStream
        })
      })
    ).rejects.toThrow('Unable to determine a supported file extension');
    expect(zeroGetStream).not.toHaveBeenCalled();

    for (const badSize of [-1, Number.NaN, 0.5, Number.POSITIVE_INFINITY]) {
      const seenRanges: Array<{ start: number; end: number } | undefined> = [];
      const src = createS3FileSource({
        sizeBytes: badSize,
        metadata: { filename: 'opaque', contentType: 'application/octet-stream' },
        getStream: async (_s, range) => {
          seenRanges.push(range);
          return Readable.from([Buffer.from('%PDF-1.7\n')]);
        }
      });
      expect((await resolveFileSourceForParse({ source: src })).extension).toBe('pdf');
      expect(seenRanges).toEqual([{ start: 0, end: 8191 }]);
    }

    // P1 #2：S3DatasetSource 透传裸 path.extname 产出的伪后缀/脚本名/非法单段扩展名不短路 MIME 与 8 KiB 探测。
    for (const [filename, extension] of [
      ['1. 需求说明书', ' 需求说明书'],
      ['report.v1.2', '2'],
      ['download.php', 'php'],
      ['manual', '..pdf'],
      ['manual', 'a.b']
    ] as const) {
      expect(
        resolveFileSourceDeclaredExtension({ filename, extension, contentType: 'application/pdf' })
      ).toBe('pdf');
      const s3InvalidExt = createS3FileSource({
        sizeBytes: 1024,
        metadata: { filename, extension, contentType: 'application/octet-stream' },
        getStream: async () => Readable.from([Buffer.from('%PDF-1.7\n')])
      });
      expect((await resolveFileSourceForParse({ source: s3InvalidExt })).extension).toBe('pdf');
    }

    // P1 #1：!trustMetadataFilename 时 ?filename= 优先于 pathname，但不透明/非 query URL 不得覆盖具体 metadata.filename 或显式 MIME。
    for (const [url, metadata, expected] of [
      [
        'https://cdn.example.com/objects/b03d.bin?filename=report.pdf',
        { filename: 'b03d.bin' },
        'pdf'
      ],
      [
        'https://cdn.example.com/objects/raw.txt?filename=report.pdf',
        { filename: 'raw.txt' },
        'pdf'
      ],
      ['https://cdn.example.com/objects/b03d.bin', { filename: 'custom.pdf' }, 'pdf'],
      ['https://cdn.example.com/objects/other.txt', { filename: 'custom.pdf' }, 'pdf'],
      [
        'https://cdn.example.com/objects/b03d.bin',
        { extension: '2', filename: '1. 需求说明书', contentType: 'application/pdf' },
        'pdf'
      ]
    ] as const) {
      const extSrc = createExternalHttpFileSource({ url, maxSizeBytes: 1024, metadata });
      expect(resolveFileSourceDeclaredExtension(extSrc.metadata)).toBe(expected);
    }
    const trustedBin = createExternalHttpFileSource({
      url: 'https://cdn.example.com/objects/b03d.bin?filename=report.pdf',
      maxSizeBytes: 1024,
      metadata: { filename: 'archive.bin' },
      trustMetadataFilename: true
    });
    expect(resolveFileSourceDeclaredExtension(trustedBin.metadata)).toBe('bin');

    // 探测进行中收到外部 AbortSignal 时立即销毁 S3 探测流（覆盖读取中中止）。
    const abortCtrl = new AbortController();
    const stalledStream = new Readable({
      read() {
        abortCtrl.abort();
      }
    });
    await expect(
      resolveFileSourceForParse({
        source: createS3FileSource({
          sizeBytes: 1024,
          metadata: { filename: 'stalled', contentType: 'application/octet-stream' },
          getStream: async () => stalledStream
        }),
        signal: abortCtrl.signal
      })
    ).rejects.toThrow();
    expect(stalledStream.destroyed).toBe(true);
  });
});
