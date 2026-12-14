import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdminApiError,
  deleteAdminPluginVersion,
  fetchAdminPluginDetail,
  fetchAdminPlugins,
  fetchAdminToolTags,
  refreshAdminCache
} from '../../../src/web/admin/api';
import {
  buildAdminLatestDeleteTarget,
  buildAdminPluginDetailTarget
} from '../../../src/web/admin/utils';

describe('admin web api client', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('unwraps standard { code, data } envelope and forwards Authorization and AbortSignal', async () => {
    const controller = new AbortController();
    const payload = {
      summary: {
        totalPlugins: 0,
        toolCount: 0,
        moderationCount: 0,
        totalVersions: 0,
        officialVersionCount: 0,
        communityVersionCount: 0,
        otherVersionCount: 0,
        totalDownloads: 0,
        downloads7d: 0,
        downloads30d: 0,
        dailyDownloads: []
      },
      list: [],
      generatedAt: '2026-05-03T00:00:00.000Z'
    };

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ code: 200, data: payload }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );

    const result = await fetchAdminPlugins({
      token: 'secret-token',
      basePath: '/marketplace',
      signal: controller.signal
    });

    expect(result).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith('/marketplace/api/admin/plugins', {
      method: 'GET',
      headers: { Authorization: 'Bearer secret-token' },
      body: undefined,
      signal: controller.signal
    });
  });

  it('parses direct non-envelope JSON responses (both arrays and plain objects without numeric code)', async () => {
    const tags = [
      {
        tagId: 'search',
        tagName: { en: 'Search', 'zh-CN': '搜索', 'zh-Hant': '搜尋' },
        tagOrder: 1,
        isSystem: true
      }
    ];
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify(tags), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      );

    expect(await fetchAdminToolTags({ basePath: '/marketplace' })).toEqual(tags);
    expect(await refreshAdminCache({ token: 'secret-token' })).toEqual({ message: 'ok' });
  });

  it('throws AdminApiError on 401, 409, non-2xx responses, and envelope code >= 400', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 401, message: 'Unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' }
      })
    );

    await expect(fetchAdminPlugins({ token: 'bad' })).rejects.toMatchObject({
      name: 'AdminApiError',
      status: 401,
      message: 'Unauthorized'
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 409, message: 'ETag mismatch' }), {
        status: 409,
        headers: { 'content-type': 'application/json' }
      })
    );
    await expect(
      deleteAdminPluginVersion({
        token: 'secret-token',
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        type: 'tool',
        etag: 'stale-etag'
      })
    ).rejects.toMatchObject({
      name: 'AdminApiError',
      status: 409,
      message: 'ETag mismatch'
    });

    fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
    await expect(refreshAdminCache({ token: 'secret-token' })).rejects.toMatchObject({
      name: 'AdminApiError',
      status: 502,
      message: 'Request failed (502)'
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 404, message: 'Plugin not found' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    await expect(
      fetchAdminPluginDetail({
        token: 'secret-token',
        pluginId: 'missing',
        type: 'tool'
      })
    ).rejects.toMatchObject({
      name: 'AdminApiError',
      status: 404,
      message: 'Plugin not found'
    });
  });

  it('wraps non-JSON 200 responses and schema mismatches into typed AdminApiError codes instead of ZodError', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html><body>SSO Login</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      })
    );

    await expect(refreshAdminCache({ token: 'secret-token' })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AdminApiError && error.status === 200 && error.code === 'NON_JSON_RESPONSE'
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 200, data: { unexpected: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );

    await expect(refreshAdminCache({ token: 'secret-token' })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AdminApiError &&
        error.status === 200 &&
        error.code === 'INVALID_RESPONSE_SCHEMA'
    );
  });

  it('sends POST payload (with optional etag) and AbortSignal for deleteAdminPluginVersion and refreshAdminCache', async () => {
    const controller = new AbortController();
    const deleteOkResponse = () =>
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            pluginId: 'tool-a',
            version: '1.0.0',
            source: 'official',
            type: 'tool',
            deletedCount: 1,
            remainingVersions: 0
          }
        }),
        { status: 200 }
      );

    fetchMock
      .mockResolvedValueOnce(deleteOkResponse())
      .mockResolvedValueOnce(deleteOkResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 200, data: { message: 'ok' } }), { status: 200 })
      );

    await deleteAdminPluginVersion({
      token: 'secret-token',
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official',
      type: 'tool',
      etag: 'etag-100',
      signal: controller.signal
    });

    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/admin/pkg/delete', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        type: 'tool',
        etag: 'etag-100'
      }),
      signal: controller.signal
    });

    await deleteAdminPluginVersion({
      token: 'secret-token',
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official',
      type: 'tool',
      signal: controller.signal
    });

    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/admin/pkg/delete', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        type: 'tool'
      }),
      signal: controller.signal
    });

    await refreshAdminCache({ token: 'secret-token', signal: controller.signal });
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/admin/refresh', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token'
      },
      body: undefined,
      signal: controller.signal
    });
  });

  it('parses unknown plugin types as unknown and blocks detail/delete target creation instead of coercing to tool', async () => {
    const payload = {
      summary: {
        totalPlugins: 2,
        toolCount: 1,
        moderationCount: 0,
        totalVersions: 2,
        officialVersionCount: 2,
        communityVersionCount: 0,
        otherVersionCount: 0,
        totalDownloads: 10,
        downloads7d: 2,
        downloads30d: 5,
        dailyDownloads: []
      },
      list: [
        {
          pluginId: 'future-plugin',
          type: 'future',
          source: 'official',
          sources: ['official'],
          latestVersion: '1.0.0',
          etag: 'etag-future',
          versionCount: 1,
          versions: [
            {
              version: '1.0.0',
              etag: 'etag-future',
              source: 'official',
              createTime: '2026-05-01T00:00:00.000Z',
              updateTime: '2026-05-01T00:00:00.000Z'
            }
          ],
          name: { en: 'Future Plugin' },
          description: { en: 'Introduced in newer server' },
          icon: '',
          tags: [],
          isToolset: false,
          childCount: 0,
          hasSecret: false,
          permission: [],
          size: 512,
          downloadCount: 3,
          downloads7d: 1,
          downloads30d: 2,
          downloadUrl: 'https://cdn.example.com/future-plugin-1.0.0.pkg',
          createTime: '2026-05-01T00:00:00.000Z',
          updateTime: '2026-05-01T00:00:00.000Z'
        },
        {
          pluginId: 'tool-a',
          type: 'tool',
          source: 'official',
          sources: ['official'],
          latestVersion: '1.0.0',
          etag: 'etag-tool',
          versionCount: 1,
          versions: [
            {
              version: '1.0.0',
              etag: 'etag-tool',
              source: 'official',
              createTime: '2026-05-01T00:00:00.000Z',
              updateTime: '2026-05-01T00:00:00.000Z'
            }
          ],
          name: { en: 'Tool A' },
          description: { en: 'Regular tool' },
          icon: '',
          tags: [],
          isToolset: false,
          childCount: 0,
          hasSecret: false,
          permission: [],
          size: 1024,
          downloadCount: 7,
          downloads7d: 1,
          downloads30d: 3,
          downloadUrl: 'https://cdn.example.com/tool-a-1.0.0.pkg',
          createTime: '2026-05-01T00:00:00.000Z',
          updateTime: '2026-05-01T00:00:00.000Z'
        }
      ],
      generatedAt: '2026-05-03T00:00:00.000Z'
    };

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 200, data: payload }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );

    const result = await fetchAdminPlugins({ token: 'secret-token' });
    const [futureItem, toolItem] = result.list;

    expect(futureItem.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(buildAdminPluginDetailTarget({ item: futureItem })).toBeNull();
    expect(
      buildAdminLatestDeleteTarget({ item: futureItem, pluginName: 'Future Plugin' })
    ).toBeNull();

    expect(toolItem.type).toBe('tool');
    expect(buildAdminPluginDetailTarget({ item: toolItem })).toEqual({
      pluginId: 'tool-a',
      type: 'tool',
      version: '1.0.0'
    });
    expect(buildAdminLatestDeleteTarget({ item: toolItem, pluginName: 'Tool A' })).toMatchObject({
      pluginId: 'tool-a',
      type: 'tool',
      version: '1.0.0',
      source: 'official',
      etag: 'etag-tool'
    });
  });
});
