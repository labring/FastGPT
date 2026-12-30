import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';

const mocks = vi.hoisted(() => ({
  getQuoteDataList: vi.fn(),
  getExternalQuoteChunks: vi.fn(),
  isPc: true,
  isShowFullText: true,
  canDownloadSource: false,
  capturedQuoteItems: [] as Array<{
    onClick?: () => void;
    canPlayMedia?: boolean;
    q: string;
    statusTip?: string;
    sourceName: string;
  }>
}));

vi.mock('use-context-selector', () => ({
  createContext: <T>(defaultValue: T) => ({ _currentValue: defaultValue }),
  useContextSelector: (_ctx: unknown, selector: (v: Record<string, unknown>) => unknown) =>
    selector({
      isShowFullText: mocks.isShowFullText,
      canDownloadSource: mocks.canDownloadSource
    })
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: mocks.isPc })
}));

vi.mock('@/web/core/chat/record/api', () => ({
  getQuoteDataList: mocks.getQuoteDataList,
  getExternalQuoteChunks: mocks.getExternalQuoteChunks
}));

vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (fn: () => Promise<any>, options?: { manual?: boolean; refreshDeps?: unknown[] }) => {
    const [data, setData] = React.useState<any>(undefined);
    const fnRef = React.useRef(fn);
    React.useEffect(() => {
      fnRef.current = fn;
    });
    const refreshKey = JSON.stringify(options?.refreshDeps ?? []);

    React.useEffect(() => {
      if (options?.manual === false) {
        void fnRef.current().then(setData);
      }
    }, [options?.manual, refreshKey]);

    return { data, loading: false };
  }
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name?: string }) => React.createElement('span', { 'data-icon': name })
}));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', {}, children)
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, {}, children)
}));
vi.mock('@fastgpt/web/components/common/Tabs/FillRowTabs', () => ({
  default: ({
    list,
    onChange
  }: {
    list: Array<{ label: string; value: string }>;
    onChange: (value: string) => void;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'mobile-quote-tabs' },
      list.map((tab) =>
        React.createElement(
          'button',
          {
            key: tab.value,
            type: 'button',
            'data-tab': tab.value,
            onClick: () => onChange(tab.value)
          },
          tab.label
        )
      )
    )
}));
vi.mock('@/pageComponents/chat/ChatQuoteList/QuoteItem', () => ({
  default: (props: {
    onClick?: () => void;
    canPlayMedia?: boolean;
    q: string;
    statusTip?: string;
    sourceName: string;
  }) => {
    mocks.capturedQuoteItems.push(props);
    return React.createElement(
      'div',
      {
        'data-testid': 'quote-reader-item',
        'data-quote-item': props.sourceName,
        'data-clickable': String(Boolean(props.onClick)),
        'data-can-play-media': String(Boolean(props.canPlayMedia)),
        'data-status-tip': props.statusTip ?? ''
      },
      `${props.sourceName}:${props.statusTip || props.q}`
    );
  }
}));
vi.mock('@/components/core/dataset/QuoteItem', () => ({
  formatScore: () => ({ primaryScore: { value: 0.9 } })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', {}, children),
  Flex: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('div', { onClick }, children),
  Button: ({
    children,
    onClick,
    isDisabled,
    type = 'button',
    'aria-label': ariaLabel
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    isDisabled?: boolean;
    type?: 'button' | 'submit' | 'reset';
    'aria-label'?: string;
  }) =>
    React.createElement(
      'button',
      { type, onClick, disabled: Boolean(isDisabled), 'aria-label': ariaLabel },
      children
    ),
  IconButton: ({
    icon,
    onClick,
    isDisabled,
    type = 'button',
    'aria-label': ariaLabel
  }: {
    icon?: React.ReactNode;
    onClick?: () => void;
    isDisabled?: boolean;
    type?: 'button' | 'submit' | 'reset';
    'aria-label'?: string;
  }) =>
    React.createElement(
      'button',
      { type, onClick, disabled: Boolean(isDisabled), 'aria-label': ariaLabel },
      icon
    )
}));

import QuoteReader from '@/pageComponents/chat/ChatQuoteList/QuoteReader';
import type { GetAllQuoteDataProps } from '@/web/core/chat/context/chatItemContext';

describe('QuoteReader', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.capturedQuoteItems.length = 0;
    mocks.isPc = true;
    mocks.isShowFullText = true;
    mocks.canDownloadSource = false;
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

  it('matches collectionIdList and quoteList._id case-insensitively with rawSearch', async () => {
    const colLower = '6b23712832c96383a778abbc';
    const quoteLower = '6b23712932c96383a778abc6';
    const metadata: GetAllQuoteDataProps = {
      appId: '6b23713be09dd5cc72890be3',
      chatId: 'chat-1',
      chatItemDataId: 'msg-1',
      collectionIdList: [colLower.toUpperCase()]
    };
    const rawSearch: SearchDataResponseQuoteListItemType[] = [
      {
        id: quoteLower.toUpperCase(),
        collectionId: colLower,
        datasetId: '6b237128e09dd5cc72890a4f',
        sourceName: '客服手册',
        chunkIndex: 0,
        score: []
      }
    ];
    mocks.getQuoteDataList.mockResolvedValue([
      {
        _id: quoteLower,
        q: '工作日 09:00 至 18:00',
        a: ''
      }
    ]);

    await act(async () => {
      root.render(
        React.createElement(QuoteReader, {
          rawSearch,
          metadata,
          onClose: vi.fn(),
          onOpenCollectionQuote: vi.fn()
        })
      );
    });

    const items = Array.from(container.querySelectorAll('[data-testid="quote-reader-item"]'));
    expect(items.map((el) => el.textContent)).toEqual(['客服手册:工作日 09:00 至 18:00']);
  });

  it('deduplicates mobile source list by normalized collectionId while keeping both quote bodies', async () => {
    mocks.isPc = false;
    const colLower = '6b23712832c96383a778abbc';
    const quoteLower1 = '6b23712932c96383a778abc6';
    const quoteLower2 = '6b23712932c96383a778abc7';
    const metadata: GetAllQuoteDataProps = {
      appId: '6b23713be09dd5cc72890be3',
      chatId: 'chat-1',
      chatItemDataId: 'msg-1',
      collectionIdList: [colLower]
    };
    const rawSearch: SearchDataResponseQuoteListItemType[] = [
      {
        id: quoteLower1,
        collectionId: colLower,
        datasetId: '6b237128e09dd5cc72890a4f',
        sourceId: 'manual.pdf',
        sourceName: '产品定价手册.pdf',
        chunkIndex: 0,
        score: []
      },
      {
        id: quoteLower2,
        collectionId: colLower.toUpperCase(),
        datasetId: '6b237128e09dd5cc72890a4f',
        sourceId: 'manual.pdf',
        sourceName: '产品定价手册.pdf',
        chunkIndex: 1,
        score: []
      }
    ];
    mocks.getQuoteDataList.mockResolvedValue([
      { _id: quoteLower1, q: '第一段价格说明', a: '' },
      { _id: quoteLower2, q: '第二段折扣政策', a: '' }
    ]);

    await act(async () => {
      root.render(
        React.createElement(QuoteReader, {
          rawSearch,
          metadata,
          onClose: vi.fn(),
          onOpenCollectionQuote: vi.fn()
        })
      );
    });

    const detailItems = Array.from(container.querySelectorAll('[data-testid="quote-reader-item"]'));
    expect(detailItems.map((el) => el.textContent)).toEqual([
      '产品定价手册.pdf:第一段价格说明',
      '产品定价手册.pdf:第二段折扣政策'
    ]);

    const sourceTabButton = container.querySelector<HTMLButtonElement>('button[data-tab="source"]');
    expect(sourceTabButton).not.toBeNull();
    await act(async () => {
      sourceTabButton?.click();
    });

    const sourceOccurrences = (container.textContent?.match(/产品定价手册\.pdf/g) ?? []).length;
    expect(sourceOccurrences).toBe(1);
  });

  it('disables collection drawer jump when showFullText=false while keeping cited text and canDownloadSource playback', async () => {
    mocks.isShowFullText = false;
    mocks.canDownloadSource = true;
    const onOpenCollectionQuote = vi.fn();
    const rawSearch: SearchDataResponseQuoteListItemType[] = [
      {
        id: '68ad85a7463006c963799b01',
        chunkIndex: 0,
        datasetId: '68ad85a7463006c963799a07',
        collectionId: '68ad85a7463006c963799a06',
        collectionType: DatasetCollectionTypeEnum.audio,
        sourceId: 'dataset/68ad85a7463006c963799a07/demo.mp3',
        sourceName: 'demo.mp3',
        score: [],
        metadata: { startSeconds: 10, endSeconds: 30, title: '章节一' }
      }
    ];
    mocks.getQuoteDataList.mockResolvedValue([
      {
        _id: '68ad85a7463006c963799b01',
        q: '音频转写正文',
        a: '',
        metadata: { startSeconds: 10, endSeconds: 30, title: '章节一' }
      }
    ]);

    await act(async () => {
      root.render(
        React.createElement(QuoteReader, {
          rawSearch,
          metadata: {
            appId: '68ad85a7463006c963799a01',
            chatId: 'chat-1',
            chatItemDataId: 'item-1',
            collectionIdList: ['68ad85a7463006c963799a06']
          },
          onClose: () => {},
          onOpenCollectionQuote
        })
      );
    });

    const latestItem = mocks.capturedQuoteItems.at(-1);
    expect(latestItem?.onClick).toBeUndefined();
    expect(latestItem?.canPlayMedia).toBe(true);
    expect(container.innerHTML).toContain('data-clickable="false"');
    expect(container.innerHTML).toContain('data-can-play-media="true"');
    expect(onOpenCollectionQuote).not.toHaveBeenCalled();
  });

  it('enables collection drawer jump when showFullText=true and hides media player when canDownloadSource=false', async () => {
    mocks.isShowFullText = true;
    mocks.canDownloadSource = false;
    const onOpenCollectionQuote = vi.fn();
    const rawSearch: SearchDataResponseQuoteListItemType[] = [
      {
        id: '68ad85a7463006c963799b01',
        chunkIndex: 0,
        datasetId: '68ad85a7463006c963799a07',
        collectionId: '68ad85a7463006c963799a06',
        collectionType: DatasetCollectionTypeEnum.audio,
        sourceId: 'dataset/68ad85a7463006c963799a07/demo.mp3',
        sourceName: 'demo.mp3',
        score: [],
        metadata: { startSeconds: 10, endSeconds: 30, title: '章节一' }
      }
    ];
    mocks.getQuoteDataList.mockResolvedValue([
      {
        _id: '68ad85a7463006c963799b01',
        q: '音频转写正文',
        a: '',
        metadata: { startSeconds: 10, endSeconds: 30, title: '章节一' }
      }
    ]);

    await act(async () => {
      root.render(
        React.createElement(QuoteReader, {
          rawSearch,
          metadata: {
            appId: '68ad85a7463006c963799a01',
            chatId: 'chat-1',
            chatItemDataId: 'item-1',
            collectionIdList: ['68ad85a7463006c963799a06']
          },
          onClose: () => {},
          onOpenCollectionQuote
        })
      );
    });

    const latestItem = mocks.capturedQuoteItems.at(-1);
    expect(latestItem?.onClick).toBeTypeOf('function');
    expect(latestItem?.canPlayMedia).toBe(false);

    latestItem?.onClick?.();
    expect(onOpenCollectionQuote).toHaveBeenCalledWith(
      expect.objectContaining({
        collectionId: '68ad85a7463006c963799a06',
        quoteId: '68ad85a7463006c963799b01'
      })
    );
  });

  it('fetches supported external chunks via getExternalQuoteChunks, shows unsupported tip with zero calls when unsupported, and gates source-reader button', async () => {
    mocks.isPc = false;
    const onOpenExternalSource = vi.fn();
    mocks.getExternalQuoteChunks.mockResolvedValue({
      items: [
        {
          quoteId: 'ext-chunk-1',
          status: 'ok',
          q: '透传拉取到的第三方分块正文'
        }
      ]
    });
    const metadata: GetAllQuoteDataProps = {
      appId: '6b23713be09dd5cc72890be3',
      chatId: 'chat-ext-1',
      chatItemDataId: 'msg-ext-1',
      collectionIdList: ['external:ds-ext-1:remote-doc-1', 'external:ds-ext-2:remote-doc-2']
    };
    const rawSearch: SearchDataResponseQuoteListItemType[] = [
      {
        id: 'ext-chunk-1',
        collectionId: 'external:ds-ext-1:remote-doc-1',
        datasetId: 'ds-ext-1',
        sourceName: 'Dify 外部文档.md',
        chunkIndex: 2,
        score: [],
        externalSource: {
          documentId: 'remote-doc-1',
          capabilities: { getDocument: true, getChunks: true }
        }
      },
      {
        id: 'ext-chunk-unsupported',
        collectionId: 'external:ds-ext-2:remote-doc-2',
        datasetId: 'ds-ext-2',
        sourceName: 'Custom HTTP.txt',
        chunkIndex: 0,
        score: [],
        externalSource: {}
      }
    ];

    // 1. 允许全文且插件支持 getChunks / getDocument：不请求本地 getQuoteDataList，仅对支持 getChunks 的条目走透传，不支持的直接提示不支持
    await act(async () => {
      root.render(
        React.createElement(QuoteReader, {
          rawSearch,
          metadata,
          onClose: vi.fn(),
          onOpenCollectionQuote: vi.fn(),
          onOpenExternalSource
        })
      );
    });

    expect(mocks.getQuoteDataList).not.toHaveBeenCalled();
    expect(mocks.getExternalQuoteChunks).toHaveBeenCalledTimes(1);
    expect(mocks.getExternalQuoteChunks).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-ext-1',
        chatItemDataId: 'msg-ext-1',
        quoteIds: ['ext-chunk-1']
      })
    );
    const items = Array.from(container.querySelectorAll('[data-testid="quote-reader-item"]'));
    expect(items.map((el) => el.textContent)).toEqual([
      'Dify 外部文档.md:透传拉取到的第三方分块正文',
      'Custom HTTP.txt:chat:external_chunk_read_unsupported'
    ]);
    expect(items[0]?.getAttribute('data-status-tip')).toBe('');
    expect(items[1]?.getAttribute('data-status-tip')).toBe('chat:external_chunk_read_unsupported');
    const latestUnsupportedProps = mocks.capturedQuoteItems
      .filter((item) => item.sourceName === 'Custom HTTP.txt')
      .at(-1);
    expect(latestUnsupportedProps?.q).toBe('');
    expect(latestUnsupportedProps?.statusTip).toBe('chat:external_chunk_read_unsupported');

    const sourceTabButton = container.querySelector<HTMLButtonElement>('button[data-tab="source"]');
    expect(sourceTabButton).not.toBeNull();
    await act(async () => {
      sourceTabButton?.click();
    });

    const sourceButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Dify 外部文档.md')
    );
    expect(sourceButton).toBeDefined();
    expect(sourceButton?.disabled).toBe(false);
    await act(async () => {
      sourceButton?.click();
    });
    expect(onOpenExternalSource).toHaveBeenCalledTimes(1);
    expect(onOpenExternalSource).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetId: 'ds-ext-1',
        quoteId: 'ext-chunk-1',
        sourceName: 'Dify 外部文档.md',
        externalSource: expect.objectContaining({
          documentId: 'remote-doc-1',
          capabilities: { getDocument: true, getChunks: true }
        })
      })
    );

    // 2. showFullText=false 时：来源 tab 原文代理入口按钮禁用回退仅读快照
    onOpenExternalSource.mockClear();
    mocks.isShowFullText = false;
    await act(async () => {
      root.render(
        React.createElement(QuoteReader, {
          rawSearch,
          metadata,
          onClose: vi.fn(),
          onOpenCollectionQuote: vi.fn(),
          onOpenExternalSource
        })
      );
    });

    const restrictedButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Dify 外部文档.md')
    );
    expect(restrictedButton).toBeDefined();
    expect(restrictedButton?.disabled).toBe(true);
    await act(async () => {
      restrictedButton?.click();
    });
    expect(onOpenExternalSource).not.toHaveBeenCalled();
  });
});
