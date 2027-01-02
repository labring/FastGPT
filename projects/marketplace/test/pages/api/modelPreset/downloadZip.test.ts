import { beforeEach, describe, expect, it, vi } from 'vitest';

const zipMocks = vi.hoisted(() => ({
  getLatestModelPresetZipMeta: vi.fn(),
  buildOrGetAggregatedModelPresetZip: vi.fn()
}));

const downloadCountMocks = vi.hoisted(() => ({
  increaseDownloadCount: vi.fn()
}));

vi.mock('@/service/modelPreset/zip', () => zipMocks);
vi.mock('@/service/downloadCount', () => downloadCountMocks);

const createResponse = () => {
  const headers = new Map<string, string>();
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers,
    setHeader: vi.fn((key: string, value: string) => {
      headers.set(key.toLowerCase(), value);
    }),
    status: vi.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      res.body = payload;
      return res;
    }),
    send: vi.fn((payload: unknown) => {
      res.body = payload;
      return res;
    }),
    end: vi.fn((payload?: unknown) => {
      if (payload !== undefined) {
        res.body = payload;
      }
      return res;
    })
  };
  return res;
};

describe('/api/modelPreset/downloadZip', () => {
  beforeEach(() => {
    zipMocks.getLatestModelPresetZipMeta.mockReset();
    zipMocks.buildOrGetAggregatedModelPresetZip.mockReset();
    downloadCountMocks.increaseDownloadCount.mockReset();
  });

  it('returns 304 without building zip when If-None-Match matches aggregate ETag', async () => {
    zipMocks.getLatestModelPresetZipMeta.mockResolvedValue({
      etag: 'agg-etag-1234',
      indexes: []
    });

    const { default: handler } = await import('@/pages/api/modelPreset/downloadZip');
    const res = createResponse();
    await handler(
      {
        method: 'GET',
        headers: { 'if-none-match': '"agg-etag-1234"' }
      } as any,
      res as any
    );

    expect(res.statusCode).toBe(304);
    expect(res.headers.get('etag')).toBe('"agg-etag-1234"');
    expect(zipMocks.buildOrGetAggregatedModelPresetZip).not.toHaveBeenCalled();
  });

  it('streams aggregated zip with ETag and increments download counts', async () => {
    const zipBuffer = Buffer.from('zip-binary-data');
    zipMocks.getLatestModelPresetZipMeta.mockResolvedValue({
      etag: 'agg-etag-5678',
      indexes: []
    });
    zipMocks.buildOrGetAggregatedModelPresetZip.mockResolvedValue({
      etag: 'agg-etag-5678',
      buffer: zipBuffer,
      providerCount: 2,
      pluginIds: ['model-provider-openai', 'model-provider-claude']
    });
    downloadCountMocks.increaseDownloadCount.mockResolvedValue(undefined);

    const { default: handler } = await import('@/pages/api/modelPreset/downloadZip');
    const res = createResponse();
    await handler(
      {
        method: 'GET',
        headers: {}
      } as any,
      res as any
    );

    expect(res.statusCode).toBe(200);
    expect(res.headers.get('etag')).toBe('"agg-etag-5678"');
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toContain('fastgpt-model-presets.zip');
    expect(res.body).toEqual(zipBuffer);
    expect(res.send).not.toHaveBeenCalled();
    expect(downloadCountMocks.increaseDownloadCount).toHaveBeenCalledWith(
      'model-provider-openai',
      'model'
    );
    expect(downloadCountMocks.increaseDownloadCount).toHaveBeenCalledWith(
      'model-provider-claude',
      'model'
    );
  });

  it('returns 404 when no model presets exist', async () => {
    zipMocks.getLatestModelPresetZipMeta.mockResolvedValue(null);

    const { default: handler } = await import('@/pages/api/modelPreset/downloadZip');
    const res = createResponse();
    await handler(
      {
        method: 'GET',
        headers: {}
      } as any,
      res as any
    );

    expect(res.statusCode).toBe(404);
  });
});
