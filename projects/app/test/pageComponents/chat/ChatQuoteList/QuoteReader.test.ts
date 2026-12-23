import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QuoteReader from '@/pageComponents/chat/ChatQuoteList/QuoteReader';
import type { GetAllQuoteDataProps } from '@/web/core/chat/context/chatItemContext';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';

const mocks = vi.hoisted(() => ({
  isPc: true,
  getQuoteDataList: vi.fn()
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: mocks.isPc })
}));

vi.mock('@/web/core/chat/record/api', () => ({
  getQuoteDataList: mocks.getQuoteDataList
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

vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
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
  default: ({ q, sourceName }: { q: string; sourceName: string }) =>
    React.createElement('div', { 'data-testid': 'quote-reader-item' }, `${sourceName}:${q}`)
}));
vi.mock('@/components/core/dataset/QuoteItem', () => ({
  formatScore: () => ({ primaryScore: { value: 0.9 } })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', {}, children),
  Flex: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('div', { onClick }, children)
}));

describe('QuoteReader', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isPc = true;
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
});
