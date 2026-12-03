import { beforeEach, describe, expect, it, vi } from 'vitest';

const adminDataMocks = vi.hoisted(() => ({
  getAdminPluginList: vi.fn(),
  getAdminPluginDetail: vi.fn()
}));

vi.mock('../../../../src/service/admin/data', () => adminDataMocks);
vi.mock('../../../../src/service/auth', () => ({
  isOfficialToken: vi.fn(
    (authorization: string | undefined) => authorization === 'Bearer marketplace-token'
  )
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
      return res;
    }),
    end: vi.fn(() => {
      res.writableFinished = true;
      return res;
    })
  };

  return res;
};

describe('admin plugin inspection endpoints', () => {
  beforeEach(() => {
    adminDataMocks.getAdminPluginList.mockReset();
    adminDataMocks.getAdminPluginDetail.mockReset();
  });

  it('GET /api/admin/plugins returns plugin list and summary when authorized', async () => {
    const mockPayload = {
      summary: {
        totalPlugins: 1,
        toolCount: 1,
        moderationCount: 0,
        officialCount: 1,
        communityCount: 0,
        totalVersions: 2,
        totalDownloads: 10,
        downloads7d: 3,
        downloads30d: 8,
        dailyDownloads: [{ date: '2026-02-05', count: 3 }]
      },
      list: [],
      generatedAt: '2026-02-05T00:00:00.000Z'
    };
    adminDataMocks.getAdminPluginList.mockResolvedValue(mockPayload);

    const { default: handler } = await import('../../../../src/pages/api/admin/plugins');
    const res = createResponse();
    await handler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer marketplace-token' }
      } as any,
      res as any
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ code: 200, data: mockPayload });
  });

  it('GET /api/admin/plugins rejects unauthorized and non-GET requests', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/plugins');

    const unauthRes = createResponse();
    await handler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer wrong' }
      } as any,
      unauthRes as any
    );
    expect(unauthRes.statusCode).toBe(401);
    expect(adminDataMocks.getAdminPluginList).not.toHaveBeenCalled();

    const methodRes = createResponse();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer marketplace-token' }
      } as any,
      methodRes as any
    );
    expect(methodRes.statusCode).toBe(405);
  });

  it('GET /api/admin/plugin/detail validates query, handles 404, and returns detail when found', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/plugin/detail');

    const badRes = createResponse();
    await handler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer marketplace-token' },
        query: {}
      } as any,
      badRes as any
    );
    expect(badRes.statusCode).toBe(400);

    adminDataMocks.getAdminPluginDetail.mockResolvedValue(null);
    const missingRes = createResponse();
    await handler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer marketplace-token' },
        query: { pluginId: 'unknown', type: 'moderation' }
      } as any,
      missingRes as any
    );
    expect(missingRes.statusCode).toBe(404);
    expect(adminDataMocks.getAdminPluginDetail).toHaveBeenCalledWith({
      pluginId: 'unknown',
      type: 'moderation'
    });

    const mockDetail = {
      pluginId: 'tool-a',
      type: 'tool',
      latestVersion: '1.0.0',
      selectedVersion: '1.0.0',
      versions: [
        {
          version: '1.0.0',
          etag: 'etag-1',
          source: 'official',
          createTime: '2026-01-01T00:00:00.000Z',
          updateTime: '2026-01-02T00:00:00.000Z'
        }
      ],
      manifest: {
        type: 'tool',
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-1',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-1.pkg',
        size: 512,
        downloadObjectKey: 'pkgs/official/tool-a@1.0.0@etag-1.pkg',
        downloadUrl: 'https://cdn.example.com/tool-a.pkg',
        createTime: '2026-01-01T00:00:00.000Z',
        updateTime: '2026-01-02T00:00:00.000Z',
        tool: { name: { en: 'Tool A' } }
      },
      downloads: {
        total: 12,
        last7d: 4,
        last30d: 9,
        daily: [{ date: '2026-02-05', count: 2 }]
      }
    };
    adminDataMocks.getAdminPluginDetail.mockResolvedValue(mockDetail);

    const okRes = createResponse();
    await handler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer marketplace-token' },
        query: { pluginId: 'tool-a', version: '1.0.0' }
      } as any,
      okRes as any
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toEqual({ code: 200, data: mockDetail });
  });
});
