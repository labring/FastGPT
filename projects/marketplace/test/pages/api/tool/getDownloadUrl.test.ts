import { createNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dataMocks = vi.hoisted(() => ({
  resolveToolDownloadTarget: vi.fn(),
  resolveToolDownloadTargets: vi.fn()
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
    dataMocks.resolveToolDownloadTarget.mockReset();
    dataMocks.resolveToolDownloadTargets.mockReset();
    s3Mocks.getPkgdownloadURL.mockClear();
    downloadMocks.increaseDownloadCount.mockReset();
  });

  it('uses requested version when downloading a specific tool', async () => {
    dataMocks.resolveToolDownloadTarget.mockResolvedValue({
      toolId: 'tool-a',
      type: 'tool',
      version: '2.0.0',
      compatible: true,
      downloadUrl: 'https://cdn.example.com/tool-a/2.0.0.pkg'
    });

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });
    await handler(req, res);

    expect(dataMocks.resolveToolDownloadTarget).toHaveBeenCalledWith({
      toolId: 'tool-a',
      version: '2.0.0',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledWith('tool-a', 'tool');
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://cdn.example.com/tool-a/2.0.0.pkg'
    });
  });

  it('resolves child tool download using full child toolId for versioned and default queries', async () => {
    dataMocks.resolveToolDownloadTarget.mockResolvedValue({
      toolId: 'tool-a/child',
      type: 'tool',
      version: '1.0.0',
      compatible: true,
      downloadUrl: 'https://cdn.example.com/tool-a/1.0.0.pkg'
    });

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' },
      query: { toolId: 'tool-a/child' },
      body: {}
    });
    await handler(req, res);

    expect(dataMocks.resolveToolDownloadTarget).toHaveBeenCalledWith({
      toolId: 'tool-a/child',
      client: { mode: 'versioned', serverVersion: '1.3.2' }
    });
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://cdn.example.com/tool-a/1.0.0.pkg'
    });
  });

  it('rejects missing versioned tool with 404 instead of falling back to latest URL', async () => {
    dataMocks.resolveToolDownloadTarget.mockResolvedValue(undefined);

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
    dataMocks.resolveToolDownloadTarget.mockResolvedValue(undefined);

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
    dataMocks.resolveToolDownloadTarget.mockResolvedValue({
      toolId: 'tool-a',
      type: 'tool',
      version: '2.0.0',
      compatible: false,
      downloadUrl: 'https://cdn.example.com/tool-a/2.0.0.pkg'
    });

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
    expect(dataMocks.resolveToolDownloadTarget).toHaveBeenLastCalledWith({
      toolId: 'tool-a',
      version: '2.0.0',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });

    const legacyNoVersionCtx = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'tool-a' },
      body: {}
    });
    await handler(legacyNoVersionCtx.req, legacyNoVersionCtx.res);
    expect(dataMocks.resolveToolDownloadTarget).toHaveBeenLastCalledWith({
      toolId: 'tool-a',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(legacyNoVersionCtx.res.statusCode).toBe(400);
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it('returns URLs in exact request order (including duplicates) for batch requests and fails before counting if any item is incompatible', async () => {
    dataMocks.resolveToolDownloadTargets.mockResolvedValue(
      new Map([
        [
          'tool-a/child',
          {
            toolId: 'tool-a/child',
            type: 'tool',
            version: '1.0.0',
            compatible: true,
            downloadUrl: 'https://cdn.example.com/tool-a/1.0.0.pkg'
          }
        ],
        ['tool-b', { toolId: 'tool-b', type: 'tool', version: '1.0.0', compatible: true }],
        [
          'tool-c',
          {
            toolId: 'tool-c',
            type: 'tool',
            version: '2.0.0',
            compatible: false,
            downloadUrl: 'https://cdn.example.com/tool-c.pkg'
          }
        ]
      ])
    );

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const okCtx = createNextHttpContext({
      method: 'POST',
      url: '/api/tool/getDownloadUrl',
      headers: { 'x-fastgpt-plugin-version': '1.4.0' },
      query: {},
      body: { toolIds: ['tool-b', 'tool-a/child', 'tool-b'] }
    });
    await handler(okCtx.req, okCtx.res);

    expect(dataMocks.resolveToolDownloadTargets).toHaveBeenCalledWith({
      toolIds: ['tool-b', 'tool-a/child', 'tool-b'],
      client: { mode: 'versioned', serverVersion: '1.4.0' }
    });
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledTimes(3);
    expect(okCtx.res.json).toHaveBeenCalledWith({
      code: 200,
      data: [
        'https://fallback.example.com/tool-b.pkg',
        'https://cdn.example.com/tool-a/1.0.0.pkg',
        'https://fallback.example.com/tool-b.pkg'
      ]
    });

    downloadMocks.increaseDownloadCount.mockClear();
    const failCtx = createNextHttpContext({
      method: 'POST',
      url: '/api/tool/getDownloadUrl',
      headers: { 'x-fastgpt-plugin-version': '1.4.0' },
      query: {},
      body: { toolIds: ['tool-a/child', 'tool-c'] }
    });
    await handler(failCtx.req, failCtx.res);
    expect(failCtx.res.statusCode).toBe(400);
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
    expect(failCtx.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 400,
        message: expect.stringContaining('tool-c')
      })
    );
  });

  it('handles plain GET requests where Next body parser sets req.body to empty string', async () => {
    dataMocks.resolveToolDownloadTarget.mockResolvedValue({
      toolId: 'mod-a',
      type: 'moderation',
      version: '1.0.0',
      compatible: true,
      downloadUrl: 'https://cdn.example.com/mod-a/1.0.0.pkg'
    });

    const { default: handler } = await import('../../../../src/pages/api/tool/getDownloadUrl');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/tool/getDownloadUrl',
      query: { toolId: 'mod-a', version: '1.0.0', type: 'moderation' },
      body: ''
    });
    await handler(req, res);

    expect(dataMocks.resolveToolDownloadTarget).toHaveBeenCalledWith({
      toolId: 'mod-a',
      version: '1.0.0',
      type: 'moderation',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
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
    expect(dataMocks.resolveToolDownloadTarget).not.toHaveBeenCalled();
    expect(dataMocks.resolveToolDownloadTargets).not.toHaveBeenCalled();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });
});
