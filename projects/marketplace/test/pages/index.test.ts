// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerState = vi.hoisted(() => ({
  pathname: '/',
  query: {} as Record<string, string | string[] | undefined>
}));

type MockedMarketplaceTool = {
  type?: string;
  pluginId: string;
  toolId?: string;
  name?: { 'zh-CN': string; en: string };
  description?: { 'zh-CN': string; en: string };
  version?: string;
  tags?: string[];
  downloadCount?: number;
  downloadUrl?: string;
};

const mockedTools = vi.hoisted((): MockedMarketplaceTool[] => [
  {
    type: 'tool',
    toolId: 'A',
    pluginId: 'A',
    name: { 'zh-CN': 'Tool A', en: 'Tool A' },
    description: { 'zh-CN': 'Desc A', en: 'Desc A' },
    version: '1.0.0',
    tags: ['A'],
    downloadCount: 1,
    downloadUrl: 'https://example.com/a.pkg'
  },
  {
    type: 'tool',
    toolId: 'B',
    pluginId: 'B',
    name: { 'zh-CN': 'Tool B', en: 'Tool B' },
    description: { 'zh-CN': 'Desc B', en: 'Desc B' },
    version: '2.0.0',
    tags: ['B'],
    downloadCount: 2,
    downloadUrl: 'https://example.com/b.pkg'
  },
  { pluginId: 'future', type: 'unknown' }
]);

vi.mock('next/router', () => ({
  useRouter: () => ({
    pathname: routerState.pathname,
    query: routerState.query
  })
}));

vi.mock('next/head', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' }
  })
}));

vi.mock('@chakra-ui/react', () => {
  const createEl = (tag: string) => {
    const Comp = React.forwardRef<HTMLElement, any>(({ children, ...props }, ref) => {
      const domProps: Record<string, unknown> = { ref };
      for (const [k, v] of Object.entries(props)) {
        if (
          k === 'value' ||
          k === 'onChange' ||
          k === 'onBlur' ||
          k === 'onClick' ||
          k === 'placeholder'
        ) {
          domProps[k] = v;
        }
      }
      return React.createElement(tag, domProps, children);
    });
    Comp.displayName = tag;
    return Comp;
  };
  return {
    Box: createEl('div'),
    Button: createEl('button'),
    Flex: createEl('div'),
    Grid: createEl('div'),
    Input: createEl('input'),
    InputGroup: createEl('div'),
    Popover: createEl('div'),
    PopoverBody: createEl('div'),
    PopoverContent: () => null,
    PopoverTrigger: createEl('div'),
    Text: createEl('span'),
    VStack: createEl('div'),
    useDisclosure: () => ({
      isOpen: false,
      onOpen: () => {},
      onClose: () => {}
    })
  };
});

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ onClick, name }: { onClick?: () => void; name?: string }) =>
    React.createElement('span', { 'data-icon': name, onClick })
}));

vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: () => React.createElement('div')
}));

vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: () => React.createElement('div', { 'data-testid': 'empty' })
}));

vi.mock('@fastgpt/web/components/core/plugin/tool/ToolCard', () => ({
  default: ({ item, onClickCard }: { item: { id: string }; onClickCard?: () => void }) =>
    React.createElement(
      'button',
      { 'data-testid': `card-${item.id}`, onClick: onClickCard },
      item.id
    )
}));

vi.mock('@fastgpt/web/components/core/plugin/tool/TagFilterBox', () => ({
  default: ({
    selectedTagIds,
    onTagSelect
  }: {
    selectedTagIds: string[];
    onTagSelect: (tagIds: string[]) => void;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'tag-filter', 'data-tags': selectedTagIds.join(',') },
      React.createElement(
        'button',
        { 'data-testid': 'set-local-tag', onClick: () => onTagSelect(['local']) },
        'set-local'
      )
    )
}));

vi.mock('@fastgpt/web/components/core/plugin/tool/ToolDetailDrawer', () => ({
  default: ({
    selectedTool,
    onClose
  }: {
    selectedTool: { id: string; version?: string };
    onClose: () => void;
  }) =>
    React.createElement(
      'div',
      {
        'data-testid': 'detail-drawer',
        'data-tool-id': selectedTool.id,
        'data-tool-version': selectedTool.version ?? ''
      },
      React.createElement('button', { 'data-testid': 'close-drawer', onClick: onClose }, 'close')
    )
}));

vi.mock('@fastgpt/web/hooks/useScrollPagination', () => ({
  useScrollPagination: () => ({
    data: mockedTools,
    isLoading: false,
    scrollProps: {}
  })
}));

vi.mock('@fastgpt/web/hooks/useVirtualView', () => ({
  useVirtualGridView: ({ list }: { list: any[] }) => ({
    gridRef: { current: null },
    renderVirtualGridItems: (renderItem: (item: any) => React.ReactNode) => list.map(renderItem)
  })
}));

vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({ data: [] })
}));

vi.mock('@/web/common/Select/I18nLngSelector', () => ({
  default: () => React.createElement('div')
}));

vi.mock('@/web/common/i18n/utils', () => ({
  serviceSideProps: vi.fn()
}));

vi.mock('@/web/api', () => ({
  getDownloadURL: vi.fn(),
  getMarketplaceToolDetail: vi.fn(),
  getMarketplaceToolVersions: vi.fn(),
  getMarketplaceTools: vi.fn(),
  getToolTags: vi.fn()
}));

import ToolkitMarketplace from '@/pages/index';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React });

describe('ToolkitMarketplace same-page URL query navigation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(globalThis, {
      IntersectionObserver: class {
        observe() {}
        disconnect() {}
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
    window.history.replaceState({}, '', '/');
  });

  it('displays supported cards and hides unsupported plugin types after response parsing', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    routerState.query = {};
    await act(async () => {
      root.render(React.createElement(ToolkitMarketplace));
    });
    expect(
      Array.from(host.querySelectorAll('[data-testid^="card-"]'), (card) =>
        card.getAttribute('data-testid')
      )
    ).toEqual(['card-A', 'card-B']);
    await act(async () => root.unmount());
  });

  it('resets local filter/drawer edits on A -> B -> A navigation while keeping in-visit edits and search debounce', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const navigateTo = async (query: Record<string, string>, url: string) => {
      routerState.query = query;
      window.history.replaceState({}, '', url);
      await act(async () => {
        root.render(React.createElement(ToolkitMarketplace));
      });
    };

    // 1. 访问 A：/?tags=A&pluginId=A（命中列表中的 A 并补全默认版本）
    await navigateTo({ tags: 'A', pluginId: 'A' }, '/?tags=A&pluginId=A');
    expect(host.querySelector('[data-testid="tag-filter"]')?.getAttribute('data-tags')).toBe('A');
    expect(host.querySelector('[data-testid="detail-drawer"]')?.getAttribute('data-tool-id')).toBe(
      'A'
    );
    expect(
      host.querySelector('[data-testid="detail-drawer"]')?.getAttribute('data-tool-version')
    ).toBe('1.0.0');
    expect(window.location.search).toBe('?tags=A&pluginId=A&version=1.0.0');

    // 2. 当前访问内：关闭抽屉、切换标签为 local、输入搜索词并等待防抖生效
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="close-drawer"]')?.click();
    });
    expect(host.querySelector('[data-testid="detail-drawer"]')).toBeNull();
    expect(window.location.search).toBe('?tags=A');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="set-local-tag"]')?.click();
    });
    expect(host.querySelector('[data-testid="tag-filter"]')?.getAttribute('data-tags')).toBe(
      'local'
    );
    expect(window.location.search).toBe('?tags=local');

    const searchInput = host.querySelector<HTMLInputElement>('input');
    expect(searchInput).toBeTruthy();
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      valueSetter?.call(searchInput, 'weather');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(searchInput!.value).toBe('weather');
    expect(window.location.search).toBe('?tags=local');

    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(window.location.search).toBe('?search=weather&tags=local');

    // 3. 同页导航到 B：/?tags=B&pluginId=B
    await navigateTo({ tags: 'B', pluginId: 'B' }, '/?tags=B&pluginId=B');
    expect(host.querySelector('[data-testid="tag-filter"]')?.getAttribute('data-tags')).toBe('B');
    expect(host.querySelector('[data-testid="detail-drawer"]')?.getAttribute('data-tool-id')).toBe(
      'B'
    );
    expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('');
    expect(window.location.search).toBe('?tags=B&pluginId=B&version=2.0.0');

    // 4. 再次同页导航回 A：/?tags=A&pluginId=A，不应恢复上次访问的 local 标签、搜索词或已关闭抽屉
    await navigateTo({ tags: 'A', pluginId: 'A' }, '/?tags=A&pluginId=A');
    expect(host.querySelector('[data-testid="tag-filter"]')?.getAttribute('data-tags')).toBe('A');
    expect(host.querySelector('[data-testid="detail-drawer"]')?.getAttribute('data-tool-id')).toBe(
      'A'
    );
    expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('');
    expect(window.location.search).toBe('?tags=A&pluginId=A&version=1.0.0');

    // 5. 导航至未在当前列表返回的详情链接时保留原 URL 且抽屉正常打开
    await navigateTo({ tags: 'A', pluginId: 'remote-only' }, '/?tags=A&pluginId=remote-only');
    expect(host.querySelector('[data-testid="detail-drawer"]')?.getAttribute('data-tool-id')).toBe(
      'remote-only'
    );
    expect(window.location.search).toBe('?tags=A&pluginId=remote-only');

    await act(async () => {
      root.unmount();
    });
  });

  it('filters out explicit unknown plugin types while keeping legacy omitted-type plugins downloadable', async () => {
    const previousTools = [...mockedTools];
    mockedTools.splice(
      0,
      mockedTools.length,
      {
        toolId: 'legacy-tool',
        pluginId: 'legacy-tool',
        name: { 'zh-CN': 'Legacy Tool', en: 'Legacy Tool' },
        description: { 'zh-CN': 'Omitted type', en: 'Omitted type' },
        version: '1.0.0',
        tags: [],
        downloadCount: 1,
        downloadUrl: 'https://example.com/legacy.pkg'
      },
      {
        toolId: 'future-plugin',
        pluginId: 'future-plugin',
        type: 'unknown',
        name: { 'zh-CN': 'Future Plugin', en: 'Future Plugin' },
        description: { 'zh-CN': 'Unknown type', en: 'Unknown type' },
        version: '2.0.0',
        tags: [],
        downloadCount: 0,
        downloadUrl: 'https://example.com/future.pkg'
      }
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      routerState.query = {};
      await act(async () => {
        root.render(React.createElement(ToolkitMarketplace));
      });

      expect(host.querySelector('[data-testid="card-legacy-tool"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="card-future-plugin"]')).toBeNull();

      // 显式未知类型直链不自动打开详情抽屉；缺省 type 旧直链仍正常打开
      routerState.query = { type: 'future', pluginId: 'future-plugin' };
      await act(async () => {
        root.render(React.createElement(ToolkitMarketplace));
      });
      expect(host.querySelector('[data-testid="detail-drawer"]')).toBeNull();

      routerState.query = { pluginId: 'legacy-tool' };
      await act(async () => {
        root.render(React.createElement(ToolkitMarketplace));
      });
      expect(
        host.querySelector('[data-testid="detail-drawer"]')?.getAttribute('data-tool-id')
      ).toBe('legacy-tool');
    } finally {
      await act(async () => {
        root.unmount();
      });
      mockedTools.splice(0, mockedTools.length, ...previousTools);
    }
  });
});
