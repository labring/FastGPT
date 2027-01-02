import { describe, expect, it, vi } from 'vitest';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { getErrText, UserError } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatFileUploadSchema } from '@fastgpt/service/common/s3/sources/chat/type';

const { S3ChatSource, createChatFilePreviewUrlGetter } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/sources/chat')
>('@fastgpt/service/common/s3/sources/chat');

describe('S3ChatSource.parseChatUrl', () => {
  it('encodes each chat identity segment without changing its path structure', () => {
    expect(
      S3ChatSource.prototype.getToolFilePrefix({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        uId: 'user-1',
        chatId: 'cidJo/BfvcOoMYekj5GBYfwUw=='
      })
    ).toBe('chat/app/app-1/user-1/cidJo%2FBfvcOoMYekj5GBYfwUw%3D%3D');
  });

  it('decodes the display filename while preserving the canonical parsed image prefix', () => {
    const result = S3ChatSource.parseChatUrl(
      'https://example.com/fastgpt-private/chat/app/user/chat/report%20%28final%29.pdf'
    );

    expect(result).toEqual({
      filename: 'report (final).pdf',
      extension: 'pdf',
      imageParsePrefix: 'chat/app/user/chat/report%20%28final%29-parsed'
    });
  });

  it('only removes the trailing extension from the canonical pathname', () => {
    const result = S3ChatSource.parseChatUrl(
      'https://example.com/fastgpt-private/chat/app.pdf/user/chat/report.pdf'
    );

    expect(result.imageParsePrefix).toBe('chat/app.pdf/user/chat/report-parsed');
  });

  it('derives the parsed prefix from the opaque file id', () => {
    const fileId = '0123456789abcdef0123456789abcdef';
    const result = S3ChatSource.parseChatUrl(
      `https://example.com/fastgpt-private/chat/app/app-1/user-1/chat-1/file/${fileId}.pdf`
    );

    expect(result).toEqual({
      filename: `${fileId}.pdf`,
      extension: 'pdf',
      imageParsePrefix: `chat/app/app-1/user-1/chat-1/parsed/${fileId}`
    });
  });
});

describe('ChatFileUploadSchema', () => {
  it('accepts workflow builder chat archives', () => {
    const result = ChatFileUploadSchema.safeParse({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: '67f4c91c79a4d61b1f116b2a',
      chatId: 'chat-1',
      uId: 'user-1',
      filename: 'input.txt'
    });

    expect(result.success).toBe(true);
  });
});

describe('S3ChatSource.createGetChatFileURL', () => {
  it('reads S3 MIME metadata even when caller passes an extensionless display filename', async () => {
    const source = Object.create(S3ChatSource.prototype) as InstanceType<typeof S3ChatSource>;
    const fileId = '0123456789abcdef0123456789abcdef';
    const key = `chat/app/app-1/user-1/chat-1/file/${fileId}`;
    const createExternalUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/signed.png' });
    const getFileMetadata = vi.fn().mockResolvedValue({
      filename: 'original-cover',
      extension: '',
      contentType: 'image/png',
      contentLength: 10
    });
    Object.assign(source, { createExternalUrl, getFileMetadata });

    await source.createGetChatFileURL({
      key,
      external: true,
      filename: 'cover'
    });

    expect(getFileMetadata).toHaveBeenCalledWith(key);
    expect(createExternalUrl).toHaveBeenCalledWith({
      key,
      expiredHours: 1,
      filename: 'cover',
      fallbackExtension: 'png'
    });
  });

  it('reads S3 MIME metadata for extensionless legacy non-opaque chat keys', async () => {
    const source = Object.create(S3ChatSource.prototype) as InstanceType<typeof S3ChatSource>;
    const key = 'chat/app/app-1/user-1/chat-1/legacy-cover';
    const createExternalUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/signed.jpg' });
    const getFileMetadata = vi.fn().mockResolvedValue({
      filename: 'legacy-cover',
      extension: '',
      contentType: 'image/jpeg',
      contentLength: 10
    });
    Object.assign(source, { createExternalUrl, getFileMetadata });

    await source.createGetChatFileURL({
      key,
      external: true
    });

    expect(getFileMetadata).toHaveBeenCalledWith(key);
    expect(createExternalUrl).toHaveBeenCalledWith({
      key,
      expiredHours: 1,
      filename: 'legacy-cover',
      fallbackExtension: 'jpg'
    });
  });

  it('checks object existence even when filename and key already have a known extension, skips redundant fallbackExtension, and degrades cleanly on transient S3 failure', async () => {
    const source = Object.create(S3ChatSource.prototype) as InstanceType<typeof S3ChatSource>;
    const createExternalUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/signed' });
    const getFileMetadata = vi
      .fn()
      .mockResolvedValueOnce({
        filename: 'origin.png',
        extension: 'png',
        contentType: 'image/jpeg',
        contentLength: 10
      })
      .mockRejectedValueOnce(new Error('s3 unavailable'));
    Object.assign(source, { createExternalUrl, getFileMetadata });

    await source.createGetChatFileURL({
      key: 'chat/app/app-1/user-1/chat-1/file/0123456789abcdef0123456789abcdef.png',
      external: true,
      filename: 'photo.png'
    });
    expect(getFileMetadata).toHaveBeenCalledTimes(1);
    expect(createExternalUrl).toHaveBeenNthCalledWith(1, {
      key: 'chat/app/app-1/user-1/chat-1/file/0123456789abcdef0123456789abcdef.png',
      expiredHours: 1,
      filename: 'photo.png'
    });

    await source.createGetChatFileURL({
      key: 'chat/app/app-1/user-1/chat-1/legacy-cover',
      external: true,
      filename: 'cover'
    });
    expect(getFileMetadata).toHaveBeenCalledTimes(2);
    expect(createExternalUrl).toHaveBeenLastCalledWith({
      key: 'chat/app/app-1/user-1/chat-1/legacy-cover',
      expiredHours: 1,
      filename: 'cover'
    });
  });

  it('reuses SDK safe extension rules so bare extension names like png still fall back to S3 MIME metadata', async () => {
    const source = Object.create(S3ChatSource.prototype) as InstanceType<typeof S3ChatSource>;
    const fileId = '0123456789abcdef0123456789abcdef';
    const key = `chat/app/app-1/user-1/chat-1/file/${fileId}`;
    const createExternalUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/signed.png' });
    const getFileMetadata = vi
      .fn()
      .mockResolvedValueOnce({
        filename: 'png',
        extension: '',
        contentType: 'image/png',
        contentLength: 10
      })
      .mockResolvedValueOnce({
        filename: 'png',
        extension: '',
        contentType: 'application/octet-stream',
        contentLength: 10
      })
      .mockResolvedValueOnce({
        filename: 'v1.2',
        extension: '',
        contentType: 'image/webp',
        contentLength: 10
      });
    Object.assign(source, { createExternalUrl, getFileMetadata });

    await source.createGetChatFileURL({
      key,
      external: true,
      filename: 'png'
    });
    expect(createExternalUrl).toHaveBeenNthCalledWith(1, {
      key,
      expiredHours: 1,
      filename: 'png',
      fallbackExtension: 'png'
    });

    // 元数据本身为无类型二进制且原文件名也无点后缀时，不把裸名 png 误当作 .png 后缀
    await source.createGetChatFileURL({
      key,
      external: true,
      filename: 'png'
    });
    expect(createExternalUrl).toHaveBeenNthCalledWith(2, {
      key,
      expiredHours: 1,
      filename: 'png'
    });

    // 纯数字后缀（如 v1.2）会被 SDK 忽略，仍应通过 S3 MIME 补齐扩展名
    await source.createGetChatFileURL({
      key,
      external: true,
      filename: 'v1.2'
    });
    expect(createExternalUrl).toHaveBeenNthCalledWith(3, {
      key,
      expiredHours: 1,
      filename: 'v1.2',
      fallbackExtension: 'webp'
    });
    expect(getFileMetadata).toHaveBeenCalledTimes(3);
  });

  it('rejects with chatFileExpired without writing a download alias when the S3 object is missing (with or without filename)', async () => {
    const source = new S3ChatSource();
    const key = 'chat/app/app-1/user-1/chat-1/file/0123456789abcdef0123456789abcdef.pdf';
    const createExternalUrl = vi.spyOn(source, 'createExternalUrl');
    const getFileMetadata = vi
      .fn<InstanceType<typeof S3ChatSource>['getFileMetadata']>()
      .mockRejectedValue(CommonErrEnum.fileNotFound);
    source.getFileMetadata = getFileMetadata;

    for (const filename of [undefined, 'report.pdf']) {
      let caughtError: unknown;
      try {
        await source.createGetChatFileURL({
          key,
          external: true,
          ...(filename ? { filename } : {})
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(UserError);
      expect(caughtError).toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });
      expect(getErrText(caughtError)).toBe('chat:file_expired_reupload');
    }

    expect(getFileMetadata).toHaveBeenCalledTimes(2);
    expect(createExternalUrl).not.toHaveBeenCalled();
  });

  it('reuses per-key S3 existence checks inside createChatFilePreviewUrlGetter across different filenames', async () => {
    const source = new S3ChatSource();
    const existingKey = 'chat/app/app-1/user-1/chat-1/file/11111111111111111111111111111111.pdf';
    const missingKey = 'chat/app/app-1/user-1/chat-1/file/22222222222222222222222222222222.pdf';
    const createExternalUrl = vi
      .spyOn(source, 'createExternalUrl')
      .mockImplementation(async ({ key, filename }) => ({
        bucket: source.bucketName,
        key,
        url: `https://files.test/${encodeURIComponent(filename ?? 'file')}?key=${encodeURIComponent(key)}`
      }));
    const getFileMetadata = vi.fn<InstanceType<typeof S3ChatSource>['getFileMetadata']>(
      async (key) => {
        if (key === missingKey) {
          throw CommonErrEnum.fileNotFound;
        }
        return {
          filename: 'origin-report.pdf',
          extension: 'pdf',
          contentType: 'application/pdf',
          contentLength: 100
        };
      }
    );
    source.getFileMetadata = getFileMetadata;

    const originalChatBucket = global.chatBucket;
    global.chatBucket = source;
    try {
      const getter = createChatFilePreviewUrlGetter();

      // 同一存在的 key 分别带文件名和不带文件名调用，仅执行 1 次 HEAD 检查。
      const [urlWithName, urlWithoutName, cachedUrlWithName] = await Promise.all([
        getter(existingKey, 'report.pdf'),
        getter(existingKey),
        getter(existingKey, 'report.pdf')
      ]);
      expect(urlWithName).toContain('report.pdf');
      expect(cachedUrlWithName).toBe(urlWithName);
      expect(urlWithoutName).toContain('origin-report.pdf');
      expect(getFileMetadata).toHaveBeenCalledTimes(1);
      expect(createExternalUrl).toHaveBeenCalledTimes(2);

      // 同一缺失的 key 分别带文件名和不带文件名调用，仅执行 1 次 HEAD 检查且零次签发。
      await expect(getter(missingKey, 'report.pdf')).rejects.toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });
      await expect(getter(missingKey)).rejects.toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });
      expect(getFileMetadata).toHaveBeenCalledTimes(2);
      expect(createExternalUrl).toHaveBeenCalledTimes(2);
    } finally {
      global.chatBucket = originalChatBucket;
    }
  });

  it('batches valid targets in createChatFilePreviewUrlGetter.preload, isolates expired files, preserves MIME fallback and resolved filenames, and propagates system errors', async () => {
    const source = new S3ChatSource();
    const validKeys = Array.from(
      { length: 7 },
      (_, index) =>
        `chat/app/app-1/user-1/chat-1/file/${String(index + 1).repeat(32)}${index === 0 ? '' : '.pdf'}`
    );
    const missingKey = 'chat/app/app-1/user-1/chat-1/file/99999999999999999999999999999999.pdf';

    const createExternalUrls = vi
      .spyOn(source, 'createExternalUrls')
      .mockImplementation(async (paramsList) =>
        paramsList.map(({ key, filename, fallbackExtension }) => ({
          bucket: source.bucketName,
          key,
          url: `https://files.test/${encodeURIComponent(filename ?? 'file')}${
            fallbackExtension ? `.${fallbackExtension}` : ''
          }?key=${encodeURIComponent(key)}`
        }))
      );
    const createExternalUrl = vi.spyOn(source, 'createExternalUrl');
    const getFileMetadata = vi.fn<InstanceType<typeof S3ChatSource>['getFileMetadata']>(
      async (key) => {
        if (key === missingKey) {
          throw CommonErrEnum.fileNotFound;
        }
        if (key === validKeys[0]) {
          return {
            filename: 'origin-cover',
            extension: '',
            contentType: 'image/png',
            contentLength: 10
          };
        }
        return {
          filename: `origin-${key.slice(-8)}`,
          extension: 'pdf',
          contentType: 'application/pdf',
          contentLength: 100
        };
      }
    );
    source.getFileMetadata = getFileMetadata;

    const originalChatBucket = global.chatBucket;
    global.chatBucket = source;
    try {
      const getter = createChatFilePreviewUrlGetter({ expiredHours: 2 });
      const targets = [
        { key: validKeys[0] },
        { key: validKeys[0] },
        { key: validKeys[1], filename: 'report-1.pdf' },
        { key: validKeys[2], filename: 'report-2.pdf' },
        { key: validKeys[3], filename: 'report-3.pdf' },
        { key: validKeys[4], filename: 'report-4.pdf' },
        { key: validKeys[5], filename: 'report-5.pdf' },
        { key: validKeys[6], filename: 'report-6.pdf' },
        { key: missingKey, filename: 'expired.pdf' }
      ];

      await getter.preload?.(targets);

      // 8 个唯一 key 各查 1 次 HEAD，7 个存在对象合并为 1 次 createExternalUrls 批量签发，不走单条入口。
      expect(getFileMetadata).toHaveBeenCalledTimes(8);
      expect(createExternalUrls).toHaveBeenCalledTimes(1);
      expect(createExternalUrls.mock.calls[0]?.[0]).toHaveLength(7);
      expect(createExternalUrls.mock.calls[0]?.[0][0]).toEqual({
        key: validKeys[0],
        expiredHours: 2,
        filename: 'origin-cover',
        fallbackExtension: 'png'
      });
      expect(createExternalUrl).not.toHaveBeenCalled();

      // 读取缓存结果不再触发任何额外 S3 或签发调用，且保留 getResolvedFilename 语义。
      const firstUrl = await getter(validKeys[0]);
      expect(firstUrl).toContain('origin-cover.png');
      expect(getter.getResolvedFilename?.(validKeys[0])).toBe('origin-cover');
      expect(await getter(validKeys[1], 'report-1.pdf')).toContain('report-1.pdf');
      await expect(getter(missingKey, 'expired.pdf')).rejects.toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });
      expect(getFileMetadata).toHaveBeenCalledTimes(8);
      expect(createExternalUrls).toHaveBeenCalledTimes(1);

      // 底层批量签发抛出系统异常时必须原样上抛，不被吞掉。
      const systemError = new Error('download alias store unavailable');
      createExternalUrls.mockRejectedValueOnce(systemError);
      const failingGetter = createChatFilePreviewUrlGetter();
      await expect(
        failingGetter.preload?.([{ key: validKeys[1], filename: 'report-1.pdf' }])
      ).rejects.toBe(systemError);
    } finally {
      global.chatBucket = originalChatBucket;
    }
  });

  it('bounds concurrent S3 metadata reads in createChatFilePreviewUrlGetter.preload while preserving expired isolation and single batch signing', async () => {
    const source = new S3ChatSource();
    const totalKeys = 25;
    const keys = Array.from(
      { length: totalKeys },
      (_, index) => `chat/app/app-1/user-1/chat-1/file/${String(index + 1).padStart(32, '0')}.pdf`
    );
    const missingKey = keys[12]!;
    const transientErrorKey = keys[18]!;

    let inFlight = 0;
    let maxInFlight = 0;
    const getFileMetadata = vi.fn<InstanceType<typeof S3ChatSource>['getFileMetadata']>(
      async (key) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 2));
          if (key === missingKey) {
            throw CommonErrEnum.fileNotFound;
          }
          if (key === transientErrorKey) {
            throw new Error('temporary s3 timeout');
          }
          return {
            filename: `origin-${key.slice(-8)}`,
            extension: 'pdf',
            contentType: 'application/pdf',
            contentLength: 100
          };
        } finally {
          inFlight -= 1;
        }
      }
    );
    const createExternalUrls = vi
      .spyOn(source, 'createExternalUrls')
      .mockImplementation(async (paramsList) =>
        paramsList.map(({ key, filename }) => ({
          bucket: source.bucketName,
          key,
          url: `https://files.test/${encodeURIComponent(filename ?? 'file')}?key=${encodeURIComponent(key)}`
        }))
      );
    source.getFileMetadata = getFileMetadata;

    const originalChatBucket = global.chatBucket;
    global.chatBucket = source;
    try {
      const getter = createChatFilePreviewUrlGetter();
      await getter.preload?.(keys.map((key, index) => ({ key, filename: `doc-${index}.pdf` })));

      expect(getFileMetadata).toHaveBeenCalledTimes(totalKeys);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(10);
      expect(createExternalUrls).toHaveBeenCalledTimes(1);
      expect(createExternalUrls.mock.calls[0]?.[0]).toHaveLength(totalKeys - 1);
      expect(createExternalUrls.mock.calls[0]?.[0].map((item) => item.key)).not.toContain(
        missingKey
      );

      // 缺失对象被局部隔离，瞬态元数据异常降级继续签发，读取缓存不触发额外调用。
      await expect(getter(missingKey, 'doc-12.pdf')).rejects.toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });
      await expect(getter(transientErrorKey, 'doc-18.pdf')).resolves.toContain('doc-18.pdf');
      expect(getFileMetadata).toHaveBeenCalledTimes(totalKeys);
      expect(createExternalUrls).toHaveBeenCalledTimes(1);
    } finally {
      global.chatBucket = originalChatBucket;
    }
  });
});
