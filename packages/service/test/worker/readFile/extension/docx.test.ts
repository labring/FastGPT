import { describe, it, expect, vi, beforeEach } from 'vitest';
import JSZip from 'jszip';
import { createFastZipBuffer } from '@test/utils/fastZip';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { isExpectedBusinessError, UserError } from '@fastgpt/global/common/error/utils';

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
        value: `<p>hello ${src}</p><img src="${src}" /><img src="keep.png" />`
      };
    });
    const uploadFile = vi.fn(async () => ({
      key: 'dataset/file-parsed/image.png?a=1&b=$&'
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
    expect(result.rawText).toMatch(/^hello [\da-f-]+\.png/);
    expect(result.rawText).toContain('![](dataset/file-parsed/image.png?a=1&b=$&)');
    expect(result.rawText).toContain('![](keep.png)');
    expect(result).not.toHaveProperty('imageList');
  });

  it('Mammoth 转换中断时等待已经发出的上传结束再释放任务', async () => {
    mockConvertToHtml.mockImplementation(async (_input, options) => {
      await options.convertImage(createImage());
      throw new Error('conversion failed');
    });
    const finished = vi.fn();
    const pending = readDocsFile(
      { buffer: await createDocxBuffer(), encoding: 'utf-8', extension: 'docx' },
      {
        uploadFile: async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          finished();
          return { key: 'image.png' };
        }
      }
    );
    await expect(pending).rejects.toBe('Can not read doc file, please convert to PDF');
    expect(finished).toHaveBeenCalledOnce();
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

  it('DOCX 小图最多并发 3 张，合计不超过 8 MiB，单张超出时独占上传', async () => {
    const mib = 1024 * 1024;
    const sizes = [1, 1, 1, 1, 5 * mib, 4 * mib, 9 * mib, 1];
    const active = new Set<ArrayBuffer>();
    const snapshots: number[][] = [];
    mockConvertToHtml.mockImplementation(async (_input, options) => {
      const tags = [];
      for (const size of sizes) {
        const { src } = await options.convertImage({
          contentType: 'image/png',
          read: async () => Buffer.alloc(size)
        });
        tags.push(`<img src="${src}" />`);
      }
      return { value: tags.join('') };
    });

    const result = await readDocsFile(
      { buffer: await createDocxBuffer(), encoding: 'utf-8', extension: 'docx' },
      {
        uploadFile: async ({ buffer }) => {
          active.add(buffer);
          snapshots.push(Array.from(active, (item) => item.byteLength));
          const key = `image-${snapshots.length}.png`;
          await new Promise<void>((resolve) => setImmediate(resolve));
          active.delete(buffer);
          return { key };
        }
      }
    );

    expect(Math.max(...snapshots.map((batch) => batch.length))).toBe(3);
    expect(snapshots).toContainEqual([9 * mib]);
    for (const batch of snapshots.filter((batch) => batch.length > 1)) {
      expect(batch.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(8 * mib);
    }
    expect(active.size).toBe(0);
    expect(result.rawText.match(/image-\d+\.png/g)).toEqual(
      sizes.map((_, i) => `image-${i + 1}.png`)
    );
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
    const bombBuffer = createFastZipBuffer(
      [
        {
          path: 'word/document.xml',
          content: `<?xml version="1.0"?><w:document><w:body>${payload}</w:body></w:document>`
        }
      ],
      { compression: 'DEFLATE', level: 1 }
    );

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

  it('损坏的非 ZIP 文件在 readDocsFile 中返回 invalidParseFile 预期业务错误', async () => {
    const error = await readDocsFile({
      buffer: Buffer.from('not-a-zip'),
      encoding: 'utf-8',
      extension: 'docx'
    }).catch((err) => err);

    expect(error).toBeInstanceOf(UserError);
    expect(error.message).toBe(CommonErrEnum.invalidParseFile);
    expect(isExpectedBusinessError(error)).toBe(true);
    expect(mockConvertToHtml).not.toHaveBeenCalled();
  });

  it('兼容含 Windows 反斜杠目录条目（word\\theme/）的合法 DOCX 并由真实 mammoth 正常解析', async () => {
    const actualMammoth = await vi.importActual<typeof import('mammoth')>('mammoth');
    mockConvertToHtml.mockImplementationOnce(actualMammoth.convertToHtml);

    const docxWithBackslashDir = createFastZipBuffer([
      { path: 'word\\theme/', content: Buffer.alloc(0), compression: 'STORE' },
      { path: 'word\\custom\\', content: Buffer.alloc(0), compression: 'DEFLATE' },
      {
        path: '[Content_Types].xml',
        content:
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'
      },
      {
        path: 'word/document.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello Windows Backslash DOCX</w:t></w:r></w:p></w:body></w:document>'
      }
    ]);

    const result = await readDocsFile({
      buffer: docxWithBackslashDir,
      encoding: 'utf-8',
      extension: 'docx'
    });

    expect(result.rawText).toContain('Hello Windows Backslash DOCX');
  });

  it.each([
    '..\\evil.xml',
    '\\etc\\passwd',
    'C:\\foo',
    'word//theme/',
    'word/theme//',
    'word/a\0b.xml',
    'word/a\nb.xml'
  ])('拒绝含非法路径条目 %j 的 DOCX 并映射为 invalidParseFile', async (badPath) => {
    const badZip = createFastZipBuffer([
      { path: badPath, content: '' },
      { path: 'word/document.xml', content: '<w:document/>' }
    ]);

    await expect(
      readDocsFile({
        buffer: badZip,
        encoding: 'utf-8',
        extension: 'docx'
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.invalidParseFile
    });
    expect(mockConvertToHtml).not.toHaveBeenCalled();
  });

  it('无普通文件条目或损坏 .rels 的 DOCX 映射为 invalidParseFile', async () => {
    const emptyDirOnlyZip = createFastZipBuffer([
      { path: 'word\\theme/', content: Buffer.alloc(0), compression: 'STORE' }
    ]);
    await expect(
      readDocsFile({
        buffer: emptyDirOnlyZip,
        encoding: 'utf-8',
        extension: 'docx'
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.invalidParseFile
    });

    const malformedRelsZip = createFastZipBuffer([
      { path: '_rels/.rels', content: '<Relationships><unclosed>' },
      { path: 'word/document.xml', content: '<w:document/>' }
    ]);
    await expect(
      readDocsFile({
        buffer: malformedRelsZip,
        encoding: 'utf-8',
        extension: 'docx'
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.invalidParseFile
    });
    expect(mockConvertToHtml).not.toHaveBeenCalled();
  });

  it('兼容 STORE 与 DEFLATE 空目录条目，并拒绝携数据目录及 JSZip 可读的非普通 UNIX 条目', async () => {
    const storeEmptyDirZip = createFastZipBuffer([
      { path: 'word/', content: Buffer.alloc(0), compression: 'STORE' },
      { path: 'word/document.xml', content: '<w:document/>', compression: 'DEFLATE' }
    ]);
    const deflateEmptyDirZip = createFastZipBuffer([
      { path: 'word/', content: Buffer.alloc(0), compression: 'DEFLATE' },
      { path: 'word/document.xml', content: '<w:document/>', compression: 'DEFLATE' }
    ]);
    const nonEmptyDirZip = createFastZipBuffer([
      { path: 'word/', content: 'hidden-payload', compression: 'DEFLATE' },
      { path: 'word/document.xml', content: '<w:document/>', compression: 'DEFLATE' }
    ]);

    for (const validBuf of [storeEmptyDirZip, deflateEmptyDirZip]) {
      await expect(
        preflightDocx({
          buffer: validBuf,
          limits: {
            maxEntries: 100,
            maxUncompressedBytes: 1024 * 1024,
            maxXmlBytes: 1024 * 1024
          }
        })
      ).resolves.toMatchObject({ regularFileCount: 1 });
    }

    await expect(
      preflightDocx({
        buffer: nonEmptyDirZip,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 1024 * 1024
        }
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });

    // 构造 UNIX 符号链接条目（0xA000）：JSZip 仍按普通文件读取，预检必须直接拒绝而非跳过计费。
    const baseZip = await createDocxBuffer([
      { path: 'word/document.xml', content: `<w:document>${'a'.repeat(2048)}</w:document>` }
    ]);
    const symlinkZip = Buffer.from(baseZip);
    const cdSig = Buffer.allocUnsafe(4);
    cdSig.writeUInt32LE(0x02014b50);
    const cdOffset = symlinkZip.lastIndexOf(cdSig);
    expect(cdOffset).toBeGreaterThanOrEqual(0);
    symlinkZip.writeUInt16LE((3 << 8) | 20, cdOffset + 4);
    symlinkZip.writeUInt32LE((0o120777 << 16) >>> 0, cdOffset + 38);

    // 确认锁定版本 JSZip 确实能直接读取该条目，验证负例前置条件真实存在。
    const loadedByJsZip = await JSZip.loadAsync(symlinkZip);
    expect(loadedByJsZip.file('word/document.xml')).not.toBeNull();

    await expect(
      preflightDocx({
        buffer: symlinkZip,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 1024 * 1024
        }
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });
  });

  it('按 OOXML 关系解析非 .xml 后缀的主文档与关联部件并计入 XML 预算', async () => {
    const packageRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/word/document.bin"/>
</Relationships>`;
    const docRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.dat"/>
</Relationships>`;

    // 主文档是非 .xml 后缀但超过 XML 预算（总预算足够大）-> 必须按 XML 预算拒绝。
    const mainDocBomb = await createDocxBuffer([
      { path: '_rels/.rels', content: packageRels },
      { path: 'word/document.bin', content: `<w:document>${'a'.repeat(1024)}</w:document>` }
    ]);
    await expect(
      preflightDocx({
        buffer: mainDocBomb,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 768
        }
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });

    // 关联的 styles 部件是非 .xml 后缀且超过 XML 预算 -> 必须拒绝；放宽 XML 预算后放行。
    const stylesMappedZip = await createDocxBuffer([
      { path: '_rels/.rels', content: packageRels },
      { path: 'word/_rels/document.bin.rels', content: docRels },
      { path: 'word/document.bin', content: '<w:document/>' },
      { path: 'word/styles.dat', content: `<w:styles>${'s'.repeat(1024)}</w:styles>` },
      { path: 'word/media/image1.bin', content: Buffer.alloc(2048, 0) }
    ]);
    await expect(
      preflightDocx({
        buffer: stylesMappedZip,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 1024
        }
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });

    await expect(
      preflightDocx({
        buffer: stylesMappedZip,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 4096
        }
      })
    ).resolves.toMatchObject({ regularFileCount: 5 });

    // mammoth/style-map 也由 Mammoth 按文本读取，超过 XML 预算时必须拒绝。
    const styleMapBomb = await createDocxBuffer([
      { path: 'word/document.xml', content: '<w:document/>' },
      { path: 'mammoth/style-map', content: 'p => p\n'.repeat(200) }
    ]);
    await expect(
      preflightDocx({
        buffer: styleMapBomb,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 512
        }
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });

    // mc:AlternateContent/mc:Fallback 包裹的关系目标同样计入 XML 预算。
    const alternateContentRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"
               xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <mc:AlternateContent>
    <mc:Choice Requires="w14">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/tiny.bin"/>
    </mc:Choice>
    <mc:Fallback>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/fallback.bin"/>
    </mc:Fallback>
  </mc:AlternateContent>
</Relationships>`;
    const alternateContentZip = await createDocxBuffer([
      { path: '_rels/.rels', content: alternateContentRels },
      { path: 'word/tiny.bin', content: '<w:document/>' },
      { path: 'word/fallback.bin', content: `<w:document>${'f'.repeat(1024)}</w:document>` }
    ]);
    await expect(
      preflightDocx({
        buffer: alternateContentZip,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 1024
        }
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: CommonErrEnum.officeConversionFailed
    });
    await expect(
      preflightDocx({
        buffer: alternateContentZip,
        limits: {
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
          maxXmlBytes: 4096
        }
      })
    ).resolves.toMatchObject({ regularFileCount: 3 });
  });

  it('按 BOM 解码 UTF-8/UTF-16LE/UTF-16BE 关系文件并保持按原始字节累计 XML 预算', async () => {
    const encodeUtf16Le = (xml: string) =>
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
    const encodeUtf16Be = (xml: string) => {
      const le = Buffer.from(xml, 'utf16le');
      const be = Buffer.alloc(le.length + 2);
      be[0] = 0xfe;
      be[1] = 0xff;
      for (let i = 0; i < le.length; i += 2) {
        be[i + 2] = le[i + 1];
        be[i + 3] = le[i];
      }
      return be;
    };

    const auxRelsXml = (encoding: string) =>
      `<?xml version="1.0" encoding="${encoding}"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps" Target="itemProps1.xml"/>
</Relationships>`;

    const variants = [
      Buffer.from(auxRelsXml('UTF-8'), 'utf8'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(auxRelsXml('UTF-8'), 'utf8')]),
      encodeUtf16Le(auxRelsXml('UTF-16')),
      encodeUtf16Be(auxRelsXml('UTF-16'))
    ];

    for (const relsContent of variants) {
      const docxBuf = await createDocxBuffer([
        { path: 'word/document.xml', content: '<w:document><w:body/></w:document>' },
        { path: 'customXml/_rels/item1.xml.rels', content: relsContent }
      ]);

      await expect(
        preflightDocx({
          buffer: docxBuf,
          limits: {
            maxEntries: 100,
            maxUncompressedBytes: 1024 * 1024,
            maxXmlBytes: 4096
          }
        })
      ).resolves.toMatchObject({ regularFileCount: 2 });
    }

    // UTF-16LE/BE 编码的关系文件指向非 .xml 部件时，同样提取目标并按原始解压字节核算 XML 预算。
    const stylesRelsXml = `<?xml version="1.0" encoding="UTF-16"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.dat"/>
</Relationships>`;
    for (const encodedRels of [encodeUtf16Le(stylesRelsXml), encodeUtf16Be(stylesRelsXml)]) {
      const utf16RelsMappedZip = await createDocxBuffer([
        { path: 'word/document.xml', content: '<w:document/>' },
        { path: 'word/_rels/document.xml.rels', content: encodedRels },
        { path: 'word/styles.dat', content: `<w:styles>${'s'.repeat(1024)}</w:styles>` }
      ]);

      await expect(
        preflightDocx({
          buffer: utf16RelsMappedZip,
          limits: {
            maxEntries: 100,
            maxUncompressedBytes: 1024 * 1024,
            maxXmlBytes: 1024
          }
        })
      ).rejects.toMatchObject({
        name: 'UserError',
        message: CommonErrEnum.officeConversionFailed
      });

      await expect(
        preflightDocx({
          buffer: utf16RelsMappedZip,
          limits: {
            maxEntries: 100,
            maxUncompressedBytes: 1024 * 1024,
            maxXmlBytes: 4096
          }
        })
      ).resolves.toMatchObject({ regularFileCount: 3 });
    }
  });
});
