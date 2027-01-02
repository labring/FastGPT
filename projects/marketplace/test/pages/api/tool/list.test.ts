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

const requestList = async (filters: Record<string, unknown> = {}) => {
  const { default: handler } = await import('@/pages/api/tool/list');
  const { req, res } = createNextHttpContext({
    url: '/api/tool/list',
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
            hasSecret: true,
            downloadUrl: 'https://cdn.example.com/tool-a.pkg'
          }
        ]
      }
    });
  });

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

  it('matches model presets by nested model ID when type is model', async () => {
    toolDataMocks.getToolList.mockResolvedValue([
      createTool({
        type: 'model',
        toolId: 'model-provider-openai',
        id: 'model-provider-openai',
        pluginId: 'model-provider-openai',
        name: { en: 'OpenAI', 'zh-CN': 'OpenAI' },
        description: { en: 'OpenAI presets', 'zh-CN': 'OpenAI 模型预设' },
        meta: {
          provider: 'OpenAI',
          order: 1,
          modelCount: 1,
          models: [{ model: 'gpt-6.3-astra', type: 'llm' }]
        }
      }),
      createTool({
        type: 'model',
        toolId: 'model-provider-claude',
        id: 'model-provider-claude',
        pluginId: 'model-provider-claude',
        name: { en: 'Claude', 'zh-CN': 'Claude' },
        description: { en: 'Claude presets', 'zh-CN': 'Claude 模型预设' },
        meta: {
          provider: 'Claude',
          order: 2,
          modelCount: 1,
          models: [{ model: 'claude-5.6-opus', type: 'llm' }]
        }
      })
    ]);

    const res = await requestList({
      type: 'model',
      searchKey: 'GPT-6.3'
    });

    expect(toolDataMocks.getToolList).toHaveBeenCalledWith({ type: 'model' });
    expect(res.body).toMatchObject({
      code: 200,
      data: {
        total: 1,
        list: [{ toolId: 'model-provider-openai' }]
      }
    });
  });
});
