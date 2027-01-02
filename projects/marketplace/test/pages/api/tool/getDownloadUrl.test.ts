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

const requestDownload = async (options: Parameters<typeof createNextHttpContext>[0]) => {
  const { default: handler } = await import('@/pages/api/tool/getDownloadUrl');
  const { req, res } = createNextHttpContext({ url: '/api/tool/getDownloadUrl', ...options });
  await handler(req, res);
  return res;
};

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

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });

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

    const res = await requestDownload({
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' },
      query: { toolId: 'tool-a/child' },
      body: {}
    });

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

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a', version: '9.9.9' },
      body: {}
    });

    expect(s3Mocks.getPkgdownloadURL).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
    expect(res.json).toHaveBeenCalledWith({
      code: 404,
      message: 'tool not found'
    });
  });

  it('rejects missing tool in legacy mode with 404 and allows fallback only in wildcard public mode', async () => {
    dataMocks.resolveToolDownloadTarget.mockResolvedValue(undefined);

    const legacyRes = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a' },
      body: {}
    });
    expect(legacyRes.statusCode).toBe(404);
    expect(legacyRes.json).toHaveBeenCalledWith({
      code: 404,
      message: 'tool not found'
    });

    const publicRes = await requestDownload({
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '*' },
      query: { toolId: 'tool-a' },
      body: {}
    });
    expect(publicRes.json).toHaveBeenCalledWith({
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

    const versionedRes = await requestDownload({
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' },
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });
    expect(versionedRes.statusCode).toBe(400);

    const legacyRes = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });
    expect(dataMocks.resolveToolDownloadTarget).toHaveBeenLastCalledWith({
      toolId: 'tool-a',
      version: '2.0.0',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(legacyRes.statusCode).toBe(400);

    const legacyNoVersionRes = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a' },
      body: {}
    });
    expect(dataMocks.resolveToolDownloadTarget).toHaveBeenLastCalledWith({
      toolId: 'tool-a',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(legacyNoVersionRes.statusCode).toBe(400);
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

    const okRes = await requestDownload({
      method: 'POST',
      headers: { 'x-fastgpt-plugin-version': '1.4.0' },
      query: {},
      body: { toolIds: ['tool-b', 'tool-a/child', 'tool-b'] }
    });

    expect(dataMocks.resolveToolDownloadTargets).toHaveBeenCalledWith({
      toolIds: ['tool-b', 'tool-a/child', 'tool-b'],
      client: { mode: 'versioned', serverVersion: '1.4.0' }
    });
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledTimes(3);
    expect(okRes.json).toHaveBeenCalledWith({
      code: 200,
      data: [
        'https://fallback.example.com/tool-b.pkg',
        'https://cdn.example.com/tool-a/1.0.0.pkg',
        'https://fallback.example.com/tool-b.pkg'
      ]
    });

    downloadMocks.increaseDownloadCount.mockClear();
    const failRes = await requestDownload({
      method: 'POST',
      headers: { 'x-fastgpt-plugin-version': '1.4.0' },
      query: {},
      body: { toolIds: ['tool-a/child', 'tool-c'] }
    });
    expect(failRes.statusCode).toBe(400);
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
    expect(failRes.json).toHaveBeenCalledWith(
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

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'mod-a', version: '1.0.0', type: 'moderation' },
      body: ''
    });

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
    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a', type: 'invalid-type' },
      body: ''
    });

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

  it.each(['GET', 'POST'])('rejects malformed %s download data before counting', async (method) => {
    dataMocks.resolveToolDownloadTarget.mockResolvedValue({
      toolId: 'dify-dataset',
      type: 'externalDataset',
      version: '1.0.0',
      compatible: true,
      downloadUrl: { path: 'dify.pkg' }
    });
    dataMocks.resolveToolDownloadTargets.mockResolvedValue(
      new Map([
        [
          'dify-dataset',
          {
            toolId: 'dify-dataset',
            type: 'externalDataset',
            version: '1.0.0',
            compatible: true,
            downloadUrl: { path: 'dify.pkg' }
          }
        ]
      ])
    );
    const res = await requestDownload({
      method,
      ...(method === 'GET'
        ? { query: { toolId: 'dify-dataset', type: 'externalDataset' } }
        : { body: { toolIds: ['dify-dataset'], type: 'externalDataset' } })
    });
    expect(res.statusCode).toBe(500);
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it('filters batch download URLs by body type and preserves requested toolIds order for externalDataset', async () => {
    dataMocks.resolveToolDownloadTargets.mockResolvedValue(
      new Map([
        [
          'dify-dataset',
          {
            toolId: 'dify-dataset',
            type: 'externalDataset',
            version: '1.0.1',
            compatible: true,
            downloadUrl: 'https://cdn.example.com/dify-dataset/1.0.1.pkg'
          }
        ],
        [
          'ragflow-dataset',
          {
            toolId: 'ragflow-dataset',
            type: 'externalDataset',
            version: '1.2.0',
            compatible: true,
            downloadUrl: 'https://cdn.example.com/ragflow-dataset/1.2.0.pkg'
          }
        ]
      ])
    );

    const res = await requestDownload({
      method: 'POST',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' },
      query: {},
      body: {
        toolIds: ['ragflow-dataset', 'dify-dataset'],
        type: 'externalDataset'
      }
    });

    expect(dataMocks.resolveToolDownloadTargets).toHaveBeenCalledWith({
      toolIds: ['ragflow-dataset', 'dify-dataset'],
      type: 'externalDataset',
      client: { mode: 'versioned', serverVersion: '1.3.2' }
    });
    expect(downloadMocks.increaseDownloadCount).toHaveBeenNthCalledWith(
      1,
      'ragflow-dataset',
      'externalDataset'
    );
    expect(downloadMocks.increaseDownloadCount).toHaveBeenNthCalledWith(
      2,
      'dify-dataset',
      'externalDataset'
    );
    expect(res.statusCode).toBe(200);
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: [
        'https://cdn.example.com/ragflow-dataset/1.2.0.pkg',
        'https://cdn.example.com/dify-dataset/1.0.1.pkg'
      ]
    });
  });

  it('rejects incompatible externalDataset download with 400', async () => {
    dataMocks.resolveToolDownloadTarget.mockResolvedValue({
      toolId: 'dify-dataset',
      type: 'externalDataset',
      version: '2.0.0',
      compatible: false,
      downloadUrl: 'https://cdn.example.com/dify-dataset/2.0.0.pkg'
    });

    const res = await requestDownload({
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' },
      query: { toolId: 'dify-dataset', type: 'externalDataset' },
      body: ''
    });

    expect(res.statusCode).toBe(400);
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it('rejects invalid batch body type with 400 without querying tools', async () => {
    const res = await requestDownload({
      method: 'POST',
      query: {},
      body: {
        toolIds: ['dify-dataset'],
        type: 'invalid-type'
      }
    });

    expect(res.statusCode).toBe(400);
    expect(dataMocks.resolveToolDownloadTargets).not.toHaveBeenCalled();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });
});
