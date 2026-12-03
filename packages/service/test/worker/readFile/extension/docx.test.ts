import { describe, it, expect, vi, beforeEach } from 'vitest';
import JSZip from 'jszip';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserError } from '@fastgpt/global/common/error/utils';

const { mockConvertToHtml } = vi.hoisted(() => ({
  mockConvertToHtml: vi.fn()
}));

vi.mock('mammoth', () => ({
  default: {
    convertToHtml: mockConvertToHtml
  },
  images: {
    imgElement: (handler: any) => handler
  }
}));

const { getDocxParseLimits, preflightDocx, readDocsFile } =
  await import('@fastgpt/service/worker/readFile/extension/docx');

const createImage = () => ({
  contentType: 'image/png',
  read: vi.fn(async () => Buffer.from([1, 2, 3]))
});

const createDocxBuffer = async (
  entries: Array<{ path: string; content: string | Buffer }> = [
    {
      path: 'word/document.xml',
      content: '<w:document><w:body><w:p><w:r><w:t>hello</w:t></w:r></w:p></w:body></w:document>'
    }
  ]
) => {
  const zip = new JSZip();
  entries.forEach(({ path, content }) => zip.file(path, content));
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 }
  });
};

describe('readDocsFile', () => {
  beforeEach(() => {
    mockConvertToHtml.mockReset();
  });

  it('按调度内存估算派生 DOCX 解压与 XML 预算', () => {
    const limits = getDocxParseLimits(1024 * 1024);

    expect(limits).toEqual({
      maxEntries: 10_000,
      maxUncompressedBytes: 68 * 1024 * 1024,
      maxXmlBytes: 64 * 1024 * 1024
    });

    expect(getDocxParseLimits(32 * 1024 * 1024)).toEqual({
      maxEntries: 10_000,
      maxUncompressedBytes: 192 * 1024 * 1024,
      maxXmlBytes: 64 * 1024 * 1024
    });
  });

  it('docx 图片通过 uploadFile 回调上传，并把返回 key 写入 markdown', async () => {
    const buffer = await createDocxBuffer();
    const image = createImage();
    mockConvertToHtml.mockImplementation(async (_input, options) => {
      const { src } = await options.convertImage(image);
      return {
        value: `<p>hello</p><img src="${src}" />`
      };
    });
    const uploadFile = vi.fn(async () => ({
      key: 'dataset/file-parsed/image.png'
    }));

    const result = await readDocsFile(
      {
        buffer,
        encoding: 'utf-8',
        extension: 'docx'
      },
      { uploadFile }
    );

    expect(uploadFile).toHaveBeenCalledWith({
      name: expect.stringMatching(/\.png$/),
      mime: 'image/png',
      buffer: new Uint8Array([1, 2, 3]).buffer
    });
    expect(result.rawText).toContain('dataset/file-parsed/image.png');
    expect(result).not.toHaveProperty('imageList');
  });

  it('docx 包含图片但没有 uploadFile 时在 worker 内报错', async () => {
    const buffer = await createDocxBuffer();
    const image = createImage();
    mockConvertToHtml.mockImplementation(async (_input, options) => {
      await options.convertImage(image);
      return {
        value: '<p>never</p>'
      };
    });

    await expect(
      readDocsFile({
        buffer,
        encoding: 'utf-8',
        extension: 'docx'
      })
    ).rejects.toBe('Can not read doc file, please convert to PDF');
  });

  it('XML 解压量超过 XML 预算时在调用 mammoth 前拒绝', async () => {
    const xml = `<w:document>${'<w:p><w:r><w:t>a</w:t></w:r></w:p>'.repeat(100)}</w:document>`;
    const buffer = await createDocxBuffer([{ path: 'word/document.xml', content: xml }]);

    await expect(
      preflightDocx({
        buffer,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 10 * 1024 * 1024,
          maxXmlBytes: 512
        }
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });
    expect(mockConvertToHtml).not.toHaveBeenCalled();
  });

  it('内嵌媒体解压总量超过总预算时拒绝', async () => {
    const buffer = await createDocxBuffer([
      { path: 'word/document.xml', content: '<w:document/>' },
      { path: 'word/media/image1.png', content: Buffer.alloc(4096, 0) }
    ]);

    await expect(
      preflightDocx({
        buffer,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024,
          maxXmlBytes: 1024
        }
      })
    ).rejects.toBeInstanceOf(UserError);
  });

  it('ZIP 条目数超过上限时拒绝', async () => {
    const buffer = await createDocxBuffer([
      { path: 'word/document.xml', content: '<w:document/>' },
      { path: 'word/a.xml', content: '<a/>' },
      { path: 'word/b.xml', content: '<b/>' }
    ]);

    await expect(
      preflightDocx({
        buffer,
        limits: {
          maxEntries: 2,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 1024 * 1024
        }
      })
    ).rejects.toMatchObject({
      message: CommonErrEnum.officeConversionFailed
    });
  });

  it('ZIP 元数据伪造更小的 uncompressedSize 时仍按真实解压流拦截', async () => {
    const content = `<w:document>${'x'.repeat(4096)}</w:document>`;
    const buffer = await createDocxBuffer([{ path: 'word/document.xml', content }]);
    const forgedBuffer = Buffer.from(buffer);
    const cdSig = Buffer.allocUnsafe(4);
    cdSig.writeUInt32LE(0x02014b50);
    const centralDirectoryOffset = forgedBuffer.lastIndexOf(cdSig);
    expect(centralDirectoryOffset).toBeGreaterThanOrEqual(0);
    forgedBuffer.writeUInt32LE(1, centralDirectoryOffset + 24);

    await expect(
      preflightDocx({
        buffer: forgedBuffer,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024,
          maxXmlBytes: 1024
        }
      })
    ).rejects.toThrow();
  });

  it('readDocsFile 拒绝超出默认预算的真实高压缩比 DOCX 炸弹且不调用 mammoth', async () => {
    // 约 70 MiB 重复 XML 压缩后仅约 200 KiB，大于默认 64 MiB XML 上限。
    const chunk = '<w:p><w:r><w:t>a</w:t></w:r></w:p>';
    const payload = chunk.repeat(2_200_000);
    const bombBuffer = await createDocxBuffer([
      {
        path: 'word/document.xml',
        content: `<?xml version="1.0"?><w:document><w:body>${payload}</w:body></w:document>`
      }
    ]);

    await expect(
      readDocsFile({
        buffer: bombBuffer,
        encoding: 'utf-8',
        extension: 'docx'
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });
    expect(mockConvertToHtml).not.toHaveBeenCalled();
  });

  it('损坏的非 ZIP 文件在 readDocsFile 中保持通用不可读报错', async () => {
    await expect(
      readDocsFile({
        buffer: Buffer.from('not-a-zip'),
        encoding: 'utf-8',
        extension: 'docx'
      })
    ).rejects.toBe('Can not read doc file, please convert to PDF');
    expect(mockConvertToHtml).not.toHaveBeenCalled();
  });
});
