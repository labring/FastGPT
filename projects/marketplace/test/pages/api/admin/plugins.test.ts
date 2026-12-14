import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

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

/**
 * 构造真实 Node HTTP 载体上的 NextApiRequest / NextApiResponse 夹具，避免对象强转。
 */
const createNextHttpContext = ({
  method,
  url = '/api/admin/test',
  headers = {},
  query = {},
  body
}: {
  method: string;
  url?: string;
  headers?: NextApiRequest['headers'];
  query?: NextApiRequest['query'];
  body?: unknown;
}) => {
  const socket = new Socket();
  const req: NextApiRequest = Object.assign(new IncomingMessage(socket), {
    method,
    url,
    headers,
    cookies: {},
    env: {},
    query,
    body
  });

  let responseBody: unknown;

  function redirect(targetUrl: string): NextApiResponse;
  function redirect(status: number, targetUrl: string): NextApiResponse;
  function redirect(): NextApiResponse {
    return res;
  }

  const res: NextApiResponse = Object.assign(new ServerResponse(req), {
    send: vi.fn((payload: unknown) => {
      responseBody = payload;
    }),
    json: vi.fn((payload: unknown) => {
      responseBody = payload;
    }),
    status(statusCode: number) {
      res.statusCode = statusCode;
      return res;
    },
    redirect,
    setDraftMode: () => res,
    setPreviewData: () => res,
    clearPreviewData: () => res,
    revalidate: async () => undefined
  });

  onTestFinished(() => {
    res.destroy();
    socket.destroy();
  });

  return {
    req,
    res,
    getBody: () => responseBody
  };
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
    const { req, res, getBody } = createNextHttpContext({
      method: 'GET',
      url: '/api/admin/plugins',
      headers: { authorization: 'Bearer official-token' }
    });
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(getBody()).toEqual({ code: 200, data: mockPayload });
    expect(res.getHeader('cache-control')).toBe('no-store');
    expect(res.getHeader('access-control-allow-origin')).toBeUndefined();
  });

  it('GET /api/admin/plugins rejects unauthorized, sets Allow on 405, and sanitizes 500 errors', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/plugins');

    const unauthCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer wrong' }
    });
    await handler(unauthCtx.req, unauthCtx.res);
    expect(unauthCtx.res.statusCode).toBe(401);
    expect(adminDataMocks.getAdminPluginList).not.toHaveBeenCalled();

    const methodCtx = createNextHttpContext({
      method: 'POST',
      headers: { authorization: 'Bearer official-token' }
    });
    await handler(methodCtx.req, methodCtx.res);
    expect(methodCtx.res.statusCode).toBe(405);
    expect(methodCtx.res.getHeader('allow')).toBe('GET');

    adminDataMocks.getAdminPluginList.mockRejectedValue(
      new Error('mongodb://internal:27017 connection failed')
    );
    const errorCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/admin/plugins',
      headers: { authorization: 'Bearer official-token' }
    });
    await handler(errorCtx.req, errorCtx.res);
    expect(errorCtx.res.statusCode).toBe(500);
    expect(errorCtx.getBody()).toEqual({ code: 500, message: 'Internal Server Error' });
    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
  });

  it('GET /api/admin/plugin/detail validates auth/method/query, handles 404/500, and returns degraded detail', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/plugin/detail');

    const unauthCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer wrong' },
      query: { pluginId: 'tool-a' }
    });
    await handler(unauthCtx.req, unauthCtx.res);
    expect(unauthCtx.res.statusCode).toBe(401);

    const methodCtx = createNextHttpContext({
      method: 'POST',
      headers: { authorization: 'Bearer official-token' },
      query: { pluginId: 'tool-a' }
    });
    await handler(methodCtx.req, methodCtx.res);
    expect(methodCtx.res.statusCode).toBe(405);
    expect(methodCtx.res.getHeader('allow')).toBe('GET');

    const missingIdCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer official-token' },
      query: {}
    });
    await handler(missingIdCtx.req, missingIdCtx.res);
    expect(missingIdCtx.res.statusCode).toBe(400);

    const invalidTypeCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer official-token' },
      query: { pluginId: 'tool-a', type: 'invalid-type' }
    });
    await handler(invalidTypeCtx.req, invalidTypeCtx.res);
    expect(invalidTypeCtx.res.statusCode).toBe(400);

    const unknownTypeCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer official-token' },
      query: { pluginId: 'future-a', type: 'unknown' }
    });
    await handler(unknownTypeCtx.req, unknownTypeCtx.res);
    expect(unknownTypeCtx.res.statusCode).toBe(400);
    expect(adminDataMocks.getAdminPluginDetail).not.toHaveBeenCalled();

    adminDataMocks.getAdminPluginDetail.mockResolvedValue(null);
    const missingCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer official-token' },
      query: { pluginId: 'unknown', type: 'moderation' }
    });
    await handler(missingCtx.req, missingCtx.res);
    expect(missingCtx.res.statusCode).toBe(404);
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

    const okCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/admin/plugin/detail?pluginId=tool-a&version=1.0.0',
      headers: { authorization: 'Bearer official-token' },
      query: { pluginId: 'tool-a', version: '1.0.0' }
    });
    await handler(okCtx.req, okCtx.res);
    expect(okCtx.res.statusCode).toBe(200);
    expect(okCtx.getBody()).toEqual({ code: 200, data: mockDetail });
    expect(okCtx.res.getHeader('cache-control')).toBe('no-store');
    expect(okCtx.res.getHeader('access-control-allow-origin')).toBeUndefined();

    adminDataMocks.getAdminPluginDetail.mockRejectedValue(new Error('secret s3 error'));
    const errorCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer official-token' },
      query: { pluginId: 'tool-a' }
    });
    await handler(errorCtx.req, errorCtx.res);
    expect(errorCtx.res.statusCode).toBe(500);
    expect(errorCtx.getBody()).toEqual({ code: 500, message: 'Internal Server Error' });
    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
  });

  it('POST /api/admin/refresh enforces POST with Allow, auth, no-store, no wildcard CORS, and sanitized 500', async () => {
    const { default: handler } = await import('../../../../src/pages/api/admin/refresh');

    const getCtx = createNextHttpContext({
      method: 'GET',
      headers: { authorization: 'Bearer official-token' }
    });
    await handler(getCtx.req, getCtx.res);
    expect(getCtx.res.statusCode).toBe(405);
    expect(getCtx.res.getHeader('allow')).toBe('POST');

    const unauthCtx = createNextHttpContext({
      method: 'POST',
      headers: { authorization: 'Bearer wrong' }
    });
    await handler(unauthCtx.req, unauthCtx.res);
    expect(unauthCtx.res.statusCode).toBe(401);
    expect(toolDataMocks.refreshToolList).not.toHaveBeenCalled();

    toolDataMocks.refreshToolList.mockResolvedValue(undefined);
    const okCtx = createNextHttpContext({
      method: 'POST',
      url: '/api/admin/refresh',
      headers: { authorization: 'Bearer official-token' }
    });
    await handler(okCtx.req, okCtx.res);
    expect(okCtx.res.statusCode).toBe(200);
    expect(okCtx.getBody()).toEqual({ code: 200, data: { message: 'ok' } });
    expect(okCtx.res.getHeader('cache-control')).toBe('no-store');
    expect(okCtx.res.getHeader('access-control-allow-origin')).toBeUndefined();
    expect(toolDataMocks.refreshToolList).toHaveBeenCalledTimes(1);

    toolDataMocks.refreshToolList.mockRejectedValue(new Error('redis cluster down'));
    const errorCtx = createNextHttpContext({
      method: 'POST',
      url: '/api/admin/refresh',
      headers: { authorization: 'Bearer official-token' }
    });
    await handler(errorCtx.req, errorCtx.res);
    expect(errorCtx.res.statusCode).toBe(500);
    expect(errorCtx.getBody()).toEqual({ code: 500, message: 'Internal Server Error' });
    expect(loggerMocks.error).toHaveBeenCalledTimes(1);
  });
});
