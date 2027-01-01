import {
  extractValidFilenameFromUrl,
  getAxiosResponseFinalUrl,
  hasValidFileExtension,
  isGenericBinaryMimeType,
  isNonDocumentTextSniff,
  isSupportedDocumentExtension,
  isValidFileExtension,
  readBoundedStreamPrefix,
  resolveRemoteResponseFilename,
  resolveSniffedDocumentExtension,
  sniffFileContent
} from '@fastgpt/service/common/file/read/sniff';
import { createAnydocFixture } from '@fastgpt/service/test/worker/readFile/anydocFixtures';
import { createFastZipBuffer, precompressZipPayload } from '@test/utils/fastZip';
import { writeXlsxFixture } from '@test/utils/xlsx';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';

const sniff = (buffer: Buffer, isTruncated = false) => sniffFileContent({ buffer, isTruncated });
const docExt = (buffer: Buffer, isTruncated = false) =>
  resolveSniffedDocumentExtension({ buffer, isTruncated });
const dummy = precompressZipPayload('x', { compression: 'STORE' });
const fx = async (ext: string) => (await createAnydocFixture(ext)).buffer;
const z = (entries: [string, string | Buffer, boolean?][]) =>
  createFastZipBuffer(
    entries.map(([path, content, s]) =>
      s ? { path, content, compression: 'STORE' as const } : { path, content }
    )
  );
const pad = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ path: `p/${i}`, content: 'x', precompressed: dummy }));

describe('common/file/read/sniff', () => {
  it('通用 MIME、PDF/RTF/UTF-16/XML、完整小包与截断前缀判型边界', async () => {
    const gen = [
      undefined,
      '',
      'application/octet-stream',
      'APPLICATION/OCTET-STREAM; charset=binary',
      'binary/octet-stream',
      'application/binary'
    ];
    expect(gen.every(isGenericBinaryMimeType)).toBe(true);
    expect(['text/plain', 'application/zip'].some(isGenericBinaryMimeType)).toBe(false);

    const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'ascii');
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello utf16', 'utf16le')]);
    const xml = Buffer.from('<?xml version="1.0"?><root>hi</root>', 'utf8');
    const rtf = Buffer.from('{\\rtf1\\ansi Hi}', 'ascii');
    const sniffs = await Promise.all([
      sniff(pdf, true),
      sniff(rtf),
      sniff(utf16),
      sniff(utf16, true),
      sniff(xml)
    ]);
    expect(sniffs.map((r) => r?.ext)).toEqual(['pdf', 'rtf', undefined, undefined, 'xml']);
    expect(isNonDocumentTextSniff(sniffs[4]!)).toBe(true);
    expect(
      await Promise.all([
        docExt(pdf, true),
        docExt(utf16),
        docExt(xml),
        docExt(Buffer.from('plain utf8 text')),
        docExt(Buffer.alloc(0)),
        docExt(Buffer.from([0, 1, 2, 3, 0, 255]))
      ])
    ).toEqual(['pdf', 'txt', 'txt', 'txt', '', '']);

    const xlsx = writeXlsxFixture([{ name: 'S1', rows: [['https://example.com/word/help']] }]);
    const plainZip = z([
      ['password/notes.txt', 'x'],
      ['nested/word/document.xml', '<w/>']
    ]);
    expect([
      (await sniff(xlsx))?.ext,
      (await sniff(plainZip))?.ext,
      await docExt(plainZip)
    ]).toEqual(['xlsx', 'zip', '']);

    for (const ext of ['docm', 'xlsm', 'odt', 'epub']) {
      const s = await sniff(await fx(ext));
      expect([s?.ext, isSupportedDocumentExtension(s?.ext ?? '')]).toEqual([ext, true]);
    }
    const cfb = await sniff(await fx('doc'));
    expect([cfb?.ext, isSupportedDocumentExtension(cfb?.ext ?? '')]).toEqual(['cfb', false]);
  });

  it('ZIP 容器：完整小包按 CD 区分 XLSB 优先/DOCX/PPTX/OFD，截断通用 ZIP 未决而截断标准 XLSX 定案，10000 条目封顶', async () => {
    const ct = (part: string, type: string): [string, string] => [
      '[Content_Types].xml',
      `<?xml version="1.0"?><Types><Override PartName="${part}" ContentType="${type}"/></Types>`
    ];
    const rels: [string, string] = ['_rels/.rels', '<Relationships/>'];
    const sCt = ct(
      '/xl/workbook.xml',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'
    );
    const bCt = ct('/xl/workbook.bin', 'application/vnd.ms-excel.sheet.binary.macroEnabled.main');
    const pad12k: [string, Buffer, boolean] = ['pad/b', Buffer.alloc(12288, 0x61), true];
    const fullCases: [Buffer, string][] = [
      [z([['./word/document.xml', '<w/>']]), 'docx'],
      [
        z([
          ['word\\theme/', '', true],
          ['word/document.xml', '<w/>']
        ]),
        'docx'
      ],
      [
        z([
          ['xl\\theme/', '', true],
          ['xl\\workbook.xml', '<w/>']
        ]),
        'xlsx'
      ],
      [z([['ppt/presentation.xml', '<p/>']]), 'pptx'],
      [z([['ppt\\presentation.xml', '<p/>']]), 'pptx'],
      [z([['OFD.xml', '<o/>']]), 'ofd'],
      [z([['Doc_0/Document.xml', '<d/>']]), 'ofd'],
      [z([['Doc_0\\Document.xml', '<d/>']]), 'ofd'],
      [z([sCt, rels, ['xl/workbook.xml', '<w/>'], ['xl/workbook.bin', Buffer.from([1])]]), 'xlsb'],
      [z([bCt, rels, ['xl/workbook.bin', Buffer.from([1])]]), 'xlsb']
    ];
    for (const [buf, ext] of fullCases) expect(await docExt(buf)).toBe(ext);

    for (const badPath of [
      '..\\evil.xml',
      '\\etc\\passwd',
      'C:\\foo',
      'word//theme/',
      'word/a\0b.xml'
    ]) {
      const unsafeZip = z([
        [badPath, ''],
        ['word/document.xml', '<w/>']
      ]);
      expect(await docExt(unsafeZip)).toBe('');
    }

    const stdXlsx = z([sCt, rels, ['xl/workbook.xml', '<w/>'], pad12k]);
    const specXlsb = z([bCt, rels, pad12k, ['xl/workbook.bin', Buffer.from([1])]]);
    const bigDocx = z([pad12k, ['word/document.xml', '<w/>']]);
    expect(await docExt(stdXlsx.subarray(0, 8192), true)).toBe('xlsx');
    expect(await docExt(specXlsb.subarray(0, 8192), true)).toBe('');
    expect(await docExt(bigDocx.subarray(0, 8192), true)).toBe('');

    const overCap = createFastZipBuffer([...pad(10_000), { path: 'OFD.xml', content: '<o/>' }]);
    const atCap = createFastZipBuffer([...pad(9_999), { path: 'OFD.xml', content: '<o/>' }]);
    const bad = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.alloc(48, 0xff)]);
    expect([await docExt(atCap), await docExt(overCap), await docExt(bad)]).toEqual([
      'ofd',
      '',
      ''
    ]);

    // 已知 totalBytes=8192 精确完整包不判截断；未知总长收满 8192 立即退出并保守判截断。
    const exactKnown = await readBoundedStreamPrefix({
      stream: Readable.from([Buffer.alloc(4096, 0x61), Buffer.alloc(4096, 0x62)]),
      maxBytes: 8192,
      totalBytes: 8192
    });
    const unknownFull = await readBoundedStreamPrefix({
      stream: Readable.from([Buffer.alloc(8192, 0x61), Buffer.from([0x63])]),
      maxBytes: 8192
    });
    expect([
      exactKnown.buffer.length,
      exactKnown.isTruncated,
      unknownFull.buffer.length,
      unknownFull.isTruncated
    ]).toEqual([8192, false, 8192, true]);
  });

  it('有效后缀、3 级文件名逐级校验、尾斜杠防护与重定向最终 URL', () => {
    expect(['pdf', 'zip', 'qzx'].every(isValidFileExtension)).toBe(true);
    expect(
      ['', '.pdf', 'a.b', '../a.pdf', 'pdf/a.txt', 'a\\b.pdf', 'pdf?x=1', 'php', '123'].some(
        isValidFileExtension
      )
    ).toBe(false);
    expect(
      ['a.pdf', 'a.zip', 'a.qzx'].every((filename) => hasValidFileExtension({ filename }))
    ).toBe(true);
    expect(
      [
        'x',
        '1. 需求说明书',
        'dl.php',
        'a.do',
        'x.123',
        'itmq831ey0kc0xmklk1rik.hp436.0rpC9RtnHmPy_CVri9pBq8'
      ].some((filename) => hasValidFileExtension({ filename }))
    ).toBe(false);
    for (const [rawUrl, expected] of [
      ['https://e.com/report.json?filename=manual', 'report.json'],
      ['https://e.com/download.php?filename=report.pdf', 'report.pdf'],
      ['https://e.com/o/report.json?filename=attachment.bin', 'report.json'],
      ['https://e.com/o/report.pdf?filename=override.csv', 'override.csv'],
      ['https://e.com/download.php?filename=attachment.bin', 'attachment.bin'],
      ['https://e.com/docs.site/', undefined],
      ['https://e.com/files/a.php', undefined]
    ] as const) {
      expect(extractValidFilenameFromUrl(rawUrl)).toBe(expected);
    }
    for (const [finalUrl, cd, filename] of [
      ['https://e.com/files/pkg.zip', 'download', 'pkg.zip'],
      ['https://e.com/o/report.json', 'attachment.bin', 'report.json'],
      ['https://e.com/o/report.csv?filename=attachment.bin', 'attachment.bin', 'report.csv'],
      ['https://e.com/o/report.csv', 'custom.pdf', 'custom.pdf'],
      ['https://e.com/o/b03d.bin', 'attachment.bin', 'attachment.bin']
    ]) {
      expect(
        resolveRemoteResponseFilename({
          url: 'https://e.com/file/123',
          finalUrl,
          contentDisposition: `attachment; filename="${cd}"`
        })
      ).toEqual({ filename, hasValidExtension: true });
    }
    expect([
      getAxiosResponseFinalUrl({ config: { url: 'https://e.com/a.pdf' } }),
      getAxiosResponseFinalUrl({ config: { url: 'file:///etc/passwd' } })
    ]).toEqual(['https://e.com/a.pdf', undefined]);
  });
});
