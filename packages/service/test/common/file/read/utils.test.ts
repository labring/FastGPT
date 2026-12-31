import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { createFastZipBuffer } from '@test/utils/fastZip';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { Readable } from 'node:stream';
import {
  createExternalHttpFileSource,
  createS3FileSource
} from '@fastgpt/service/common/file/read/source';

// 每个用例从完整默认快照开始，再指定解析服务及凭据。
(global as any).systemInstanceConfig = createDefaultInstanceConfig();

// Hoist all mock functions so they're available in vi.mock factories
const {
  mockReadRawContentFromBuffer,
  mockReadRawContentFromSource,
  mockAxiosHead,
  mockAxiosGet,
  mockAxiosPost,
  mockReadExternalFileBuffer,
  mockSomarkParsePDF,
  mockDoc2xParsePDF,
  mockTextinParsePDF,
  mockSangforParseDocument,
  mockUploadImage2S3Bucket,
  mockGetImageBuffer,
  mockCreatePdfParseUsage,
  mockEnv
} = vi.hoisted(() => ({
  mockReadRawContentFromBuffer: vi.fn(async ({ extension, buffer, encoding }: any) => {
    if (extension === 'txt') {
      return {
        rawText: buffer.toString(encoding || 'utf-8'),
        formatText: buffer.toString(encoding || 'utf-8')
      };
    }
    if (extension === 'xlsx') {
      return {
        rawText: 'q,a\nquestion,answer',
        formatText: '| q | a |',
        tableInfo: {
          sheetCount: 1,
          mergedCellCount: 0
        }
      };
    }
    return {
      rawText: `parsed-${extension}-content`,
      formatText: `parsed-${extension}-content`
    };
  }),
  mockReadRawContentFromSource: vi.fn().mockResolvedValue({
    rawText: 'source-content',
    formatText: 'source-content'
  }),
  mockAxiosHead: vi.fn(),
  mockAxiosGet: vi.fn(),
  mockAxiosPost: vi.fn(),
  mockReadExternalFileBuffer: vi.fn(),
  mockSomarkParsePDF: vi.fn().mockResolvedValue({
    pages: 2,
    text: 'somark-parsed-text'
  }),
  mockDoc2xParsePDF: vi.fn().mockResolvedValue({
    pages: 1,
    text: 'doc2x-parsed-text'
  }),
  mockTextinParsePDF: vi.fn().mockResolvedValue({
    pages: 1,
    text: 'textin-parsed-text'
  }),
  mockSangforParseDocument: vi.fn().mockResolvedValue({
    pages: 2,
    text: 'sangfor-parsed-text'
  }),
  mockUploadImage2S3Bucket: vi.fn().mockResolvedValue('https://s3.example.com/uploaded-image.png'),
  mockGetImageBuffer: vi.fn().mockResolvedValue({
    buffer: Buffer.from('image-bytes'),
    mime: 'image/png'
  }),
  mockCreatePdfParseUsage: vi.fn(),
  mockEnv: {
    _parseFileTimeoutSeconds: 600,
    get PARSE_FILE_TIMEOUT_SECONDS() {
      return this._parseFileTimeoutSeconds;
    },
    set PARSE_FILE_TIMEOUT_SECONDS(val: number) {
      this._parseFileTimeoutSeconds = val;
      if ((global as any).systemInstanceConfig?.performance?.parse) {
        (global as any).systemInstanceConfig.performance.parse.fileTimeoutSeconds = val;
      }
    },
    _documentParseProvider: '' as '' | 'sangfor',
    get DOCUMENT_PARSE_PROVIDER() {
      return this._documentParseProvider;
    },
    set DOCUMENT_PARSE_PROVIDER(val: '' | 'sangfor') {
      this._documentParseProvider = val;
      if ((global as any).systemInstanceConfig?.providers?.documentParse) {
        (global as any).systemInstanceConfig.providers.documentParse.provider = val || 'none';
      }
    },
    _sangforParseExtensions: 'pdf',
    get SANGFOR_PARSE_EXTENSIONS() {
      return this._sangforParseExtensions;
    },
    set SANGFOR_PARSE_EXTENSIONS(val: string) {
      this._sangforParseExtensions = val;
      if ((global as any).systemInstanceConfig?.providers?.documentParse?.sangfor) {
        (global as any).systemInstanceConfig.providers.documentParse.sangfor.extensions = val;
      }
    }
  }
}));

vi.mock('@fastgpt/service/worker/function', () => ({
  readRawContentFromBuffer: mockReadRawContentFromBuffer,
  readRawContentFromSource: mockReadRawContentFromSource
}));

vi.mock('@fastgpt/service/common/api/axios', () => ({
  axios: {
    head: mockAxiosHead,
    get: mockAxiosGet,
    post: mockAxiosPost
  },
  axiosWithoutSSRF: {
    post: mockAxiosPost
  }
}));

vi.mock('@fastgpt/service/common/file/read/external', () => ({
  readExternalFileBuffer: mockReadExternalFileBuffer
}));

vi.mock('@fastgpt/service/thirdProvider/doc2x', () => ({
  useDoc2xServer: vi.fn(() => ({
    parsePDF: mockDoc2xParsePDF
  }))
}));

vi.mock('@fastgpt/service/thirdProvider/somark', () => ({
  useSomarkServer: vi.fn(() => ({
    parsePDF: mockSomarkParsePDF
  }))
}));

vi.mock('@fastgpt/service/thirdProvider/textin', () => ({
  useTextinServer: vi.fn(() => ({
    parsePDF: mockTextinParsePDF
  }))
}));

vi.mock('@fastgpt/service/thirdProvider/sangfor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/thirdProvider/sangfor')>()),
  parseFromSangfor: mockSangforParseDocument
}));

vi.mock('@fastgpt/service/support/wallet/usage/controller', () => ({
  createPdfParseUsage: mockCreatePdfParseUsage
}));

vi.mock('@fastgpt/service/common/s3/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/s3/utils')>()),
  uploadImage2S3Bucket: mockUploadImage2S3Bucket
}));

vi.mock('@fastgpt/service/common/file/image/utils', () => ({
  getImageBuffer: mockGetImageBuffer
}));

vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: mockEnv
}));

import {
  readFileContentByBuffer,
  readFileContentBySource
} from '@fastgpt/service/common/file/read/utils';

const teamId = 'test-team-id';
const tmbId = 'test-tmb-id';

const setDocumentParseProvider = (
  provider: 'none' | 'customPdf' | 'somark' | 'textin' | 'doc2x' | 'sangfor'
) => {
  (global as any).systemInstanceConfig.providers.documentParse.provider = provider;
};

describe('readFileContentByBuffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (global as any).systemInstanceConfig = createDefaultInstanceConfig();
    (global as any).systemInstanceConfig.performance.parse.fileTimeoutSeconds = 600;
    (global as any).systemInstanceConfig.providers.documentParse.sangfor.extensions = 'pdf';
    (global as any).systemInstanceConfig.providers.documentParse.sangfor.url =
      'http://sangfor-parser.test/parse';
    (global as any).systemInstanceConfig.providers.documentParse.sangfor.key = 'sangfor-key';
    mockEnv.PARSE_FILE_TIMEOUT_SECONDS = 600;
    mockEnv.DOCUMENT_PARSE_PROVIDER = '';
    setDocumentParseProvider('customPdf');
    mockEnv.SANGFOR_PARSE_EXTENSIONS = 'pdf';
  });

  it('should parse a txt buffer', async () => {
    const buffer = Buffer.from('Hello from buffer');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'txt',
      buffer,
      encoding: 'utf-8'
    });

    expect(result.rawText).toBe('Hello from buffer');
    expect(mockReadRawContentFromBuffer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        extension: 'txt'
      })
    );
  });

  it('should preserve table information returned by the readFile worker', async () => {
    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'xlsx',
      buffer: Buffer.from('xlsx-content'),
      encoding: 'utf-8',
      getFormatText: false
    });

    expect(result).toEqual({
      rawText: 'q,a\nquestion,answer',
      tableInfo: {
        sheetCount: 1,
        mergedCellCount: 0
      }
    });
  });

  it('should use system parse for non-pdf files', async () => {
    const buffer = Buffer.from('markdown content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'md',
      buffer,
      encoding: 'utf-8'
    });

    expect(result.rawText).toBe('parsed-md-content');
  });

  it('should use system parse for pdf when customPdfParse is false', async () => {
    const buffer = Buffer.from('pdf content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer,
      encoding: 'utf-8',
      customPdfParse: false
    });

    expect(result.rawText).toBe('parsed-pdf-content');
  });

  it('rethrows unknown worker parse failures for formats outside the sangfor path', async () => {
    mockReadRawContentFromBuffer.mockRejectedValueOnce(new Error('unexpected worker crash'));

    await expect(
      readFileContentByBuffer({
        teamId,
        tmbId,
        extension: 'md',
        buffer: Buffer.from('md-content'),
        encoding: 'utf-8'
      })
    ).rejects.toThrow('unexpected worker crash');
  });

  it('rethrows unknown OFD worker parse failures without the sangfor fallback', async () => {
    mockReadRawContentFromBuffer.mockRejectedValueOnce(new Error('unexpected worker crash'));

    await expect(
      readFileContentByBuffer({
        teamId,
        tmbId,
        extension: 'ofd',
        buffer: Buffer.from('ofd-content'),
        encoding: 'utf-8'
      })
    ).rejects.toThrow('unexpected worker crash');
  });

  it('keeps mapped diagnosis errors from the worker untouched', async () => {
    const mapped = new Error('invalidParseFile');
    mapped.name = 'UserError';
    mockReadRawContentFromBuffer.mockRejectedValueOnce(mapped);

    await expect(
      readFileContentByBuffer({
        teamId,
        tmbId,
        extension: 'ofd',
        buffer: Buffer.from('ofd-content'),
        encoding: 'utf-8'
      })
    ).rejects.toThrow('invalidParseFile');
  });

  it('should use system parse for pdf when customPdfParse is true but no service configured', async () => {
    const buffer = Buffer.from('pdf content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer,
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('parsed-pdf-content');
  });

  it('should return formatText when getFormatText is true', async () => {
    const buffer = Buffer.from('content');

    mockReadRawContentFromBuffer.mockResolvedValueOnce({
      rawText: 'raw-text-with-|',
      formatText: '| escaped\\|cell |'
    });

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'txt',
      buffer,
      encoding: 'utf-8',
      getFormatText: true
    });

    expect(result.rawText).toBe('| escaped\\|cell |');
  });

  it('should return rawText when getFormatText is false', async () => {
    const buffer = Buffer.from('content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'txt',
      buffer,
      encoding: 'utf-8',
      getFormatText: false
    });

    expect(result.rawText).toBe('content');
  });

  it('should use custom URL service for pdf when configured', async () => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.com/parse',
      key: 'test-key',
      timeoutSeconds: 1200
    });

    mockAxiosPost.mockResolvedValueOnce({
      data: {
        pages: 3,
        markdown: 'custom-service-parsed-text'
      }
    });

    const buffer = Buffer.from('pdf content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer,
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('custom-service-parsed-text');
    expect(mockAxiosPost).toHaveBeenCalledWith(
      'http://custom-pdf-service.com/parse',
      expect.anything(),
      expect.objectContaining({ timeout: 1200000 })
    );
    expect(mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8')).toContain(
      'Content-Disposition: form-data; name="file"; filename="file.pdf"'
    );
  });

  it('should use Sangfor for a configured document type', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    mockEnv.SANGFOR_PARSE_EXTENSIONS = 'pdf,docx';
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://sangfor-parser.test/parse'
    });
    const buffer = Buffer.from('docx content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'docx',
      buffer,
      encoding: 'utf-8',
      customPdfParse: false
    });

    expect(result.rawText).toBe('sangfor-parsed-text');
    expect(mockSangforParseDocument).toHaveBeenCalledWith({
      fileBuffer: buffer,
      extension: 'docx',
      imageKeyOptions: undefined
    });
    expect(mockCreatePdfParseUsage).toHaveBeenCalledWith({
      teamId,
      tmbId,
      pages: 2,
      usageId: undefined
    });
  });

  it('should let Sangfor override the original PDF providers when enabled', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://sangfor-parser.test/parse',
      somarkApiKey: 'sk-test'
    });

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'PDF',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('sangfor-parsed-text');
    expect(mockSangforParseDocument).toHaveBeenCalled();
    expect(mockSomarkParsePDF).not.toHaveBeenCalled();
  });

  it('should not fall back to another parser when Sangfor fails', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    mockEnv.SANGFOR_PARSE_EXTENSIONS = 'docx';
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://sangfor-parser.test/parse'
    });
    mockSangforParseDocument.mockRejectedValueOnce(new Error('[sangfor] parse failed'));

    await expect(
      readFileContentByBuffer({
        teamId,
        tmbId,
        extension: 'docx',
        buffer: Buffer.from('docx content'),
        encoding: 'utf-8'
      })
    ).rejects.toThrow(CommonErrEnum.pdfParseFailed);

    expect(mockReadRawContentFromBuffer).not.toHaveBeenCalled();
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('uses configured Sangfor without a legacy custom parser URL', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    mockEnv.SANGFOR_PARSE_EXTENSIONS = 'docx';

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'docx',
      buffer: Buffer.from('docx'),
      encoding: 'utf-8'
    });

    expect(result.rawText).toBe('sangfor-parsed-text');
    expect(mockSangforParseDocument).toHaveBeenCalled();
    expect(mockReadRawContentFromBuffer).not.toHaveBeenCalled();
  });

  it('preserves structured Excel output when the extension is not selected', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'xlsx',
      buffer: Buffer.from('xlsx'),
      encoding: 'utf-8',
      getFormatText: false
    });
    expect(result.rawText).toBe('q,a\nquestion,answer');
    expect(result.tableInfo).toEqual({ sheetCount: 1, mergedCellCount: 0 });
    expect(mockSangforParseDocument).not.toHaveBeenCalled();
  });

  it('uses system parsing when Sangfor does not handle the extension', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    mockEnv.SANGFOR_PARSE_EXTENSIONS = 'docx';
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      somarkApiKey: 'sk-test'
    });
    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'PDF',
      buffer: Buffer.from('pdf'),
      encoding: 'utf-8',
      customPdfParse: true
    });
    expect(result.rawText).toBe('parsed-pdf-content');
    expect(mockSomarkParsePDF).not.toHaveBeenCalled();
    expect(mockSangforParseDocument).not.toHaveBeenCalled();
  });

  it('should report enhanced PDF usage to the caller without creating usage directly', async () => {
    // 计费价格与解析凭据来自同一份实例快照。
    (global as any).systemInstanceConfig.providers.documentParse.customPdf.price = 4;
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.com/parse'
    });
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        pages: 3,
        markdown: 'custom-service-parsed-text'
      }
    });
    const onPdfParseUsage = vi.fn();

    await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true,
      onPdfParseUsage
    });

    expect(onPdfParseUsage).toHaveBeenCalledWith({
      itemType: UsageItemTypeEnum.pdfParse,
      moduleName: 'account_usage:pdf_enhanced_parse',
      totalPoints: 12,
      pages: 3
    });
    expect(mockCreatePdfParseUsage).not.toHaveBeenCalled();
  });

  it('should upload custom URL service base64 and http markdown images with shared handler', async () => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.com/parse',
      key: 'test-key'
    });
    const expiredTime = new Date('2030-01-01T00:00:00.000Z');
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        pages: 3,
        markdown: [
          'base64 ![b](data:image/png;base64,iVBORw0KGgo=)',
          'http ![h](https://img.example.com/h.png)'
        ].join('\n')
      }
    });
    mockUploadImage2S3Bucket
      .mockResolvedValueOnce('dataset/ds1/file-parsed/base64.png')
      .mockResolvedValueOnce('dataset/ds1/file-parsed/http.png');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true,
      imageKeyOptions: {
        prefix: 'dataset/ds1/file-parsed',
        expiredTime
      }
    });

    expect(mockGetImageBuffer).toHaveBeenCalledWith('https://img.example.com/h.png');
    expect(mockUploadImage2S3Bucket).toHaveBeenNthCalledWith(
      1,
      'private',
      expect.objectContaining({
        base64Img: 'data:image/png;base64,iVBORw0KGgo=',
        uploadKey: expect.stringMatching(/^dataset\/ds1\/file-parsed\/.+\.png$/),
        mimetype: 'image/png',
        filename: expect.stringMatching(/\.png$/),
        expiredTime
      })
    );
    expect(mockUploadImage2S3Bucket).toHaveBeenNthCalledWith(
      2,
      'private',
      expect.objectContaining({
        buffer: Buffer.from('image-bytes'),
        uploadKey: expect.stringMatching(/^dataset\/ds1\/file-parsed\/.+\.png$/),
        mimetype: 'image/png',
        filename: expect.stringMatching(/\.png$/),
        expiredTime
      })
    );
    expect(result.rawText).toContain('![b](dataset/ds1/file-parsed/base64.png)');
    expect(result.rawText).toContain('![h](dataset/ds1/file-parsed/http.png)');
  });

  it('should use textin service for pdf when textinAppId is configured', async () => {
    setDocumentParseProvider('textin');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      textinAppId: 'app-id',
      textinSecretCode: 'secret'
    });

    const buffer = Buffer.from('pdf content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer,
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('textin-parsed-text');
  });

  it('should use SoMark service for pdf when somarkApiKey is configured', async () => {
    setDocumentParseProvider('somark');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      somarkApiKey: 'sk-test'
    });

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(mockSomarkParsePDF).toHaveBeenCalledWith(Buffer.from('pdf content'));
    expect(result.rawText).toBe('somark-parsed-text');
  });

  it('should upload SoMark markdown images with the shared image handler', async () => {
    setDocumentParseProvider('somark');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      somarkApiKey: 'sk-test'
    });
    mockSomarkParsePDF.mockResolvedValueOnce({
      pages: 2,
      text: 'image ![img](https://somark.ai/image.png)'
    });

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true,
      imageKeyOptions: {
        prefix: 'dataset/ds1/file-parsed'
      }
    });

    expect(mockGetImageBuffer).toHaveBeenCalledWith('https://somark.ai/image.png');
    expect(result.rawText).toContain('https://s3.example.com/uploaded-image.png');
  });

  it('should pass Textin image upload handler when imageKeyOptions is provided', async () => {
    setDocumentParseProvider('textin');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      textinAppId: 'app-id',
      textinSecretCode: 'secret'
    });
    const expiredTime = new Date('2030-01-01T00:00:00.000Z');

    await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true,
      imageKeyOptions: {
        prefix: 'dataset/ds1/file-parsed',
        expiredTime
      }
    });

    const [, options] = mockTextinParsePDF.mock.calls.at(-1)!;
    expect(options.uploadImage).toBeInstanceOf(Function);

    const uploadResult = await options.uploadImage({
      type: 'base64',
      mime: 'image/png',
      base64: 'iVBORw0KGgo=',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo='
    });

    expect(uploadResult).toEqual({
      key: 'https://s3.example.com/uploaded-image.png'
    });
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith('private', {
      base64Img: 'data:image/png;base64,iVBORw0KGgo=',
      uploadKey: expect.stringMatching(/^dataset\/ds1\/file-parsed\/.+\.png$/),
      mimetype: 'image/png',
      filename: expect.stringMatching(/\.png$/),
      expiredTime
    });

    mockUploadImage2S3Bucket.mockClear();
    const httpUploadResult = await options.uploadImage({
      type: 'http',
      url: 'https://textin.example.com/image.png',
      mime: 'image/png',
      buffer: Buffer.from('image-bytes')
    });

    expect(httpUploadResult).toEqual({
      key: 'https://s3.example.com/uploaded-image.png'
    });
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith('private', {
      buffer: Buffer.from('image-bytes'),
      uploadKey: expect.stringMatching(/^dataset\/ds1\/file-parsed\/.+\.png$/),
      mimetype: 'image/png',
      filename: expect.stringMatching(/\.png$/),
      expiredTime
    });
  });

  it('should use doc2x service for pdf when doc2xKey is configured', async () => {
    setDocumentParseProvider('doc2x');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      doc2xKey: 'doc2x-api-key'
    });

    const buffer = Buffer.from('pdf content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer,
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('doc2x-parsed-text');
  });

  it('dispatches by the selected documentParse provider instead of the legacy fixed order', async () => {
    const snapshot = createDefaultInstanceConfig() as any;
    snapshot.providers.documentParse.provider = 'doc2x';
    (global as any).systemInstanceConfig = snapshot;
    // 旧 custom URL 仍然存在，但管理员已选中 doc2x：不能再被 custom 抢占
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://old-custom.test/parse',
      doc2xKey: 'doc2x-api-key'
    });

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('doc2x-parsed-text');
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('should pass Doc2x image upload handler when imageKeyOptions is provided', async () => {
    setDocumentParseProvider('doc2x');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      doc2xKey: 'doc2x-api-key'
    });
    const expiredTime = new Date('2030-01-01T00:00:00.000Z');

    await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true,
      imageKeyOptions: {
        prefix: 'dataset/ds1/file-parsed',
        expiredTime
      }
    });

    const [, options] = mockDoc2xParsePDF.mock.calls.at(-1)!;
    expect(options.uploadImage).toBeInstanceOf(Function);

    const uploadResult = await options.uploadImage({
      type: 'http',
      url: 'https://doc2x.example.com/image.png',
      mime: 'image/png',
      buffer: Buffer.from('image-bytes')
    });

    expect(uploadResult).toEqual({
      key: 'https://s3.example.com/uploaded-image.png'
    });
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith('private', {
      buffer: Buffer.from('image-bytes'),
      uploadKey: expect.stringMatching(/^dataset\/ds1\/file-parsed\/.+\.png$/),
      mimetype: 'image/png',
      filename: expect.stringMatching(/\.png$/),
      expiredTime
    });

    mockUploadImage2S3Bucket.mockClear();
    const base64UploadResult = await options.uploadImage({
      type: 'base64',
      mime: 'image/png',
      base64: 'iVBORw0KGgo=',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo='
    });

    expect(base64UploadResult).toEqual({
      key: 'https://s3.example.com/uploaded-image.png'
    });
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith('private', {
      base64Img: 'data:image/png;base64,iVBORw0KGgo=',
      uploadKey: expect.stringMatching(/^dataset\/ds1\/file-parsed\/.+\.png$/),
      mimetype: 'image/png',
      filename: expect.stringMatching(/\.png$/),
      expiredTime
    });
  });

  it('should reject when custom URL service returns error', async () => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.com/parse'
    });

    mockAxiosPost.mockResolvedValueOnce({
      data: {
        pages: 0,
        markdown: '',
        error: 'Parse failed'
      }
    });

    const buffer = Buffer.from('pdf content');

    await expect(
      readFileContentByBuffer({
        teamId,
        tmbId,
        extension: 'pdf',
        buffer,
        encoding: 'utf-8',
        customPdfParse: true
      })
    ).rejects.toBe('Parse failed');
  });

  it('should fallback to system parse when custom URL service url is empty', async () => {
    setDocumentParseProvider('none');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, { url: '' });

    const buffer = Buffer.from('pdf content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer,
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('parsed-pdf-content');
  });

  it('should upload custom service markdown base64 images when imageKeyOptions is provided', async () => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.com/parse'
    });
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        pages: 1,
        markdown: 'text with ![img](data:image/png;base64,iVBORw0KGgo=)'
      }
    });

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true,
      imageKeyOptions: {
        prefix: 'test/prefix'
      }
    });

    expect(result.rawText).toContain('https://s3.example.com/uploaded-image.png');
    expect(result.rawText).not.toContain('data:image/png;base64');
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith(
      'private',
      expect.objectContaining({
        base64Img: 'data:image/png;base64,iVBORw0KGgo=',
        uploadKey: expect.stringMatching(/^test\/prefix\/.+\.png$/),
        mimetype: 'image/png',
        filename: expect.stringMatching(/\.png$/)
      })
    );
  });

  it('should remove custom service markdown base64 images when imageKeyOptions is not provided', async () => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.com/parse'
    });
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        pages: 1,
        markdown: 'text with ![img](data:image/png;base64,iVBORw0KGgo=)'
      }
    });

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'pdf',
      buffer: Buffer.from('pdf content'),
      encoding: 'utf-8',
      customPdfParse: true
    });

    expect(result.rawText).toBe('text with');
    expect(result.rawText).not.toContain('data:image/png;base64');
  });
  it('应将大写扩展名归一化为小写后再传给解析器（#6996）', async () => {
    const buffer = Buffer.from('pdf content');

    const result = await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'PDF',
      buffer,
      encoding: 'utf-8'
    });

    // 解析器应收到小写扩展名，从而命中对应分支而非报 "not supported"
    expect(mockReadRawContentFromBuffer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        extension: 'pdf'
      })
    );
    expect(result.rawText).toBe('parsed-pdf-content');
  });

  it('应将混合大小写扩展名归一化为小写', async () => {
    const buffer = Buffer.from('docx content');

    await readFileContentByBuffer({
      teamId,
      tmbId,
      extension: 'Docx',
      buffer,
      encoding: 'utf-8'
    });

    expect(mockReadRawContentFromBuffer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        extension: 'docx'
      })
    );
  });
});

describe('readFileContentBySource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (global as any).systemInstanceConfig = createDefaultInstanceConfig();
    (global as any).systemInstanceConfig.performance.parse.fileTimeoutSeconds = 600;
    (global as any).systemInstanceConfig.providers.documentParse.sangfor.extensions = 'pdf';
    (global as any).systemInstanceConfig.providers.documentParse.sangfor.url =
      'http://sangfor-parser.test/parse';
    (global as any).systemInstanceConfig.providers.documentParse.sangfor.key = 'sangfor-key';
    mockEnv.DOCUMENT_PARSE_PROVIDER = '';
    setDocumentParseProvider('customPdf');
    mockEnv.SANGFOR_PARSE_EXTENSIONS = 'pdf';
    mockReadRawContentFromSource.mockResolvedValue({
      rawText: 'source-content',
      formatText: 'source-content'
    });
  });

  it.each([
    ['Annual Report 2026.pdf', 'Annual Report 2026.pdf'],
    ['广州环际云计算有限公司商标驳回通知书.PDF', '广州环际云计算有限公司商标驳回通知书.pdf'],
    ['Annual.Report.2026.Pdf', 'Annual.Report.2026.pdf']
  ])('自定义解析请求保留文件名主体并统一使用小写后缀：%s', async (filename, expectedFilename) => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.test/parse'
    });
    mockAxiosPost.mockResolvedValueOnce({
      data: { pages: 1, markdown: 'parsed-content' }
    });
    const buffer = Buffer.from('pdf-content');
    const source = createS3FileSource({
      sizeBytes: buffer.length,
      metadata: { filename },
      getStream: async () => Readable.from([buffer])
    });

    await expect(
      readFileContentBySource({ teamId, tmbId, source, customPdfParse: true })
    ).resolves.toMatchObject({ rawText: 'parsed-content', sourceMetadata: { filename } });

    const multipart = mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8');
    expect(multipart).toContain(
      'Content-Disposition: form-data; name="file"; filename="' + expectedFilename + '"'
    );
    expect(multipart).toContain('Content-Type: application/pdf');
    expect(multipart).toContain('pdf-content');
  });

  it.each([undefined, '', ' \t ', '.', '..', '.pdf', '.bin'])(
    '来源缺少文件名或仅含纯点/裸后缀时回退默认名称（%s）',
    async (filename) => {
      Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
        url: 'http://custom-pdf-service.test/parse'
      });
      mockAxiosPost.mockResolvedValueOnce({ data: { pages: 1, markdown: 'parsed-content' } });
      const buffer = Buffer.from('pdf-content');
      const source = createS3FileSource({
        sizeBytes: buffer.length,
        metadata: { filename, extension: 'pdf' },
        getStream: async () => Readable.from([buffer])
      });

      await readFileContentBySource({ teamId, tmbId, source, customPdfParse: true });

      expect(mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8')).toContain(
        'Content-Disposition: form-data; name="file"; filename="file.pdf"'
      );
    }
  );

  it.each(['年度报表', '年度报表.'])('来源原名没有有效后缀时补全格式（%s）', async (filename) => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.test/parse'
    });
    mockAxiosPost.mockResolvedValueOnce({ data: { pages: 1, markdown: 'parsed-content' } });
    const buffer = Buffer.from('pdf-content');
    const source = createS3FileSource({
      sizeBytes: buffer.length,
      metadata: { filename, contentType: 'application/pdf' },
      getStream: async () => Readable.from([buffer])
    });

    await readFileContentBySource({ teamId, tmbId, source, customPdfParse: true });

    expect(mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8')).toContain(
      'Content-Disposition: form-data; name="file"; filename="年度报表.pdf"'
    );
  });

  it.each([
    ['folder/"report"\r\n.pdf', 'folder__report___.pdf'],
    ['folder\\report.pdf', 'folder_report.pdf']
  ])('文件名不会破坏 multipart 请求头（%s）', async (filename, expectedFilename) => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.test/parse'
    });
    mockAxiosPost.mockResolvedValueOnce({ data: { pages: 1, markdown: 'parsed-content' } });
    const buffer = Buffer.from('pdf-content');
    const source = createS3FileSource({
      sizeBytes: buffer.length,
      metadata: { filename, extension: 'pdf' },
      getStream: async () => Readable.from([buffer])
    });

    await readFileContentBySource({ teamId, tmbId, source, customPdfParse: true });

    expect(mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8')).toContain(
      'Content-Disposition: form-data; name="file"; filename="' + expectedFilename + '"\r\n'
    );
  });

  it('自定义解析请求以物化格式修正来源文件名后缀', async () => {
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf-service.test/parse'
    });
    mockAxiosPost.mockResolvedValueOnce({ data: { pages: 1, markdown: 'parsed-content' } });
    const buffer = Buffer.from('pdf-content');
    const source = createS3FileSource({
      sizeBytes: buffer.length,
      metadata: { filename: 'Annual Report 2026.txt', extension: 'pdf' },
      getStream: async () => Readable.from([buffer])
    });

    await readFileContentBySource({ teamId, tmbId, source, customPdfParse: true });

    const multipart = mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8');
    expect(multipart).toContain(
      'Content-Disposition: form-data; name="file"; filename="Annual Report 2026.pdf"'
    );
    expect(multipart).toContain('Content-Type: application/pdf');
  });

  it.each([
    ["attachment; filename*=UTF-8''" + encodeURIComponent('年度财务报表.pdf'), '年度财务报表.pdf'],
    ['attachment; filename="report.pdf "', 'report.pdf'],
    [
      "attachment; filename*=UTF-8''" + encodeURIComponent(' \t年度财务 报表.PDF \t'),
      '年度财务 报表.pdf'
    ]
  ])(
    '自定义解析请求规范化 HTTP 下载返回的真实文件名（%s）',
    async (contentDisposition, filename) => {
      Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
        url: 'http://custom-pdf-service.test/parse'
      });
      mockAxiosPost.mockResolvedValueOnce({ data: { pages: 1, markdown: 'parsed-content' } });
      mockReadExternalFileBuffer.mockResolvedValueOnce({
        buffer: Buffer.from('pdf-content'),
        contentType: 'application/pdf',
        contentDisposition
      });
      const source = createExternalHttpFileSource({
        url: 'https://example.com/download',
        maxSizeBytes: 1024,
        metadata: { filename: 'download.pdf' }
      });

      await readFileContentBySource({ teamId, tmbId, source, customPdfParse: true });

      expect(mockReadExternalFileBuffer).toHaveBeenCalledTimes(1);
      expect(mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8')).toContain(
        'Content-Disposition: form-data; name="file"; filename="' + filename + '"'
      );
      expect(mockAxiosPost.mock.calls[0][1].getBuffer().toString('utf-8')).toContain(
        'Content-Type: application/pdf'
      );
    }
  );

  it.each([
    ['file.xlsx', 'xlsx'],
    ['file.csv', 'csv']
  ])(
    'keeps unselected sources in the worker without materializing them (%s)',
    async (filename, extension) => {
      mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
      const source = {
        kind: 's3' as const,
        sizeBytes: 10,
        metadata: { filename },
        materialize: vi.fn()
      };
      await readFileContentBySource({ teamId, tmbId, source, caller: 'chat' });
      expect(mockReadRawContentFromSource).toHaveBeenCalledWith({
        caller: 'chat',
        extension,
        source,
        imageKeyOptions: undefined
      });
      expect(source.materialize).not.toHaveBeenCalled();
      expect(mockSangforParseDocument).not.toHaveBeenCalled();
    }
  );

  it('selects Sangfor from declared source metadata', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    mockEnv.SANGFOR_PARSE_EXTENSIONS = '.PDF';
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://sangfor-parser.test/parse'
    });
    const materialized = {
      buffer: Buffer.from('pdf-content'),
      metadata: { filename: 'file.PDF' }
    };
    const source = {
      kind: 's3' as const,
      sizeBytes: 10,
      metadata: { filename: 'file.PDF' },
      materialize: vi.fn().mockResolvedValue(materialized)
    };
    await expect(readFileContentBySource({ teamId, tmbId, source })).resolves.toMatchObject({
      rawText: 'sangfor-parsed-text'
    });
    expect(source.materialize).toHaveBeenCalledTimes(1);
    expect(mockSangforParseDocument).toHaveBeenCalledWith({
      fileBuffer: materialized.buffer,
      extension: 'pdf',
      imageKeyOptions: undefined
    });
    expect(mockReadRawContentFromSource).not.toHaveBeenCalled();
  });

  it('forceSystemParse 绕过 Sangfor 路由，保留 worker 的结构化产物', async () => {
    mockEnv.DOCUMENT_PARSE_PROVIDER = 'sangfor';
    mockEnv.SANGFOR_PARSE_EXTENSIONS = 'xlsx,csv';
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://sangfor-parser.test/parse'
    });
    mockReadRawContentFromSource.mockResolvedValueOnce({
      rawText: 'q,a\nquestion,answer',
      tableInfo: { sheetCount: 1, mergedCellCount: 0 }
    });
    const source = {
      kind: 's3' as const,
      sizeBytes: 10,
      metadata: { filename: 'file.xlsx' },
      materialize: vi.fn()
    };

    await expect(
      readFileContentBySource({ teamId, tmbId, source, forceSystemParse: true })
    ).resolves.toMatchObject({
      rawText: 'q,a\nquestion,answer',
      tableInfo: { sheetCount: 1, mergedCellCount: 0 }
    });
    expect(mockSangforParseDocument).not.toHaveBeenCalled();
    expect(mockReadRawContentFromSource).toHaveBeenCalledWith({
      extension: 'xlsx',
      source,
      imageKeyOptions: undefined
    });
    expect(source.materialize).not.toHaveBeenCalled();
  });

  it('系统解析直接把轻量 source 交给 worker，不在入口提前物化', async () => {
    const source = {
      kind: 's3' as const,
      sizeBytes: 10,
      metadata: { filename: 'file.txt' },
      materialize: vi.fn()
    };

    await expect(readFileContentBySource({ teamId, tmbId, source })).resolves.toEqual({
      rawText: 'source-content',
      tableInfo: undefined
    });
    expect(source.materialize).not.toHaveBeenCalled();
    expect(mockReadRawContentFromSource).toHaveBeenCalledWith({
      extension: 'txt',
      source,
      imageKeyOptions: undefined
    });
  });

  it('显式关闭 getFormatText 时将其透传给 worker，避免 CSV 额外生成 Markdown 表格', async () => {
    const source = {
      kind: 's3' as const,
      sizeBytes: 12,
      metadata: { filename: 'data.csv', extension: 'csv' },
      materialize: vi.fn()
    };

    await readFileContentBySource({ teamId, tmbId, source, getFormatText: false });

    expect(mockReadRawContentFromSource).toHaveBeenCalledWith({
      extension: 'csv',
      source,
      imageKeyOptions: undefined,
      getFormatText: false
    });
  });

  it('启用自定义 PDF Provider 时只在调用 Provider 前物化 source', async () => {
    setDocumentParseProvider('somark');
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      somarkApiKey: 'key',
      price: 1
    });
    const source = {
      kind: 's3' as const,
      sizeBytes: 3,
      metadata: { filename: 'file.pdf' },
      materialize: vi.fn().mockResolvedValue({
        buffer: Buffer.from('pdf'),
        metadata: { filename: 'file.pdf' }
      })
    };

    await expect(
      readFileContentBySource({ teamId, tmbId, source, customPdfParse: true })
    ).resolves.toMatchObject({ rawText: 'somark-parsed-text' });
    expect(source.materialize).toHaveBeenCalledTimes(1);
    expect(mockReadRawContentFromSource).not.toHaveBeenCalled();
    expect(mockSomarkParsePDF).toHaveBeenCalledWith(Buffer.from('pdf'));
  });

  it('维护者验收：HEAD 有效后缀/302 零探测 GET 直进增强；无后缀 PDF/download.php/S3 前置定型；未决包前置拦截', async () => {
    getTestInstanceConfig().providers.documentParse.customPdf.url = 'http://custom-pdf.test/parse';
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n'), Buffer.alloc(16384, 0x20)]);
    const oct = { 'content-type': 'application/octet-stream' };
    const res = (h: Record<string, string>, o: { b?: Buffer; s?: number; u?: string } = {}) => ({
      headers: h,
      data: Readable.from([o.b ?? Buffer.alloc(0)]),
      status: o.s ?? 200,
      ...(o.u ? { config: { url: o.u } } : {})
    });
    const r206 = (b: Buffer, u?: string) =>
      res(
        { ...oct, 'content-range': `bytes 0-8191/${b.length}` },
        { b: b.subarray(0, 8192), s: 206, u }
      );
    const stats = () =>
      [
        mockAxiosHead,
        mockAxiosGet,
        mockReadExternalFileBuffer,
        mockAxiosPost,
        mockReadRawContentFromSource
      ].map((fn) => fn.mock.calls.length);
    const httpSrc = (url: string, filename: string) =>
      createExternalHttpFileSource({ url, maxSizeBytes: 1 << 20, metadata: { filename } });
    const parse = (source: Parameters<typeof readFileContentBySource>[0]['source']) =>
      readFileContentBySource({ teamId, tmbId, source, customPdfParse: true });

    // 1. HEAD 带 report.pdf（CD/302）→ 0 GET；无后缀/download.php/伪后缀/302→b03d.bin → ≤8 KiB 探测；下载返回不同文件名(renamed.docx/b03d.bin)仍锁定 pdf 进增强（0 Worker）。
    const cd = 'attachment; filename="report.pdf"';
    const r302 = 'https://cdn.example.com/files/report.pdf';
    const binUrl = 'https://cdn.example.com/objects/b03d.bin';
    const renamedCd = 'attachment; filename="renamed.docx"';
    const cdH = res({ ...oct, 'content-disposition': cd });
    const r302H = res(oct, { u: r302 });
    const binH = res(oct, { u: binUrl });
    for (const [h, g, u, fn, m, want] of [
      [cdH, undefined, 'https://e.com/o', 'manual', { contentDisposition: cd }, 'report.pdf'],
      [r302H, undefined, 'https://e.com/o', 'manual', { finalUrl: r302 }, 'report.pdf'],
      [
        res(oct),
        r206(pdf),
        'https://e.com/no-ext',
        'manual',
        { contentDisposition: renamedCd },
        'renamed.pdf'
      ],
      [res(oct), r206(pdf), 'https://e.com/download.php', 'download.php', {}, ''],
      [res(oct), r206(pdf), 'https://e.com/1.%20需求', '1. 需求', {}, ''],
      [binH, r206(pdf, binUrl), 'https://e.com/file/123', '123', { finalUrl: binUrl }, 'b03d.pdf']
    ] as const) {
      vi.clearAllMocks();
      mockAxiosHead.mockResolvedValueOnce(h);
      if (g) mockAxiosGet.mockResolvedValueOnce(g);
      mockReadExternalFileBuffer.mockResolvedValueOnce({
        buffer: pdf,
        contentType: oct['content-type'],
        ...m
      });
      mockAxiosPost.mockResolvedValueOnce({ data: { pages: 1, markdown: 'enhanced' } });
      expect([(await parse(httpSrc(u, fn))).rawText, stats()]).toEqual([
        'enhanced',
        [1, g ? 1 : 0, 1, 1, 0]
      ]);
      if (want) {
        const form = mockAxiosPost.mock.calls[0][1].getBuffer().toString();
        expect([
          form.includes(`filename="${want}"`),
          form.includes('Content-Type: application/pdf')
        ]).toEqual([true, true]);
      }
    }
    // 2. 私有 S3 无后缀 PDF（customPdf 与 Sangfor 均 0 Worker，下载返回不同文件名仍锁定 pdf）与 DOCX/TXT/标准 XLSX（带具体后缀入 Worker）。
    const s3Ranges: Array<{ start: number; end: number } | undefined> = [];
    const s3Of = (buf: Buffer) =>
      createS3FileSource({
        sizeBytes: buf.length,
        metadata: { filename: 'opaque', contentType: oct['content-type'] },
        getStream: async (_s, r) => (
          s3Ranges.push(r),
          Readable.from([r ? buf.subarray(r.start, r.end + 1) : buf])
        )
      });
    vi.clearAllMocks();
    mockAxiosPost.mockResolvedValueOnce({ data: { pages: 1, markdown: 's3-pdf' } });
    expect([(await parse(s3Of(pdf))).rawText, s3Ranges, stats().slice(3)]).toEqual([
      's3-pdf',
      [{ start: 0, end: 8191 }, undefined],
      [1, 0]
    ]);
    vi.clearAllMocks();
    Object.assign(mockEnv, { DOCUMENT_PARSE_PROVIDER: 'sangfor', SANGFOR_PARSE_EXTENSIONS: 'pdf' });
    mockAxiosHead.mockResolvedValueOnce(res(oct));
    mockAxiosGet.mockResolvedValueOnce(r206(pdf));
    mockReadExternalFileBuffer.mockResolvedValueOnce({
      buffer: pdf,
      contentType: oct['content-type'],
      contentDisposition: renamedCd
    });
    expect([
      (await parse(httpSrc('https://e.com/no-ext', 'manual'))).rawText,
      mockSangforParseDocument.mock.calls[0]?.[0]?.extension,
      stats()[4]
    ]).toEqual(['sangfor-parsed-text', 'pdf', 0]);
    const zip = (es: [string, string | Buffer][]) =>
      createFastZipBuffer(es.map(([p, content]) => ({ path: p, content, compression: 'STORE' })));
    const pad = Buffer.alloc(12288, 0x61);
    const xCt =
      '<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>';
    const docx = zip([
      ['[Content_Types].xml', '<T/>'],
      ['word/document.xml', '<w/>']
    ]);
    const xlsx = zip([
      ['[Content_Types].xml', xCt],
      ['_rels/.rels', '<R/>'],
      ['xl/workbook.xml', '<w/>'],
      ['p/b', pad]
    ]);
    Object.assign(mockEnv, { DOCUMENT_PARSE_PROVIDER: '', SANGFOR_PARSE_EXTENSIONS: '' });
    for (const [buf, ext] of [
      [docx, 'docx'],
      [Buffer.from('hello world '.repeat(1000)), 'txt'],
      [xlsx, 'xlsx']
    ] as const) {
      vi.clearAllMocks();
      await parse(s3Of(buf));
      expect([mockReadRawContentFromSource.mock.calls[0][0].extension, stats().slice(3)]).toEqual([
        ext,
        [0, 1]
      ]);
    }
    // 3. 截断大 ZIP / 随机二进制（含 302→b03d.bin）/ 无 probeExtension：前置拦截，0 整包 / 0 customPdf / 0 Sangfor / 0 Worker。
    const bigZip = zip([
      ['p/b', pad],
      ['word/document.xml', '<w/>']
    ]);
    const unprobed = {
      kind: 's3' as const,
      sizeBytes: 10,
      metadata: { filename: 'unknown' },
      materialize: vi.fn()
    };
    const randBin = Buffer.from([0, 1, 2, 3, 255]);
    const binRandG = res(oct, { b: randBin, u: binUrl });
    for (const [h, g, src, sf] of [
      [res(oct), r206(bigZip), httpSrc('https://e.com/z', 'z'), true],
      [res(oct), res(oct, { b: randBin }), httpSrc('https://e.com/b', 'b'), false],
      [res(oct, { u: binUrl }), binRandG, httpSrc('https://e.com/file/123', '123'), false],
      [undefined, undefined, unprobed, false]
    ] as const) {
      vi.clearAllMocks();
      Object.assign(
        mockEnv,
        sf
          ? { DOCUMENT_PARSE_PROVIDER: 'sangfor', SANGFOR_PARSE_EXTENSIONS: 'pdf,docx' }
          : { DOCUMENT_PARSE_PROVIDER: '', SANGFOR_PARSE_EXTENSIONS: '' }
      );
      if (h && g) {
        mockAxiosHead.mockResolvedValueOnce(h);
        mockAxiosGet.mockResolvedValueOnce(g);
      }
      await expect(parse(src)).rejects.toThrow('Unable to determine a supported file extension');
      expect([...stats().slice(2), mockSangforParseDocument.mock.calls.length]).toEqual([
        0, 0, 0, 0
      ]);
    }
    // 4. UTF-16 LE BOM / <?xml / HEAD text/xml / 302→b03d.bin 纯文本前置定型 txt 显式入 Worker。
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello utf16', 'utf16le')]);
    const binTxt = Buffer.from('plain text body\n', 'utf8');
    for (const [headH, b, u] of [
      [oct, utf16, undefined],
      [oct, Buffer.from('<?xml version="1.0"?><r/>'), undefined],
      [{ 'content-type': 'text/xml' }, undefined, undefined],
      [oct, binTxt, binUrl]
    ] as const) {
      vi.clearAllMocks();
      mockAxiosHead.mockResolvedValueOnce(res(headH, { u }));
      if (b) mockAxiosGet.mockResolvedValueOnce(res(oct, { b, u }));
      await parse(httpSrc(u ? 'https://e.com/file/123' : 'https://e.com/t', u ? '123' : 'note'));
      expect(mockReadRawContentFromSource.mock.calls[0][0].extension).toBe('txt');
    }
  });
});
