import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CollectionQuoteReader from '@/pageComponents/chat/ChatQuoteList/CollectionQuoteReader';
import ChatItemContextProvider, {
  type GetCollectionQuoteDataProps
} from '@/web/core/chat/context/chatItemContext';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import type { MenuItemData } from '@fastgpt/web/components/common/MyMenu';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  downloadFetch: vi.fn(),
  getDatasetPermission: vi.fn(),
  getCollectionQuote: vi.fn(),
  handleRead: vi.fn(),
  getCollectionSourceAndOpen: vi.fn(),
  useLinkedScroll: vi.fn(),
  userInfo: { _id: 'user-1' } as { _id: string } | null,
  dataList: [
    {
      _id: 'quote-1',
      q: '测试分块内容',
      a: '',
      updated: false
    }
  ] as Array<{ _id: string; q: string; a: string; updated: boolean }>
}));

vi.mock('next/router', () => ({
  useRouter: () => ({ push: mocks.routerPush })
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@/web/common/system/utils', () => ({
  downloadFetch: mocks.downloadFetch
}));

vi.mock('@/web/core/dataset/api', () => ({
  getDatasetPermission: mocks.getDatasetPermission
}));

vi.mock('@/web/core/chat/record/api', () => ({
  getCollectionQuote: mocks.getCollectionQuote
}));

vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: mocks.userInfo })
}));

vi.mock('@/web/core/dataset/hooks/readCollectionSource', () => ({
  getCollectionSourceAndOpen: (...args: unknown[]) => {
    mocks.getCollectionSourceAndOpen(...args);
    return mocks.handleRead;
  }
}));

vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (
    fn: (...args: any[]) => Promise<any>,
    options?: { manual?: boolean; refreshDeps?: unknown[] }
  ) => {
    const [data, setData] = React.useState<any>(undefined);
    const fnRef = React.useRef(fn);
    React.useEffect(() => {
      fnRef.current = fn;
    });
    const runAsync = React.useCallback(async (...args: any[]) => {
      const res = await fnRef.current(...args);
      setData(res);
      return res;
    }, []);
    const refreshKey = JSON.stringify(options?.refreshDeps ?? []);

    React.useEffect(() => {
      if (options?.manual === false) {
        void runAsync();
      }
    }, [options?.manual, refreshKey, runAsync]);

    return { data, loading: false, runAsync };
  }
}));

vi.mock('@fastgpt/web/hooks/useLinkedScroll', () => ({
  useLinkedScroll: (_fn: unknown, options: unknown) => {
    mocks.useLinkedScroll(options);
    return {
      dataList: mocks.dataList,
      isLoading: false,
      isInitialLoading: false,
      ScrollData: ({ children }: { children?: React.ReactNode }) =>
        React.createElement('div', {}, children),
      itemRefs: { current: new Map() },
      loadInitData: vi.fn()
    };
  }
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({
  default: ({ onClick, icon }: { onClick?: () => void; icon: string }) =>
    React.createElement('button', { type: 'button', 'data-icon': icon, onClick })
}));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', {}, children)
}));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: ({ Button, menuList }: { Button: React.ReactNode; menuList: MenuItemData[] }) =>
    React.createElement(
      'div',
      { 'data-testid': 'source-action-menu' },
      Button,
      menuList.flatMap((group) =>
        group.children.map((item, idx) =>
          React.createElement(
            'button',
            {
              key: `${String(item.label)}-${idx}`,
              type: 'button',
              role: 'menuitem',
              onClick: item.onClick
            },
            item.label
          )
        )
      )
    )
}));
vi.mock('@/pageComponents/chat/ChatQuoteList/NavButton', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/ChatQuoteList/CollectionQuoteItem', () => ({
  default: ({
    dataId,
    isCurrentSelected,
    quoteIndex
  }: {
    dataId: string;
    isCurrentSelected?: boolean;
    quoteIndex?: number;
  }) =>
    React.createElement('div', {
      'data-testid': 'quote-item',
      'data-id': dataId,
      'data-selected': String(Boolean(isCurrentSelected)),
      'data-quote-index': String(quoteIndex ?? -1)
    })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', {}, children),
  Flex: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('div', { onClick }, children)
}));

describe('CollectionQuoteReader citation IDs', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  const baseMetadata: GetCollectionQuoteDataProps = {
    appId: 'app-1',
    chatId: 'chat-1',
    chatItemDataId: 'msg-1',
    collectionId: 'col-virtual',
    datasetId: 'ds-1',
    sourceId: '',
    sourceName: '测试报错',
    quoteId: 'quote-1'
  };

  const renderReader = async ({
    metadata = baseMetadata,
    rawSearch = [],
    canDownloadSource = true
  }: {
    metadata?: GetCollectionQuoteDataProps;
    rawSearch?: SearchDataResponseQuoteListItemType[];
    canDownloadSource?: boolean;
  }) => {
    const providerProps: Parameters<typeof ChatItemContextProvider>[0] = {
      showRouteToDatasetDetail: true,
      canDownloadSource,
      isShowCite: true,
      isShowFullText: true,
      showRunningStatus: false,
      showSkillReferences: false,
      showWholeResponse: false,
      children: React.createElement(CollectionQuoteReader, {
        rawSearch,
        metadata,
        onClose: vi.fn()
      })
    };
    await act(async () => {
      root.render(React.createElement(ChatItemContextProvider, providerProps));
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userInfo = { _id: 'user-1' };
    mocks.dataList = [
      {
        _id: 'quote-1',
        q: '测试分块内容',
        a: '',
        updated: false
      }
    ];
    mocks.getDatasetPermission.mockResolvedValue({
      permission: { hasReadPer: true, hasWritePer: false }
    });
    mocks.downloadFetch.mockResolvedValue(undefined);
    mocks.handleRead.mockResolvedValue(undefined);

    dom = new JSDOM('<!doctype html><body></body>', { url: 'https://fastgpt.test/chat' });
    vi.stubGlobal('React', React);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('matches collectionId and quoteId case-insensitively across rawSearch and datasetDataList', async () => {
    const colLower = '6b23712832c96383a778abbc';
    const quoteLower1 = '6b23712932c96383a778abc6';
    const quoteLower2 = '6b23712932c96383a778abc7';
    mocks.dataList = [
      { _id: quoteLower1, q: 'chunk 1', a: '', updated: false },
      { _id: quoteLower2, q: 'chunk 2', a: '', updated: false }
    ];

    await renderReader({
      metadata: {
        ...baseMetadata,
        collectionId: colLower.toUpperCase(),
        quoteId: quoteLower2.toUpperCase(),
        sourceName: '操作手册'
      },
      rawSearch: [
        {
          id: quoteLower1.toUpperCase(),
          collectionId: colLower,
          datasetId: 'ds-1',
          sourceName: '操作手册',
          chunkIndex: 0,
          score: []
        },
        {
          id: quoteLower2.toUpperCase(),
          collectionId: colLower,
          datasetId: 'ds-1',
          sourceName: '操作手册',
          chunkIndex: 1,
          score: []
        }
      ]
    });

    expect(mocks.useLinkedScroll).toHaveBeenLastCalledWith(
      expect.objectContaining({
        currentData: expect.objectContaining({
          id: quoteLower2,
          anchor: 1
        })
      })
    );
    expect(container.textContent).toContain('common:core.chat.Quote 2/2');
    expect(container.textContent).not.toContain('chat:chat.quote.deleted');
    const items = Array.from(container.querySelectorAll('[data-testid="quote-item"]'));
    expect(
      items.map((el) => ({
        id: el.getAttribute('data-id'),
        selected: el.getAttribute('data-selected'),
        index: el.getAttribute('data-quote-index')
      }))
    ).toEqual([
      { id: quoteLower1, selected: 'false', index: '0' },
      { id: quoteLower2, selected: 'true', index: '1' }
    ]);
  });
});
