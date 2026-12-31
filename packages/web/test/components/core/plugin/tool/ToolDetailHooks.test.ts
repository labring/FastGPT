// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { describe, expect, it, vi } from 'vitest';
import type { GetMarketplaceToolDetailResponseType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type { GetTeamToolDetailResponseType } from '@fastgpt/global/openapi/core/plugin/team/tool/api';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { useToolDetail } from '../../../../../components/core/plugin/tool/ToolDetail/hooks';

const { fetchRemoteMarkdownMock, languageState } = vi.hoisted(() => ({
  fetchRemoteMarkdownMock: vi.fn(async (url: string) => url),
  languageState: { language: 'en' }
}));

vi.mock('@fastgpt/web/components/common/Markdown/utils', () => ({
  fetchRemoteMarkdown: fetchRemoteMarkdownMock
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ i18n: languageState, t: (key: string) => key })
}));

const reactGlobals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;

type ToolDetailHookSnapshot = {
  readmeContent: string;
  inputLabel?: string;
};

describe('useToolDetail locale snapshots', () => {
  it('reselects and reloads the README when the UI locale changes', async () => {
    fetchRemoteMarkdownMock.mockClear();
    languageState.language = 'en';
    const detail: GetMarketplaceToolDetailResponseType = {
      tools: [
        {
          type: 'tool',
          id: 'search-record',
          toolId: 'search',
          pluginId: 'search',
          version: '1.0.0',
          etag: 'etag',
          isToolset: false,
          name: { en: 'Document search', 'zh-CN': '文档搜索' },
          description: { en: 'Search summary', 'zh-CN': '搜索简介' },
          icon: 'search.svg',
          downloadCount: 0,
          readme: 'https://example.com/legacy.md',
          readmeUrl: 'https://example.com/legacy.md',
          readmeUrls: {
            en: 'https://example.com/en.md',
            'zh-CN': 'https://example.com/zh.md'
          },
          isLatestVersion: true,
          inputSchema: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                'x-i18n': {
                  title: { en: 'Query', 'zh-CN': '查询' },
                  description: { en: 'Search text', 'zh-CN': '检索文本' }
                }
              }
            }
          },
          outputSchema: { type: 'object', properties: {} },
          secretSchema: { type: 'object', properties: {} }
        }
      ],
      downloadCount: 0,
      downloadUrl: 'https://example.com/search.pkg'
    };
    const onFetchDetail = vi.fn(async () => detail);
    let latestSnapshot: ToolDetailHookSnapshot | undefined;
    const Harness = () => {
      const detailState = useToolDetail({ toolId: 'search', onFetchDetail });
      latestSnapshot = {
        readmeContent: detailState.readmeContent,
        inputLabel: detailState.parentTool?.versionList?.[0]?.inputs[0]?.label
      };
      return React.createElement('div', null, detailState.readmeContent);
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, React.createElement(Harness)));
    });
    const initialDetailRequest = onFetchDetail.mock.results[0]?.value;
    expect(initialDetailRequest).toBeDefined();
    await act(async () => {
      await initialDetailRequest;
    });
    await act(async () => {});

    expect(latestSnapshot).toEqual({
      readmeContent: 'https://example.com/en.md',
      inputLabel: 'Query'
    });
    expect(fetchRemoteMarkdownMock).toHaveBeenCalledWith('https://example.com/en.md');

    languageState.language = 'zh-CN';
    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, React.createElement(Harness)));
    });
    await act(async () => {});

    expect(latestSnapshot).toEqual({
      readmeContent: 'https://example.com/zh.md',
      inputLabel: '查询'
    });
    expect(fetchRemoteMarkdownMock).toHaveBeenCalledWith('https://example.com/zh.md');
    expect(fetchRemoteMarkdownMock).toHaveBeenCalledTimes(2);

    await act(async () => root.unmount());
    container.remove();
  });

  it('normalizes team tool details as system tool metadata', async () => {
    fetchRemoteMarkdownMock.mockClear();
    languageState.language = 'en';
    const detail: GetTeamToolDetailResponseType = {
      id: 'search',
      version: '1.0.0',
      status: PluginStatusEnum.Normal,
      source: 'system',
      isToolSet: false,
      avatar: 'search.svg',
      name: { en: 'Document search', 'zh-CN': '文档搜索' },
      intro: { en: 'Search summary', 'zh-CN': '搜索简介' },
      author: 'FastGPT',
      tags: [],
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      hasSystemSecret: false,
      systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
      readmeUrl: 'https://example.com/team-legacy.md',
      readmeUrls: {
        en: 'https://example.com/team-en.md',
        'zh-CN': 'https://example.com/team-zh.md'
      },
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            'x-i18n': { title: { en: 'Query', 'zh-CN': '查询' } }
          }
        }
      },
      outputSchema: { type: 'object', properties: {} },
      secretSchema: { type: 'object', properties: {} }
    };
    const onFetchDetail = vi.fn(async () => detail);
    let latestSnapshot: ToolDetailHookSnapshot | undefined;
    const Harness = () => {
      const detailState = useToolDetail({ toolId: 'search', onFetchDetail });
      latestSnapshot = {
        readmeContent: detailState.readmeContent,
        inputLabel: detailState.parentTool?.versionList?.[0]?.inputs[0]?.label
      };
      return React.createElement('div', null, detailState.readmeContent);
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, React.createElement(Harness)));
    });
    const initialDetailRequest = onFetchDetail.mock.results[0]?.value;
    expect(initialDetailRequest).toBeDefined();
    await act(async () => {
      await initialDetailRequest;
    });
    await act(async () => {});

    expect(latestSnapshot).toEqual({
      readmeContent: 'https://example.com/team-en.md',
      inputLabel: 'Query'
    });
    expect(fetchRemoteMarkdownMock).toHaveBeenCalledWith('https://example.com/team-en.md');

    await act(async () => root.unmount());
    container.remove();
  });

  it('preserves etag, engines, and compatible on team tool details and refreshes across version switches', async () => {
    fetchRemoteMarkdownMock.mockClear();
    languageState.language = 'en';

    const baseDetail: Omit<GetTeamToolDetailResponseType, 'version' | 'etag' | 'engines' | 'compatible'> = {
      id: 'multi-ver-tool',
      status: PluginStatusEnum.Normal,
      source: 'system',
      isToolSet: false,
      avatar: 'tool.svg',
      name: { en: 'Multi-version tool', 'zh-CN': '多版本工具' },
      intro: { en: 'Tool intro', 'zh-CN': '工具简介' },
      author: 'FastGPT',
      tags: [],
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      hasSystemSecret: false,
      systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
      secretSchema: { type: 'object', properties: {} }
    };

    const responses: Record<string, GetTeamToolDetailResponseType> = {
      '2.0.0': {
        ...baseDetail,
        version: '2.0.0',
        etag: 'etag-2.0.0',
        engines: { pluginServer: '>=1.4.0' },
        compatible: false
      },
      '1.0.0': {
        ...baseDetail,
        version: '1.0.0',
        etag: 'etag-1.0.0',
        engines: { pluginServer: '>=1.3.0' },
        compatible: true
      },
      '0.9.0': {
        ...baseDetail,
        version: '0.9.0',
        etag: 'etag-0.9.0'
      }
    };

    const onFetchDetail = vi.fn(async (_toolId: string, version?: string) => {
      const key = version ?? '2.0.0';
      return responses[key];
    });

    type CompatibilitySnapshot = {
      version?: string;
      etag?: string;
      engines?: { pluginServer?: string };
      compatible?: boolean;
    };
    let latestSnapshot: CompatibilitySnapshot | undefined;

    const Harness = ({ version }: { version?: string }) => {
      const detailState = useToolDetail({ toolId: 'multi-ver-tool', version, onFetchDetail });
      latestSnapshot = {
        version: detailState.parentTool?.version,
        etag: detailState.parentTool?.etag,
        engines: detailState.parentTool?.engines,
        compatible: detailState.parentTool?.compatible
      };
      return React.createElement('div', null, detailState.parentTool?.version ?? '');
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const flushFetch = async (callIndex: number) => {
      const pending = onFetchDetail.mock.results[callIndex]?.value;
      expect(pending).toBeDefined();
      await act(async () => {
        await pending;
      });
      await act(async () => {});
    };

    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, React.createElement(Harness, { version: '2.0.0' })));
    });
    await flushFetch(0);
    expect(latestSnapshot).toEqual({
      version: '2.0.0',
      etag: 'etag-2.0.0',
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, React.createElement(Harness, { version: '1.0.0' })));
    });
    await flushFetch(1);
    expect(latestSnapshot).toEqual({
      version: '1.0.0',
      etag: 'etag-1.0.0',
      engines: { pluginServer: '>=1.3.0' },
      compatible: true
    });

    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, React.createElement(Harness, { version: '0.9.0' })));
    });
    await flushFetch(2);
    expect(latestSnapshot).toEqual({
      version: '0.9.0',
      etag: 'etag-0.9.0',
      engines: undefined,
      compatible: undefined
    });

    await act(async () => root.unmount());
    container.remove();
  });
});
