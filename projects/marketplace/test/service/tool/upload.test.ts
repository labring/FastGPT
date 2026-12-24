import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdkMocks = vi.hoisted(() => ({
  parsePkg: vi.fn()
}));

const repoMocks = vi.hoisted(() => ({
  publishToolVersion: vi.fn(
    async ({
      record,
      uploadObjects
    }: {
      record: Record<string, unknown>;
      uploadObjects?: () => Promise<void>;
    }) => {
      await uploadObjects?.();
      return record;
    }
  )
}));

const s3Mocks = vi.hoisted(() => ({
  getPkgFilename: vi.fn(({ pluginId, version, etag }) => `${pluginId}@${version}@${etag}.pkg`),
  getPkgDownloadURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  getPkgObjectKey: vi.fn(({ source, pluginId, version, filename, publishId }) =>
    publishId
      ? source && filename
        ? `pkgs/${source}/${publishId}/${filename}`
        : `pkgs/${pluginId}/${publishId}/${version}.pkg`
      : source && filename
        ? `pkgs/${source}/${filename}`
        : `pkgs/${pluginId}/${version}.pkg`
  ),
  getPluginAssetObjectKey: vi.fn(({ source, pluginId, version, etag, publishId, filePath }) =>
    publishId
      ? [
          source ?? 'system',
          'plugin',
          'revisions',
          publishId,
          pluginId,
          version,
          etag,
          ...filePath
        ].join('/')
      : [source ?? 'assets', pluginId, version, etag, ...filePath].join('/')
  ),
  getPublicURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  uploadBufferToS3: vi.fn(),
  uploadPkgToS3: vi.fn()
}));

const dataMocks = vi.hoisted(() => ({
  refreshToolList: vi.fn()
}));

vi.mock('@fastgpt/global/sdk/fastgpt-plugin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/global/sdk/fastgpt-plugin')>()),
  ...sdkMocks
}));

vi.mock('../../../src/service/plugin/repo', () => ({
  pluginRepo: repoMocks
}));

vi.mock('../../../src/service/s3', () => s3Mocks);

vi.mock('../../../src/service/tool/data', () => dataMocks);

vi.mock('../../../src/service/mongo/models/tool', () => ({
  MarketplaceToolManifestZodSchema: { parse: (value: unknown) => value }
}));

const createFile = (filename: string, body: string, contentType = 'text/plain') => ({
  filename,
  contentType,
  stream: Readable.from([body])
});

const createToolInfo = () => ({
  type: 'tool',
  pluginId: 'tool-a',
  version: '1.2.3',
  etag: 'etag-123',
  name: { en: 'Tool A' },
  description: { en: 'Tool A description' },
  readmeUrl: 'https://cdn.example.com/assets/tool-a/README.md',
  readmeUrls: {
    en: 'https://cdn.example.com/assets/tool-a/README.en.md',
    'zh-CN': 'https://cdn.example.com/assets/tool-a/README.zh-CN.md'
  }
});

describe('uploadMarketplacePkg', () => {
  beforeEach(() => {
    sdkMocks.parsePkg.mockReset();
    repoMocks.publishToolVersion.mockReset();
    repoMocks.publishToolVersion.mockImplementation(
      async ({
        record,
        uploadObjects
      }: {
        record: Record<string, unknown>;
        uploadObjects?: () => Promise<void>;
      }) => {
        await uploadObjects?.();
        return record;
      }
    );
    Object.values(s3Mocks).forEach((mock) => {
      if (typeof mock === 'function' && 'mockClear' in mock) {
        mock.mockClear();
      }
    });
    dataMocks.refreshToolList.mockReset();
  });

  it('uploads pkg, parsed assets, publishes manifest and refreshes cache', async () => {
    const tool = createToolInfo();
    sdkMocks.parsePkg.mockResolvedValue([
      {
        info: tool,
        files: {
          readme: createFile('README.md', '# readme'),
          readmes: {
            en: createFile('README.en.md', '# English readme'),
            'zh-CN': createFile('README.zh-CN.md', '# 中文 readme')
          },
          logos: [createFile('logo.svg', '<svg />', 'image/svg+xml')],
          assets: [createFile('docs/guide.md', 'guide')]
        }
      },
      null
    ]);
    s3Mocks.uploadPkgToS3.mockResolvedValue(undefined);
    s3Mocks.uploadBufferToS3.mockResolvedValue(undefined);
    dataMocks.refreshToolList.mockResolvedValue(undefined);

    let publishedRecord: Record<string, unknown> | undefined;
    repoMocks.publishToolVersion.mockImplementationOnce(async ({ record, uploadObjects }) => {
      await uploadObjects?.();
      publishedRecord = record;
      return record;
    });

    const { uploadMarketplacePkg } = await import('../../../src/service/tool/upload');
    const result = await uploadMarketplacePkg({
      buffer: Buffer.from('pkg'),
      source: 'official'
    });

    const publishId = String(publishedRecord?.publishId ?? '');
    expect(publishId.length).toBeGreaterThan(0);

    expect(sdkMocks.parsePkg).toHaveBeenCalledWith({
      input: Buffer.from('pkg'),
      getAccessURL: expect.any(Function)
    });
    expect(s3Mocks.uploadPkgToS3).toHaveBeenCalledWith({
      objectKey: `pkgs/official/${publishId}/tool-a@1.2.3@etag-123.pkg`,
      buffer: Buffer.from('pkg'),
      filename: 'tool-a@1.2.3@etag-123.pkg'
    });
    expect(s3Mocks.uploadBufferToS3).toHaveBeenCalledTimes(5);
    expect(s3Mocks.uploadBufferToS3).toHaveBeenCalledWith({
      objectKey: `official/plugin/revisions/${publishId}/tool-a/1.2.3/etag-123/README.md`,
      buffer: Buffer.from('# readme'),
      filename: 'README.md',
      contentType: 'text/plain'
    });
    expect(s3Mocks.uploadBufferToS3).toHaveBeenCalledWith({
      objectKey: `official/plugin/revisions/${publishId}/tool-a/1.2.3/etag-123/README.en.md`,
      buffer: Buffer.from('# English readme'),
      filename: 'README.en.md',
      contentType: 'text/plain'
    });
    expect(s3Mocks.uploadBufferToS3).toHaveBeenCalledWith({
      objectKey: `official/plugin/revisions/${publishId}/tool-a/1.2.3/etag-123/README.zh-CN.md`,
      buffer: Buffer.from('# 中文 readme'),
      filename: 'README.zh-CN.md',
      contentType: 'text/plain'
    });
    expect(repoMocks.publishToolVersion).toHaveBeenCalledWith({
      record: expect.objectContaining({
        pluginId: 'tool-a',
        version: '1.2.3',
        publishId
      }),
      uploadObjects: expect.any(Function)
    });
    expect(publishedRecord).toEqual(
      expect.objectContaining({
        type: 'tool',
        pluginId: 'tool-a',
        version: '1.2.3',
        etag: 'etag-123',
        source: 'official',
        publishId,
        downloadObjectKey: `pkgs/official/${publishId}/tool-a@1.2.3@etag-123.pkg`,
        downloadUrl: `https://cdn.example.com/pkgs/official/${publishId}/tool-a@1.2.3@etag-123.pkg`,
        readmeUrl: 'https://cdn.example.com/assets/tool-a/README.md',
        readmeUrls: {
          en: 'https://cdn.example.com/assets/tool-a/README.en.md',
          'zh-CN': 'https://cdn.example.com/assets/tool-a/README.zh-CN.md'
        },
        filename: 'tool-a@1.2.3@etag-123.pkg',
        size: 3
      })
    );
    expect(dataMocks.refreshToolList).toHaveBeenCalled();
    expect(result).toEqual({
      pluginId: 'tool-a',
      version: '1.2.3',
      etag: 'etag-123',
      source: 'official',
      downloadUrl: `https://cdn.example.com/pkgs/official/${publishId}/tool-a@1.2.3@etag-123.pkg`,
      tool
    });
  });

  it('waits for late-finishing pkg upload to settle before failing and releasing the version lock when an asset upload fails', async () => {
    const tool = createToolInfo();
    sdkMocks.parsePkg.mockResolvedValue([
      {
        info: tool,
        files: {
          readme: createFile('README.md', '# readme')
        }
      },
      null
    ]);

    const s3Objects = new Map<string, string>();
    let writtenPkgKey = '';
    let resolvePkgUpload!: () => void;
    const pkgUploadDeferred = new Promise<void>((resolve) => {
      resolvePkgUpload = resolve;
    });
    const events: string[] = [];

    s3Mocks.uploadPkgToS3.mockImplementationOnce(async ({ objectKey }: { objectKey: string }) => {
      events.push('pkg:start');
      await pkgUploadDeferred;
      writtenPkgKey = objectKey;
      s3Objects.set(objectKey, 'late-pkg');
      events.push('pkg:written');
    });
    s3Mocks.uploadBufferToS3.mockImplementationOnce(async () => {
      events.push('asset:fail');
      throw new Error('Asset upload failed');
    });

    let lockReleased = false;
    let committed = false;
    repoMocks.publishToolVersion.mockImplementationOnce(async ({ record, uploadObjects }) => {
      events.push('lock:acquired');
      try {
        await uploadObjects?.();
        committed = true;
        return record;
      } finally {
        lockReleased = true;
        events.push('lock:released');
      }
    });

    const { uploadMarketplacePkg } = await import('../../../src/service/tool/upload');

    let uploadSettled = false;
    const uploadPromise = uploadMarketplacePkg({
      buffer: Buffer.from('pkg'),
      source: 'official'
    }).then(
      () => {
        uploadSettled = true;
        return { status: 'resolved' as const };
      },
      (error: unknown) => {
        uploadSettled = true;
        return { status: 'rejected' as const, error };
      }
    );

    // 附件已立即失败，但在途的 pkg 写入尚未结束，锁与上传调用都不得提前退出。
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual(['lock:acquired', 'pkg:start', 'asset:fail']);
    expect(lockReleased).toBe(false);
    expect(uploadSettled).toBe(false);

    // 让在途的 pkg 写入完成，随后锁才释放并抛出附件失败；后续删除即可彻底清空不再复活。
    resolvePkgUpload();
    const outcome = await uploadPromise;

    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') {
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toBe('Asset upload failed');
    }
    expect(lockReleased).toBe(true);
    expect(committed).toBe(false);
    expect(dataMocks.refreshToolList).not.toHaveBeenCalled();
    expect(events).toEqual([
      'lock:acquired',
      'pkg:start',
      'asset:fail',
      'pkg:written',
      'lock:released'
    ]);

    // 模拟锁释放后紧接着的删除清理：由于所有在途写入已结束，清理后对象不会再次出现。
    expect(writtenPkgKey).toContain('pkgs/official/');
    s3Objects.delete(writtenPkgKey);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(s3Objects.size).toBe(0);
  });

  it('formats parser reason when pkg parsing fails', async () => {
    sdkMocks.parsePkg.mockResolvedValue([null, { reason: 'Invalid manifest' }]);

    const { uploadMarketplacePkg } = await import('../../../src/service/tool/upload');

    await expect(uploadMarketplacePkg({ buffer: Buffer.from('bad pkg') })).rejects.toThrow(
      'Invalid manifest'
    );
    expect(s3Mocks.uploadPkgToS3).not.toHaveBeenCalled();
    expect(repoMocks.publishToolVersion).not.toHaveBeenCalled();
  });

  it('rejects unsupported pkg types', async () => {
    sdkMocks.parsePkg.mockResolvedValue([
      {
        info: {
          type: 'app',
          pluginId: 'app-a',
          version: '1.0.0',
          etag: 'etag'
        },
        files: {}
      },
      null
    ]);

    const { uploadMarketplacePkg } = await import('../../../src/service/tool/upload');

    await expect(uploadMarketplacePkg({ buffer: Buffer.from('pkg') })).rejects.toThrow(
      'Unsupported plugin type: app'
    );
    expect(s3Mocks.uploadPkgToS3).not.toHaveBeenCalled();
  });

  it('rejects pkg with invalid engines.pluginServer semver range', async () => {
    sdkMocks.parsePkg.mockResolvedValue([
      {
        info: {
          ...createToolInfo(),
          engines: { pluginServer: 'not-a-valid-range' }
        },
        files: {}
      },
      null
    ]);

    const { uploadMarketplacePkg } = await import('../../../src/service/tool/upload');
    const { MarketplaceHttpError } = await import('../../../src/service/middleware/entry');

    await expect(uploadMarketplacePkg({ buffer: Buffer.from('pkg') })).rejects.toMatchObject({
      name: MarketplaceHttpError.name,
      statusCode: 400
    });
    expect(s3Mocks.uploadPkgToS3).not.toHaveBeenCalled();
    expect(repoMocks.publishToolVersion).not.toHaveBeenCalled();
  });

  it('validates real pkg archives with locked SDK parsePkg: 200 for valid/omitted engines, 400 for invalid range/whitespace/number, and 500 for system errors', async () => {
    const actualSdk = await vi.importActual<typeof import('@fastgpt/global/sdk/fastgpt-plugin')>(
      '@fastgpt/global/sdk/fastgpt-plugin'
    );
    sdkMocks.parsePkg.mockImplementation((params) => actualSdk.parsePkg(params));

    const buildZipBuffer = (files: Array<{ name: string; content: Buffer | string }>) => {
      const localParts: Buffer[] = [];
      const centralParts: Buffer[] = [];
      let offset = 0;

      for (const file of files) {
        const nameBuf = Buffer.from(file.name, 'utf-8');
        const dataBuf = Buffer.isBuffer(file.content)
          ? file.content
          : Buffer.from(file.content, 'utf-8');
        const checksum = crc32(dataBuf);

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0, 6);
        localHeader.writeUInt16LE(0, 8);
        localHeader.writeUInt16LE(0, 10);
        localHeader.writeUInt16LE(0, 12);
        localHeader.writeUInt32LE(checksum, 14);
        localHeader.writeUInt32LE(dataBuf.length, 18);
        localHeader.writeUInt32LE(dataBuf.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localParts.push(localHeader, nameBuf, dataBuf);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0, 8);
        centralHeader.writeUInt16LE(0, 10);
        centralHeader.writeUInt16LE(0, 12);
        centralHeader.writeUInt16LE(0, 14);
        centralHeader.writeUInt32LE(checksum, 16);
        centralHeader.writeUInt32LE(dataBuf.length, 20);
        centralHeader.writeUInt32LE(dataBuf.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);

        centralParts.push(centralHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + dataBuf.length;
      }

      const centralDir = Buffer.concat(centralParts);
      const endRecord = Buffer.alloc(22);
      endRecord.writeUInt32LE(0x06054b50, 0);
      endRecord.writeUInt16LE(0, 4);
      endRecord.writeUInt16LE(0, 6);
      endRecord.writeUInt16LE(files.length, 8);
      endRecord.writeUInt16LE(files.length, 10);
      endRecord.writeUInt32LE(centralDir.length, 12);
      endRecord.writeUInt32LE(offset, 16);
      endRecord.writeUInt16LE(0, 20);

      return Buffer.concat([...localParts, centralDir, endRecord]);
    };

    const makePkg = (engines?: unknown) =>
      buildZipBuffer([
        { name: 'index.js', content: 'export default {};\n' },
        { name: 'logo.svg', content: '<svg></svg>' },
        {
          name: 'manifest.json',
          content: JSON.stringify({
            type: 'tool',
            pluginId: 'real-pkg-tool',
            version: '1.0.0',
            name: { en: 'Real Pkg Tool', 'zh-CN': '真实包工具' },
            description: { en: 'Real pkg test', 'zh-CN': '真实包测试' },
            icon: 'logo.svg',
            tags: ['tools'],
            inputSchema: { type: 'object', properties: {} },
            outputSchema: { type: 'object', properties: {} },
            secretSchema: { type: 'object', properties: {} },
            ...(engines !== undefined ? { engines } : {})
          })
        }
      ]);

    const { uploadMarketplacePkg } = await import('../../../src/service/tool/upload');
    const { MarketplaceHttpError } = await import('../../../src/service/middleware/entry');

    // 1. 合法 engines.pluginServer -> 成功持久化
    const validRes = await uploadMarketplacePkg({ buffer: makePkg({ pluginServer: '>=1.4.0' }) });
    expect(validRes.pluginId).toBe('real-pkg-tool');
    expect(repoMocks.publishToolVersion).toHaveBeenLastCalledWith(
      expect.objectContaining({
        record: expect.objectContaining({
          engines: { pluginServer: '>=1.4.0' }
        })
      })
    );

    // 2. 缺省 engines -> 成功
    const omittedRes = await uploadMarketplacePkg({ buffer: makePkg(undefined) });
    expect(omittedRes.pluginId).toBe('real-pkg-tool');

    // 3. 非法范围字符串、纯空格、数字 -> 全部映射为 400 MarketplaceHttpError
    for (const invalidEngines of [
      { pluginServer: 'not-a-valid-range' },
      { pluginServer: '   ' },
      { pluginServer: 123 }
    ]) {
      await expect(
        uploadMarketplacePkg({ buffer: makePkg(invalidEngines) })
      ).rejects.toMatchObject({
        name: MarketplaceHttpError.name,
        statusCode: 400
      });
    }

    // 4. S3 URL 解析抛出的系统异常保留 500 分类（不包装为 400 MarketplaceHttpError）
    s3Mocks.getPublicURLByKey.mockImplementationOnce(() => {
      throw new Error('S3 public endpoint not configured');
    });
    const sysErr = await uploadMarketplacePkg({ buffer: makePkg({ pluginServer: '>=1.4.0' }) }).catch(
      (err: unknown) => err
    );
    expect(sysErr).toBeInstanceOf(Error);
    expect(sysErr).not.toBeInstanceOf(MarketplaceHttpError);
    if (sysErr instanceof Error) {
      expect(sysErr.message).toBe('S3 public endpoint not configured');
    }
  });

  it('preserves 500 for explicit structured server errors and maps structured client validation errors to 400', async () => {
    const { uploadMarketplacePkg } = await import('../../../src/service/tool/upload');
    const { MarketplaceHttpError } = await import('../../../src/service/middleware/entry');

    sdkMocks.parsePkg.mockResolvedValueOnce([
      null,
      {
        code: 'http.internal_server_error',
        reason: { en: 'Upstream storage fault', 'zh-CN': '上游存储异常' }
      }
    ]);
    const serverErr = await uploadMarketplacePkg({ buffer: Buffer.from('pkg') }).catch(
      (err: unknown) => err
    );
    expect(serverErr).toBeInstanceOf(Error);
    expect(serverErr).not.toBeInstanceOf(MarketplaceHttpError);

    sdkMocks.parsePkg.mockResolvedValueOnce([
      null,
      {
        code: 'http.validation_failed',
        reason: { en: 'Invalid manifest schema', 'zh-CN': '清单格式非法' }
      }
    ]);
    await expect(uploadMarketplacePkg({ buffer: Buffer.from('pkg') })).rejects.toMatchObject({
      name: MarketplaceHttpError.name,
      statusCode: 400
    });
  });
});
