import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createVitestStorageMock } from '@fastgpt-sdk/storage';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';

const { s3TtlRepoOverrides } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<
      Pick<S3TtlRepository, 'create' | 'markMultipartUploadById' | 'clearMultipartMarkerById'>
    >;
  } => ({ s3TtlRepoOverrides: {} })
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

vi.unmock('@fastgpt/service/common/s3/buckets/base');
vi.unmock('@fastgpt/service/common/s3/buckets/private');
vi.resetModules();

const [
  { S3RawTextSource },
  { encodeS3Filename, getS3UploadContentDisposition },
  { getFileS3Key },
  { createHash }
] = await Promise.all([
  import('@fastgpt/service/common/s3/sources/rawText'),
  import('@fastgpt/service/common/s3/filename'),
  import('@fastgpt/service/common/s3/utils'),
  import('node:crypto')
]);

const getExpectedKey = ({
  sourceId,
  customPdfParse,
  sangforFileParseConfig
}: {
  sourceId: string;
  customPdfParse?: boolean;
  sangforFileParseConfig?: {
    keep_header_footer: boolean;
    keep_appendix: boolean;
    image_analysis: boolean;
    chart_analysis: boolean;
  };
}) =>
  getFileS3Key.rawText({
    hash: createHash('md5').update(sourceId).digest('hex'),
    customPdfParse,
    sangforFileParseConfig
  });

const createSource = () => {
  const storage = createVitestStorageMock({
    vi,
    bucketName: 'fastgpt-private',
    baseUrl: 'https://storage.example.com'
  });
  const source = Object.create(S3RawTextSource.prototype) as InstanceType<typeof S3RawTextSource>;
  Object.assign(source, { _client: storage, _externalClient: undefined });
  return { source, storage };
};

describe('S3RawTextSource', () => {
  let ttlCreate: ReturnType<typeof vi.fn<S3TtlRepository['create']>>;
  let markUpload: ReturnType<typeof vi.fn<S3TtlRepository['markMultipartUploadById']>>;
  let clearUpload: ReturnType<typeof vi.fn<S3TtlRepository['clearMultipartMarkerById']>>;

  beforeEach(() => {
    ttlCreate = vi.fn<S3TtlRepository['create']>(async (params) => ({
      _id: 'cache-ttl',
      bucketName: params.bucketName,
      minioKey: params.minioKey,
      expiredTime: new Date(params.expiredTime),
      ...(params.multipart ? { multipart: params.multipart } : {})
    }));
    markUpload = vi.fn<S3TtlRepository['markMultipartUploadById']>(async () => true);
    clearUpload = vi.fn<S3TtlRepository['clearMultipartMarkerById']>(async () => true);
    s3TtlRepoOverrides.create = ttlCreate;
    s3TtlRepoOverrides.markMultipartUploadById = markUpload;
    s3TtlRepoOverrides.clearMultipartMarkerById = clearUpload;
  });

  afterEach(() => {
    s3TtlRepoOverrides.create = undefined;
    s3TtlRepoOverrides.markMultipartUploadById = undefined;
    s3TtlRepoOverrides.clearMultipartMarkerById = undefined;
    vi.restoreAllMocks();
  });

  it('uploads small text in one request with legacy key, TTL and metadata', async () => {
    const { source, storage } = createSource();
    const sourceId = 'dataset/ds-1/file.txt';
    const sourceName = '报告.txt';
    const text = 'hello 中文 😀';
    const key = getExpectedKey({ sourceId });

    const result = await source.addRawTextBuffer({
      sourceId,
      sourceName,
      text
    });

    expect(result).toBe(key);
    expect(storage.uploadObject).toHaveBeenCalledTimes(1);
    expect(storage.createMultipartUpload).not.toHaveBeenCalled();

    const stored = storage.__objects.get(key);
    expect(stored?.body.equals(Buffer.from(text, 'utf8'))).toBe(true);
    expect(stored?.contentType).toBe('text/plain');
    expect(stored?.contentDisposition).toBe(
      getS3UploadContentDisposition({ filename: sourceName, type: 'attachment' })
    );
    expect(stored?.metadata).toMatchObject({
      originFilename: encodeS3Filename(sourceName),
      uploadTime: expect.any(String)
    });
    expect(Number.isNaN(Date.parse(String(stored?.metadata.uploadTime)))).toBe(false);

    expect(ttlCreate).toHaveBeenCalledTimes(1);
    const ttlParams = ttlCreate.mock.calls[0][0];
    expect(ttlParams).toMatchObject({
      minioKey: key,
      bucketName: 'fastgpt-private'
    });
    expect(ttlParams.multipart).toBeUndefined();
    expect(Math.abs(ttlParams.expiredTime.getTime() - (Date.now() + 20 * 60 * 1000))).toBeLessThan(
      5000
    );
  });

  it('keeps the parse-config key suffix when provided', async () => {
    const { source, storage } = createSource();
    const sourceId = 'dataset/ds-1/parsed.pdf';
    const sangforFileParseConfig = {
      keep_header_footer: true,
      keep_appendix: false,
      image_analysis: true,
      chart_analysis: false
    };
    const key = getExpectedKey({
      sourceId,
      customPdfParse: true,
      sangforFileParseConfig
    });

    await expect(
      source.addRawTextBuffer({
        sourceId,
        sourceName: 'parsed.pdf',
        text: 'content',
        customPdfParse: true,
        sangforFileParseConfig
      })
    ).resolves.toBe(key);
    expect(storage.__objects.get(key)?.body.toString('utf8')).toBe('content');
  });

  it('streams large text through multipart upload without splitting surrogate pairs', async () => {
    const { source, storage } = createSource();
    const sourceId = 'dataset/ds-1/large.txt';
    const key = getExpectedKey({ sourceId });
    // 第 256KiB 解码切片边界落在 😀 的代理对中间，验证切片会回退到码点边界。
    const text = 'a'.repeat(256 * 1024 - 1) + '😀' + 'b'.repeat(5 * 1024 * 1024);

    await source.addRawTextBuffer({
      sourceId,
      sourceName: 'large.txt',
      text
    });

    expect(storage.uploadObject).not.toHaveBeenCalled();
    expect(storage.createMultipartUpload).toHaveBeenCalledTimes(1);
    expect(storage.uploadMultipartPart).toHaveBeenCalledTimes(2);
    expect(storage.completeMultipartUpload).toHaveBeenCalledTimes(1);
    expect(storage.__multipartUploads.size).toBe(0);

    const stored = storage.__objects.get(key);
    expect(stored?.body.equals(Buffer.from(text, 'utf8'))).toBe(true);
    expect(stored?.body.toString('utf8')).not.toContain('�');
    expect(stored?.metadata.originFilename).toBe(encodeS3Filename('large.txt'));

    // 4.18 在缓存的 TTL 记录上跟踪分片，完成时只移除上传标记。
    expect(ttlCreate).toHaveBeenCalledTimes(1);
    expect(ttlCreate.mock.calls[0][0].minioKey).toBe(key);
    expect(markUpload).toHaveBeenCalledWith({ id: 'cache-ttl', uploadId: expect.any(String) });
    expect(storage.completeMultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({ key, uploadId: markUpload.mock.calls[0][0].uploadId })
    );
    expect(clearUpload).toHaveBeenCalledWith({ id: 'cache-ttl' });
  });

  it.each([true, false])(
    'clears the multipart marker only after successful abort (aborted=%s)',
    async (aborted) => {
      const { source, storage } = createSource();
      const failure = new Error('part upload failed');
      vi.spyOn(storage, 'uploadMultipartPart').mockRejectedValueOnce(failure);
      if (!aborted) {
        vi.spyOn(storage, 'abortMultipartUpload').mockRejectedValueOnce(new Error('abort failed'));
      }
      await expect(
        source.addRawTextBuffer({
          sourceId: 'dataset/ds-1/failed.txt',
          sourceName: 'failed.txt',
          text: 'x'.repeat(5 * 1024 * 1024 + 1)
        })
      ).rejects.toBe(failure);

      expect(markUpload).toHaveBeenCalledTimes(1);
      expect(storage.abortMultipartUpload).toHaveBeenCalledWith({
        key: ttlCreate.mock.calls[0][0].minioKey,
        uploadId: markUpload.mock.calls[0][0].uploadId
      });
      expect(clearUpload).toHaveBeenCalledTimes(aborted ? 1 : 0);
      expect(storage.__multipartUploads.size).toBe(aborted ? 0 : 1);
    }
  );

  it('returns null when the cached object does not exist', async () => {
    const { source, storage } = createSource();
    const downloadSpy = vi.spyOn(storage, 'downloadObject');

    await expect(
      source.getRawTextBuffer({ sourceId: 'dataset/ds-1/missing.txt' })
    ).resolves.toBeNull();
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('decodes UTF-8 cache hits across multibyte chunk boundaries', async () => {
    const { source, storage } = createSource();
    const sourceId = 'dataset/ds-1/cached.txt';
    const sourceName = '原文缓存.txt';
    const key = getExpectedKey({ sourceId });
    const text = '开头中文😀结尾é结束';
    const bytes = Buffer.from(text, 'utf8');
    storage.__putObject(key, {
      body: bytes,
      contentType: 'text/plain',
      metadata: {
        originFilename: encodeS3Filename(sourceName),
        uploadTime: new Date().toISOString()
      }
    });

    // 在中文 3 字节字符和 emoji 4 字节字符内部切开流分片。
    const chineseIndex = bytes.indexOf(Buffer.from('中', 'utf8'));
    const emojiIndex = bytes.indexOf(Buffer.from('😀', 'utf8'));
    const boundaries = [chineseIndex + 1, emojiIndex + 2, bytes.length - 1].sort((a, b) => a - b);
    const chunks = [
      bytes.subarray(0, boundaries[0]),
      bytes.subarray(boundaries[0], boundaries[1]),
      bytes.subarray(boundaries[1], boundaries[2]),
      bytes.subarray(boundaries[2])
    ];
    const downloadSpy = vi
      .spyOn(storage, 'downloadObject')
      .mockImplementationOnce(async ({ key: downloadKey }) => ({
        bucket: 'fastgpt-private',
        key: downloadKey,
        body: Readable.from(chunks)
      }));

    await expect(source.getRawTextBuffer({ sourceId })).resolves.toEqual({
      text,
      filename: sourceName
    });
    expect(downloadSpy).toHaveBeenCalledWith({ key });
  });
});
