import { createServer } from 'node:http';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import z from 'zod';
import {
  MarketplaceToolDetailSchema,
  type GetMarketplaceToolDetailQueryType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const modelMocks = vi.hoisted(() => ({ find: vi.fn() }));
const downloadMocks = vi.hoisted(() => ({ getDownloadCounts: vi.fn() }));
const fixtures = vi.hoisted(() => ({
  removeLatestChild: false,
  omitReadmeUrl: false,
  omitChildDescription: false
}));
const s3Mocks = vi.hoisted(() => ({
  downloadBufferFromS3: vi.fn((objectKey: string) => {
    const [pluginId, version] = objectKey.split('/');
    const type =
      pluginId === 'mod-a'
        ? 'moderation'
        : pluginId === 'ext-a'
          ? 'externalDataset'
          : 'tool';
    const children =
      type === 'tool' && !(fixtures.removeLatestChild && version === '1.10.0')
        ? [
            {
              id: 'child',
              name: { en: 'Child tool', 'zh-CN': '子工具' },
              ...(fixtures.omitChildDescription
                ? {}
                : { description: { en: 'Child description', 'zh-CN': '子工具描述' } }),
              toolDescription: `Child tool call description ${version}`,
              icon: `https://cdn.example.com/${pluginId}/${version}/child.svg`,
              inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
              outputSchema: { type: 'object', properties: { result: { type: 'string' } } }
            }
          ]
        : [];
    return Promise.resolve(
      Buffer.from(
        JSON.stringify({
          pluginId,
          version,
          type,
          etag: version,
          tool: {
            name: { en: pluginId, 'zh-CN': pluginId },
            description: { en: `${pluginId} description`, 'zh-CN': `${pluginId} 简介` },
            toolDescription: `${pluginId} call description ${version}`,
            icon: `https://cdn.example.com/${pluginId}/${version}/icon.svg`,
            ...(type === 'tool' ? { children } : {})
          },
          downloadUrl: `https://cdn.example.com/${pluginId}/${version}.pkg`,
          ...(fixtures.omitReadmeUrl
            ? {}
            : { readmeUrl: `https://cdn.example.com/${pluginId}/${version}/README.md` })
        })
      )
    );
  })
}));

vi.mock('@/service/mongo/models/tool', () => ({
  MongoMarketplaceTool: modelMocks,
  MarketplacePendingCleanupRevisionZodSchema: {
    safeParse: (value: unknown) => ({ success: true, data: value })
  },
  MarketplaceToolIndexZodSchema: { parse: (value: unknown) => value },
  MarketplaceToolManifestZodSchema: { parse: (value: unknown) => value }
}));
vi.mock('@/service/mongo/models/versionLock', () => ({
  MongoMarketplaceVersionLock: {}
}));
vi.mock('@/service/mongo/models/revisionCleanup', () => ({
  MongoMarketplaceRevisionCleanup: {},
  MarketplaceRevisionCleanupZodSchema: { parse: (value: unknown) => value },
  getMarketplaceRevisionCleanupKey: () => 'mock-cleanup-key'
}));
vi.mock('@/service/downloadCount', () => downloadMocks);
vi.mock('@/service/logger', () => ({
  LogCategories: { MODULE: { API: 'api' } },
  getLogger: () => ({ error: vi.fn(), warning: vi.fn() })
}));
vi.mock('@/service/s3', () => ({
  getToolManifestObjectKey: ({ pluginId, version }: { pluginId: string; version: string }) =>
    `${pluginId}/${version}`,
  downloadBufferFromS3: s3Mocks.downloadBufferFromS3,
  getPkgdownloadURL: (toolId: string) => `https://fallback.example.com/${toolId}.pkg`,
  getReadmeURL: (toolId: string) => `https://fallback.example.com/${toolId}/README.md`
}));

const versions = ['1.2.0', '1.10.0', '1.6.0'];

const requestRoute = async (query: Record<string, string | undefined>, method = 'GET') => {
  const { default: handler } = await import('@/pages/api/tool/detail');
  let fixtureError: unknown;
  const server = createServer((req, res) => {
    void apiResolver(
      req,
      res,
      query,
      { default: handler, config: { api: { bodyParser: false } } },
      { previewModeId: '', previewModeEncryptionKey: '', previewModeSigningKey: '', dev: false },
      true
    ).catch((error: unknown) => {
      fixtureError = error;
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP fixture failed to bind');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/tool/detail`, { method });
    const text = await response.text();
    if (fixtureError) throw fixtureError;
    const body: unknown = text ? JSON.parse(text) : null;
    return { status: response.status, headers: response.headers, body };
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
};

const DetailResponseEnvelopeSchema = z.object({
  code: z.literal(200),
  data: MarketplaceToolDetailSchema
});

const requestDetail = async (query: GetMarketplaceToolDetailQueryType) => {
  const response = await requestRoute(query);
  expect(response.status).toBe(200);
  return DetailResponseEnvelopeSchema.parse(response.body);
};

describe('/api/tool/detail', () => {
  beforeEach(() => {
    fixtures.removeLatestChild = false;
    fixtures.omitReadmeUrl = false;
    fixtures.omitChildDescription = false;
    modelMocks.find.mockClear();
    s3Mocks.downloadBufferFromS3.mockClear();
    downloadMocks.getDownloadCounts.mockClear();
    Reflect.deleteProperty(globalThis, 'marketplacePluginManifestCache');
    Reflect.deleteProperty(globalThis, 'marketplaceDownloadCountsCache');
    Reflect.deleteProperty(globalThis, 'marketplaceDownloadCountsInflight');
    modelMocks.find.mockImplementation(
      ({ type, pluginId, version }: { type: string; pluginId: string; version?: string }) => ({
        lean: vi
          .fn()
          .mockResolvedValue(
            versions
              .filter((item) => !version || item === version)
              .map((item) => ({ type, pluginId, version: item, etag: item }))
          )
      })
    );
    downloadMocks.getDownloadCounts.mockResolvedValue(
      new Map([
        ['tool-a', { downloadCount: 7 }],
        ['mod-a', { downloadCount: 3 }],
        ['ext-a', { downloadCount: 5 }]
      ])
    );
  });

  it('returns only the latest numeric version and loads only that manifest when version is omitted', async () => {
    const body = await requestDetail({ toolId: 'tool-a' });
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(1);
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledWith('tool-a/1.10.0');
    expect(body).toMatchObject({
      code: 200,
      data: {
        downloadCount: 7,
        downloadUrl: 'https://cdn.example.com/tool-a/1.10.0.pkg',
        tools: [
          {
            toolId: 'tool-a',
            version: '1.10.0',
            isLatestVersion: true,
            toolDescription: 'tool-a call description 1.10.0',
            children: [
              {
                id: 'child',
                toolDescription: 'Child tool call description 1.10.0'
              }
            ]
          },
          {
            toolId: 'tool-a/child',
            version: '1.10.0',
            isLatestVersion: true,
            toolDescription: 'Child tool call description 1.10.0'
          }
        ]
      }
    });
  });

  it('returns only the requested historical version with accurate isLatestVersion', async () => {
    const body = await requestDetail({ toolId: 'tool-a', version: '1.2.0' });
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(1);
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledWith('tool-a/1.2.0');
    expect(body).toMatchObject({
      data: {
        downloadCount: 7,
        downloadUrl: 'https://cdn.example.com/tool-a/1.2.0.pkg',
        tools: [
          { toolId: 'tool-a', version: '1.2.0', isLatestVersion: false },
          { toolId: 'tool-a/child', version: '1.2.0', isLatestVersion: false }
        ]
      }
    });
  });

  it.each([undefined, '1.2.0'])(
    'returns single-version child detail with parent package for version %s',
    async (version) => {
      const targetVersion = version ?? '1.10.0';
      const body = await requestDetail({ toolId: 'tool-a/child', version });
      expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(1);
      expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledWith(`tool-a/${targetVersion}`);
      expect(body).toMatchObject({
        data: {
          downloadCount: 7,
          downloadUrl: `https://cdn.example.com/tool-a/${targetVersion}.pkg`,
          tools: [
            {
              toolId: 'tool-a/child',
              version: targetVersion,
              isLatestVersion: targetVersion === '1.10.0',
              readme: `https://cdn.example.com/tool-a/${targetVersion}/README.md`
            }
          ]
        }
      });
    }
  );

  it('falls back to the parent readme path and empty description when child manifest omits them', async () => {
    fixtures.omitReadmeUrl = true;
    fixtures.omitChildDescription = true;
    const body = await requestDetail({ toolId: 'tool-a/child' });
    expect(body).toMatchObject({
      data: {
        tools: [
          {
            toolId: 'tool-a/child',
            version: '1.10.0',
            description: '',
            readme: 'https://fallback.example.com/tool-a/README.md'
          }
        ]
      }
    });
  });

  it('probes descending versions and returns only the newest version containing the child', async () => {
    fixtures.removeLatestChild = true;
    const body = await requestDetail({ toolId: 'tool-a/child' });
    expect(s3Mocks.downloadBufferFromS3.mock.calls).toEqual([['tool-a/1.10.0'], ['tool-a/1.6.0']]);
    expect(body).toMatchObject({
      data: {
        downloadCount: 7,
        downloadUrl: 'https://cdn.example.com/tool-a/1.6.0.pkg',
        tools: [{ toolId: 'tool-a/child', version: '1.6.0', isLatestVersion: false }]
      }
    });
  });

  it.each([{ toolId: 'tool-a', version: '9.9.9' }, { toolId: '/child' }])(
    'rejects missing version or empty parent id with 404 without loading manifests: %o',
    async (query) => {
      const response = await requestRoute(query);
      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        code: 404,
        message: 'tool not found'
      });
      expect(s3Mocks.downloadBufferFromS3).not.toHaveBeenCalled();
      expect(downloadMocks.getDownloadCounts).not.toHaveBeenCalled();
    }
  );

  it('returns 404 in legacy mode when requested tool has only incompatible versions', async () => {
    modelMocks.find.mockImplementation(({ type, pluginId }: { type: string; pluginId: string }) => ({
      lean: vi.fn().mockResolvedValue([
        {
          type,
          pluginId,
          version: '2.0.0',
          etag: '2.0.0',
          engines: { pluginServer: '>=99.0.0' }
        }
      ])
    }));

    const response = await requestRoute({ toolId: 'tool-incompat' });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      code: 404,
      message: 'tool not found'
    });
    expect(s3Mocks.downloadBufferFromS3).not.toHaveBeenCalled();
  });

  it('ends an OPTIONS request with CORS headers without querying plugins', async () => {
    const response = await requestRoute({ toolId: 'tool-a' }, 'OPTIONS');
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(modelMocks.find).not.toHaveBeenCalled();
  });

  it.each([
    { pluginId: 'tool-a', type: 'tool' as const, downloadCount: 7 },
    { pluginId: 'mod-a', type: 'moderation' as const, downloadCount: 3 },
    { pluginId: 'ext-a', type: 'externalDataset' as const, downloadCount: 5 }
  ])(
    'returns only the latest version within the %s type',
    async ({ pluginId, type, downloadCount }) => {
      const body = await requestDetail({ toolId: pluginId, type });
      expect(modelMocks.find).toHaveBeenCalledWith({ type, pluginId });
      expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(1);
      expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledWith(`${pluginId}/1.10.0`);
      expect(body).toMatchObject({
        data: {
          downloadCount,
          downloadUrl: `https://cdn.example.com/${pluginId}/1.10.0.pkg`,
          tools: expect.arrayContaining([
            expect.objectContaining({
              toolId: pluginId,
              type,
              version: '1.10.0',
              isLatestVersion: true
            })
          ])
        }
      });
    }
  );

  it('rejects explicit invalid type with 400 instead of silently falling back to another type', async () => {
    const response = await requestRoute({ toolId: 'tool-a', type: 'invalid-type' });
    expect(response.status).toBe(400);
    expect(modelMocks.find).not.toHaveBeenCalled();
    expect(s3Mocks.downloadBufferFromS3).not.toHaveBeenCalled();
    expect(downloadMocks.getDownloadCounts).not.toHaveBeenCalled();
  });
});
