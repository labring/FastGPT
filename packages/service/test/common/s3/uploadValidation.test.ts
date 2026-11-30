import { describe, expect, it } from 'vitest';
import {
  getUploadInspectBytes,
  validateUploadFile
} from '@fastgpt/service/common/s3/validation/upload';
import { detectUploadFileEvidence } from '@fastgpt/service/common/s3/uploadPolicy/service';
import { detectOfficeDocumentMime } from '@fastgpt/service/common/s3/uploadPolicy/utils';
import { datasetAllowedExtensions } from '@fastgpt/service/common/s3/utils/uploadConstraints';
import { anydocTestExtensions, createAnydocFixture } from '../../worker/readFile/anydocFixtures';

const pngBuffer = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const docxBuffer = Buffer.from(
  'UEsDBBQAAAAAANeFbFw1gCIhvQAAAL0AAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04Ij8+PFR5cGVzPjxPdmVycmlkZSBQYXJ0TmFtZT0iL3dvcmQvZG9jdW1lbnQueG1sIiBDb250ZW50VHlwZT0iYXBwbGljYXRpb24vdm5kLm9wZW54bWxmb3JtYXRzLW9mZmljZWRvY3VtZW50LndvcmRwcm9jZXNzaW5nbWwuZG9jdW1lbnQubWFpbit4bWwiLz48L1R5cGVzPlBLAwQUAAAAAADXhWxcjsvbLBkAAAAZAAAAEQAAAHdvcmQvZG9jdW1lbnQueG1sPHc6ZG9jdW1lbnQ+PC93OmRvY3VtZW50PlBLAQIUAxQAAAAAANeFbFw1gCIhvQAAAL0AAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAAA14VsXI7L2ywZAAAAGQAAABEAAAAAAAAAAAAAAIAB7gAAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAACAAIAgAAAADYBAAAAAA==',
  'base64'
);
const paddedDocxBuffer = Buffer.from(
  'UEsDBBQAAAAAANeFbFw/BDvA4C4AAOAuAAALAAAAcGFkZGluZy5iaW5BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFQSwMEFAAAAAAA14VsXDWAIiG9AAAAvQAAABMAAABbQ29udGVudF9UeXBlc10ueG1sPD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiPz48VHlwZXM+PE92ZXJyaWRlIFBhcnROYW1lPSIvd29yZC9kb2N1bWVudC54bWwiIENvbnRlbnRUeXBlPSJhcHBsaWNhdGlvbi92bmQub3BlbnhtbGZvcm1hdHMtb2ZmaWNlZG9jdW1lbnQud29yZHByb2Nlc3NpbmdtbC5kb2N1bWVudC5tYWluK3htbCIvPjwvVHlwZXM+UEsDBBQAAAAAANeFbFyOy9ssGQAAABkAAAARAAAAd29yZC9kb2N1bWVudC54bWw8dzpkb2N1bWVudD48L3c6ZG9jdW1lbnQ+UEsBAhQDFAAAAAAA14VsXD8EO8DgLgAA4C4AAAsAAAAAAAAAAAAAAIABAAAAAHBhZGRpbmcuYmluUEsBAhQDFAAAAAAA14VsXDWAIiG9AAAAvQAAABMAAAAAAAAAAAAAAIABCS8AAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAMUAAAAAADXhWxcjsvbLBkAAAAZAAAAEQAAAAAAAAAAAAAAgAH3LwAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAMAAwC5AAAAPzAAAAAA',
  'base64'
);
const genericZipBuffer = Buffer.from(
  'UEsDBBQAAAAAANeFbFyFEUoNCwAAAAsAAAAJAAAAaGVsbG8udHh0aGVsbG8gd29ybGRQSwECFAMUAAAAAADXhWxchRFKDQsAAAALAAAACQAAAAAAAAAAAAAAgAEAAAAAaGVsbG8udHh0UEsFBgAAAAABAAEANwAAADIAAAAAAA==',
  'base64'
);
const cfbBuffer = (() => {
  const buffer = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buffer);
  return buffer;
})();

describe('getUploadInspectBytes', () => {
  it('returns the configured inspection size', () => {
    expect(getUploadInspectBytes()).toBe(8192);
  });

  it('uses a larger inspection window for OOXML uploads', () => {
    expect(getUploadInspectBytes('demo.docx')).toBe(64 * 1024);
    expect(getUploadInspectBytes('demo.xlsx')).toBe(64 * 1024);
    expect(getUploadInspectBytes('demo.pptx')).toBe(64 * 1024);
  });

  it('uses a larger inspection window for legacy Office uploads', () => {
    expect(getUploadInspectBytes('demo.doc')).toBe(64 * 1024);
    expect(getUploadInspectBytes('demo.wps')).toBe(64 * 1024);
    expect(getUploadInspectBytes('demo.xls')).toBe(64 * 1024);
    expect(getUploadInspectBytes('demo.ppt')).toBe(64 * 1024);
  });
});

describe('validateUploadFile', () => {
  it.each(anydocTestExtensions)('接受真实 .%s 文件内容', async (extension) => {
    const { buffer } = await createAnydocFixture(extension);

    await expect(
      validateUploadFile({
        buffer,
        filename: `fixture.${extension}`,
        uploadConstraints: {
          allowedExtensions: datasetAllowedExtensions
        }
      })
    ).resolves.toMatchObject({
      filename: `fixture.${extension}`,
      extension: `.${extension}`
    });
  });

  it('accepts matching png content', async () => {
    await expect(
      validateUploadFile({
        buffer: pngBuffer,
        filename: 'demo.png',
        uploadConstraints: {
          defaultContentType: 'image/png'
        }
      })
    ).resolves.toMatchObject({
      filename: 'demo.png',
      contentType: 'image/png'
    });
  });

  it('rejects mismatched binary content', async () => {
    await expect(
      validateUploadFile({
        buffer: pngBuffer,
        filename: 'demo.jpg',
        uploadConstraints: {
          defaultContentType: 'image/jpeg'
        }
      })
    ).rejects.toThrow('UploadFileTypeMismatch');
  });

  it('rejects mismatched binary content when detected type is also allowed', async () => {
    await expect(
      validateUploadFile({
        buffer: pngBuffer,
        filename: 'demo.jpeg',
        uploadConstraints: {
          defaultContentType: 'image/jpeg',
          allowedExtensions: ['.jpg', '.jpeg', '.png']
        }
      })
    ).rejects.toThrow('UploadFileTypeMismatch');
  });

  it('accepts text-like files without binary signature', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('{"ok":true}', 'utf8'),
        filename: 'demo.json',
        uploadConstraints: {
          defaultContentType: 'application/json'
        }
      })
    ).resolves.toMatchObject({
      filename: 'demo.json',
      contentType: 'application/json'
    });
  });

  it('accepts an svg with an xml prolog when the extension is a text rule', async () => {
    // file-type 把以 `<?xml` 开头的文本判为 application/xml；这是前缀启发式而非 magic
    // bytes，不能据此否决显式声明为 text 的 .svg（系统配置的品牌 logo 上传即此场景）。
    await expect(
      validateUploadFile({
        buffer: Buffer.from(
          '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>',
          'utf8'
        ),
        filename: 'logo.svg',
        uploadConstraints: {
          allowedExtensions: ['.png', '.svg'],
          extensionRules: [{ extension: '.svg', source: 'builtin', verification: 'text' }]
        }
      })
    ).resolves.toMatchObject({
      filename: 'logo.svg',
      contentType: 'image/svg+xml',
      extension: '.svg',
      detectionSource: 'text'
    });
  });

  it('still rejects binary content renamed as a text-rule svg', async () => {
    await expect(
      validateUploadFile({
        buffer: pngBuffer,
        filename: 'logo.svg',
        uploadConstraints: {
          allowedExtensions: ['.png', '.svg'],
          extensionRules: [{ extension: '.svg', source: 'builtin', verification: 'text' }]
        }
      })
    ).rejects.toThrow('UploadFileTypeMismatch');
  });

  it('keeps the detected type hint for an extensionless xml file', async () => {
    // 无后缀、无 MIME hint、无扩展名白名单时，仍需用检测结果推断出 .xml / application/xml。
    await expect(
      validateUploadFile({
        buffer: Buffer.from('<?xml version="1.0"?>\n<root/>', 'utf8'),
        filename: 'file',
        uploadConstraints: { defaultContentType: 'application/octet-stream' }
      })
    ).resolves.toMatchObject({
      filename: 'file.xml',
      contentType: 'application/xml',
      extension: '.xml'
    });
  });

  it('rejects binary content that only starts with an xml prefix', async () => {
    // file-type 仅凭 `<?xml ` 前缀就返回 application/xml；后续字节是否二进制必须由内容
    // 本身判定，否则 `<?xml` 开头的任意二进制都能冒充 text 规则的后缀。
    const crafted = Buffer.concat([
      Buffer.from('<?xml version="1.0"?>'),
      Buffer.alloc(64),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0])
    ]);
    await expect(
      validateUploadFile({
        buffer: crafted,
        filename: 'logo.svg',
        uploadConstraints: {
          allowedExtensions: ['.png', '.svg'],
          extensionRules: [{ extension: '.svg', source: 'builtin', verification: 'text' }]
        }
      })
    ).rejects.toThrow('UploadFileTypeMismatch');
  });

  it('accepts a bom-prefixed utf-16 text file under a text rule', async () => {
    // FF FE 同时是 MPEG 帧同步字，file-type 会把 UTF-16 文本判成 audio/mpeg；
    // 内容确实是文本时，显式声明的 text 规则后缀应当胜出。
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello world', 'utf16le')]);
    await expect(
      validateUploadFile({
        buffer: utf16,
        filename: 'notes.txt',
        uploadConstraints: {
          allowedExtensions: ['.txt'],
          extensionRules: [{ extension: '.txt', source: 'builtin', verification: 'text' }]
        }
      })
    ).resolves.toMatchObject({
      filename: 'notes.txt',
      contentType: 'text/plain',
      extension: '.txt',
      detectionSource: 'text'
    });
  });

  it('accepts extensionless bom-prefixed utf-16 text when text fallback is allowed', async () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello world', 'utf16le')]);
    await expect(
      validateUploadFile({
        buffer: utf16,
        filename: 'notes',
        uploadConstraints: {
          allowedExtensions: ['.txt']
        }
      })
    ).resolves.toMatchObject({
      filename: 'notes.txt',
      contentType: 'text/plain',
      extension: '.txt',
      detectionSource: 'text',
      correctedFilename: true
    });
  });

  it('keeps the detected type hint for an extensionless vcard file', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('BEGIN:VCARD\nVERSION:3.0\nFN:A\nEND:VCARD\n', 'utf8'),
        filename: 'file',
        uploadConstraints: { defaultContentType: 'application/octet-stream' }
      })
    ).resolves.toMatchObject({
      filename: 'file.vcf',
      contentType: 'text/vcard',
      extension: '.vcf'
    });
  });

  it('keeps the detected type hint for an extensionless vtt file', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nhi\n', 'utf8'),
        filename: 'file',
        uploadConstraints: { defaultContentType: 'application/octet-stream' }
      })
    ).resolves.toMatchObject({
      filename: 'file.vtt',
      contentType: 'text/vtt',
      extension: '.vtt'
    });
  });

  it('decodes encoded filenames before MIME resolution', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('hello world', 'utf8'),
        filename: 'hello%20world.txt',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream'
        }
      })
    ).resolves.toMatchObject({
      filename: 'hello world.txt',
      contentType: 'text/plain'
    });
  });

  it('falls back to octet-stream for unknown file extensions', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from([0, 1, 2, 3]),
        filename: 'archive.custom',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream'
        }
      })
    ).resolves.toMatchObject({
      filename: 'archive.custom',
      contentType: 'application/octet-stream'
    });
  });

  it('accepts files without extension when no stronger MIME signal exists', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('plain text body', 'utf8'),
        filename: 'README',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream'
        }
      })
    ).resolves.toMatchObject({
      filename: 'README',
      contentType: 'application/octet-stream'
    });
  });

  it('accepts extensionless png content when png is allowed', async () => {
    await expect(
      validateUploadFile({
        buffer: pngBuffer,
        filename: 'image',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.png']
        }
      })
    ).resolves.toMatchObject({
      filename: 'image.png',
      contentType: 'image/png',
      extension: '.png',
      detectionSource: 'magic',
      correctedFilename: true
    });
  });

  it('accepts extensionless docx content when docx is allowed', async () => {
    await expect(
      validateUploadFile({
        buffer: docxBuffer,
        filename: 'document',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.docx']
        }
      })
    ).resolves.toMatchObject({
      filename: 'document.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      extension: '.docx'
    });
  });

  it('rejects extensionless unknown binary when only opaque custom extension is allowed', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from([0, 1, 2, 3]),
        filename: 'data',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.dat'],
          extensionRules: [
            {
              extension: '.dat',
              source: 'custom',
              verification: 'opaque'
            }
          ]
        }
      })
    ).rejects.toThrow('InvalidUploadFileType');
  });

  it('accepts extensionless unknown binary with declared opaque extension', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from([0, 1, 2, 3]),
        filename: 'data',
        fileHint: {
          filename: 'data',
          declaredExtension: '.dat',
          source: 'remote-url'
        },
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.dat'],
          extensionRules: [
            {
              extension: '.dat',
              source: 'custom',
              verification: 'opaque'
            }
          ]
        }
      })
    ).resolves.toMatchObject({
      filename: 'data.dat',
      contentType: 'application/octet-stream',
      extension: '.dat',
      detectionSource: 'opaque-extension'
    });
  });

  it('rejects extensionless unknown binary declared as content-verifiable image', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from([0, 1, 2, 3]),
        filename: 'image',
        fileHint: {
          filename: 'image',
          declaredExtension: '.png',
          source: 'remote-url'
        },
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.png']
        }
      })
    ).rejects.toThrow('InvalidUploadFileType');
  });

  it('accepts custom opaque extension even when content has no stable magic', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('plain custom payload', 'utf8'),
        filename: 'data.dat',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.dat'],
          extensionRules: [
            {
              extension: '.dat',
              source: 'custom',
              verification: 'opaque'
            }
          ]
        }
      })
    ).resolves.toMatchObject({
      filename: 'data.dat',
      contentType: 'application/octet-stream',
      extension: '.dat',
      detectionSource: 'opaque-extension'
    });
  });

  it('accepts custom exe extension as opaque', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from([0, 1, 2, 3]),
        filename: 'tool.exe',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.exe'],
          extensionRules: [
            {
              extension: '.exe',
              source: 'custom',
              verification: 'opaque'
            }
          ]
        }
      })
    ).resolves.toMatchObject({
      filename: 'tool.exe',
      contentType: 'application/octet-stream',
      extension: '.exe',
      detectionSource: 'opaque-extension'
    });
  });

  it('accepts extensionless text when text fallback is allowed', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('plain text body', 'utf8'),
        filename: 'README',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.txt']
        }
      })
    ).resolves.toMatchObject({
      filename: 'README.txt',
      contentType: 'text/plain',
      extension: '.txt',
      detectionSource: 'text'
    });
  });

  it('rejects disallowed file extensions before content inspection', async () => {
    await expect(
      validateUploadFile({
        buffer: pngBuffer,
        filename: 'demo.png',
        uploadConstraints: {
          defaultContentType: 'image/png',
          allowedExtensions: ['.jpg', '.jpeg']
        }
      })
    ).rejects.toThrow('InvalidUploadFileType');
  });

  it('rejects fake image files without valid image content', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('not an image', 'utf8'),
        filename: 'demo.png',
        uploadConstraints: {
          defaultContentType: 'image/png',
          allowedExtensions: ['.png']
        }
      })
    ).rejects.toThrow('UploadFileTypeMismatch');
  });

  it('rejects PHP text content renamed as png', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('<?php echo "not an image"; ?>', 'utf8'),
        filename: 'sample.png',
        uploadConstraints: {
          defaultContentType: 'image/png',
          allowedExtensions: ['.txt', '.png']
        }
      })
    ).rejects.toThrow('UploadFileTypeMismatch');
  });

  it('accepts OOXML files even when detection falls back to zip container', async () => {
    await expect(
      validateUploadFile({
        buffer: docxBuffer,
        filename: 'demo.docx',
        uploadConstraints: {
          defaultContentType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        }
      })
    ).resolves.toMatchObject({
      filename: 'demo.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
  });

  it.each(['demo.doc', 'demo.wps', 'demo.xls', 'demo.ppt'])(
    'accepts legacy Office CFB content for %s',
    async (filename) => {
      await expect(
        validateUploadFile({
          buffer: cfbBuffer,
          filename,
          uploadConstraints: {
            allowedExtensions: [`.${filename.split('.').pop()}`]
          }
        })
      ).resolves.toMatchObject({
        filename,
        contentType: 'application/x-cfb',
        detectionSource: 'magic'
      });
    }
  );

  it('accepts a Word OOXML macro variant through the same document family', async () => {
    await expect(
      validateUploadFile({
        buffer: docxBuffer,
        filename: 'demo.docm',
        uploadConstraints: {
          allowedExtensions: ['.docm']
        }
      })
    ).resolves.toMatchObject({
      filename: 'demo.docm',
      extension: '.docm',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
  });

  it('accepts padded OOXML files once enough bytes are buffered', async () => {
    expect(getUploadInspectBytes('demo.docx')).toBeGreaterThan(8192);

    await expect(
      validateUploadFile({
        buffer: paddedDocxBuffer,
        filename: 'demo.docx',
        uploadConstraints: {
          defaultContentType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        }
      })
    ).resolves.toMatchObject({
      filename: 'demo.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
  });

  it('still rejects generic zip files renamed as docx', async () => {
    await expect(
      validateUploadFile({
        buffer: genericZipBuffer,
        filename: 'demo.docx',
        uploadConstraints: {
          defaultContentType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        }
      })
    ).rejects.toThrow('UploadFileTypeMismatch');
  });

  it('classifies text mentioning office markers as text rather than office-zip', async () => {
    for (const content of ['word/', 'word/document.xml', 'xl/', 'ppt/']) {
      const buffer = Buffer.from(content, 'utf8');
      const evidence = await detectUploadFileEvidence({ buffer });
      expect(evidence).toEqual({
        isTextLike: true,
        source: 'text'
      });

      await expect(
        validateUploadFile({
          buffer,
          filename: 'notes.txt',
          uploadConstraints: {
            allowedExtensions: ['.txt', '.md', '.docx', '.xlsx', '.pptx']
          }
        })
      ).resolves.toMatchObject({
        filename: 'notes.txt',
        extension: '.txt',
        contentType: 'text/plain',
        detectionSource: 'text'
      });
    }
  });

  it.each([
    { filename: 'fake.docx', content: 'word/', extension: '.docx' },
    { filename: 'fake.xlsx', content: 'xl/', extension: '.xlsx' },
    { filename: 'fake.pptx', content: 'ppt/', extension: '.pptx' }
  ])(
    'rejects plain text mentioning office markers when disguised as $extension',
    async ({ filename, content, extension }) => {
      await expect(
        validateUploadFile({
          buffer: Buffer.from(content, 'utf8'),
          filename,
          uploadConstraints: {
            allowedExtensions: [extension]
          }
        })
      ).rejects.toThrow('UploadFileTypeMismatch');
    }
  );

  it('does not rename extensionless text containing word/ to .docx', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.from('see word/ directory for details', 'utf8'),
        filename: 'README',
        uploadConstraints: {
          defaultContentType: 'application/octet-stream'
        }
      })
    ).resolves.toMatchObject({
      filename: 'README',
      contentType: 'application/octet-stream',
      detectionSource: 'fallback'
    });
  });

  it('detects padded OOXML content through the zip-magic marker branch', async () => {
    await expect(detectUploadFileEvidence({ buffer: paddedDocxBuffer })).resolves.toMatchObject({
      source: 'office-zip',
      officeExtension: '.docx',
      detectedMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });

    expect(detectOfficeDocumentMime({ buffer: paddedDocxBuffer })).toMatchObject({
      extension: '.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
  });

  it('accepts AVI when mime-types says video/x-msvideo but file-type says video/vnd.avi', async () => {
    const miniAvi = Buffer.alloc(12);
    miniAvi.write('RIFF', 0, 'ascii');
    miniAvi.writeUInt32LE(256, 4);
    miniAvi.write('AVI ', 8, 'ascii');

    await expect(
      validateUploadFile({
        buffer: miniAvi,
        filename: 'clip.avi',
        uploadConstraints: {
          defaultContentType: 'video/x-msvideo',
          allowedExtensions: ['.avi']
        }
      })
    ).resolves.toMatchObject({
      filename: 'clip.avi',
      contentType: 'video/vnd.avi'
    });
  });

  it('accepts MPEG when mime-types says video/mpeg but file-type says video/MP2P', async () => {
    const miniMpeg = Buffer.from([
      0, 0, 1, 0xba, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x01, 0xe0, 0x00, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
    ]);

    await expect(
      validateUploadFile({
        buffer: miniMpeg,
        filename: 'clip.mpeg',
        uploadConstraints: {
          defaultContentType: 'video/mpeg',
          allowedExtensions: ['.mpeg']
        }
      })
    ).resolves.toMatchObject({
      filename: 'clip.mpeg',
      contentType: 'video/MP2P'
    });
  });

  it('accepts MPEG-1 PS when mime-types says video/mpeg but file-type says video/MP1S', async () => {
    const mpeg1Ps = Buffer.alloc(32);
    mpeg1Ps[0] = 0;
    mpeg1Ps[1] = 0;
    mpeg1Ps[2] = 1;
    mpeg1Ps[3] = 0xba;
    mpeg1Ps[4] = 0x21;

    await expect(
      validateUploadFile({
        buffer: mpeg1Ps,
        filename: 'clip.mpeg',
        uploadConstraints: {
          defaultContentType: 'video/mpeg',
          allowedExtensions: ['.mpeg']
        }
      })
    ).resolves.toMatchObject({
      filename: 'clip.mpeg',
      contentType: 'video/MP1S'
    });
  });

  it('accepts M4A when mime-types says audio/mp4 but file-type says audio/x-m4a', async () => {
    const miniM4a = Buffer.alloc(32);
    miniM4a.write('ftyp', 4);
    miniM4a.write('M4A ', 8);

    await expect(
      validateUploadFile({
        buffer: miniM4a,
        filename: 'clip.m4a',
        uploadConstraints: {
          defaultContentType: 'audio/mp4',
          allowedExtensions: ['.m4a']
        }
      })
    ).resolves.toMatchObject({
      filename: 'clip.m4a',
      contentType: 'audio/x-m4a'
    });
  });

  it('rejects empty files instead of treating them as text', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.alloc(0),
        filename: 'notes.pdf',
        uploadConstraints: {
          allowedExtensions: datasetAllowedExtensions
        }
      })
    ).rejects.toThrow('EmptyUploadFile');
  });

  it('does not rename an empty extensionless file to txt', async () => {
    await expect(
      validateUploadFile({
        buffer: Buffer.alloc(0),
        filename: 'README',
        uploadConstraints: {
          allowedExtensions: ['.txt']
        }
      })
    ).rejects.toThrow('EmptyUploadFile');
  });

  it('rejects Office lock files before content inspection', async () => {
    await expect(
      validateUploadFile({
        buffer: cfbBuffer,
        filename: '~$report.docx',
        uploadConstraints: {
          allowedExtensions: datasetAllowedExtensions
        }
      })
    ).rejects.toThrow('InvalidUploadFileType');
  });
});
