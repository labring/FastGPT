import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentRuntimeTools } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils';

const { getSystemToolDetailMock } = vi.hoisted(() => ({
  getSystemToolDetailMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: vi.fn(() => ({
      getSystemToolDetail: getSystemToolDetailMock
    }))
  }
}));

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: vi.fn().mockResolvedValue({ teamId: 'team_1' })
}));

vi.mock('@fastgpt/service/common/logger', () => {
  const logCategory = new Proxy(
    {},
    {
      get: () => logCategory
    }
  );

  return {
    LogCategories: logCategory,
    getLogger: vi.fn(() => ({
      warn: vi.fn()
    }))
  };
});

describe('getAgentRuntimeTools - systemToolSet child name locale', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-metaso',
      name: { en: 'Metaso Tool Set', 'zh-CN': '秘塔搜索工具集' },
      avatar: 'metaso.png',
      intro: { en: 'Search toolset', 'zh-CN': '搜索工具集' },
      status: 'active',
      source: 'system',
      isToolSet: true,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      children: [
        {
          id: 'metasoSearch',
          name: { en: 'Metaso Search', 'zh-CN': '秘塔搜索' },
          description: { en: 'Search web', 'zh-CN': '搜索网页' },
          currentCost: 0,
          systemKeyCost: 0
        }
      ]
    });
  });

  it('resolves legacy system toolset child locale with request lang and preserves saved descriptions', async () => {
    const zhTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'zh-CN',
      tools: [
        {
          id: 'systemTool-metaso',
          config: {},
          toolConfig: {
            systemToolSet: {
              toolId: 'systemTool-metaso',
              toolList: [
                {
                  toolId: 'metasoSearch',
                  name: 'Metaso Search',
                  description: '自定义描述'
                }
              ]
            }
          }
        }
      ]
    });
    expect(zhTools).toHaveLength(1);
    expect(zhTools[0].name).toBe('秘塔搜索');
    expect(zhTools[0].requestSchema.function.description).toBe('秘塔搜索: 自定义描述');

    const enTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'en',
      tools: [
        {
          id: 'systemTool-metaso',
          config: {},
          toolConfig: {
            systemToolSet: {
              toolId: 'systemTool-metaso',
              toolList: [
                {
                  toolId: 'metasoSearch',
                  name: '秘塔搜索',
                  description: '中文自定义描述'
                }
              ]
            }
          }
        }
      ]
    });
    expect(enTools).toHaveLength(1);
    expect(enTools[0].name).toBe('秘塔搜索');
    expect(enTools[0].requestSchema.function.description).toBe('秘塔搜索: 中文自定义描述');

    const pinnedEnTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'zh-CN',
      tools: [
        {
          id: 'systemTool-metaso',
          metadataLocale: 'en',
          config: {},
          toolConfig: {
            systemToolSet: {
              toolId: 'systemTool-metaso',
              toolList: [
                {
                  toolId: 'metasoSearch',
                  name: 'Metaso Search',
                  description: 'Custom EN desc'
                }
              ]
            }
          }
        }
      ]
    });
    expect(pinnedEnTools).toHaveLength(1);
    expect(pinnedEnTools[0].name).toBe('Metaso Search');
    expect(pinnedEnTools[0].requestSchema.function.description).toBe(
      'Metaso Search: Custom EN desc'
    );
  });

  it('merges legacy Agent systemToolSet entries saved with full child IDs across zh-CN and en requests', async () => {
    const zhTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'zh-CN',
      tools: [
        {
          id: 'systemTool-metaso',
          config: {},
          toolConfig: {
            systemToolSet: {
              toolId: 'systemTool-metaso',
              toolList: [
                {
                  toolId: 'systemTool-metaso/metasoSearch',
                  name: 'Metaso Search',
                  description: '自定义 Agent 描述'
                }
              ]
            }
          }
        }
      ]
    });
    expect(zhTools).toHaveLength(1);
    expect(zhTools[0].name).toBe('秘塔搜索');
    expect(zhTools[0].requestSchema.function.description).toBe('秘塔搜索: 自定义 Agent 描述');

    const enTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'en',
      tools: [
        {
          id: 'systemTool-metaso',
          config: {},
          toolConfig: {
            systemToolSet: {
              toolId: 'systemTool-metaso',
              toolList: [
                {
                  toolId: 'systemTool-metaso/metasoSearch',
                  name: '秘塔搜索',
                  description: '自定义 Agent 描述'
                }
              ]
            }
          }
        }
      ]
    });
    expect(enTools).toHaveLength(1);
    expect(enTools[0].name).toBe('秘塔搜索');
    expect(enTools[0].requestSchema.function.description).toBe('秘塔搜索: 自定义 Agent 描述');
  });

  it('falls back to request lang for legacy single system tools while preserving saved name and pinned locale', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-search',
      name: { en: 'Document search', 'zh-CN': '文档搜索' },
      avatar: 'search.png',
      intro: { en: 'Search summary', 'zh-CN': '搜索简介' },
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      inputSchema: { type: 'object', properties: {} }
    });

    const zhSingleTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'zh-CN',
      tools: [{ id: 'systemTool-search', config: {} }]
    });
    expect(zhSingleTools).toHaveLength(1);
    expect(zhSingleTools[0].name).toBe('文档搜索');
    expect(zhSingleTools[0].requestSchema.function.description).toBe('文档搜索: 搜索简介');

    const savedNameSingleTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'zh-CN',
      tools: [{ id: 'systemTool-search', name: '自定义搜索名', config: {} }]
    });
    expect(savedNameSingleTools).toHaveLength(1);
    expect(savedNameSingleTools[0].name).toBe('自定义搜索名');
    expect(savedNameSingleTools[0].requestSchema.function.description).toBe(
      '自定义搜索名: 搜索简介'
    );

    const pinnedEnSingleTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'zh-CN',
      tools: [{ id: 'systemTool-search', metadataLocale: 'en', config: {} }]
    });
    expect(pinnedEnSingleTools).toHaveLength(1);
    expect(pinnedEnSingleTools[0].name).toBe('Document search');
    expect(pinnedEnSingleTools[0].requestSchema.function.description).toBe(
      'Document search: Search summary'
    );
  });
});
