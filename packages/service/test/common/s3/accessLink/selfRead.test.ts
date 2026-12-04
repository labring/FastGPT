import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

const mockVerifyS3DownloadAccess = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/s3/accessLink/downloadAlias/service', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@fastgpt/service/common/s3/accessLink/downloadAlias/service')
    >();
  return {
    ...actual,
    verifyS3DownloadAccess: mockVerifyS3DownloadAccess
  };
});

import {
  isSelfIssuedDownloadUrl,
  readSelfIssuedMedia,
  SelfAliasInlineBudgetExceededError
} from '@fastgpt/service/common/s3/accessLink/downloadAlias/selfRead';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';

const aliasToken = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
const absoluteUrl = `https://testdev.fastgpt.cn/api/system/file/d/${aliasToken}`;
const relativeUrl = `/api/system/file/d/${aliasToken}`;
const objectKey = 'chat/team/app/chat/user/file.png';
const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;

const stubBucket = (overrides: { metadata?: Record<string, unknown>; stream?: Readable }) => {
  const getFileMetadata = vi.fn().mockResolvedValue(overrides.metadata ?? undefined);
  const getFileStream = vi.fn().mockResolvedValue(overrides.stream ?? undefined);
  global.s3BucketMap = {
    [S3Buckets.private]: { getFileMetadata, getFileStream } as any
  };
  return { getFileMetadata, getFileStream };
};

describe('isSelfIssuedDownloadUrl', () => {
  it('recognizes relative and configured-origin alias urls only', () => {
    expect(isSelfIssuedDownloadUrl(relativeUrl)).toBe(true);
    expect(isSelfIssuedDownloadUrl('https://example.com/api/system/file/d/some-alias')).toBe(false);
  });
});

describe('readSelfIssuedMedia', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    // 绝对短链命中本实例端点依赖已配置的公开域名；相对短链不依赖该配置。
    getTestInstanceConfig().site.publicUrl = 'https://testdev.fastgpt.cn';
    mockVerifyS3DownloadAccess.mockResolvedValue({
      bucketName: S3Buckets.private,
      objectKey,
      filename: 'file.png'
    });
  });

  afterEach(() => {
    (global as any).s3BucketMap = undefined;
    getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
  });

  it('inlines via bucket storage helpers with metadata content type', async () => {
    const { getFileMetadata, getFileStream } = stubBucket({
      metadata: { contentType: 'image/png', contentLength: 5, filename: 'legacy key.png' },
      stream: Readable.from([Buffer.from('12345')])
    });

    const result = await readSelfIssuedMedia({
      url: relativeUrl,
      maxBytes: 10,
      timeoutMs: 1000,
      forceBase64: false
    });

    expect(getFileMetadata).toHaveBeenCalledWith(objectKey);
    expect(getFileStream).toHaveBeenCalledWith(objectKey, {
      abortSignal: expect.any(AbortSignal)
    });
    expect(result).toEqual({
      action: 'inlined',
      buffer: Buffer.from('12345'),
      contentType: 'image/png',
      filename: 'file.png'
    });
  });

  it('throws the typed budget error on metadata pre-check overrun without opening a stream', async () => {
    const { getFileStream } = stubBucket({
      metadata: { contentType: 'video/mp4', contentLength: 26 * 1024 * 1024 }
    });

    await expect(
      readSelfIssuedMedia({
        url: absoluteUrl,
        maxBytes: 10 * 1024 * 1024,
        timeoutMs: 1000,
        forceBase64: true
      })
    ).rejects.toBeInstanceOf(SelfAliasInlineBudgetExceededError);
    expect(getFileStream).not.toHaveBeenCalled();
  });

  it('classifies actual-byte overrun as the same typed budget error and falls back for absolute urls', async () => {
    // 元数据缺少 contentLength：实际字节 5 > 预算 4，流被中止并归入同一类型化错误
    stubBucket({
      metadata: { contentType: 'video/mp4' },
      stream: Readable.from([Buffer.from('12345')])
    });

    const result = await readSelfIssuedMedia({
      url: absoluteUrl,
      maxBytes: 4,
      timeoutMs: 1000,
      forceBase64: false
    });

    expect(result).toEqual({ action: 'passthrough' });
  });

  it('rejects actual-byte overrun for relative urls and forced base64', async () => {
    stubBucket({
      metadata: { contentType: 'video/mp4' },
      stream: Readable.from([Buffer.from('12345')])
    });

    await expect(
      readSelfIssuedMedia({
        url: relativeUrl,
        maxBytes: 4,
        timeoutMs: 1000,
        forceBase64: false
      })
    ).rejects.toBeInstanceOf(SelfAliasInlineBudgetExceededError);
    await expect(
      readSelfIssuedMedia({
        url: absoluteUrl,
        maxBytes: 4,
        timeoutMs: 1000,
        forceBase64: true
      })
    ).rejects.toBeInstanceOf(SelfAliasInlineBudgetExceededError);
  });

  it('aborts stalled storage streams after timeoutMs and releases the stream', async () => {
    const stalled = new Readable({ read() {} });
    const destroySpy = vi.spyOn(stalled, 'destroy');
    stubBucket({ metadata: { contentType: 'image/png', contentLength: 100 }, stream: stalled });

    await expect(
      readSelfIssuedMedia({
        url: absoluteUrl,
        maxBytes: 10 * 1024 * 1024,
        timeoutMs: 50,
        forceBase64: false
      })
    ).rejects.toThrow('timed out');
    expect(destroySpy).toHaveBeenCalled();
  });
});
