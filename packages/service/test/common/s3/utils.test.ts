import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import { addHours } from 'date-fns';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { StorageObjectKeySchema } from '@fastgpt/service/common/s3/contracts/type';

const { s3TtlRepoOverrides, mockPrivateUploadObject } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<Pick<S3TtlRepository, 'create'>>;
    mockPrivateUploadObject: ReturnType<typeof vi.fn>;
  } => ({
    s3TtlRepoOverrides: {},
    mockPrivateUploadObject: vi.fn()
  })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'S3TtlRepository',
    overrides: s3TtlRepoOverrides
  });
});

vi.mock('@fastgpt/service/common/s3/buckets/private', () => ({
  S3PrivateBucket: class {
    bucketName = 'fastgpt-private';
    client = {
      uploadObject: mockPrivateUploadObject
    };
  }
}));

vi.resetModules();

const [
  stringTools,
  {
    encodeS3ObjectKey,
    isS3ObjectKey,
    getFileS3Key,
    readStreamToBuffer,
    uploadImage2S3Bucket
  }
] = await Promise.all([
  import('@fastgpt/global/common/string/tools'),
  import('@fastgpt/service/common/s3/utils')
]);

describe('uploadImage2S3Bucket', () => {
  afterEach(() => {
    resetDalRepoOverrides(s3TtlRepoOverrides);
    mockPrivateUploadObject.mockReset();
    vi.restoreAllMocks();
  });

  it('does not transform the upload key schema value', () => {
    const key = 'dataset/team/image #1.png';
    expect(StorageObjectKeySchema.parse(key)).toBe(key);
  });

  it('registers S3 TTL before uploading object and skips upload when TTL registration fails', async () => {
    const order: string[] = [];

    const createTtlSpy = vi.fn<S3TtlRepository['create']>().mockImplementation(async (params) => {
      order.push('ttl');
      return {
        _id: '507f1f77bcf86cd799439011',
        bucketName: params.bucketName,
        minioKey: params.minioKey,
        expiredTime: new Date(params.expiredTime)
      };
    });
    s3TtlRepoOverrides.create = createTtlSpy;
    mockPrivateUploadObject.mockImplementation(async () => {
      order.push('upload');
      return { key: 'dataset/ds-1/order.png' };
    });

    await uploadImage2S3Bucket('private', {
      buffer: Buffer.from('img-bytes'),
      uploadKey: 'dataset/ds-1/order.png',
      mimetype: 'image/png',
      filename: 'order.png',
      expiredTime: addHours(new Date(), 1)
    });

    expect(order).toEqual(['ttl', 'upload']);
    expect(createTtlSpy).toHaveBeenCalledTimes(1);
    expect(mockPrivateUploadObject).toHaveBeenCalledTimes(1);

    createTtlSpy.mockRejectedValueOnce(new Error('mongo unavailable'));
    mockPrivateUploadObject.mockClear();

    await expect(
      uploadImage2S3Bucket('private', {
        buffer: Buffer.from('img-bytes'),
        uploadKey: 'dataset/ds-1/fail-ttl.png',
        mimetype: 'image/png',
        filename: 'fail-ttl.png',
        expiredTime: addHours(new Date(), 1)
      })
    ).rejects.toThrow('mongo unavailable');
    expect(mockPrivateUploadObject).not.toHaveBeenCalled();
  });
});

describe('encodeS3ObjectKey', () => {
  it('encodes each path segment while preserving separators', () => {
    expect(encodeS3ObjectKey('team/user name/file (1).txt')).toBe(
      'team/user%20name/file%20%281%29.txt'
    );
  });

  it('preserves literal percent sequences without colliding with decoded input', () => {
    expect(encodeS3ObjectKey('team/user%20name/file%2F%25.txt')).toBe(
      'team/user%2520name/file%252F%2525.txt'
    );
    expect(encodeS3ObjectKey('team/user%20name/file.txt')).not.toBe(
      encodeS3ObjectKey('team/user name/file.txt')
    );
  });

  it('throws when the encoded key violates the storage key contract', () => {
    expect(() => encodeS3ObjectKey('')).toThrow();
    expect(() => encodeS3ObjectKey('/file.txt')).toThrow();
    expect(() => encodeS3ObjectKey('folder//file.txt')).toThrow();
    expect(() => encodeS3ObjectKey('folder/../file.txt')).toThrow();
  });

  it('encodes backslashes and control characters instead of replacing them', () => {
    expect(encodeS3ObjectKey('team\\user/file\u0000.txt')).toBe('team%5Cuser/file%00.txt');
  });

  it('throws the shared storage validation error for malformed Unicode', () => {
    expect(() => encodeS3ObjectKey('team/\uD800/file.txt')).toThrow('well-formed Unicode');
  });
});

describe('isS3ObjectKey', () => {
  describe('valid keys', () => {
    it('should return true for valid temp source key', () => {
      expect(isS3ObjectKey('temp/team123/file.pdf', 'temp')).toBe(true);
    });

    it('should return true for valid avatar source key', () => {
      expect(isS3ObjectKey('avatar/team123/image.jpg', 'avatar')).toBe(true);
    });

    it('should return true for valid chat source key', () => {
      expect(isS3ObjectKey('chat/app123/user456/chat789/file.txt', 'chat')).toBe(true);
    });

    it('should return true for valid dataset source key', () => {
      expect(isS3ObjectKey('dataset/dataset123/document.pdf', 'dataset')).toBe(true);
    });

    it('should return true for valid rawText source key', () => {
      expect(isS3ObjectKey('rawText/abc123hash', 'rawText')).toBe(true);
    });

    it('should return true for key with nested path', () => {
      expect(isS3ObjectKey('temp/team123/folder1/folder2/file.pdf', 'temp')).toBe(true);
    });

    it('should return true for key with special characters', () => {
      expect(isS3ObjectKey('temp/team123/文档_abc123.pdf', 'temp')).toBe(true);
    });
  });

  describe('invalid keys', () => {
    it('should return false for undefined key', () => {
      expect(isS3ObjectKey(undefined, 'temp')).toBe(false);
    });

    it('should return false for null key', () => {
      expect(isS3ObjectKey(null, 'temp')).toBe(false);
    });

    it('should return false for empty string', () => {
      expect(isS3ObjectKey('', 'temp')).toBe(false);
    });

    it('should return false for wrong source prefix', () => {
      expect(isS3ObjectKey('avatar/team123/file.pdf', 'temp')).toBe(false);
    });

    it('should return false for key without slash after source', () => {
      expect(isS3ObjectKey('temp', 'temp')).toBe(false);
      expect(isS3ObjectKey('tempfile.pdf', 'temp')).toBe(false);
    });

    it('should return false for key with partial match', () => {
      expect(isS3ObjectKey('notemp/file.pdf', 'temp')).toBe(false);
      expect(isS3ObjectKey('mytempfile.pdf', 'temp')).toBe(false);
    });

    it('should return false for non-string value', () => {
      // @ts-expect-error - testing runtime behavior
      expect(isS3ObjectKey(123, 'temp')).toBe(false);
      // @ts-expect-error - testing runtime behavior
      expect(isS3ObjectKey({}, 'temp')).toBe(false);
      // @ts-expect-error - testing runtime behavior
      expect(isS3ObjectKey([], 'temp')).toBe(false);
    });

    it('should be case-sensitive for source prefix', () => {
      expect(isS3ObjectKey('Temp/team123/file.pdf', 'temp')).toBe(false);
      expect(isS3ObjectKey('TEMP/team123/file.pdf', 'temp')).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('should handle key with only source and slash', () => {
      expect(isS3ObjectKey('temp/', 'temp')).toBe(true);
    });

    it('should distinguish between different sources', () => {
      const key = 'temp/team123/file.pdf';
      expect(isS3ObjectKey(key, 'temp')).toBe(true);
      expect(isS3ObjectKey(key, 'avatar')).toBe(false);
      expect(isS3ObjectKey(key, 'chat')).toBe(false);
      expect(isS3ObjectKey(key, 'dataset')).toBe(false);
    });
  });
});

describe('getFileS3Key', () => {
  let mockNanoid: ReturnType<typeof vi.fn>;

  const assertOpaqueFileKey = (
    result: { fileKey: string; fileParsedPrefix?: string },
    prefix: string,
    extension?: string
  ) => {
    const markerIndex = result.fileKey.indexOf('/file/');
    expect(markerIndex).toBe(prefix.length);
    expect(result.fileKey.slice(0, markerIndex)).toBe(prefix);

    const fileSegment = result.fileKey.slice(markerIndex + '/file/'.length);
    const expectedSuffix = extension ? `.${extension}` : '';
    expect(fileSegment).toMatch(
      extension ? new RegExp(`^[0-9a-f]{32}\\${expectedSuffix}$`) : /^[0-9a-f]{32}$/
    );

    const fileId = expectedSuffix ? fileSegment.slice(0, -expectedSuffix.length) : fileSegment;
    if (result.fileParsedPrefix) {
      expect(result.fileParsedPrefix).toBe(`${prefix}/parsed/${fileId}`);
    }
    return fileId;
  };

  beforeEach(() => {
    mockNanoid = vi.fn();
    vi.spyOn(stringTools, 'getNanoid').mockImplementation((length) => {
      if (length === 12) return 'random12char';
      if (length === 6) return 'abc123';
      return 'nanoid';
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('temp', () => {
    it('should generate temp file key with filename', () => {
      const result = getFileS3Key.temp({
        teamId: 'team123',
        filename: 'document.pdf'
      });

      assertOpaqueFileKey(result, 'temp/team123', 'pdf');
    });

    it('should generate temp file key without filename', () => {
      const result = getFileS3Key.temp({
        teamId: 'team123'
      });

      assertOpaqueFileKey(result, 'temp/team123');
    });

    it('should handle filename without extension', () => {
      const result = getFileS3Key.temp({
        teamId: 'team123',
        filename: 'document'
      });

      assertOpaqueFileKey(result, 'temp/team123');
    });

    it('should handle Chinese filename', () => {
      const result = getFileS3Key.temp({
        teamId: 'team123',
        filename: '文档.pdf'
      });

      assertOpaqueFileKey(result, 'temp/team123', 'pdf');
      expect(result.fileKey).not.toContain('%E6%96%87');
      expect(result.fileKey).not.toContain('文档');
    });

    it('should encode dynamic path segments', () => {
      const result = getFileS3Key.temp({
        teamId: 'team one',
        filename: 'file name.txt'
      });

      assertOpaqueFileKey(result, 'temp/team%20one', 'txt');
    });
  });

  describe('avatar', () => {
    it('should generate avatar file key with filename', () => {
      const result = getFileS3Key.avatar({
        teamId: 'team123',
        filename: 'avatar.jpg'
      });

      assertOpaqueFileKey(result, 'avatar/team123', 'jpg');
    });

    it('should generate avatar file key without filename', () => {
      const result = getFileS3Key.avatar({
        teamId: 'team123'
      });

      assertOpaqueFileKey(result, 'avatar/team123');
    });

    it('should handle different image extensions', () => {
      const extensions = ['jpg', 'png', 'gif', 'webp', 'svg'];

      extensions.forEach((ext) => {
        const result = getFileS3Key.avatar({
          teamId: 'team123',
          filename: `avatar.${ext}`
        });

        assertOpaqueFileKey(result, 'avatar/team123', ext);
      });
    });
  });

  describe('chat', () => {
    it('should generate chat file key with all params', () => {
      const result = getFileS3Key.chat({
        appId: 'app123',
        chatId: 'chat456',
        uId: 'user789',
        filename: 'image.jpg'
      });

      assertOpaqueFileKey(result, 'chat/app123/user789/chat456', 'jpg');
    });

    it('should encode user and chat identifiers', () => {
      const result = getFileS3Key.chat({
        appId: 'app one',
        chatId: 'chat two',
        uId: 'user three',
        filename: 'image.jpg'
      });

      assertOpaqueFileKey(result, 'chat/app%20one/user%20three/chat%20two', 'jpg');
    });

    it('should generate chat file key without filename', () => {
      const result = getFileS3Key.chat({
        appId: 'app123',
        chatId: 'chat456',
        uId: 'user789'
      });

      assertOpaqueFileKey(result, 'chat/app123/user789/chat456');
    });

    it('should handle empty uId', () => {
      const result = getFileS3Key.chat({
        appId: 'app123',
        chatId: 'chat456',
        uId: '',
        filename: 'file.pdf'
      });

      assertOpaqueFileKey(result, 'chat/app123/chat456', 'pdf');
    });

    it('should handle different file types', () => {
      const files = [
        { filename: 'image.jpg', ext: 'jpg' },
        { filename: 'document.pdf', ext: 'pdf' },
        { filename: 'data.csv', ext: 'csv' },
        { filename: 'script.js', ext: 'js' }
      ];

      files.forEach(({ filename, ext }) => {
        const result = getFileS3Key.chat({
          appId: 'app123',
          chatId: 'chat456',
          uId: 'user789',
          filename
        });

        expect(result.fileKey).toContain(`.${ext}`);
      });
    });
  });

  describe('dataset', () => {
    it('should generate dataset file key with filename', () => {
      const result = getFileS3Key.dataset({
        datasetId: 'dataset123',
        filename: 'data.csv'
      });

      assertOpaqueFileKey(result, 'dataset/dataset123', 'csv');
    });

    it('should generate dataset file key without filename', () => {
      const result = getFileS3Key.dataset({
        datasetId: 'dataset123',
        filename: ''
      });

      assertOpaqueFileKey(result, 'dataset/dataset123');
    });

    it('should handle long dataset filenames', () => {
      const longFilename = 'a'.repeat(100) + '.pdf';
      const result = getFileS3Key.dataset({
        datasetId: 'dataset123',
        filename: longFilename
      });

      // The key length is independent of the source filename length.
      expect(result.fileKey.length).toBeLessThan(`dataset/dataset123/${longFilename}`.length);
      expect(result.fileKey).toContain('.pdf');
      assertOpaqueFileKey(result, 'dataset/dataset123', 'pdf');
    });
  });

  describe('s3Key', () => {
    it('should generate parsed prefix from existing s3 key', () => {
      const result = getFileS3Key.s3Key('temp/team123/file_abc123.pdf');

      expect(result.fileKey).toBe('temp/team123/file_abc123.pdf');
      expect(result.fileParsedPrefix).toBe('temp/team123/file_abc123-parsed');
    });

    it('should use the opaque parsed prefix for a new key', () => {
      const key = 'dataset/dataset123/file/0123456789abcdef0123456789abcdef.pdf';
      const result = getFileS3Key.s3Key(key);

      expect(result.fileParsedPrefix).toBe(
        'dataset/dataset123/parsed/0123456789abcdef0123456789abcdef'
      );
    });

    it('should handle key without extension', () => {
      const result = getFileS3Key.s3Key('temp/team123/file_abc123');

      expect(result.fileKey).toBe('temp/team123/file_abc123');
      expect(result.fileParsedPrefix).toBe('temp/team123/file_abc123-parsed');
    });

    it('should handle key with multiple dots', () => {
      const result = getFileS3Key.s3Key('temp/team123/my.file.name.pdf');

      expect(result.fileKey).toBe('temp/team123/my.file.name.pdf');
      expect(result.fileParsedPrefix).toBe('temp/team123/my.file.name-parsed');
    });

    it('should handle nested path', () => {
      const result = getFileS3Key.s3Key('temp/team123/folder1/folder2/file.pdf');

      expect(result.fileKey).toBe('temp/team123/folder1/folder2/file.pdf');
      expect(result.fileParsedPrefix).toBe('temp/team123/folder1/folder2/file-parsed');
    });

    it('should handle root level key', () => {
      const result = getFileS3Key.s3Key('file.pdf');

      expect(result.fileKey).toBe('file.pdf');
      expect(result.fileParsedPrefix).toBe('file-parsed');
    });
  });

  describe('rawText', () => {
    it('should generate rawText key with hash only', () => {
      const result = getFileS3Key.rawText({
        hash: 'abc123hash'
      });

      expect(result).toBe('rawText/abc123hash');
    });

    it('should generate rawText key with customPdfParse false', () => {
      const result = getFileS3Key.rawText({
        hash: 'abc123hash',
        customPdfParse: false
      });

      expect(result).toBe('rawText/abc123hash');
    });

    it('should generate rawText key with customPdfParse true', () => {
      const result = getFileS3Key.rawText({
        hash: 'abc123hash',
        customPdfParse: true
      });

      expect(result).toBe('rawText/abc123hash-true');
    });

    it('should handle different hash formats', () => {
      const hashes = ['md5hash123', 'sha256hash', '123456'];

      hashes.forEach((hash) => {
        const result = getFileS3Key.rawText({ hash });
        expect(result).toBe(`rawText/${hash}`);
      });
    });

    it('should distinguish between customPdfParse true and false', () => {
      const hash = 'samehash';
      const withoutCustom = getFileS3Key.rawText({ hash });
      const withCustom = getFileS3Key.rawText({ hash, customPdfParse: true });

      expect(withoutCustom).not.toBe(withCustom);
      expect(withCustom).toBe('rawText/samehash-true');
      expect(withoutCustom).toBe('rawText/samehash');
    });
  });

  describe('integration - sanitization', () => {
    it('should encode parentheses in temp files', () => {
      const result = getFileS3Key.temp({
        teamId: 'team123',
        filename: 'file(1).pdf'
      });

      assertOpaqueFileKey(result, 'temp/team123', 'pdf');
    });

    it('should encode parentheses in avatar files', () => {
      const result = getFileS3Key.avatar({
        teamId: 'team123',
        filename: 'avatar(copy).jpg'
      });

      assertOpaqueFileKey(result, 'avatar/team123', 'jpg');
    });

    it('should encode parentheses in chat files', () => {
      const result = getFileS3Key.chat({
        appId: 'app123',
        chatId: 'chat456',
        uId: 'user789',
        filename: 'image(final).png'
      });

      assertOpaqueFileKey(result, 'chat/app123/user789/chat456', 'png');
    });

    it('should encode parentheses in dataset files', () => {
      const result = getFileS3Key.dataset({
        datasetId: 'dataset123',
        filename: 'data(v2).csv'
      });

      assertOpaqueFileKey(result, 'dataset/dataset123', 'csv');
    });
  });

  describe('integration - existing suffix removal', () => {
    it('should remove existing 6-char suffix from temp files', () => {
      const result = getFileS3Key.temp({
        teamId: 'team123',
        filename: 'file_xyz789.pdf'
      });

      assertOpaqueFileKey(result, 'temp/team123', 'pdf');
      expect(result.fileKey).not.toContain('file_xyz789');
    });

    it('should remove existing 6-char suffix from chat files', () => {
      const result = getFileS3Key.chat({
        appId: 'app123',
        chatId: 'chat456',
        uId: 'user789',
        filename: 'image_old123.jpg'
      });

      assertOpaqueFileKey(result, 'chat/app123/user789/chat456', 'jpg');
      expect(result.fileKey).not.toContain('image_old123');
    });
  });
});

describe('readStreamToBuffer', () => {
  it('preallocates an exact exclusive ArrayBuffer when expectedSize is known', async () => {
    const buffer = await readStreamToBuffer({
      stream: Readable.from([Buffer.from('he'), Buffer.from('llo')]),
      expectedSize: 5
    });

    expect(buffer.toString()).toBe('hello');
    expect(buffer.byteOffset).toBe(0);
    expect(buffer.byteLength).toBe(5);
    expect(buffer.buffer).toBeInstanceOf(ArrayBuffer);
    expect(buffer.buffer.byteLength).toBe(5);
  });

  it('supports an empty stream when expectedSize is zero', async () => {
    const buffer = await readStreamToBuffer({
      stream: Readable.from([]),
      expectedSize: 0
    });

    expect(buffer.length).toBe(0);
    expect(buffer.byteOffset).toBe(0);
    expect(buffer.buffer.byteLength).toBe(0);
  });

  it('reports cumulative read bytes and enforces maxBytes in the preallocated path', async () => {
    const onReadBytes = vi.fn();
    const buffer = await readStreamToBuffer({
      stream: Readable.from([Buffer.from('he'), Buffer.from('llo')]),
      expectedSize: 5,
      maxBytes: 5,
      onReadBytes
    });

    expect(buffer.toString()).toBe('hello');
    expect(onReadBytes.mock.calls).toEqual([[2], [5]]);

    const oversized = Readable.from([Buffer.from('hello'), Buffer.from('!')]);
    await expect(
      readStreamToBuffer({
        stream: oversized,
        expectedSize: 5,
        maxBytes: 4,
        exceededMessage: 'too large'
      })
    ).rejects.toThrow('too large');
    expect(oversized.destroyed).toBe(true);
  });

  it('rejects and destroys the stream when bytes exceed expectedSize', async () => {
    const stream = Readable.from([Buffer.from('hello'), Buffer.from('!')]);

    await expect(
      readStreamToBuffer({
        stream,
        expectedSize: 5
      })
    ).rejects.toThrow('File stream exceeded expected size (6 > 5 bytes)');
    expect(stream.destroyed).toBe(true);
  });

  it('rejects when the stream ends before expectedSize', async () => {
    await expect(
      readStreamToBuffer({
        stream: Readable.from([Buffer.from('hel')]),
        expectedSize: 5
      })
    ).rejects.toThrow('File stream ended before expected size (3 < 5 bytes)');
  });
});

describe('getFileS3Key.rawText', () => {
  const hash = 'abc123def456';
  const sangforFileParseConfig = {
    keep_header_footer: true,
    keep_appendix: false,
    image_analysis: true,
    chart_analysis: false
  };

  it('keeps the legacy key format when no parse config is given', () => {
    const noFlag = getFileS3Key.rawText({ hash });
    expect(noFlag).toBe(getFileS3Key.rawText({ hash, customPdfParse: false }));
    expect(noFlag).toContain(hash);
    expect(getFileS3Key.rawText({ hash, customPdfParse: true })).toContain(`${hash}-true`);
  });

  it('is stable for the same config regardless of key order', () => {
    const reordered = {
      chart_analysis: false,
      image_analysis: true,
      keep_appendix: false,
      keep_header_footer: true
    };

    expect(getFileS3Key.rawText({ hash, customPdfParse: true, sangforFileParseConfig })).toBe(
      getFileS3Key.rawText({ hash, customPdfParse: true, sangforFileParseConfig: reordered })
    );
  });

  it('changes the key when config values differ', () => {
    const flipped = { ...sangforFileParseConfig, keep_header_footer: false };

    expect(getFileS3Key.rawText({ hash, customPdfParse: true, sangforFileParseConfig })).not.toBe(
      getFileS3Key.rawText({ hash, customPdfParse: true, sangforFileParseConfig: flipped })
    );
  });

  it('differs from the legacy key once a config is attached', () => {
    expect(getFileS3Key.rawText({ hash, customPdfParse: true, sangforFileParseConfig })).not.toBe(
      getFileS3Key.rawText({ hash, customPdfParse: true })
    );
  });
});
