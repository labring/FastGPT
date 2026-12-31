import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBatchDownloadUrls,
  getDownloadURL,
  getMarketplaceToolDetail,
  getMarketplaceToolVersions,
  getMarketplaceTools,
  getToolTags
} from '../../src/web/api';

vi.mock('next-i18next', () => ({
  i18n: { t: (key: string) => (key === 'common:core.chat.error.data_error' ? '获取数据异常' : key) }
}));
const fetchMock = vi.fn();

const tool = {
  id: 'dify',
  toolId: 'dify',
  pluginId: 'dify',
  version: '1.0.0',
  etag: 'etag-1',
  isToolset: false,
  name: 'Dify',
  description: 'External dataset',
  icon: 'dify.svg',
  downloadCount: 1,
  hasSecret: true,
  downloadUrl: 'https://example.com/dify.pkg'
};
const detail = { tools: [], downloadCount: 1, downloadUrl: tool.downloadUrl };

const mockJsonResponse = (data: unknown) => ({
  ok: true,
  status: 200,
  json: vi.fn().mockResolvedValue({ code: 200, data })
});

describe('marketplace web api', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts marketplace tool list filters as JSON', async () => {
    const response = { list: [], total: 0 };
    fetchMock.mockResolvedValueOnce(mockJsonResponse(response));

    await expect(
      getMarketplaceTools({ pageNum: 2, pageSize: 10, searchKey: 'weather', tags: ['tools'] })
    ).resolves.toEqual(response);

    expect(fetchMock).toHaveBeenCalledWith('api/tool/list', {
      method: 'POST',
      body: JSON.stringify({
        pageNum: 2,
        pageSize: 10,
        searchKey: 'weather',
        tags: ['tools']
      }),
      headers: { 'Content-Type': 'application/json' }
    });
  });

  it.each(['externalDataset', 'moderation', 'tool'] as const)(
    'defaults only omitted types to the requested %s tab',
    async (type) => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          total: 4,
          list: [
            tool,
            { ...tool, type: 'tool' },
            { ...tool, type: 'futureAction' },
            { ...tool, type: null }
          ]
        })
      );
      const { list } = await getMarketplaceTools({ pageNum: 1, pageSize: 10, type });
      expect(list.map((item) => item.type)).toEqual([type, 'tool', 'unknown', 'unknown']);
    }
  );

  it.each([
    {
      name: 'list',
      path: ['list', 0, 'tags'],
      request: () => getMarketplaceTools({ pageNum: 1, pageSize: 10 }),
      data: { total: 1, list: [{ ...tool, tags: 'bad' }] }
    },
    {
      name: 'detail',
      path: ['tools'],
      request: () => getMarketplaceToolDetail({ toolId: tool.id }),
      data: { ...detail, tools: 'bad' }
    },
    {
      name: 'versions',
      path: [0, 'toolId'],
      request: () => getMarketplaceToolVersions(),
      data: [{ version: '2.0.0' }]
    },
    { name: 'tags', path: [0, 'tagId'], request: getToolTags, data: [{ tagName: 'Search' }] },
    { name: 'download URL', path: [], request: () => getDownloadURL({ toolId: tool.id }), data: '' }
  ])('rejects malformed $name data before rendering', async ({ request, data, path }) => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse(data));
    await expect(request()).rejects.toMatchObject({
      message: '获取数据异常',
      cause: {
        name: 'ZodError',
        issues: expect.arrayContaining([expect.objectContaining({ path: ['data', ...path] })])
      }
    });
  });

  it.each([
    { ok: false, status: 503, code: 200 },
    { ok: true, status: 200, code: 500 }
  ])(
    'rejects HTTP $status with business code $code even if data looks valid',
    async ({ ok, status, code }) => {
      fetchMock.mockResolvedValueOnce({ ok, status, json: async () => ({ code, data: [] }) });
      if (ok) {
        await expect(getToolTags()).rejects.toMatchObject({
          message: '获取数据异常',
          cause: { name: 'ZodError', issues: [{ path: ['code'] }] }
        });
      } else {
        await expect(getToolTags()).rejects.toThrow('Marketplace request failed (503)');
      }
    }
  );

  it('encodes detail toolId and optional version in query string', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse(detail));

    await expect(
      getMarketplaceToolDetail({ toolId: 'tool/set child', version: '1.2.3-beta' })
    ).resolves.toEqual(detail);

    expect(fetchMock).toHaveBeenCalledWith(
      'api/tool/detail?toolId=tool%2Fset+child&version=1.2.3-beta',
      { method: 'GET' }
    );
  });

  it('omits empty version query for detail', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse(detail));

    await getMarketplaceToolDetail({ toolId: 'tool-a' });

    expect(fetchMock).toHaveBeenCalledWith('api/tool/detail?toolId=tool-a', { method: 'GET' });
  });

  it('fetches versions with optional toolId', async () => {
    const versions = [{ toolId: 'tool-a', version: '2.0.0', etag: 'etag-2' }];
    fetchMock.mockResolvedValueOnce(mockJsonResponse(versions));

    await expect(getMarketplaceToolVersions('tool-a')).resolves.toEqual(versions);

    expect(fetchMock).toHaveBeenCalledWith('api/tool/versions?toolId=tool-a', { method: 'GET' });
  });

  it('fetches all versions when toolId is not provided', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse([]));

    await getMarketplaceToolVersions();

    expect(fetchMock).toHaveBeenCalledWith('api/tool/versions', { method: 'GET' });
  });

  it('fetches download URL for the selected version', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse('https://cdn.example.com/pkg.pkg'));

    await expect(getDownloadURL({ toolId: 'tool-a', version: '1.0.1' })).resolves.toEqual(
      'https://cdn.example.com/pkg.pkg'
    );

    expect(fetchMock).toHaveBeenCalledWith('api/tool/getDownloadUrl?toolId=tool-a&version=1.0.1', {
      method: 'GET'
    });
  });

  it('fetches system tags', async () => {
    const tags = [{ tagId: 'search', tagName: 'Search', isSystem: true, tagOrder: 0 }];
    fetchMock.mockResolvedValueOnce(mockJsonResponse(tags));

    await expect(getToolTags()).resolves.toEqual(tags);

    expect(fetchMock).toHaveBeenCalledWith('api/tool/tags', { method: 'GET' });
  });

  it('builds deduplicated, encoded, and chunked .zip batch download URLs with optional type and filename', () => {
    expect(
      buildBatchDownloadUrls({
        toolIds: ['tool-a', ' tool-b ', 'tool-a'],
        type: 'tool'
      })
    ).toEqual(['api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-a%2Ctool-b&type=tool']);

    expect(
      buildBatchDownloadUrls({
        toolIds: ['mod-a'],
        filename: 'mods.zip'
      })
    ).toEqual(['api/tool/batchDownload/mods.zip?toolIds=mod-a']);

    expect(
      buildBatchDownloadUrls({
        toolIds: ['dify-kb'],
        type: 'externalDataset'
      })
    ).toEqual(['api/tool/batchDownload/fastgpt-plugins.zip?toolIds=dify-kb&type=externalDataset']);

    expect(
      buildBatchDownloadUrls({
        toolIds: ['tool-alpha', 'tool-beta', 'tool-gamma'],
        type: 'tool',
        maxUrlLength: 85
      })
    ).toEqual([
      'api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-alpha%2Ctool-beta&type=tool',
      'api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-gamma&type=tool'
    ]);

    const manyIds = Array.from({ length: 101 }, (_, index) => `t${index}`);
    const manyUrls = buildBatchDownloadUrls({
      toolIds: manyIds,
      maxUrlLength: 10000
    });
    expect(manyUrls).toHaveLength(3);
  });
});
