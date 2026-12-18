import { createNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dataMocks = vi.hoisted(() => ({
  getToolList: vi.fn()
}));

const s3Mocks = vi.hoisted(() => ({
  getPkgdownloadURL: vi.fn((toolId: string) => `https://fallback.example.com/${toolId}.pkg`)
}));

const downloadMocks = vi.hoisted(() => ({
  increaseDownloadCount: vi.fn()
}));

vi.mock('../../../../src/service/tool/data', () => dataMocks);
vi.mock('../../../../src/service/s3', () => s3Mocks);
vi.mock('../../../../src/service/downloadCount', () => downloadMocks);
vi.mock('../../../../src/service/logger', () => ({
  LogCategories: {
    MODULE: {
      API: 'api'
    }
  },
  getLogger: () => ({
    error: vi.fn()
  })
}));

describe('/api/tool/getDownloadUrl', () => {
  beforeEach(() => {
    dataMocks.getToolList.mockReset();
    s3Mocks.getPkgdownloadURL.mockClear();
    downloadMocks.increaseDownloadCount.mockReset();
  });

  it('uses requested version when downloading a specific tool', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        version: '2.0.0',
        downloadUrl: 'https://cdn.example.com/tool-a/2.0.0.pkg'
      }
    ]);

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });
    await handler(req, res);

    expect(dataMocks.getToolList).toHaveBeenCalledWith({
      toolId: 'tool-a',
      version: '2.0.0',
      client: { mode: 'legacy', serverVersion: '1.3.2' },
      includeIncompatibleInLegacy: true
    });
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledWith('tool-a', 'tool');
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://cdn.example.com/tool-a/2.0.0.pkg'
    });
  });

  it('uses parent tool id when versioned download targets a child tool', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a/child',
        version: '2.0.0',
        downloadUrl: 'https://cdn.example.com/tool-a/2.0.0.pkg'
      }
    ]);

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a/child', version: '2.0.0' },
      body: {}
    });
    await handler(req, res);

    expect(dataMocks.getToolList).toHaveBeenCalledWith({
      toolId: 'tool-a',
      version: '2.0.0',
      client: { mode: 'legacy', serverVersion: '1.3.2' },
      includeIncompatibleInLegacy: true
    });
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://cdn.example.com/tool-a/2.0.0.pkg'
    });
  });

  it('rejects missing versioned tool with 404 instead of falling back to latest URL', async () => {
    dataMocks.getToolList.mockResolvedValue([]);

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a', version: '9.9.9' },
      body: {}
    });
    await handler(req, res);

    expect(s3Mocks.getPkgdownloadURL).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
    expect(res.json).toHaveBeenCalledWith({
      code: 404,
      message: 'tool not found'
    });
  });

  it('rejects missing tool in legacy mode with 404 and allows fallback only in wildcard public mode', async () => {
    dataMocks.getToolList.mockResolvedValue([]);

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const legacyCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a' },
      body: {}
    });
    await handler(legacyCtx.req, legacyCtx.res);
    expect(legacyCtx.res.statusCode).toBe(404);
    expect(legacyCtx.res.json).toHaveBeenCalledWith({
      code: 404,
      message: 'tool not found'
    });

    const publicCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      headers: { 'x-fastgpt-plugin-version': '*' },
      query: { toolId: 'tool-a' },
      body: {}
    });
    await handler(publicCtx.req, publicCtx.res);
    expect(publicCtx.res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://fallback.example.com/tool-a.pkg'
    });
  });

  it('rejects incompatible single tool download with 400 in both versioned and legacy modes', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        version: '2.0.0',
        compatible: false,
        downloadUrl: 'https://cdn.example.com/tool-a/2.0.0.pkg'
      }
    ]);

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const versionedCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' },
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });
    await handler(versionedCtx.req, versionedCtx.res);
    expect(versionedCtx.res.statusCode).toBe(400);

    const legacyCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });
    await handler(legacyCtx.req, legacyCtx.res);
    expect(dataMocks.getToolList).toHaveBeenLastCalledWith({
      toolId: 'tool-a',
      version: '2.0.0',
      client: { mode: 'legacy', serverVersion: '1.3.2' },
      includeIncompatibleInLegacy: true
    });
    const legacyNoVersionCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a' },
      body: {}
    });
    await handler(legacyNoVersionCtx.req, legacyNoVersionCtx.res);
    expect(dataMocks.getToolList).toHaveBeenLastCalledWith({
      toolId: 'tool-a',
      client: { mode: 'legacy', serverVersion: '1.3.2' },
      includeIncompatibleInLegacy: true
    });
    expect(legacyNoVersionCtx.res.statusCode).toBe(400);
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it('returns URLs in exact request order for batch requests and fails if any item is incompatible', async () => {
    dataMocks.getToolList.mockResolvedValue([
      { toolId: 'tool-a', compatible: true, downloadUrl: 'https://cdn.example.com/tool-a.pkg' },
      { toolId: 'tool-b', compatible: true },
      { toolId: 'tool-c', compatible: false, downloadUrl: 'https://cdn.example.com/tool-c.pkg' }
    ]);

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const okCtx = createNextHttpContext({
      method: 'POST',
      url: '/api/tool/getDownloadUrl',
      headers: { 'x-fastgpt-plugin-version': '1.4.0' },
      query: {},
      body: { toolIds: ['tool-b', 'tool-a'] }
    });
    await handler(okCtx.req, okCtx.res);

    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledTimes(2);
    expect(okCtx.res.json).toHaveBeenCalledWith({
      code: 200,
      data: ['https://fallback.example.com/tool-b.pkg', 'https://cdn.example.com/tool-a.pkg']
    });

    const failCtx = createNextHttpContext({
      method: 'POST',
      url: '/api/tool/getDownloadUrl',
      headers: { 'x-fastgpt-plugin-version': '1.4.0' },
      query: {},
      body: { toolIds: ['tool-a', 'tool-c'] }
    });
    await handler(failCtx.req, failCtx.res);
    expect(failCtx.res.statusCode).toBe(400);
    expect(failCtx.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 400,
        message: expect.stringContaining('tool-c')
      })
    );
  });

  it('handles plain GET requests where Next body parser sets req.body to empty string', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'mod-a',
        type: 'moderation',
        version: '1.0.0',
        downloadUrl: 'https://cdn.example.com/mod-a/1.0.0.pkg'
      }
    ]);

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'mod-a', version: '1.0.0', type: 'moderation' },
      body: ''
    });
    await handler(req, res);

    expect(dataMocks.getToolList).toHaveBeenCalledWith({
      toolId: 'mod-a',
      version: '1.0.0',
      type: 'moderation',
      client: { mode: 'legacy', serverVersion: '1.3.2' },
      includeIncompatibleInLegacy: true
    });
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledWith('mod-a', 'moderation');
    expect(res.statusCode).toBe(200);
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://cdn.example.com/mod-a/1.0.0.pkg'
    });
  });

  it('rejects explicit invalid type with 400 without querying tools or counting downloads', async () => {
    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a', type: 'invalid-type' },
      body: ''
    });
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 400
      })
    );
    expect(dataMocks.getToolList).not.toHaveBeenCalled();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });
});
