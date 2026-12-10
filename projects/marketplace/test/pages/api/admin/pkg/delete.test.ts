import { createNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const deleteMocks = vi.hoisted(() => ({
  deleteMarketplacePkg: vi.fn()
}));

vi.mock('../../../../../src/service/tool/delete', () => deleteMocks);
vi.mock('../../../../../src/service/auth', () => ({
  AUTH_TOKEN: 'marketplace-token',
  isOfficialToken: vi.fn((authorization: string | undefined) => {
    return authorization === 'Bearer marketplace-token';
  })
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

describe('/api/admin/pkg/delete', () => {
  beforeEach(() => {
    deleteMocks.deleteMarketplacePkg.mockReset();
  });

  it('deletes a marketplace package by pluginId, version, source and optional etag', async () => {
    deleteMocks.deleteMarketplacePkg.mockResolvedValue({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'community'
    });

    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const res = createResponse();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer marketplace-token' },
        body: {
          pluginId: 'tool-a',
          version: '1.0.0',
          source: 'community',
          etag: 'etag-1'
        }
      } as any,
      res as any
    );

    expect(deleteMocks.deleteMarketplacePkg).toHaveBeenCalledWith({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'community',
      etag: 'etag-1'
    });
    expect(res.body).toEqual({
      code: 200,
      data: {
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'community'
      }
    });
  });

  it('returns 409 when delete fails due to etag conflict', async () => {
    const { MarketplaceDeleteConflictError } =
      await import('../../../../../src/service/plugin/repo');
    deleteMocks.deleteMarketplacePkg.mockRejectedValue(
      new MarketplaceDeleteConflictError('Marketplace tool version etag mismatch: tool-a@1.0.0')
    );

    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const res = createResponse();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer marketplace-token' },
        body: {
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-stale'
        }
      } as any,
      res as any
    );

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({
      code: 409,
      message: 'Marketplace tool version etag mismatch: tool-a@1.0.0'
    });
  });

  it('returns 503 when delete fails due to version lock timeout', async () => {
    const { MarketplaceVersionLockTimeoutError } =
      await import('../../../../../src/service/plugin/versionLock');
    deleteMocks.deleteMarketplacePkg.mockRejectedValue(
      new MarketplaceVersionLockTimeoutError('Marketplace version lock busy for tool-a@1.0.0')
    );

    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const res = createResponse();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer marketplace-token' },
        body: {
          pluginId: 'tool-a',
          version: '1.0.0'
        }
      } as any,
      res as any
    );

    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({
      code: 503,
      message: 'Marketplace version lock busy for tool-a@1.0.0'
    });
  });

  it('uses official source by default', async () => {
    deleteMocks.deleteMarketplacePkg.mockResolvedValue({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official'
    });

    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const res = createResponse();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer marketplace-token' },
        body: {
          pluginId: 'tool-a',
          version: '1.0.0'
        }
      } as any,
      res as any
    );

    expect(deleteMocks.deleteMarketplacePkg).toHaveBeenCalledWith({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official'
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects unauthorized requests', async () => {
    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const res = createResponse();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'bad-token' },
        body: {
          pluginId: 'tool-a',
          version: '1.0.0'
        }
      } as any,
      res as any
    );

    expect(deleteMocks.deleteMarketplacePkg).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({
      code: 401,
      message: 'Unauthorized'
    });
  });

  it('returns 400 for invalid delete body', async () => {
    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const res = createResponse();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer marketplace-token' },
        body: {
          pluginId: 'tool-a'
        }
      } as any,
      res as any
    );

    expect(deleteMocks.deleteMarketplacePkg).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      code: 400,
      message: 'Invalid request body'
    });
  });

  it('rejects unsupported methods', async () => {
    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const res = createResponse();
    await handler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer marketplace-token' },
        body: {}
      } as any,
      res as any
    );

    expect(deleteMocks.deleteMarketplacePkg).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(405);
    expect(res.body).toEqual({
      code: 405,
      message: 'Method not allowed'
    });
  });

  it('rejects unknown plugin type with 400 without deleting packages', async () => {
    const { default: handler } = await import('../../../../../src/pages/api/admin/pkg/delete');
    const { req, res } = createNextHttpContext({
      method: 'POST',
      url: '/api/admin/pkg/delete',
      headers: { authorization: 'Bearer marketplace-token' },
      body: {
        pluginId: 'future-a',
        version: '1.0.0',
        type: 'unknown'
      }
    });
    await handler(req, res);

    expect(deleteMocks.deleteMarketplacePkg).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.json).toHaveBeenCalledWith({
      code: 400,
      message: 'Invalid request body'
    });
  });
});
