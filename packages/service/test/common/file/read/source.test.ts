import { documentFileExtensions } from '@fastgpt/global/common/file/constants';
import { readFileRawText } from '@fastgpt/service/worker/readFile/extension/rawText';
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
  resolveFileSourceExtension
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
    expect(resolveFileSourceExtension(result)).toBe('md');
  });

  it.each(documentFileExtensions)('共享文档格式 %s 可由 filename 识别', (extension) => {
    expect(resolveFileSourceDeclaredExtension({ filename: `file${extension}` })).toBe(
      extension.replace(/^\./, '').toLowerCase()
    );
  });

  it('统一处理 markdown/htm alias、MIME、文本探测和未知二进制', () => {
    expect(resolveFileSourceDeclaredExtension({ filename: 'README.markdown' })).toBe('md');
    expect(resolveFileSourceDeclaredExtension({ filename: 'page.htm' })).toBe('html');
    expect(resolveFileSourceDeclaredExtension({ contentType: 'text/plain' })).toBe('txt');
    expect(
      resolveFileSourceExtension({
        metadata: { contentType: 'application/octet-stream' },
        buffer: Buffer.from('plain text without extension')
      })
    ).toBe('txt');
    expect(
      resolveFileSourceExtension({
        metadata: { contentType: 'application/octet-stream' },
        buffer: Buffer.from([0, 1, 2, 3, 0, 255])
      })
    ).toBe('');
  });

  it('无后缀且空或通用二进制 MIME 时优先按确定性魔数识别 PDF 与 OOXML，防止纯 ASCII PDF 误落入 txt', () => {
    const asciiPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n%%EOF'
    );
    const binaryPdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 1, 2, 255])]);
    const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    const docxBuffer = Buffer.concat([zipHeader, Buffer.from('word/document.xml')]);
    const xlsxBuffer = Buffer.concat([zipHeader, Buffer.from('xl/workbook.xml')]);
    const pptxBuffer = Buffer.concat([zipHeader, Buffer.from('ppt/presentation.xml')]);
    const plainZipBuffer = Buffer.concat([zipHeader, Buffer.from('archive/readme.txt')]);

    for (const contentType of [
      undefined,
      '',
      'application/octet-stream',
      'binary/octet-stream',
      'application/binary'
    ]) {
      expect(resolveFileSourceExtension({ metadata: { contentType }, buffer: asciiPdf })).toBe(
        'pdf'
      );
      expect(resolveFileSourceExtension({ metadata: { contentType }, buffer: binaryPdf })).toBe(
        'pdf'
      );
      expect(resolveFileSourceExtension({ metadata: { contentType }, buffer: docxBuffer })).toBe(
        'docx'
      );
      expect(resolveFileSourceExtension({ metadata: { contentType }, buffer: xlsxBuffer })).toBe(
        'xlsx'
      );
      expect(resolveFileSourceExtension({ metadata: { contentType }, buffer: pptxBuffer })).toBe(
        'pptx'
      );
      expect(
        resolveFileSourceExtension({ metadata: { contentType }, buffer: plainZipBuffer })
      ).toBe('');
    }

    // 正文中提及 PDF 或非标准头不误判为 PDF，仍走纯文本兜底；显式非文档扩展名或明确非文档 MIME 不被内容覆盖。
    expect(
      resolveFileSourceExtension({
        metadata: { contentType: 'application/octet-stream' },
        buffer: Buffer.from('Header example: %PDF-1.4')
      })
    ).toBe('txt');
    expect(
      resolveFileSourceExtension({
        metadata: { contentType: 'application/octet-stream' },
        buffer: Buffer.from('%PDF- notes without version')
      })
    ).toBe('txt');
    expect(
      resolveFileSourceExtension({
        metadata: { filename: 'archive.zip', contentType: 'application/octet-stream' },
        buffer: asciiPdf
      })
    ).toBe('zip');
    expect(
      resolveFileSourceExtension({
        metadata: { contentType: 'image/png' },
        buffer: asciiPdf
      })
    ).toBe('');
    expect(
      resolveFileSourceExtension({
        metadata: { contentType: 'application/zip' },
        buffer: docxBuffer
      })
    ).toBe('');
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
      expect(resolveFileSourceExtension({ metadata, buffer })).toBe('txt');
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
});
