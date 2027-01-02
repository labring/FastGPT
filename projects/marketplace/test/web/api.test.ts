import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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

const mockJsonResponse = (
  data: unknown,
  {
    ok = true,
    status = 200,
    code = 200,
    message
  }: { ok?: boolean; status?: number; code?: number; message?: string } = {}
) => ({
  ok,
  status,
  json: vi.fn().mockResolvedValue(message ? { code, message } : { code, data })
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
      headers: {
        'Content-Type': 'application/json',
        'x-fastgpt-plugin-version': '*'
      }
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
      { method: 'GET', headers: { 'x-fastgpt-plugin-version': '*' } }
    );
  });

  it('omits empty version query for detail', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse(detail));

    await getMarketplaceToolDetail({ toolId: 'tool-a' });

    expect(fetchMock).toHaveBeenCalledWith('api/tool/detail?toolId=tool-a', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '*' }
    });
  });

  it('fetches versions with optional toolId', async () => {
    const versions = [{ toolId: 'tool-a', version: '2.0.0', etag: 'etag-2', type: 'tool' as const }];
    fetchMock.mockResolvedValueOnce(mockJsonResponse(versions));

    await expect(getMarketplaceToolVersions({ toolId: 'tool-a' })).resolves.toEqual(versions);

    expect(fetchMock).toHaveBeenCalledWith('api/tool/versions?toolId=tool-a', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '*' }
    });
  });

  it('fetches all versions when toolId is not provided', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse([]));

    await getMarketplaceToolVersions();

    expect(fetchMock).toHaveBeenCalledWith('api/tool/versions', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '*' }
    });
  });

  it('fetches download URL for the selected version', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse('https://cdn.example.com/pkg.pkg'));

    await expect(getDownloadURL({ toolId: 'tool-a', version: '1.0.1' })).resolves.toEqual(
      'https://cdn.example.com/pkg.pkg'
    );

    expect(fetchMock).toHaveBeenCalledWith('api/tool/getDownloadUrl?toolId=tool-a&version=1.0.1', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '*' }
    });
  });

  it('forwards custom x-fastgpt-plugin-version header when offline server version is selected', async () => {
    fetchMock
      .mockResolvedValueOnce(mockJsonResponse({ list: [], total: 0 }))
      .mockResolvedValueOnce(mockJsonResponse(detail))
      .mockResolvedValueOnce(mockJsonResponse([]))
      .mockResolvedValueOnce(mockJsonResponse('https://cdn.example.com/pkg-1.1.0.pkg'));

    await getMarketplaceTools({ pageNum: 1, pageSize: 20 }, { pluginVersion: '1.3.2' });
    await getMarketplaceToolDetail({
      toolId: 'dify',
      type: 'externalDataset',
      pluginVersion: '1.3.2'
    });
    await getMarketplaceToolVersions({
      toolId: 'dify',
      type: 'externalDataset',
      pluginVersion: '1.3.2'
    });
    await getDownloadURL({
      toolId: 'dify',
      version: '1.1.0',
      type: 'externalDataset',
      pluginVersion: '1.3.2'
    });

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'api/tool/list', {
      method: 'POST',
      body: JSON.stringify({ pageNum: 1, pageSize: 20 }),
      headers: {
        'Content-Type': 'application/json',
        'x-fastgpt-plugin-version': '1.3.2'
      }
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'api/tool/detail?toolId=dify&type=externalDataset', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' }
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'api/tool/versions?toolId=dify&type=externalDataset',
      {
        method: 'GET',
        headers: { 'x-fastgpt-plugin-version': '1.3.2' }
      }
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      'api/tool/getDownloadUrl?toolId=dify&version=1.1.0&type=externalDataset',
      {
        method: 'GET',
        headers: { 'x-fastgpt-plugin-version': '1.3.2' }
      }
    );
  });

  it('fetches system tags', async () => {
    const tags = [{ tagId: 'search', tagName: 'Search', isSystem: true, tagOrder: 0 }];
    fetchMock.mockResolvedValueOnce(mockJsonResponse(tags));

    await expect(getToolTags()).resolves.toEqual(tags);

    expect(fetchMock).toHaveBeenCalledWith('api/tool/tags', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '*' }
    });
  });

  it('rejects error responses and malformed payloads instead of returning undefined', async () => {
    fetchMock.mockResolvedValueOnce(
      mockJsonResponse(undefined, { ok: false, status: 400, code: 400, message: 'Bad request' })
    );
    await expect(getMarketplaceTools({ pageNum: 1, pageSize: 10 })).rejects.toThrow(
      'Marketplace request failed (400)'
    );

    fetchMock.mockResolvedValueOnce(
      mockJsonResponse(undefined, { ok: true, status: 200, code: 500, message: 'Server error' })
    );
    await expect(getMarketplaceToolVersions({ toolId: 'tool-a' })).rejects.toThrow();

    fetchMock.mockResolvedValueOnce(mockJsonResponse({ list: 'not-an-array' }));
    await expect(getMarketplaceTools({ pageNum: 1, pageSize: 10 })).rejects.toThrow();

    fetchMock.mockResolvedValueOnce(mockJsonResponse(undefined));
    await expect(getMarketplaceTools({ pageNum: 1, pageSize: 10 })).rejects.toThrow();
  });
});
