import { createNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const toolDataMocks = vi.hoisted(() => ({
  getToolList: vi.fn()
}));

const s3Mocks = vi.hoisted(() => ({
  getPkgdownloadURL: vi.fn((toolId: string) => `https://cdn.example.com/${toolId}.pkg`)
}));

vi.mock('@/service/tool/data', () => toolDataMocks);
vi.mock('@/service/s3', () => s3Mocks);

const requestList = async (
  filters: Record<string, unknown> = {},
  headers: Record<string, string> = {}
) => {
  const { default: handler } = await import('@/pages/api/tool/list');
  const { req, res } = createNextHttpContext({
    url: '/api/tool/list',
    headers,
    body: { pageNum: 1, pageSize: 10, ...filters }
  });
  await handler(req, res);
  return { statusCode: res.statusCode, body: vi.mocked(res.json).mock.calls[0]?.[0] };
};

const createTool = (override: Record<string, unknown> = {}) => ({
  type: 'tool',
  version: '1.0.0',
  etag: 'etag-1',
  isToolset: false,
  pluginId: 'tool-a',
  toolId: 'tool-a',
  id: 'tool-a',
  name: { en: 'Tool A' },
  description: { en: 'Tool A description' },
  icon: 'icon.svg',
  author: 'FastGPT',
  tags: ['search'],
  downloadCount: 7,
  ...override
});

describe('/api/tool/list', () => {
  beforeEach(() => {
    toolDataMocks.getToolList.mockReset();
    s3Mocks.getPkgdownloadURL.mockClear();
  });

  it('projects list fields and preserves the requested type for legacy records', async () => {
    const item = createTool({ type: undefined });
    toolDataMocks.getToolList.mockResolvedValue([
      {
        ...item,
        secretSchema: { properties: { apiKey: {} } },
        readme: 'details only',
        isLatestVersion: true
      }
    ]);
    const res = await requestList({ type: 'externalDataset' });
    expect(res.body).toEqual({
      code: 200,
      data: {
        total: 1,
        list: [
          {
            ...item,
            type: 'externalDataset',
            isLatestVersion: true,
            hasSecret: true,
            downloadUrl: 'https://cdn.example.com/tool-a.pkg'
          }
        ]
      }
    });
  });

  it.each(['tool', 'moderation', 'externalDataset'] as const)(
    'forwards pluginType=%s and client version context while preserving compatibility fields',
    async (type) => {
      toolDataMocks.getToolList.mockResolvedValue([
        createTool({
          type,
          toolId: `${type}-plugin`,
          id: `${type}-plugin`,
          pluginId: `${type}-plugin`,
          version: '1.2.0',
          latestVersion: '2.0.0',
          isLatestVersion: false,
          compatible: true,
          engines: { pluginServer: '>=1.3.0' }
        })
      ]);

      const res = await requestList(
        { type },
        { 'x-fastgpt-plugin-version': '1.3.2' }
      );

      expect(toolDataMocks.getToolList).toHaveBeenCalledWith({
        type,
        client: { mode: 'versioned', serverVersion: '1.3.2' }
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({
        code: 200,
        data: {
          total: 1,
          list: [
            expect.objectContaining({
              type,
              toolId: `${type}-plugin`,
              version: '1.2.0',
              latestVersion: '2.0.0',
              isLatestVersion: false,
              compatible: true,
              engines: { pluginServer: '>=1.3.0' }
            })
          ]
        }
      });
    }
  );

  it('rejects invalid tag lists as a server error', async () => {
    toolDataMocks.getToolList.mockResolvedValue([createTool({ tags: 'bad' })]);
    const res = await requestList();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ code: 500 });
  });

  it('filters by tag without crashing when a marketplace tool has no tags', async () => {
    toolDataMocks.getToolList.mockResolvedValue([
      createTool({
        toolId: 'missing-tags',
        id: 'missing-tags',
        pluginId: 'missing-tags',
        tags: undefined
      }),
      createTool({ toolId: 'matched', id: 'matched', pluginId: 'matched', tags: ['search'] })
    ]);

    const res = await requestList({ tags: ['search'] });

    expect(res.body).toMatchObject({
      code: 200,
      data: {
        total: 1,
        list: [
          {
            toolId: 'matched',
            tags: ['search'],
            downloadUrl: 'https://cdn.example.com/matched.pkg'
          }
        ]
      }
    });
  });

  it('keeps tools without tags when no tag filter is requested', async () => {
    toolDataMocks.getToolList.mockResolvedValue([
      createTool({
        toolId: 'missing-tags',
        id: 'missing-tags',
        pluginId: 'missing-tags',
        tags: undefined,
        secretSchema: { properties: { apiKey: { type: 'string' } } }
      })
    ]);

    const res = await requestList();

    expect(res.body).toMatchObject({
      code: 200,
      data: {
        total: 1,
        list: [
          {
            toolId: 'missing-tags',
            hasSecret: true,
            downloadUrl: 'https://cdn.example.com/missing-tags.pkg'
          }
        ]
      }
    });
  });

  it('filters by source before pagination and keeps legacy tools as official', async () => {
    toolDataMocks.getToolList.mockResolvedValue([
      createTool({ toolId: 'legacy', id: 'legacy', pluginId: 'legacy', source: undefined }),
      createTool({ toolId: 'official', id: 'official', pluginId: 'official', source: 'official' }),
      createTool({
        toolId: 'community',
        id: 'community',
        pluginId: 'community',
        source: 'community'
      })
    ]);

    const officialRes = await requestList({ source: 'official' });

    expect(officialRes.body).toMatchObject({
      code: 200,
      data: {
        total: 2,
        list: [
          { toolId: 'legacy', downloadUrl: 'https://cdn.example.com/legacy.pkg' },
          { toolId: 'official', downloadUrl: 'https://cdn.example.com/official.pkg' }
        ]
      }
    });

    const communityRes = await requestList({ source: 'community' });

    expect(communityRes.body).toMatchObject({
      code: 200,
      data: {
        total: 1,
        list: [{ toolId: 'community', downloadUrl: 'https://cdn.example.com/community.pkg' }]
      }
    });
  });

  it('preserves isLatestVersion, latestVersion, compatible, and engines in final list JSON while tolerating omitted isLatestVersion', async () => {
    toolDataMocks.getToolList.mockResolvedValue([
      createTool({
        toolId: 'compat-older',
        id: 'compat-older',
        pluginId: 'compat-older',
        version: '1.1.0',
        latestVersion: '2.0.0',
        isLatestVersion: false,
        compatible: true,
        engines: { pluginServer: '>=1.3.0' }
      }),
      createTool({
        toolId: 'legacy-no-flag',
        id: 'legacy-no-flag',
        pluginId: 'legacy-no-flag',
        version: '1.0.0'
      })
    ]);

    const res = await requestList({}, { 'x-fastgpt-plugin-version': '1.3.2' });

    expect(res.body).toMatchObject({
      code: 200,
      data: {
        total: 2,
        list: [
          expect.objectContaining({
            toolId: 'compat-older',
            version: '1.1.0',
            latestVersion: '2.0.0',
            isLatestVersion: false,
            compatible: true,
            engines: { pluginServer: '>=1.3.0' }
          }),
          expect.objectContaining({
            toolId: 'legacy-no-flag',
            version: '1.0.0'
          })
        ]
      }
    });
  });
});
