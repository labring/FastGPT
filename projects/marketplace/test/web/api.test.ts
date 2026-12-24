import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDownloadURL,
  getMarketplaceToolDetail,
  getMarketplaceToolVersions,
  getMarketplaceTools,
  getToolTags
} from '../../src/web/api';

const fetchMock = vi.fn();

const mockJsonResponse = (data: unknown, { ok = true, status = 200, code = 200, message }: { ok?: boolean; status?: number; code?: number; message?: string } = {}) => ({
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

  it('encodes detail toolId and optional version in query string', async () => {
    const detail = {
      tools: [],
      downloadCount: 0,
      downloadUrl: 'https://cdn.example.com/tool-a.pkg'
    };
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
    fetchMock.mockResolvedValueOnce(
      mockJsonResponse({
        tools: [],
        downloadCount: 0,
        downloadUrl: 'https://cdn.example.com/tool-a.pkg'
      })
    );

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

    await expect(getDownloadURL({ toolId: 'tool-a', version: '1.0.1' })).resolves.toBe(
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
      .mockResolvedValueOnce(
        mockJsonResponse({
          tools: [],
          downloadCount: 0,
          downloadUrl: 'https://cdn.example.com/tool-a.pkg'
        })
      )
      .mockResolvedValueOnce(mockJsonResponse([]))
      .mockResolvedValueOnce(mockJsonResponse('https://cdn.example.com/pkg-1.1.0.pkg'));

    await getMarketplaceTools({ pageNum: 1, pageSize: 20 }, '1.3.2');
    await getMarketplaceToolDetail({ toolId: 'tool-a', pluginVersion: '1.3.2' });
    await getMarketplaceToolVersions({
      toolId: 'tool-a',
      type: 'tool',
      pluginVersion: '1.3.2'
    });
    await getDownloadURL({ toolId: 'tool-a', version: '1.1.0', pluginVersion: '1.3.2' });

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'api/tool/list', {
      method: 'POST',
      body: JSON.stringify({ pageNum: 1, pageSize: 20 }),
      headers: {
        'Content-Type': 'application/json',
        'x-fastgpt-plugin-version': '1.3.2'
      }
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'api/tool/detail?toolId=tool-a', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' }
    });
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'api/tool/versions?toolId=tool-a&type=tool', {
      method: 'GET',
      headers: { 'x-fastgpt-plugin-version': '1.3.2' }
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      'api/tool/getDownloadUrl?toolId=tool-a&version=1.1.0',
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
    await expect(getMarketplaceTools({ pageNum: 1, pageSize: 10 })).rejects.toThrow('Bad request');

    fetchMock.mockResolvedValueOnce(
      mockJsonResponse(undefined, { ok: true, status: 200, code: 500, message: 'Server error' })
    );
    await expect(getMarketplaceToolVersions({ toolId: 'tool-a' })).rejects.toThrow('Server error');

    fetchMock.mockResolvedValueOnce(mockJsonResponse({ list: 'not-an-array' }));
    await expect(getMarketplaceTools({ pageNum: 1, pageSize: 10 })).rejects.toThrow();

    fetchMock.mockResolvedValueOnce(mockJsonResponse(undefined));
    await expect(getMarketplaceTools({ pageNum: 1, pageSize: 10 })).rejects.toThrow();
  });
});
