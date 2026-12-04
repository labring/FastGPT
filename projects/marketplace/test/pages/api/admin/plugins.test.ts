import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const adminDataMocks = vi.hoisted(() => ({
  getAdminPluginList: vi.fn(),
  getAdminPluginDetail: vi.fn()
}));

const toolDataMocks = vi.hoisted(() => ({
  refreshToolList: vi.fn()
}));

const loggerMocks = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn()
}));

vi.mock('../../../../src/service/admin/data', () => adminDataMocks);
vi.mock('../../../../src/service/tool/data', () => toolDataMocks);
vi.mock('../../../../src/service/logger', () => ({
  LogCategories: {
    MODULE: {
      API: 'api'
    }
  },
  getLogger: () => loggerMocks
}));
vi.mock('../../../../src/service/auth', () => ({
  isOfficialToken: vi.fn(
    (authorization: string | string[] | undefined) => authorization === 'Bearer official-token'
  )
}));

type MockRequestOptions = {
  method: string;
  url?: string;
  headers?: NextApiRequest['headers'];
  query?: NextApiRequest['query'];
};

const createRequest = ({
  method,
  url = '/api/admin/test',
  headers = {},
  query = {}
}: MockRequestOptions): NextApiRequest =>
  ({
    method,
    url,
    headers,
    query
  }) as unknown as NextApiRequest;

type MockResponseState = {
  statusCode: number;
  body: unknown;
  headers: Record<string, string | string[]>;
  writableFinished: boolean;
  setHeader: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  asNextResponse: () => NextApiResponse;
};

const createResponse = (): MockResponseState => {
  const res: MockResponseState = {
    statusCode: 200,
    body: undefined,
    headers: {},
    writableFinished: false,
    setHeader: vi.fn((name: string, value: string | string[]) => {
      res.headers[name.toLowerCase()] = value;
      return res;
    }),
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
    }),
    asNextResponse: () => res as unknown as NextApiResponse
  };

  return res;
};

describe('admin marketplace endpoints', () => {
  beforeEach(() => {
    adminDataMocks.getAdminPluginList.mockReset();
    adminDataMocks.getAdminPluginDetail.mockReset();
    toolDataMocks.refreshToolList.mockReset();
    loggerMocks.error.mockReset();
    loggerMocks.warning.mockReset();
  });

  it('GET /api/admin/plugins returns plugin list with no-store and without wildcard CORS', async () => {
    const mockPayload = {
      summary: {
        totalPlugins: 1,
        toolCount: 1,
        moderationCount: 0,
        totalVersions: 2,
        officialVersionCount: 2,
        communityVersionCount: 0,
        otherVersionCount: 0,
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
      createRequest({
        method: 'GET',
        url: '/api/admin/plugins',
        headers: { authorization: 'Bearer official-token' }
      }),
      res.asNextResponse()
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ code: 200, data: mockPayload });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('GET /api/admin/plugins rejects unauthorized, non-GET, and logs structured 500 errors', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/plugins');

    const unauthRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrong' }
      }),
      unauthRes.asNextResponse()
    );
    expect(unauthRes.statusCode).toBe(401);
    expect(adminDataMocks.getAdminPluginList).not.toHaveBeenCalled();

    const methodRes = createResponse();
    await handler(
      createRequest({
        method: 'POST',
        headers: { authorization: 'Bearer official-token' }
      }),
      methodRes.asNextResponse()
    );
    expect(methodRes.statusCode).toBe(405);

    adminDataMocks.getAdminPluginList.mockRejectedValue(new Error('mongo connection failed'));
    const errorRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        url: '/api/admin/plugins',
        headers: { authorization: 'Bearer official-token' }
      }),
      errorRes.asNextResponse()
    );
    expect(errorRes.statusCode).toBe(500);
    expect(errorRes.body).toEqual({ code: 500, message: 'mongo connection failed' });
    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
  });

  it('GET /api/admin/plugin/detail validates auth/method/query, handles 404/500, and returns normal or degraded detail', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/plugin/detail');

    const unauthRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrong' },
        query: { pluginId: 'tool-a' }
      }),
      unauthRes.asNextResponse()
    );
    expect(unauthRes.statusCode).toBe(401);

    const methodRes = createResponse();
    await handler(
      createRequest({
        method: 'POST',
        headers: { authorization: 'Bearer official-token' },
        query: { pluginId: 'tool-a' }
      }),
      methodRes.asNextResponse()
    );
    expect(methodRes.statusCode).toBe(405);

    const missingIdRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        headers: { authorization: 'Bearer official-token' },
        query: {}
      }),
      missingIdRes.asNextResponse()
    );
    expect(missingIdRes.statusCode).toBe(400);

    const invalidTypeRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        headers: { authorization: 'Bearer official-token' },
        query: { pluginId: 'tool-a', type: 'invalid-type' }
      }),
      invalidTypeRes.asNextResponse()
    );
    expect(invalidTypeRes.statusCode).toBe(400);

    adminDataMocks.getAdminPluginDetail.mockResolvedValue(null);
    const missingRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        headers: { authorization: 'Bearer official-token' },
        query: { pluginId: 'unknown', type: 'moderation' }
      }),
      missingRes.asNextResponse()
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
      manifest: null,
      manifestLoadError: 'S3 manifest missing',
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
      createRequest({
        method: 'GET',
        url: '/api/admin/plugin/detail?pluginId=tool-a&version=1.0.0',
        headers: { authorization: 'Bearer official-token' },
        query: { pluginId: 'tool-a', version: '1.0.0' }
      }),
      okRes.asNextResponse()
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toEqual({ code: 200, data: mockDetail });
    expect(okRes.headers['cache-control']).toBe('no-store');
    expect(okRes.headers['access-control-allow-origin']).toBeUndefined();

    adminDataMocks.getAdminPluginDetail.mockRejectedValue(new Error('unexpected failure'));
    const errorRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        headers: { authorization: 'Bearer official-token' },
        query: { pluginId: 'tool-a' }
      }),
      errorRes.asNextResponse()
    );
    expect(errorRes.statusCode).toBe(500);
    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
  });

  it('POST /api/admin/refresh enforces POST, auth, no-store, no wildcard CORS, and logs 500 errors', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/refresh');

    const getRes = createResponse();
    await handler(
      createRequest({
        method: 'GET',
        headers: { authorization: 'Bearer official-token' }
      }),
      getRes.asNextResponse()
    );
    expect(getRes.statusCode).toBe(405);

    const unauthRes = createResponse();
    await handler(
      createRequest({
        method: 'POST',
        headers: { authorization: 'Bearer wrong' }
      }),
      unauthRes.asNextResponse()
    );
    expect(unauthRes.statusCode).toBe(401);
    expect(toolDataMocks.refreshToolList).not.toHaveBeenCalled();

    toolDataMocks.refreshToolList.mockResolvedValue(undefined);
    const okRes = createResponse();
    await handler(
      createRequest({
        method: 'POST',
        url: '/api/admin/refresh',
        headers: { authorization: 'Bearer official-token' }
      }),
      okRes.asNextResponse()
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toEqual({ code: 200, data: { message: 'ok' } });
    expect(okRes.headers['cache-control']).toBe('no-store');
    expect(okRes.headers['access-control-allow-origin']).toBeUndefined();
    expect(toolDataMocks.refreshToolList).toHaveBeenCalledTimes(1);

    toolDataMocks.refreshToolList.mockRejectedValue(new Error('cache refresh failed'));
    const errorRes = createResponse();
    await handler(
      createRequest({
        method: 'POST',
        url: '/api/admin/refresh',
        headers: { authorization: 'Bearer official-token' }
      }),
      errorRes.asNextResponse()
    );
    expect(errorRes.statusCode).toBe(500);
    expect(errorRes.body).toEqual({ code: 500, message: 'cache refresh failed' });
    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
  });
});
