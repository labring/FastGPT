import { beforeEach, describe, expect, it, vi } from 'vitest';

const modelMocks = vi.hoisted(() => ({ find: vi.fn() }));
const downloadMocks = vi.hoisted(() => ({ getDownloadCounts: vi.fn() }));

vi.mock('@/service/mongo/models/tool', () => ({
  MongoMarketplaceTool: modelMocks,
  MarketplaceToolIndexZodSchema: { parse: (value: unknown) => value },
  MarketplaceToolManifestZodSchema: { parse: (value: unknown) => value }
}));
vi.mock('@/service/downloadCount', () => downloadMocks);
vi.mock('@/service/logger', () => ({
  LogCategories: { MODULE: { API: 'api' } },
  getLogger: () => ({ error: vi.fn(), warning: vi.fn() })
}));
vi.mock('@/service/s3', () => ({
  getToolManifestObjectKey: ({ pluginId, version }: { pluginId: string; version: string }) =>
    `${pluginId}/${version}`,
  downloadBufferFromS3: (objectKey: string) => {
    const [pluginId, version] = objectKey.split('/');
    const type = pluginId === 'mod-a' ? 'moderation' : 'tool';
    return Promise.resolve(
      Buffer.from(
        JSON.stringify({
          pluginId,
          version,
          type,
          etag: version,
          tool: { children: type === 'tool' ? [{ id: 'child' }] : [] },
          downloadUrl: `https://cdn.example.com/${pluginId}/${version}.pkg`,
          readmeUrl: `https://cdn.example.com/${pluginId}/${version}/README.md`
        })
      )
    );
  },
  getPkgdownloadURL: (toolId: string) => `https://fallback.example.com/${toolId}.pkg`,
  getReadmeURL: (toolId: string) => `https://fallback.example.com/${toolId}/README.md`
}));

const createResponse = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    writableFinished: false,
    setHeader: vi.fn(),
    status: vi.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      res.body = payload;
      res.writableFinished = true;
    })
  };
  return res;
};

const versions = ['1.2.0', '1.10.0', '1.6.0'];

const requestDetail = async (query: { toolId: string; version?: string; type?: 'moderation' }) => {
  const { default: handler } = await import('@/pages/api/tool/detail');
  const res = createResponse();
  await handler(
    { method: 'GET', query } as Parameters<typeof handler>[0],
    res as unknown as Parameters<typeof handler>[1]
  );
  expect(res.statusCode).toBe(200);
  return res.body;
};

describe('/api/tool/detail', () => {
  beforeEach(() => {
    Reflect.deleteProperty(globalThis, 'marketplacePluginManifestCache');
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
        ['mod-a', { downloadCount: 3 }]
      ])
    );
  });

  it('uses the latest numeric version for the package while retaining all detail rows', async () => {
    const body = await requestDetail({ toolId: 'tool-a' });
    expect(body).toMatchObject({
      code: 200,
      data: {
        downloadCount: 7,
        downloadUrl: 'https://cdn.example.com/tool-a/1.10.0.pkg',
        tools: versions.flatMap((version) => [
          { toolId: 'tool-a', version },
          { toolId: 'tool-a/child', version }
        ])
      }
    });
  });

  it('uses the requested version for detail and the download link', async () => {
    const body = await requestDetail({ toolId: 'tool-a', version: '1.2.0' });
    expect(modelMocks.find).toHaveBeenCalledWith({
      type: 'tool',
      pluginId: 'tool-a',
      version: '1.2.0'
    });
    expect(body).toMatchObject({
      data: {
        downloadUrl: 'https://cdn.example.com/tool-a/1.2.0.pkg',
        tools: [
          { toolId: 'tool-a', version: '1.2.0' },
          { toolId: 'tool-a/child', version: '1.2.0' }
        ]
      }
    });
  });

  it.each([undefined, '1.2.0'])(
    'uses the matching parent package for child detail with version %s',
    async (version) => {
      const body = await requestDetail({ toolId: 'tool-a/child', version });
      expect(body).toMatchObject({
        data: {
          downloadCount: 7,
          downloadUrl: `https://cdn.example.com/tool-a/${version ?? '1.10.0'}.pkg`,
          tools: (version ? [version] : versions).map((item) => ({
            toolId: 'tool-a/child',
            version: item,
            readme: `https://cdn.example.com/tool-a/${item}/README.md`
          }))
        }
      });
    }
  );

  it('selects the latest package within the moderation type', async () => {
    const body = await requestDetail({ toolId: 'mod-a', type: 'moderation' });
    expect(modelMocks.find).toHaveBeenCalledWith({ type: 'moderation', pluginId: 'mod-a' });
    expect(body).toMatchObject({
      data: {
        downloadCount: 3,
        downloadUrl: 'https://cdn.example.com/mod-a/1.10.0.pkg',
        tools: versions.map((version) => ({ toolId: 'mod-a', type: 'moderation', version }))
      }
    });
  });
});
