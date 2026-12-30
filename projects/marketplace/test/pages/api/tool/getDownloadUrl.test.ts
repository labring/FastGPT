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

const requestDownload = async (options: Parameters<typeof createNextHttpContext>[0]) => {
  const { default: handler } = await import('@/pages/api/tool/getDownloadUrl');
  const { req, res } = createNextHttpContext({ url: '/api/tool/getDownloadUrl', ...options });
  await handler(req, res);
  return res;
};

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

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a', version: '2.0.0' },
      body: {}
    });

    expect(dataMocks.getToolList).toHaveBeenCalledWith({ toolId: 'tool-a', version: '2.0.0' });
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

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a/child', version: '2.0.0' },
      body: {}
    });

    expect(dataMocks.getToolList).toHaveBeenCalledWith({ toolId: 'tool-a', version: '2.0.0' });
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://cdn.example.com/tool-a/2.0.0.pkg'
    });
  });

  it('rejects missing versioned tool instead of falling back to latest URL', async () => {
    dataMocks.getToolList.mockResolvedValue([]);

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a', version: '9.9.9' },
      body: {}
    });

    expect(s3Mocks.getPkgdownloadURL).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
    expect(res.json).toHaveBeenCalledWith({
      code: 500,
      message: 'tool not found'
    });
  });

  it('keeps legacy fallback when no version is requested', async () => {
    dataMocks.getToolList.mockResolvedValue([]);

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'tool-a' },
      body: {}
    });

    expect(dataMocks.getToolList).toHaveBeenCalledWith();
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: 'https://fallback.example.com/tool-a.pkg'
    });
  });

  it('returns a URL list and counts downloads for batch requests', async () => {
    dataMocks.getToolList.mockResolvedValue([
      { toolId: 'tool-a', downloadUrl: 'https://cdn.example.com/tool-a.pkg' },
      { toolId: 'tool-b' },
      { toolId: 'tool-c', downloadUrl: 'https://cdn.example.com/tool-c.pkg' }
    ]);

    const res = await requestDownload({
      method: 'POST',
      query: {},
      body: { toolIds: ['tool-a', 'tool-b'] }
    });

    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledTimes(2);
    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      data: ['https://cdn.example.com/tool-a.pkg', 'https://fallback.example.com/tool-b.pkg']
    });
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

    const res = await requestDownload({
      method: 'GET',
      query: { toolId: 'mod-a', version: '1.0.0', type: 'moderation' },
      body: ''
    });

    expect(dataMocks.getToolList).toHaveBeenCalledWith({
      toolId: 'mod-a',
      version: '1.0.0',
      type: 'moderation'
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
    expect(dataMocks.getToolList).not.toHaveBeenCalled();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it.each(['GET', 'POST'])('rejects malformed %s download data before counting', async (method) => {
    dataMocks.getToolList.mockResolvedValue([
      { toolId: 'dify-dataset', type: 'externalDataset', downloadUrl: { path: 'dify.pkg' } }
    ]);
    const res = await requestDownload({
      method,
      ...(method === 'GET'
        ? { query: { toolId: 'dify-dataset', type: 'externalDataset' } }
        : { body: { toolIds: ['dify-dataset'], type: 'externalDataset' } })
    });
    expect(res.statusCode).toBe(500);
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it('filters batch download URLs by body type and preserves requested toolIds order', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'dify-dataset',
        type: 'externalDataset',
        downloadUrl: 'https://cdn.example.com/dify-dataset/1.0.1.pkg'
      },
      {
        toolId: 'ragflow-dataset',
        type: 'externalDataset',
        downloadUrl: 'https://cdn.example.com/ragflow-dataset/1.2.0.pkg'
      }
    ]);

    const res = await requestDownload({
      method: 'POST',
      query: {},
      body: {
        toolIds: ['ragflow-dataset', 'dify-dataset'],
        type: 'externalDataset'
      }
    });

    expect(dataMocks.getToolList).toHaveBeenCalledWith({ type: 'externalDataset' });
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
    expect(dataMocks.getToolList).not.toHaveBeenCalled();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });
});
