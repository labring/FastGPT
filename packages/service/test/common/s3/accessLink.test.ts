import { clearTestDalMongoModels, getMongoServerTime } from '@fastgpt/dal/db/testing';
import { connectionLogMongo, connectionMongo } from '@fastgpt/service/common/mongo';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resetS3TestModules = () => {
  vi.resetModules();
  clearTestDalMongoModels([connectionMongo, connectionLogMongo]);
};

const getMongoTestCollection = (name: string) => {
  const database = connectionMongo.connection.db;
  if (!database) {
    throw new Error('MongoDB test connection is not ready');
  }
  return database.collection(name);
};

const strongFileTokenKey = '1234567890abcdef1234567890abcdef';
const originalEnv = {
  FILE_TOKEN_KEY: process.env.FILE_TOKEN_KEY,
  fileDomain: getTestInstanceConfig().storage.fileDomain,
  publicUrl: getTestInstanceConfig().site.publicUrl,
  FILE_DOWNLOAD_PUBLIC_URL_PREFIX: process.env.FILE_DOWNLOAD_PUBLIC_URL_PREFIX,
  FE_DOMAIN: process.env.FE_DOMAIN,
  NEXT_PUBLIC_BASE_URL: process.env.NEXT_PUBLIC_BASE_URL
};

const loadAccessLinkModules = async (
  env: {
    fileDomain?: string;
    fileDownloadPublicUrlPrefix?: string;
    publicUrl?: string;
    nextPublicBaseUrl?: string;
  } = {}
) => {
  resetS3TestModules();
  vi.stubEnv('FILE_TOKEN_KEY', strongFileTokenKey);
  getTestInstanceConfig().storage.fileDomain = env.fileDomain ?? 'https://files.example.com/';
  vi.stubEnv('FILE_DOWNLOAD_PUBLIC_URL_PREFIX', env.fileDownloadPublicUrlPrefix);
  getTestInstanceConfig().site.publicUrl = env.publicUrl ?? 'https://app.example.com';
  vi.stubEnv('FE_DOMAIN', 'https://ignored-legacy.test');
  vi.stubEnv('NEXT_PUBLIC_BASE_URL', env.nextPublicBaseUrl ?? '/fastgpt');

  const [
    accessLink,
    accessLinkServiceMod,
    accessLinkUtils,
    downloadAliasServiceMod,
    downloadAliasStoreMod,
    uploadSessionStoreMod
  ] = await Promise.all([
    import('@fastgpt/service/common/s3/accessLink'),
    import('@fastgpt/service/common/s3/accessLink/accessLinkService'),
    import('@fastgpt/service/common/s3/accessLink/utils'),
    import('@fastgpt/service/common/s3/accessLink/downloadAlias/aliasService'),
    import('@fastgpt/service/common/s3/accessLink/downloadAlias/store'),
    import('@fastgpt/service/common/s3/accessLink/uploadSession/store')
  ]);

  return {
    ...accessLink,
    s3AccessLinkService: accessLinkServiceMod.s3AccessLinkService,
    hashS3UploadToken: accessLinkUtils.hashS3UploadToken,
    s3DownloadAliasService: downloadAliasServiceMod.s3DownloadAliasService,
    s3DownloadAliasStore: downloadAliasStoreMod.s3DownloadAliasStore,
    s3UploadSessionStore: uploadSessionStoreMod.s3UploadSessionStore
  };
};

const getFutureDate = (minutes: number) => new Date(Date.now() + minutes * 60 * 1000);

const extractLastPathSegment = (url: string) => url.split('/').pop() || '';

describe('s3 access link', () => {
  beforeEach(() => {
    resetS3TestModules();
  });

  afterEach(() => {
    vi.stubEnv('FILE_TOKEN_KEY', originalEnv.FILE_TOKEN_KEY);
    getTestInstanceConfig().storage.fileDomain = originalEnv.fileDomain;
    getTestInstanceConfig().site.publicUrl = originalEnv.publicUrl;
    vi.stubEnv('FILE_DOWNLOAD_PUBLIC_URL_PREFIX', originalEnv.FILE_DOWNLOAD_PUBLIC_URL_PREFIX);
    vi.stubEnv('FE_DOMAIN', originalEnv.FE_DOMAIN);
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', originalEnv.NEXT_PUBLIC_BASE_URL);
    vi.restoreAllMocks();
  });

  it('uses saved domains immediately and falls back to the live site.publicUrl after an explicit clear', async () => {
    vi.stubEnv('FILE_DOMAIN', 'https://ignored-legacy.test');
    const { createS3DownloadAccessUrl, createS3UploadAccessUrl } = await loadAccessLinkModules();
    const download = {
      bucketName: 'fastgpt-private',
      objectKey: 'test/hot-domain.txt',
      expiredTime: getFutureDate(10)
    };
    const before = await createS3DownloadAccessUrl(download);
    getTestInstanceConfig().storage.fileDomain = 'https://updated.test/';
    const after = await createS3DownloadAccessUrl(download);
    expect(after).toBe(before.replace('https://files.example.com', 'https://updated.test'));
    getTestInstanceConfig().storage.fileDomain = '';
    const fallback = await createS3DownloadAccessUrl(download);
    expect(fallback).toBe(before.replace('https://files.example.com', 'https://app.example.com'));
    const upload = await createS3UploadAccessUrl({
      ...download,
      maxSize: 1024,
      uploadPolicy: { defaultContentType: 'text/plain' }
    });
    expect(upload).toMatch(/^https:\/\/app\.example\.com\/fastgpt\/api\/system\/file\/u\//);
    getTestInstanceConfig().site.publicUrl = '';
    const relative = await createS3DownloadAccessUrl(download);
    expect(relative).toBe(before.replace('https://files.example.com', ''));
    vi.unstubAllEnvs();
  });

  it('creates stable short download URLs backed by one alias document', async () => {
    const {
      createS3DownloadAccessUrl,
      parseSignedS3DownloadAlias,
      verifyS3DownloadAccess,
      revokeS3DownloadAlias,
      s3DownloadAliasService
    } = await loadAccessLinkModules();
    const aliasesCol = getMongoTestCollection('s3_download_aliases');
    const params = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/file.png',
      expiredTime: getFutureDate(30),
      filename: 'file.png',
      responseContentType: 'image/png'
    };

    const firstUrl = await createS3DownloadAccessUrl(params);
    const secondUrl = await createS3DownloadAccessUrl(params);

    expect(firstUrl).toBe(secondUrl);
    expect(firstUrl).toMatch(
      /^https:\/\/files\.example\.com\/fastgpt\/api\/system\/file\/d\/v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}\.png$/
    );
    expect(firstUrl).not.toContain(params.objectKey);

    const signedAlias = extractLastPathSegment(firstUrl);
    const { aliasId } = parseSignedS3DownloadAlias(signedAlias);
    expect(
      await aliasesCol.countDocuments({
        bucketName: params.bucketName,
        objectKey: params.objectKey
      })
    ).toBe(1);
    const alias = await s3DownloadAliasService.findByAliasId({ aliasId });
    expect(alias?.bucketName).toBe(params.bucketName);
    expect(alias?.objectKey).toBe(params.objectKey);
    expect(alias?.purgeAt.getTime()).toBeGreaterThan(params.expiredTime.getTime());

    const verified = await verifyS3DownloadAccess(signedAlias);
    expect(verified).toMatchObject({
      bucketName: params.bucketName,
      objectKey: params.objectKey,
      filename: params.filename,
      responseContentType: params.responseContentType
    });
    expect(verified.expiresAt).toBeInstanceOf(Date);

    await revokeS3DownloadAlias(aliasId);

    const revokedAlias = await s3DownloadAliasService.findByAliasId({ aliasId });
    expect(revokedAlias?.disabledAt).toBeInstanceOf(Date);

    await expect(verifyS3DownloadAccess(signedAlias)).rejects.toThrow('DownloadAliasRevoked');
  });

  it('uses one batch lookup and insert on s3DownloadAliasStore for unique download aliases', async () => {
    const { createS3DownloadAccessUrls, s3DownloadAliasStore } = await loadAccessLinkModules();
    const aliasesCol = getMongoTestCollection('s3_download_aliases');
    const findByAliasKeysWithNowSpy = vi.spyOn(s3DownloadAliasStore, 'findByAliasKeysWithNow');
    const createManySpy = vi.spyOn(s3DownloadAliasStore, 'createMany');
    const firstParams = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/batch-first.png',
      expiredTime: getFutureDate(30)
    };
    const secondParams = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/batch-second.png',
      expiredTime: getFutureDate(30)
    };

    const urls = await createS3DownloadAccessUrls([firstParams, secondParams, firstParams]);

    expect(urls).toHaveLength(3);
    expect(urls[0]).toBe(urls[2]);
    expect(findByAliasKeysWithNowSpy).toHaveBeenCalledTimes(1);
    expect(findByAliasKeysWithNowSpy).toHaveBeenCalledWith([
      expect.any(String),
      expect.any(String)
    ]);
    expect(createManySpy).toHaveBeenCalledTimes(1);
    expect(createManySpy.mock.calls[0]?.[0]).toHaveLength(2);
    expect(
      await aliasesCol.countDocuments({
        bucketName: firstParams.bucketName,
        objectKey: firstParams.objectKey
      })
    ).toBe(1);
    expect(
      await aliasesCol.countDocuments({
        bucketName: secondParams.bucketName,
        objectKey: secondParams.objectKey
      })
    ).toBe(1);
  });

  it('uses one batch touchLeases call on s3DownloadAliasStore when a batch of reused aliases needs lease renewal', async () => {
    const { createS3DownloadAccessUrls, s3DownloadAliasStore } = await loadAccessLinkModules();
    const params = ['first', 'second'].map((name) => ({
      bucketName: 'fastgpt-private',
      objectKey: `dataset/team-1/renew-${name}.png`,
      expiredTime: getFutureDate(10)
    }));
    await createS3DownloadAccessUrls(params);
    const touchLeasesSpy = vi.spyOn(s3DownloadAliasStore, 'touchLeases');

    await createS3DownloadAccessUrls(
      params.map((item) => ({
        ...item,
        expiredTime: getFutureDate(60 * 48)
      }))
    );

    expect(touchLeasesSpy).toHaveBeenCalledTimes(1);
    expect(touchLeasesSpy.mock.calls[0]?.[0]).toHaveLength(2);
  });

  it('uses public download URL prefix without changing upload URLs', async () => {
    const { createS3DownloadAccessUrl, createS3UploadAccessUrl, verifyS3DownloadAccess } =
      await loadAccessLinkModules({
        fileDomain: 'https://app.example.com/',
        fileDownloadPublicUrlPrefix: 'https://files.example.com/'
      });
    const aliasesCol = getMongoTestCollection('s3_download_aliases');
    const downloadParams = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/public-prefix.png',
      expiredTime: getFutureDate(30),
      filename: 'public-prefix.png'
    };

    const downloadUrl = await createS3DownloadAccessUrl(downloadParams);
    const uploadUrl = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/public-prefix.txt',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain',
        allowedExtensions: ['.txt']
      }
    });

    expect(downloadUrl).toMatch(
      /^https:\/\/files\.example\.com\/v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}\.png$/
    );
    expect(uploadUrl).toMatch(
      /^https:\/\/app\.example\.com\/fastgpt\/api\/system\/file\/u\/[A-Za-z0-9_-]{22}$/
    );

    await expect(
      verifyS3DownloadAccess(extractLastPathSegment(downloadUrl))
    ).resolves.toMatchObject({
      bucketName: downloadParams.bucketName,
      objectKey: downloadParams.objectKey
    });

    expect(
      await aliasesCol.countDocuments({
        bucketName: downloadParams.bucketName,
        objectKey: downloadParams.objectKey
      })
    ).toBe(1);
  });

  it('verifies a persisted legacy upload session containing float maxSize and fileHint.size on real MongoDB', async () => {
    const { createS3UploadAccessUrl, verifyS3UploadSessionToken } = await loadAccessLinkModules();
    const sessionsCol = getMongoTestCollection('s3_upload_sessions');

    const uploadUrl = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/legacy-float.txt',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain',
        allowedExtensions: ['.txt']
      },
      fileHint: {
        filename: 'legacy-float.txt',
        size: 12
      }
    });
    const token = extractLastPathSegment(uploadUrl);

    // 模拟历史持久化会话中的浮点 maxSize 与 fileHint.size
    await sessionsCol.updateOne(
      { objectKey: 'chat/app/user/chat/legacy-float.txt' },
      { $set: { maxSize: 12.5, 'fileHint.size': 12.5 } }
    );

    await expect(verifyS3UploadSessionToken(token)).resolves.toMatchObject({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/legacy-float.txt',
      maxSize: 12.5,
      fileHint: {
        filename: 'legacy-float.txt',
        size: 12.5
      }
    });
  });

  it('supports path based public download URL prefix', async () => {
    const { createS3DownloadAccessUrl } = await loadAccessLinkModules({
      fileDomain: 'https://app.example.com/',
      fileDownloadPublicUrlPrefix: 'https://files.example.com/f/'
    });

    const downloadUrl = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/path-prefix.png',
      expiredTime: getFutureDate(30),
      filename: 'path-prefix.png'
    });

    expect(downloadUrl).toMatch(
      /^https:\/\/files\.example\.com\/f\/v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}\.png$/
    );
  });

  it('extends download alias purgeAt without creating another alias document', async () => {
    const { createS3DownloadAccessUrl, parseSignedS3DownloadAlias, s3DownloadAliasService } =
      await loadAccessLinkModules();
    const aliasesCol = getMongoTestCollection('s3_download_aliases');
    const params = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/long-lived.png',
      filename: 'long-lived.png'
    };

    const firstUrl = await createS3DownloadAccessUrl({
      ...params,
      expiredTime: getFutureDate(10)
    });
    const { aliasId: firstAliasId } = parseSignedS3DownloadAlias(extractLastPathSegment(firstUrl));
    const firstAlias = await s3DownloadAliasService.findByAliasId({ aliasId: firstAliasId });
    expect(firstAlias).toBeDefined();

    const secondUrl = await createS3DownloadAccessUrl({
      ...params,
      expiredTime: getFutureDate(60 * 48)
    });
    const { aliasId: secondAliasId } = parseSignedS3DownloadAlias(
      extractLastPathSegment(secondUrl)
    );
    expect(secondAliasId).toBe(firstAliasId);
    expect(
      await aliasesCol.countDocuments({
        bucketName: params.bucketName,
        objectKey: params.objectKey
      })
    ).toBe(1);
    const renewedAlias = await s3DownloadAliasService.findByAliasId({ aliasId: secondAliasId });
    expect(renewedAlias?.purgeAt.getTime()).toBeGreaterThan(firstAlias?.purgeAt.getTime() || 0);
  });

  it('rejects expired or tampered signed aliases before alias lookup', async () => {
    const { assertS3DownloadAliasSignature, encodeExpiresAtMinute, signS3DownloadAlias } =
      await loadAccessLinkModules();
    const aliasId = 'R7mQG0Yh2kVxP9Za';
    const expMinute36 = encodeExpiresAtMinute(getFutureDate(10));
    const sig = signS3DownloadAlias({ aliasId, expMinute36, extension: 'png' });
    const tamperedExpMinute36 = (Number.parseInt(expMinute36, 36) + 60).toString(36);
    const expiredExpMinute36 = encodeExpiresAtMinute(getFutureDate(-10));
    const expiredSig = signS3DownloadAlias({
      aliasId,
      expMinute36: expiredExpMinute36,
      extension: 'png'
    });
    const v1Sig = signS3DownloadAlias({ aliasId, expMinute36, version: 'v1' });
    const v1ExpiredSig = signS3DownloadAlias({
      aliasId,
      expMinute36: expiredExpMinute36,
      version: 'v1'
    });

    // v2 合法签名通过，篡改过期时间、篡改扩展名与过期链接均拒绝
    expect(assertS3DownloadAliasSignature(`v2-${aliasId}-${expMinute36}-${sig}.png`)).toMatchObject(
      { version: 'v2', aliasId, extension: 'png' }
    );
    expect(() =>
      assertS3DownloadAliasSignature(`v2-${aliasId}-${tamperedExpMinute36}-${sig}.png`)
    ).toThrow('InvalidSignedAliasSignature');
    expect(() => assertS3DownloadAliasSignature(`v2-${aliasId}-${expMinute36}-${sig}.jpg`)).toThrow(
      'InvalidSignedAliasSignature'
    );
    expect(() =>
      assertS3DownloadAliasSignature(`v2-${aliasId}-${expiredExpMinute36}-${expiredSig}.png`)
    ).toThrow('ExpiredSignedAlias');

    // 存量 v1 点分格式（含离线冻结的旧版样本）仍兼容校验
    expect(
      assertS3DownloadAliasSignature('R7mQG0Yh2kVxP9Za.200000.42NZcU3jc37asuRDQ0BStA')
    ).toMatchObject({
      version: 'v1',
      aliasId: 'R7mQG0Yh2kVxP9Za',
      expMinute36: '200000',
      sig: '42NZcU3jc37asuRDQ0BStA'
    });
    expect(assertS3DownloadAliasSignature(`${aliasId}.${expMinute36}.${v1Sig}`)).toMatchObject({
      version: 'v1',
      aliasId
    });
    expect(() =>
      assertS3DownloadAliasSignature(`${aliasId}.${tamperedExpMinute36}.${v1Sig}`)
    ).toThrow('InvalidSignedAliasSignature');
    expect(() =>
      assertS3DownloadAliasSignature(`${aliasId}.${expiredExpMinute36}.${v1ExpiredSig}`)
    ).toThrow('ExpiredSignedAlias');
  });

  it('resolves signed download aliases only from configured download routes and public prefixes', async () => {
    const v2Alias = 'v2-R7mQG0Yh2kVxP9Za-200000-4k9LmN2pQrStUvWxYz12Ab.pdf';
    const externalCdnUrl =
      'https://cdn.example.com/reports/v2-quarterlyreport-2026-A1B2C3D4E5F6G7H8I9J0K1.pdf';

    await loadAccessLinkModules({
      fileDomain: 'https://files.example.com/',
      publicUrl: 'https://app.example.com',
      fileDownloadPublicUrlPrefix: 'https://short.example.com/f/',
      nextPublicBaseUrl: '/fastgpt'
    });
    const { resolveS3DownloadAliasFromUrl } =
      await import('@fastgpt/service/common/s3/accessLink/url');

    expect(
      resolveS3DownloadAliasFromUrl(
        `https://files.example.com/fastgpt/api/system/file/d/${v2Alias}`
      )
    ).toBe(v2Alias);
    expect(
      resolveS3DownloadAliasFromUrl(`https://app.example.com/fastgpt/api/system/file/d/${v2Alias}`)
    ).toBe(v2Alias);
    expect(resolveS3DownloadAliasFromUrl(`/fastgpt/api/system/file/d/${v2Alias}`)).toBe(v2Alias);
    expect(resolveS3DownloadAliasFromUrl(`https://short.example.com/f/${v2Alias}`)).toBe(v2Alias);

    // 非本实例域名、缺少 NEXT_PUBLIC_BASE_URL 的同域其他服务路径、嵌套子路径及普通外部 CDN 上形如 v2 的文件名均不识别为本实例短链
    expect(
      resolveS3DownloadAliasFromUrl(`https://app.example.com/api/system/file/d/${v2Alias}`)
    ).toBe('');
    expect(
      resolveS3DownloadAliasFromUrl(`https://short.example.com/api/system/file/d/${v2Alias}`)
    ).toBe('');
    expect(resolveS3DownloadAliasFromUrl(externalCdnUrl)).toBe('');
    expect(resolveS3DownloadAliasFromUrl(`https://short.example.com/f/nested/${v2Alias}`)).toBe('');
    expect(resolveS3DownloadAliasFromUrl(`https://short.example.com/${v2Alias}`)).toBe('');
    expect(
      resolveS3DownloadAliasFromUrl(
        `https://other-fastgpt.example.com/api/system/file/d/${v2Alias}`
      )
    ).toBe('');
  });

  it('only matches relative download routes when no public domain or prefix is configured', async () => {
    const v2Alias = 'v2-R7mQG0Yh2kVxP9Za-200000-4k9LmN2pQrStUvWxYz12Ab.pdf';
    const v1Alias = 'R7mQG0Yh2kVxP9Za.200000.42NZcU3jc37asuRDQ0BStA';

    // 默认未配置 storage.fileDomain、site.publicUrl 和 FILE_DOWNLOAD_PUBLIC_URL_PREFIX
    await loadAccessLinkModules({
      fileDomain: '',
      publicUrl: '',
      fileDownloadPublicUrlPrefix: '',
      nextPublicBaseUrl: ''
    });
    const defaultUrlMod = await import('@fastgpt/service/common/s3/accessLink/url');
    const defaultIssued = defaultUrlMod.buildS3AccessLinkDownloadUrl(v2Alias);
    expect(defaultIssued).toBe(`/api/system/file/d/${v2Alias}`);
    expect(defaultUrlMod.resolveS3DownloadAliasFromUrl(defaultIssued)).toBe(v2Alias);
    expect(defaultUrlMod.resolveS3DownloadAliasFromUrl(`/api/system/file/d/${v1Alias}`)).toBe(
      v1Alias
    );
    // 未配置公开域名时不猜测任意外部 origin 的归属，避免误拦跨实例短链
    expect(
      defaultUrlMod.resolveS3DownloadAliasFromUrl(
        `https://other-fastgpt.example.com/api/system/file/d/${v2Alias}`
      )
    ).toBe('');
    expect(
      defaultUrlMod.resolveS3DownloadAliasFromUrl(
        `https://other-fastgpt.example.com/api/system/file/d/${v1Alias}`
      )
    ).toBe('');
    expect(
      defaultUrlMod.isSignedDownloadAliasFilename({
        url: `https://other-fastgpt.example.com/api/system/file/d/${v2Alias}`,
        filename: v2Alias
      })
    ).toBe(false);
    expect(
      defaultUrlMod.isSignedDownloadAliasFilename({
        url: `https://other-fastgpt.example.com/api/system/file/d/${v1Alias}`,
        filename: v1Alias
      })
    ).toBe(true);
    expect(
      defaultUrlMod.isSignedDownloadAliasFilename({
        url: defaultIssued,
        filename: v2Alias
      })
    ).toBe(true);
    expect(
      defaultUrlMod.isSignedDownloadAliasFilename({
        url: defaultIssued,
        filename: 'report.pdf'
      })
    ).toBe(false);

    // 配置了 NEXT_PUBLIC_BASE_URL 但未配置公开域名时同样仅匹配相对路径
    await loadAccessLinkModules({
      fileDomain: '',
      publicUrl: '',
      fileDownloadPublicUrlPrefix: '',
      nextPublicBaseUrl: '/fastgpt'
    });
    const basePathUrlMod = await import('@fastgpt/service/common/s3/accessLink/url');
    const basePathIssued = basePathUrlMod.buildS3AccessLinkDownloadUrl(v2Alias);
    expect(basePathIssued).toBe(`/fastgpt/api/system/file/d/${v2Alias}`);
    expect(basePathUrlMod.resolveS3DownloadAliasFromUrl(basePathIssued)).toBe(v2Alias);
    expect(
      basePathUrlMod.resolveS3DownloadAliasFromUrl(
        `https://other-fastgpt.example.com/fastgpt/api/system/file/d/${v2Alias}`
      )
    ).toBe('');
  });

  it('round-trips build and resolve consistently for path-prefixed fileDomain, publicUrl, and short prefixes', async () => {
    const v2Alias = 'v2-R7mQG0Yh2kVxP9Za-200000-4k9LmN2pQrStUvWxYz12Ab.png';

    // 1. storage.fileDomain 带网关路径且 NEXT_PUBLIC_BASE_URL 为空
    await loadAccessLinkModules({
      fileDomain: 'https://files.example.com/gateway',
      publicUrl: 'https://app.example.com',
      fileDownloadPublicUrlPrefix: '',
      nextPublicBaseUrl: ''
    });
    const gatewayUrlMod = await import('@fastgpt/service/common/s3/accessLink/url');
    const gatewayFileContextMod = await import('@fastgpt/service/core/chat/fileContext');
    const gatewayIssued = gatewayUrlMod.buildS3AccessLinkDownloadUrl(v2Alias);
    expect(gatewayIssued).toBe(`https://files.example.com/gateway/api/system/file/d/${v2Alias}`);
    expect(gatewayUrlMod.resolveS3DownloadAliasFromUrl(gatewayIssued)).toBe(v2Alias);
    expect(gatewayFileContextMod.resolveSignedDownloadAliasFromUrl(gatewayIssued)).toBe(v2Alias);
    expect(
      gatewayUrlMod.resolveS3DownloadAliasFromUrl(`/gateway/api/system/file/d/${v2Alias}`)
    ).toBe(v2Alias);
    // 同域名根路径、非下载路由与其他域名同路径均不误判
    expect(
      gatewayUrlMod.resolveS3DownloadAliasFromUrl(
        `https://files.example.com/api/system/file/d/${v2Alias}`
      )
    ).toBe('');
    expect(
      gatewayUrlMod.resolveS3DownloadAliasFromUrl(
        `https://files.example.com/gateway/reports/${v2Alias}`
      )
    ).toBe('');
    expect(
      gatewayUrlMod.resolveS3DownloadAliasFromUrl(
        `https://other.example.com/gateway/api/system/file/d/${v2Alias}`
      )
    ).toBe('');

    // 2. storage.fileDomain 带首尾空白与路径 + 非空 NEXT_PUBLIC_BASE_URL，不把同网关相邻服务路径误判为本实例
    await loadAccessLinkModules({
      fileDomain: '  https://files.example.com/docs/  ',
      publicUrl: '',
      fileDownloadPublicUrlPrefix: '',
      nextPublicBaseUrl: '/fastgpt'
    });
    const combinedUrlMod = await import('@fastgpt/service/common/s3/accessLink/url');
    const combinedIssued = combinedUrlMod.buildS3AccessLinkDownloadUrl(v2Alias);
    expect(combinedIssued).toBe(
      `https://files.example.com/docs/fastgpt/api/system/file/d/${v2Alias}`
    );
    expect(combinedUrlMod.resolveS3DownloadAliasFromUrl(combinedIssued)).toBe(v2Alias);
    expect(
      combinedUrlMod.resolveS3DownloadAliasFromUrl(
        `https://files.example.com/docs/api/system/file/d/${v2Alias}`
      )
    ).toBe('');
    expect(
      combinedUrlMod.resolveS3DownloadAliasFromUrl(
        `https://files.example.com/fastgpt/api/system/file/d/${v2Alias}`
      )
    ).toBe('');
    expect(
      combinedUrlMod.resolveS3DownloadAliasFromUrl(
        `https://files.example.com/api/system/file/d/${v2Alias}`
      )
    ).toBe('');

    // 3. 仅配置带路径的 site.publicUrl（含大写协议与尾斜杠）
    await loadAccessLinkModules({
      fileDomain: '',
      publicUrl: 'HTTPS://app.example.com/portal/',
      fileDownloadPublicUrlPrefix: '',
      nextPublicBaseUrl: ''
    });
    const publicUrlMod = await import('@fastgpt/service/common/s3/accessLink/url');
    const publicUrlIssued = publicUrlMod.buildS3AccessLinkDownloadUrl(v2Alias);
    expect(publicUrlIssued).toBe(`HTTPS://app.example.com/portal/api/system/file/d/${v2Alias}`);
    expect(publicUrlMod.resolveS3DownloadAliasFromUrl(publicUrlIssued)).toBe(v2Alias);

    // 4. 配置多段路径的 FILE_DOWNLOAD_PUBLIC_URL_PREFIX
    await loadAccessLinkModules({
      fileDomain: 'https://files.example.com/gateway',
      publicUrl: 'https://app.example.com',
      fileDownloadPublicUrlPrefix: 'https://short.example.com/gateway/f/',
      nextPublicBaseUrl: ''
    });
    const shortPrefixMod = await import('@fastgpt/service/common/s3/accessLink/url');
    const shortPrefixIssued = shortPrefixMod.buildS3AccessLinkDownloadUrl(v2Alias);
    expect(shortPrefixIssued).toBe(`https://short.example.com/gateway/f/${v2Alias}`);
    expect(shortPrefixMod.resolveS3DownloadAliasFromUrl(shortPrefixIssued)).toBe(v2Alias);
  });

  it('always issues v2 aliases while still verifying legacy v1 aliases', async () => {
    const {
      createS3DownloadAccessUrl,
      parseSignedS3DownloadAlias,
      signS3DownloadAlias,
      verifyS3DownloadAccess
    } = await loadAccessLinkModules();
    const params = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/staged.png',
      expiredTime: getFutureDate(30),
      filename: 'staged.png'
    };
    const v2Url = await createS3DownloadAccessUrl(params);
    const v2Alias = extractLastPathSegment(v2Url);
    const parsedV2 = parseSignedS3DownloadAlias(v2Alias);
    const v1Sig = signS3DownloadAlias({
      aliasId: parsedV2.aliasId,
      expMinute36: parsedV2.expMinute36,
      version: 'v1'
    });
    const v1Alias = `${parsedV2.aliasId}.${parsedV2.expMinute36}.${v1Sig}`;

    expect(v2Url).toMatch(
      /^https:\/\/files\.example\.com\/fastgpt\/api\/system\/file\/d\/v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}\.png$/
    );
    await expect(verifyS3DownloadAccess(v1Alias)).resolves.toMatchObject({
      objectKey: params.objectKey
    });
    await expect(verifyS3DownloadAccess(v2Alias)).resolves.toMatchObject({
      objectKey: params.objectKey
    });
  });

  it('derives extension from responseContentType when key and filename lack one, ignores literal %2E, and omits it for octet-stream', async () => {
    const { createS3DownloadAccessUrl, verifyS3DownloadAccess } = await loadAccessLinkModules();

    const imageUrl = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/opaque-image',
      expiredTime: getFutureDate(10),
      filename: 'cover',
      responseContentType: 'image/webp'
    });
    expect(imageUrl).toMatch(
      /^https:\/\/files\.example\.com\/fastgpt\/api\/system\/file\/d\/v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}\.webp$/
    );
    await expect(verifyS3DownloadAccess(extractLastPathSegment(imageUrl))).resolves.toMatchObject({
      objectKey: 'dataset/team-1/opaque-image',
      responseContentType: 'image/webp'
    });

    const literalPercentUrl = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/opaque-jpeg',
      expiredTime: getFutureDate(10),
      filename: 'report%2Epng',
      responseContentType: 'image/jpeg'
    });
    expect(literalPercentUrl).toMatch(
      /^https:\/\/files\.example\.com\/fastgpt\/api\/system\/file\/d\/v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}\.jpg$/
    );

    const binaryUrl = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/raw-binary',
      expiredTime: getFutureDate(10),
      responseContentType: 'application/octet-stream'
    });
    expect(binaryUrl).toMatch(
      /^https:\/\/files\.example\.com\/fastgpt\/api\/system\/file\/d\/v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}$/
    );
    expect(extractLastPathSegment(binaryUrl)).not.toContain('.');
  });

  it('stores upload session payload behind a short hashed token', async () => {
    const {
      createS3UploadAccessUrl,
      verifyS3UploadSessionToken,
      parseSignedS3DownloadAlias,
      hashS3UploadToken,
      s3UploadSessionStore
    } = await loadAccessLinkModules();

    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/file.txt',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain',
        allowedExtensions: ['.txt'],
        extensionRules: [
          {
            extension: '.txt',
            source: 'builtin',
            verification: 'text'
          }
        ],
        textFallbackExtension: '.txt'
      },
      fileHint: {
        filename: 'file',
        declaredExtension: '.txt',
        source: 'remote-url'
      },
      metadata: {
        originFilename: 'file.txt'
      }
    });
    const token = extractLastPathSegment(url);
    const expectedTokenHash = hashS3UploadToken(token);

    expect(url).toMatch(
      /^https:\/\/files\.example\.com\/fastgpt\/api\/system\/file\/u\/[A-Za-z0-9_-]{22}$/
    );
    expect(() => parseSignedS3DownloadAlias(token)).toThrow('InvalidSignedAlias');

    const uploadSessionsCol = getMongoTestCollection('s3_upload_sessions');
    const sessions = await uploadSessionsCol.find({}).toArray();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.tokenHash).toBe(expectedTokenHash);
    expect(sessions[0]?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(sessions[0]?.tokenHash).not.toBe(token);
    expect(sessions[0]).not.toHaveProperty('uploadConstraints');

    await expect(verifyS3UploadSessionToken(token)).resolves.toMatchObject({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/file.txt',
      maxSize: 1024,
      uploadPolicy: expect.objectContaining({
        textFallbackExtension: '.txt',
        extensionRules: [
          {
            extension: '.txt',
            source: 'builtin',
            verification: 'text'
          }
        ]
      }),
      fileHint: {
        filename: 'file',
        declaredExtension: '.txt',
        source: 'remote-url'
      },
      metadata: {
        originFilename: 'file.txt'
      }
    });

    const usedSession = await s3UploadSessionStore.findByTokenHash(expectedTokenHash);
    expect(usedSession?.usedAt).toBeInstanceOf(Date);

    // allowAnyFileType 无后缀策略经过上传会话 DAL 写入/读出后仍保留，不被内容检测改名
    const { createUploadPolicy, resolveUploadFile } =
      await import('@fastgpt/service/common/s3/uploadPolicy/service');
    const unrestrictedPolicy = createUploadPolicy({
      hint: { filename: 'Dockerfile' },
      uploadConstraints: { allowAnyFileType: true }
    });
    const unrestrictedUrl = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/skillEdit/skill-1/Dockerfile',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: unrestrictedPolicy,
      fileHint: { filename: 'Dockerfile' }
    });
    const verifiedUnrestricted = await verifyS3UploadSessionToken(
      extractLastPathSegment(unrestrictedUrl)
    );
    expect(verifiedUnrestricted.uploadPolicy).toEqual(unrestrictedPolicy);
    expect(
      resolveUploadFile({
        hint: { filename: 'Dockerfile', contentType: 'text/plain' },
        policy: verifiedUnrestricted.uploadPolicy,
        evidence: {
          detectedExtension: '.png',
          detectedMime: 'image/png',
          isTextLike: false,
          source: 'magic'
        }
      })
    ).toMatchObject({
      filename: 'Dockerfile',
      contentType: 'application/octet-stream',
      extension: '',
      correctedFilename: false
    });
  });

  it('stores multipart state and prevents complete/abort races from overwriting terminal state', async () => {
    const {
      createS3UploadAccessUrl,
      verifyS3MultipartUploadSessionToken,
      markS3MultipartUploadCompleting,
      markS3MultipartUploadCompleted,
      markS3MultipartUploadAborted,
      hashS3UploadToken,
      s3UploadSessionStore
    } = await loadAccessLinkModules();
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/large-file.pdf',
      expiredTime: getFutureDate(30),
      maxSize: 100 * 1024 * 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-1',
        partSize: 8 * 1024 * 1024,
        totalSize: 50 * 1024 * 1024,
        status: 'active'
      }
    });
    const token = extractLastPathSegment(url);
    const completedAt = new Date();

    await expect(verifyS3MultipartUploadSessionToken(token)).resolves.toMatchObject({
      multipart: {
        uploadId: 'upload-1',
        status: 'active',
        partSize: 8 * 1024 * 1024,
        totalSize: 50 * 1024 * 1024
      }
    });
    const completionAttemptId = await markS3MultipartUploadCompleting(token);
    expect(completionAttemptId).toEqual(expect.any(String));
    expect(
      await markS3MultipartUploadCompleted({
        token,
        completionAttemptId: completionAttemptId!,
        completedAt
      })
    ).toBe(true);
    expect(await markS3MultipartUploadAborted(token)).toBe(false);

    const session = await s3UploadSessionStore.findByTokenHash(hashS3UploadToken(token));
    expect(session?.multipart).toMatchObject({
      uploadId: 'upload-1',
      status: 'completed',
      completedAt
    });
  });

  it('restricts Multipart create payloads to active sessions within size and part limits', async () => {
    const { CreateS3UploadAccessUrlParamsSchema } = await loadAccessLinkModules();
    const baseParams = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/large-file.pdf',
      expiredTime: getFutureDate(30),
      maxSize: 100 * 1024 * 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-1',
        partSize: 8 * 1024 * 1024,
        totalSize: 50 * 1024 * 1024,
        status: 'active' as const
      }
    };

    expect(
      CreateS3UploadAccessUrlParamsSchema.safeParse({
        ...baseParams,
        multipart: { ...baseParams.multipart, status: 'completed' }
      }).success
    ).toBe(false);
    expect(
      CreateS3UploadAccessUrlParamsSchema.safeParse({
        ...baseParams,
        multipart: {
          ...baseParams.multipart,
          totalSize: baseParams.maxSize + 1
        }
      }).success
    ).toBe(false);
    expect(
      CreateS3UploadAccessUrlParamsSchema.safeParse({
        ...baseParams,
        maxSize: 10001,
        multipart: {
          ...baseParams.multipart,
          partSize: 1,
          totalSize: 10001
        }
      }).success
    ).toBe(false);
    expect(
      CreateS3UploadAccessUrlParamsSchema.safeParse({
        ...baseParams,
        multipart: {
          ...baseParams.multipart,
          completedAt: new Date()
        }
      }).success
    ).toBe(false);
  });

  it('marks an active multipart session aborted idempotently', async () => {
    const {
      createS3UploadAccessUrl,
      markS3MultipartUploadCompleted,
      markS3MultipartUploadAborted,
      hashS3UploadToken,
      s3UploadSessionStore
    } = await loadAccessLinkModules();
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/aborted-file.pdf',
      expiredTime: getFutureDate(30),
      maxSize: 100 * 1024 * 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-2',
        partSize: 8 * 1024 * 1024,
        totalSize: 50 * 1024 * 1024,
        status: 'active'
      }
    });
    const token = extractLastPathSegment(url);

    expect(await markS3MultipartUploadAborted(token)).toBe(true);
    expect(await markS3MultipartUploadAborted(token)).toBe(false);
    expect(
      await markS3MultipartUploadCompleted({ token, completionAttemptId: 'stale-attempt' })
    ).toBe(false);

    const session = await s3UploadSessionStore.findByTokenHash(hashS3UploadToken(token));
    expect(session?.multipart?.status).toBe('aborted');
    expect(session?.multipart?.abortedAt).toBeInstanceOf(Date);
  });

  it('enforces leaseMs precedence over reclaimBefore consistently on real MongoDB store and SDK dispatch', async () => {
    const {
      createS3UploadAccessUrl,
      markS3MultipartUploadCompleting,
      s3AccessLinkService,
      s3UploadSessionStore,
      hashS3UploadToken
    } = await loadAccessLinkModules();
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: `dataset/team-1/dual-lease-mongo-${Date.now()}.pdf`,
      expiredTime: getFutureDate(30),
      maxSize: 100 * 1024 * 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-dual-mongo',
        partSize: 8 * 1024 * 1024,
        totalSize: 50 * 1024 * 1024,
        status: 'active'
      }
    });
    const token = extractLastPathSegment(url);
    const tokenHash = hashS3UploadToken(token);
    const firstAttemptId = await markS3MultipartUploadCompleting(token);
    expect(firstAttemptId).toEqual(expect.any(String));

    const uploadSessionsCol = getMongoTestCollection('s3_upload_sessions');
    const mongoNow = await getMongoServerTime(connectionMongo);
    await uploadSessionsCol.updateOne(
      { tokenHash },
      {
        $set: {
          'multipart.completingAt': new Date(mongoNow.getTime() - 60_000)
        }
      }
    );

    // 占用 60s 后同时传 5 分钟 leaseMs 与 30s 前 reclaimBefore：与内存 store 一致拒绝接管
    await expect(
      s3AccessLinkService.markMultipartCompleting({
        token,
        leaseMs: 5 * 60_000,
        reclaimBefore: new Date(mongoNow.getTime() - 30_000)
      })
    ).resolves.toBeNull();
    await expect(
      s3UploadSessionStore.markMultipartCompleting({
        tokenHash,
        completionAttemptId: 'direct-store-rejected',
        completingAt: new Date(),
        leaseMs: 5 * 60_000,
        reclaimBefore: new Date(mongoNow.getTime() - 30_000)
      })
    ).resolves.toBeNull();

    // 反向双参数：leaseMs 已到期但 reclaimBefore 未到期 -> 仍按 leaseMs 接管
    const leaseReclaimedAttemptId = await s3AccessLinkService.markMultipartCompleting({
      token,
      leaseMs: 30_000,
      reclaimBefore: new Date(mongoNow.getTime() - 120_000)
    });
    expect(leaseReclaimedAttemptId).toEqual(expect.any(String));
    expect(leaseReclaimedAttemptId).not.toBe(firstAttemptId);

    // 仅传旧参数 reclaimBefore 时仍支持按截止点折算接管
    const secondMongoNow = await getMongoServerTime(connectionMongo);
    await uploadSessionsCol.updateOne(
      { tokenHash },
      {
        $set: {
          'multipart.completingAt': new Date(secondMongoNow.getTime() - 60_000)
        }
      }
    );
    const legacyReclaimedAttemptId = await s3AccessLinkService.markMultipartCompleting({
      token,
      reclaimBefore: new Date(secondMongoNow.getTime() - 30_000)
    });
    expect(legacyReclaimedAttemptId).toEqual(expect.any(String));
    expect(legacyReclaimedAttemptId).not.toBe(leaseReclaimedAttemptId);

    const updated = await s3UploadSessionStore.findByTokenHash(tokenHash);
    expect(updated?.multipart?.completionAttemptId).toBe(legacyReclaimedAttemptId);
  });

  it('rejects expired and revoked upload sessions', async () => {
    const { createS3UploadAccessUrl, verifyS3UploadSessionToken, revokeS3UploadSessionToken } =
      await loadAccessLinkModules();
    const expiredToken = extractLastPathSegment(
      await createS3UploadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: 'chat/app/user/chat/expired.txt',
        expiredTime: getFutureDate(-10),
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'text/plain'
        }
      })
    );
    const revokedToken = extractLastPathSegment(
      await createS3UploadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: 'chat/app/user/chat/revoked.txt',
        expiredTime: getFutureDate(10),
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'text/plain'
        }
      })
    );

    await revokeS3UploadSessionToken(revokedToken);

    await expect(verifyS3UploadSessionToken(expiredToken)).rejects.toThrow(
      /UploadSessionExpired|UploadSessionNotFound/
    );
    await expect(verifyS3UploadSessionToken(revokedToken)).rejects.toThrow('UploadSessionRevoked');
  });

  it('recovers batch download URLs when expired and concurrent active aliases conflict in either order', async () => {
    const {
      createS3DownloadAccessUrl,
      createS3DownloadAccessUrls,
      parseSignedS3DownloadAlias,
      verifyS3DownloadAccess,
      s3DownloadAliasService
    } = await loadAccessLinkModules();
    const aliasesCol = getMongoTestCollection('s3_download_aliases');

    const runOrderScenario = async (order: 'active-first' | 'expired-first') => {
      const suffix = `${order}-${Date.now()}`;
      const activeItem = {
        bucketName: 'fastgpt-private',
        objectKey: `test/batch-race-active-${suffix}.txt`,
        expiredTime: getFutureDate(15)
      };
      const expiredItem = {
        bucketName: 'fastgpt-private',
        objectKey: `test/batch-race-expired-${suffix}.txt`,
        expiredTime: getFutureDate(15)
      };

      const staleUrl = await createS3DownloadAccessUrl(expiredItem);
      const { aliasId: staleAliasId } = parseSignedS3DownloadAlias(
        extractLastPathSegment(staleUrl)
      );
      const staleRow = await s3DownloadAliasService.findByAliasId({ aliasId: staleAliasId });
      expect(staleRow?.aliasId).toBe(staleAliasId);
      await aliasesCol.updateOne(
        { objectKey: expiredItem.objectKey },
        { $set: { purgeAt: new Date(Date.now() - 60_000) } }
      );

      vi.spyOn(s3DownloadAliasService, 'findByAliasKeysWithServerTime').mockImplementationOnce(
        async () => {
          await createS3DownloadAccessUrl(activeItem);
          return { items: [], serverTime: new Date() };
        }
      );

      const batchInput =
        order === 'active-first' ? [activeItem, expiredItem] : [expiredItem, activeItem];
      const urls = await createS3DownloadAccessUrls(batchInput);
      expect(urls).toHaveLength(2);

      const expectedKeys =
        order === 'active-first'
          ? [activeItem.objectKey, expiredItem.objectKey]
          : [expiredItem.objectKey, activeItem.objectKey];

      const verified0 = await verifyS3DownloadAccess(extractLastPathSegment(urls[0]));
      const verified1 = await verifyS3DownloadAccess(extractLastPathSegment(urls[1]));
      expect(verified0.objectKey).toBe(expectedKeys[0]);
      expect(verified1.objectKey).toBe(expectedKeys[1]);

      const refreshedExpiredUrl = order === 'active-first' ? urls[1]! : urls[0]!;
      const { aliasId: refreshedAliasId } = parseSignedS3DownloadAlias(
        extractLastPathSegment(refreshedExpiredUrl)
      );
      expect(
        await aliasesCol.countDocuments({
          bucketName: expiredItem.bucketName,
          objectKey: expiredItem.objectKey
        })
      ).toBe(1);
      const refreshedExpiredRow = await s3DownloadAliasService.findByAliasId({
        aliasId: refreshedAliasId
      });
      expect(refreshedExpiredRow).not.toBeNull();
      expect(refreshedExpiredRow!.aliasId).not.toBe(staleAliasId);
      expect(refreshedExpiredRow!.purgeAt.getTime()).toBeGreaterThan(Date.now());
    };

    await runOrderScenario('active-first');
    await runOrderScenario('expired-first');
  });

  it('creates and reads download aliases inside runInTransaction and deletes aliases by objects', async () => {
    const {
      createS3DownloadAccessUrl,
      parseSignedS3DownloadAlias,
      verifyS3DownloadAccess,
      s3DownloadAliasService
    } = await loadAccessLinkModules();
    const { runInTransaction } = await import('@fastgpt/dal/db/transaction');

    const objectKey = `test/tx-existing-${Date.now()}.txt`;
    const downloadUrl = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey,
      expiredTime: getFutureDate(15)
    });
    const { aliasId: existingAliasId } = parseSignedS3DownloadAlias(
      extractLastPathSegment(downloadUrl)
    );
    const existingRow = await s3DownloadAliasService.findByAliasId({ aliasId: existingAliasId });
    expect(existingRow).not.toBeNull();

    const siblingAliasKey = `tx-sibling-key-${Date.now()}`;
    const siblingAliasId = `tx-sibling-id-${Date.now()}`;
    const siblingObjectKey = `test/tx-sibling-${Date.now()}.txt`;
    const { reused, createdInTx } = await runInTransaction(async (tx) => {
      const { items } = await s3DownloadAliasService.findByAliasKeysWithServerTime({
        aliasKeys: [existingRow!.aliasKey],
        tx
      });
      const [second] = await s3DownloadAliasService.createMany({
        items: [
          {
            aliasKey: siblingAliasKey,
            aliasId: siblingAliasId,
            bucketName: 'fastgpt-private',
            objectKey: siblingObjectKey,
            lastIssuedAt: new Date(),
            purgeAt: getFutureDate(20)
          }
        ],
        tx
      });
      return { reused: items[0] ?? null, createdInTx: second! };
    });

    expect(reused?.aliasId).toBe(existingRow!.aliasId);
    expect(createdInTx.aliasId).toBe(siblingAliasId);

    const committedSibling = await s3DownloadAliasService.findByAliasId({
      aliasId: siblingAliasId
    });
    expect(committedSibling?.aliasId).toBe(siblingAliasId);

    const deletedCount = await s3DownloadAliasService.deleteByObjects({
      bucketName: 'fastgpt-private',
      objectKeys: [objectKey, siblingObjectKey]
    });
    expect(deletedCount).toBe(2);
    expect(
      await s3DownloadAliasService.findByAliasId({ aliasId: existingRow!.aliasId })
    ).toBeNull();
    expect(await s3DownloadAliasService.findByAliasId({ aliasId: siblingAliasId })).toBeNull();
    await expect(verifyS3DownloadAccess(extractLastPathSegment(downloadUrl))).rejects.toThrow(
      'DownloadAliasNotFound'
    );
  });

  it('aligns relative ttlMs expiry buckets and timestamps with MongoDB server clock under skewed host clocks', async () => {
    const {
      createS3DownloadAccessUrl,
      parseSignedS3DownloadAlias,
      verifyS3DownloadAccess,
      s3DownloadAliasService
    } = await loadAccessLinkModules();
    const database = connectionMongo.connection.db;
    expect(database).toBeDefined();
    if (!database) return;

    const getDbNow = async (): Promise<Date> => {
      const { localTime } = await database.command({ hello: 1 });
      expect(localTime).toBeInstanceOf(Date);
      return localTime as Date;
    };

    const dbNow = await getDbNow();
    const bucketMs = 15 * 60 * 1000;
    const msUntilNextBucket = bucketMs - (dbNow.getTime() % bucketMs);
    // 选取距下一 15 分钟分桶边界前约 30s 的相对时长：若按快 2 分钟的宿主机时钟计算会跨桶
    const ttlMs = msUntilNextBucket + bucketMs - 30_000;

    const unskewedUrl = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: `dataset/team-1/skew-unskewed-${Date.now()}.png`,
      ttlMs
    });
    const unskewedParsed = parseSignedS3DownloadAlias(extractLastPathSegment(unskewedUrl));

    // 模拟另一实例宿主机时钟快 2 分钟
    vi.useFakeTimers({
      now: dbNow.getTime() + 2 * 60 * 1000,
      toFake: ['Date']
    });
    try {
      // 24 小时阈值对照：正文图片预览（如 getPreviewChunks 传 24h ttlMs）按数据库时钟做小时取整，
      // 不因宿主机时钟快 2 分钟越过 24h 阈值退化为按天取整，且起止 bracketing 避免跨整点偶发抖动。
      const { replaceS3KeysToPreviewUrls } =
        await import('@fastgpt/service/common/s3/utils/preview');
      const hourMs = 60 * 60 * 1000;
      const dayTtlMs = 24 * hourMs;
      const dbNowBeforePreview = await getDbNow();
      const skewedPreviewKey = `dataset/team-1/skew-preview-24h-fast-${Date.now()}.png`;
      const [skewedPreviewText] = await replaceS3KeysToPreviewUrls({
        documentQuoteTexts: [`![img](${skewedPreviewKey})`],
        expiry: { ttlMs: dayTtlMs }
      });
      const dbNowAfterPreview = await getDbNow();
      const skewedPreviewUrl = skewedPreviewText!.match(/!\[\w+\]\(([^)]+)\)/)?.[1];
      expect(skewedPreviewUrl).toBeTruthy();
      const skewedPreviewParsed = parseSignedS3DownloadAlias(
        extractLastPathSegment(skewedPreviewUrl!)
      );
      const skewedPreviewAlias = await s3DownloadAliasService.findByAliasId({
        aliasId: skewedPreviewParsed.aliasId
      });
      expect(skewedPreviewAlias).not.toBeNull();
      const minExpectedPreviewExpMs =
        Math.ceil((dbNowBeforePreview.getTime() + dayTtlMs) / hourMs) * hourMs;
      const maxExpectedPreviewExpMs =
        Math.ceil((dbNowAfterPreview.getTime() + dayTtlMs) / hourMs) * hourMs;
      const actualPreviewExpMs = Number.parseInt(skewedPreviewParsed.expMinute36, 36) * 60 * 1000;
      expect(actualPreviewExpMs % hourMs).toBe(0);
      expect(actualPreviewExpMs).toBeGreaterThanOrEqual(minExpectedPreviewExpMs);
      expect(actualPreviewExpMs).toBeLessThanOrEqual(maxExpectedPreviewExpMs);
      expect(skewedPreviewAlias!.purgeAt.getTime()).toBe(actualPreviewExpMs + dayTtlMs);
      expect(skewedPreviewAlias!.lastIssuedAt.getTime()).toBe(
        skewedPreviewAlias!.createTime.getTime()
      );
      expect(skewedPreviewAlias!.createTime.getTime()).toBeGreaterThanOrEqual(
        dbNowBeforePreview.getTime()
      );
      expect(skewedPreviewAlias!.createTime.getTime()).toBeLessThanOrEqual(
        dbNowAfterPreview.getTime()
      );

      const skewedKey = `dataset/team-1/skew-fast-${Date.now()}.png`;
      const skewedUrl = await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: skewedKey,
        ttlMs
      });
      const skewedParsed = parseSignedS3DownloadAlias(extractLastPathSegment(skewedUrl));
      expect(skewedParsed.expMinute36).toBe(unskewedParsed.expMinute36);

      const skewedAlias = await s3DownloadAliasService.findByAliasId({
        aliasId: skewedParsed.aliasId
      });
      expect(skewedAlias).not.toBeNull();
      expect(skewedAlias!.lastIssuedAt.getTime()).toBe(skewedAlias!.createTime.getTime());
      expect(skewedAlias!.updateTime.getTime()).toBe(skewedAlias!.createTime.getTime());
      expect(Math.abs(skewedAlias!.createTime.getTime() - dbNow.getTime())).toBeLessThan(15_000);

      // 显式绝对 expiredTime 在偏快宿主机时钟下也保持 lastIssuedAt === createTime 且 purgeAt 完整覆盖签名有效期 + 24h
      const explicitKey = `dataset/team-1/skew-explicit-${Date.now()}.png`;
      const explicitExpiredTime = new Date(dbNow.getTime() + 30 * 60 * 1000);
      const explicitUrl = await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: explicitKey,
        expiredTime: explicitExpiredTime
      });
      const explicitParsed = parseSignedS3DownloadAlias(extractLastPathSegment(explicitUrl));
      const explicitAlias = await s3DownloadAliasService.findByAliasId({
        aliasId: explicitParsed.aliasId
      });
      expect(explicitAlias).not.toBeNull();
      expect(explicitAlias!.lastIssuedAt.getTime()).toBe(explicitAlias!.createTime.getTime());
      const verifiedExplicit = await verifyS3DownloadAccess(extractLastPathSegment(explicitUrl));
      expect(explicitAlias!.purgeAt.getTime()).toBeGreaterThanOrEqual(
        verifiedExplicit.expiresAt.getTime() + 24 * 60 * 60 * 1000
      );
      expect(explicitParsed.expMinute36).toBeTruthy();

      // 续租触发 touchLeases 时同样写入 MongoDB 服务端时钟而非偏快的宿主机时钟
      await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: skewedKey,
        ttlMs: 48 * 60 * 60 * 1000
      });
      const renewedAlias = await s3DownloadAliasService.findByAliasId({
        aliasId: skewedParsed.aliasId
      });
      expect(renewedAlias).not.toBeNull();
      expect(Math.abs(renewedAlias!.lastIssuedAt.getTime() - dbNow.getTime())).toBeLessThan(15_000);
      expect(renewedAlias!.updateTime.getTime()).toBe(renewedAlias!.lastIssuedAt.getTime());
      expect(renewedAlias!.purgeAt.getTime()).toBeGreaterThan(skewedAlias!.purgeAt.getTime());
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps cold issuance, reuse, and renewal free of extra hello round-trips on real MongoDB', async () => {
    const mongoUri = process.env.MONGODB_URI;
    expect(mongoUri).toBeTruthy();
    if (!mongoUri) return;

    const { Mongoose } = await import('mongoose');
    const { createMongoRuntimeDeps } = await import('@fastgpt/dal/db/mongo/runtime');
    const { syncMongoCollectionIndexes } = await import('@fastgpt/dal/db/mongo/indexSync');
    const { coreMongoCollections } = await import('@fastgpt/dal/db/repos/registry');
    const { closeDbRuntime, configureDbRuntime } = await import('@fastgpt/dal/db/runtime');
    const { configureDalRuntime } = await import('@fastgpt/service/common/db/dalRuntime');

    const monitoredMongoose = new Mongoose();
    monitoredMongoose.set('autoIndex', false);
    await monitoredMongoose.connect(mongoUri, {
      monitorCommands: true,
      heartbeatFrequencyMS: 60_000
    });
    const dbName = monitoredMongoose.connection.db!.databaseName;
    const capturedCommands: string[] = [];
    const onCommandStarted = (event: {
      commandName: string;
      databaseName: string;
      command: Record<string, unknown>;
    }) => {
      if (event.databaseName !== dbName) return;
      if (
        event.commandName === 'hello' ||
        event.command[event.commandName] === 's3_download_aliases'
      ) {
        capturedCommands.push(event.commandName);
      }
    };
    monitoredMongoose.connection.getClient().on('commandStarted', onCommandStarted);

    try {
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: mongoUri,
        ...createMongoRuntimeDeps({ getMainClient: () => monitoredMongoose })
      });
      await syncMongoCollectionIndexes({
        client: monitoredMongoose,
        collections: coreMongoCollections
      });

      const { createS3DownloadAccessUrl } = await loadAccessLinkModules();

      // 预热模型绑定
      await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: `dataset/team-1/warmup-${Date.now()}.png`,
        ttlMs: 30 * 60 * 1000
      });

      // 1. 冷签发热路径：仅 aggregate + insert，零 hello
      const hotKey = `dataset/team-1/hotpath-${Date.now()}.png`;
      capturedCommands.length = 0;
      await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: hotKey,
        ttlMs: 30 * 60 * 1000
      });
      expect(capturedCommands).toEqual(['aggregate', 'insert']);

      // 2. 热复用路径：仅 aggregate，零 hello
      capturedCommands.length = 0;
      await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: hotKey,
        ttlMs: 30 * 60 * 1000
      });
      expect(capturedCommands).toEqual(['aggregate']);

      // 3. 续租路径：仅 aggregate + update，零 hello
      capturedCommands.length = 0;
      await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: hotKey,
        ttlMs: 48 * 60 * 60 * 1000
      });
      expect(capturedCommands).toEqual(['aggregate', 'update']);
    } finally {
      monitoredMongoose.connection.getClient().off('commandStarted', onCommandStarted);
      await closeDbRuntime();
      configureDalRuntime({
        dialect: 'mongo',
        mainWriteUrl: mongoUri,
        logWriteUrl: process.env.MONGODB_LOG_URI
      });
      await monitoredMongoose.disconnect();
    }
  });
});
