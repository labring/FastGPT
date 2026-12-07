import { describe, expect, it } from 'vitest';
import { skillDebugFileSelectConfig } from '@fastgpt/global/core/ai/skill/constants';
import {
  createUploadPolicy,
  getUploadInspectBytes
} from '@fastgpt/service/common/s3/uploadPolicy/service';
import { createUploadExtensionRulesFromFileSelectConfig } from '@fastgpt/service/common/s3/uploadPolicy/utils';
import { getAllowedExtensionsFromFileSelectConfig } from '@fastgpt/service/common/s3/utils/uploadConstraints';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { validateUploadFile } from '@fastgpt/service/common/s3/validation/upload';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';

describe('createUploadPolicy', () => {
  it('uses the current scope to accept or reject the same mismatched bytes without bypassing the extension allowlist', async () => {
    const config = getTestInstanceConfig().security;
    const original = config.skipFileTypeCheck;
    const input = {
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      ),
      filename: 'owned.jpg',
      uploadConstraints: { allowedExtensions: ['.jpg'] }
    };
    try {
      config.skipFileTypeCheck = false;
      await expect(validateUploadFile(input)).rejects.toThrow(S3ErrEnum.uploadFileTypeMismatch);
      config.skipFileTypeCheck = true;
      await expect(validateUploadFile(input)).resolves.toMatchObject({
        filename: 'owned.jpg',
        contentType: 'image/jpeg'
      });
      await expect(validateUploadFile({ ...input, filename: 'owned.exe' })).rejects.toThrow(
        'InvalidUploadFileType'
      );
      config.skipFileTypeCheck = false;
      await expect(validateUploadFile(input)).rejects.toThrow(S3ErrEnum.uploadFileTypeMismatch);
    } finally {
      config.skipFileTypeCheck = original;
    }
  });

  it('does not reject missing extension and uses contentType as fallback hint', () => {
    expect(
      createUploadPolicy({
        hint: {
          filename: 'image',
          contentType: 'image/png'
        },
        uploadConstraints: {
          allowedExtensions: ['.png']
        }
      })
    ).toMatchObject({
      defaultContentType: 'image/png',
      allowedExtensions: ['.png'],
      fallbackExtension: '.png',
      allowMissingExtension: true
    });
  });

  it('keeps custom fileSelectConfig extensions as opaque rules', () => {
    const extensionRules = createUploadExtensionRulesFromFileSelectConfig({
      canSelectCustomFileExtension: true,
      customFileExtensionList: ['DAT']
    });

    expect(
      createUploadPolicy({
        hint: {
          filename: 'data.dat'
        },
        uploadConstraints: {
          allowedExtensions: ['.dat'],
          extensionRules
        }
      })
    ).toMatchObject({
      defaultContentType: 'application/octet-stream',
      allowedExtensions: ['.dat'],
      extensionRules: [
        {
          extension: '.dat',
          source: 'custom',
          verification: 'opaque'
        }
      ],
      fallbackExtension: '.dat'
    });
  });

  it('rejects Office lock filenames at presign', () => {
    expect(() =>
      createUploadPolicy({
        hint: { filename: '~$report.docx' },
        uploadConstraints: { allowedExtensions: ['.docx'] }
      })
    ).toThrow('InvalidUploadFileType');
  });

  it('builds compact unrestricted policies while preserving builtin verification and extensionless filenames', async () => {
    const baseConstraints = {
      allowedExtensions: getAllowedExtensionsFromFileSelectConfig(skillDebugFileSelectConfig),
      extensionRules: createUploadExtensionRulesFromFileSelectConfig(skillDebugFileSelectConfig),
      allowAnyFileType: true
    };
    const zipBuffer = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const utf16BomBuffer = Buffer.from([0xff, 0xfe, 0x46, 0x00, 0x52, 0x00]);

    // 1. 非内置后缀生成单条精简 opaque 规则，保持 8KB 嗅探窗口。
    const zipHint = { filename: 'demo.zip', contentType: 'application/zip' };
    const zipPolicy = createUploadPolicy({
      hint: zipHint,
      uploadConstraints: baseConstraints
    });
    expect(zipPolicy).toEqual({
      defaultContentType: 'application/octet-stream',
      allowedExtensions: ['.zip'],
      extensionRules: [{ extension: '.zip', source: 'custom', verification: 'opaque' }],
      fallbackExtension: '.zip'
    });
    expect(getUploadInspectBytes({ hint: zipHint, policy: zipPolicy })).toBe(8192);
    await expect(
      validateUploadFile({
        buffer: zipBuffer,
        filename: zipHint.filename,
        uploadPolicy: zipPolicy,
        fileHint: zipHint
      })
    ).resolves.toMatchObject({
      filename: 'demo.zip',
      contentType: 'application/octet-stream',
      extension: '.zip',
      detectionSource: 'opaque-extension',
      correctedFilename: false
    });

    // 2. declaredFilename 优先于 filename 决定后缀分支。
    expect(
      createUploadPolicy({
        hint: { filename: 'blob', declaredFilename: 'archive.zip' },
        uploadConstraints: baseConstraints
      })
    ).toEqual(zipPolicy);
    expect(
      createUploadPolicy({
        hint: { filename: 'archive.zip', declaredFilename: 'Dockerfile' },
        uploadConstraints: baseConstraints
      })
    ).toEqual({
      defaultContentType: 'application/octet-stream',
      allowMissingExtension: true,
      allowAnyFileType: true
    });

    // 3. 无后缀文件（Dockerfile / .env）无论携带文本 MIME、UTF-16 BOM 还是魔数均不误拒、不改名。
    for (const [filename, contentType, buffer] of [
      ['Dockerfile', 'text/plain', Buffer.from('FROM node:22-alpine\n', 'utf8')],
      ['Dockerfile', 'text/plain', utf16BomBuffer],
      ['Dockerfile', 'application/x-zip-compressed', zipBuffer],
      ['.env', 'text/plain', Buffer.from('API_KEY=demo\n', 'utf8')]
    ] as const) {
      const hint = { filename, contentType };
      const policy = createUploadPolicy({ hint, uploadConstraints: baseConstraints });
      expect(policy).toEqual({
        defaultContentType: 'application/octet-stream',
        allowMissingExtension: true,
        allowAnyFileType: true
      });
      await expect(
        validateUploadFile({
          buffer,
          filename,
          uploadPolicy: policy,
          fileHint: hint
        })
      ).resolves.toEqual({
        filename,
        contentType: 'application/octet-stream',
        extension: '',
        detectionSource: 'fallback',
        correctedFilename: false
      });
    }

    // 4. 命中内置白名单的后缀与 Office 锁文件仍保留原有安全拦截。
    const spoofedHint = { filename: 'spoofed.png', contentType: 'image/png' };
    const spoofedPolicy = createUploadPolicy({
      hint: spoofedHint,
      uploadConstraints: baseConstraints
    });
    await expect(
      validateUploadFile({
        buffer: zipBuffer,
        filename: spoofedHint.filename,
        uploadPolicy: spoofedPolicy,
        fileHint: spoofedHint
      })
    ).rejects.toThrow(S3ErrEnum.uploadFileTypeMismatch);
    expect(() =>
      createUploadPolicy({
        hint: { filename: '~$locked.zip' },
        uploadConstraints: baseConstraints
      })
    ).toThrow(S3ErrEnum.invalidUploadFileType);
  });
});

describe('getUploadInspectBytes', () => {
  it('uses larger window when policy allows extensionless OOXML upload', () => {
    expect(
      getUploadInspectBytes({
        hint: {
          filename: 'document'
        },
        policy: {
          defaultContentType: 'application/octet-stream',
          allowedExtensions: ['.docx']
        }
      })
    ).toBe(64 * 1024);
  });

  it.each(['document.doc', 'document.wps', 'sheet.xls', 'slides.ppt'])(
    'uses a larger inspection window for legacy Office upload %s',
    (filename) => {
      expect(
        getUploadInspectBytes({
          hint: { filename }
        })
      ).toBe(64 * 1024);
    }
  );

  it.each(['document.docm', 'sheet.xlsm', 'book.xlsb', 'slides.pptm', 'show.ppsx'])(
    'uses a larger inspection window for OOXML variant %s',
    (filename) => {
      expect(getUploadInspectBytes({ hint: { filename } })).toBe(64 * 1024);
    }
  );
});
