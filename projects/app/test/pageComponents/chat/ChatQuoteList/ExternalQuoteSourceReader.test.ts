// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import type { GetExternalQuoteSourceDataProps } from '@/web/core/chat/context/chatItemContext';

const mocks = vi.hoisted(() => ({
  getExternalQuoteSource: vi.fn(),
  downloadFetch: vi.fn(),
  canDownloadSource: true,
  lastScrollListProps: null as null | {
    hasMore?: boolean;
    loadMore?: () => void;
    isLoadingMore?: boolean;
    error?: Error | null;
  }
}));

vi.mock('@chakra-ui/react', () => {
  const makeEl = (tag: 'div' | 'span', name: string) => {
    const Comp = React.forwardRef<HTMLElement, any>(
      ({ children, onClick, as: _as, ...rest }, ref) =>
        React.createElement(
          tag,
          {
            ref,
            onClick,
            'data-bg': rest.bg,
            'data-border-color': rest.borderColor
          },
          children
        )
    );
    Comp.displayName = name;
    return Comp;
  };
  const Box = makeEl('div', 'MockBox');
  const Flex = makeEl('div', 'MockFlex');
  return {
    Box,
    Flex,
    Button: ({
      children,
      onClick,
      isDisabled,
      isLoading,
      as,
      href
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
      isLoading?: boolean;
      as?: unknown;
      href?: string;
    }) =>
      as && href
        ? React.createElement('a', { href }, children)
        : React.createElement(
            'button',
            { type: 'button', onClick, disabled: Boolean(isDisabled || isLoading) },
            children
          ),
    IconButton: ({
      onClick,
      'aria-label': ariaLabel
    }: {
      onClick?: () => void;
      'aria-label'?: string;
    }) => React.createElement('button', { type: 'button', onClick, 'aria-label': ariaLabel }),
    Link: ({ children, href }: { children?: React.ReactNode; href?: string }) =>
      React.createElement('a', { href }, children)
  };
});

vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children, label }: { children?: React.ReactNode; label?: string }) =>
    React.createElement('span', { 'data-tooltip': label ?? '' }, children)
}));
vi.mock('@fastgpt/web/components/common/ScrollList', () => ({
  default: ({
    children,
    hasMore,
    loadMore,
    isLoadingMore,
    error
  }: {
    children?: React.ReactNode;
    hasMore?: boolean;
    loadMore?: () => void;
    isLoadingMore?: boolean;
    error?: Error | null;
  }) => {
    mocks.lastScrollListProps = { hasMore, loadMore, isLoadingMore, error };
    return React.createElement('div', { 'data-scroll-list': 'true' }, children);
  }
}));
vi.mock('@fastgpt/web/hooks/useCopyData', () => ({
  useCopyData: () => ({ copyData: vi.fn() })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (
    service: (...args: any[]) => Promise<any>,
    options?: { manual?: boolean; refreshDeps?: unknown[] }
  ) => {
    const [data, setData] = React.useState<any>(undefined);
    const [error, setError] = React.useState<unknown>(undefined);
    const [loading, setLoading] = React.useState(false);
    const serviceRef = React.useRef(service);
    React.useEffect(() => {
      serviceRef.current = service;
    });

    const runAsync = React.useCallback(async (...args: any[]) => {
      setLoading(true);
      setError(undefined);
      try {
        const res = await serviceRef.current(...args);
        setData(res);
        return res;
      } catch (err) {
        setError(err);
        throw err;
      } finally {
        setLoading(false);
      }
    }, []);

    const refreshKey = JSON.stringify(options?.refreshDeps ?? []);
    React.useEffect(() => {
      if (options?.manual) return;
      void runAsync().catch(() => {});
    }, [options?.manual, refreshKey, runAsync]);

    return { data, loading, error, runAsync };
  }
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source?: string }) => React.createElement('div', null, source)
}));
vi.mock('@/pageComponents/dataset/detail/components/InputDataModal', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/chat/ChatQuoteList/NavButton', () => ({
  default: ({
    direction,
    isDisabled,
    onClick
  }: {
    direction: 'up' | 'down';
    isDisabled: boolean;
    onClick: () => void;
  }) =>
    React.createElement(
      'button',
      {
        type: 'button',
        'data-nav': direction,
        disabled: isDisabled,
        onClick
      },
      direction
    )
}));
vi.mock('@/web/core/chat/record/api', () => ({
  getExternalQuoteSource: mocks.getExternalQuoteSource
}));
vi.mock('@/web/common/system/utils', () => ({
  downloadFetch: mocks.downloadFetch
}));
vi.mock('use-context-selector', async () => {
  const actual =
    await vi.importActual<typeof import('use-context-selector')>('use-context-selector');
  return {
    ...actual,
    useContextSelector: (_ctx: unknown, selector: (value: any) => any) =>
      selector({ canDownloadSource: mocks.canDownloadSource })
  };
});

import ExternalQuoteSourceReader from '@/pageComponents/chat/ChatQuoteList/ExternalQuoteSourceReader';

const baseMetadata: GetExternalQuoteSourceDataProps = {
  appId: '68ad85a7463006c963799a01',
  chatId: 'chat-1',
  chatItemDataId: 'item-1',
  collectionId: 'external:ds-1:doc-1',
  datasetId: '68ad85a7463006c963799a05',
  remoteDocumentId: 'doc-1',
  quoteId: 'ext-1',
  sourceName: 'handbook.pdf'
};

const baseRawSearch: SearchDataResponseQuoteListItemType[] = [
  {
    id: 'ext-1',
    datasetId: '68ad85a7463006c963799a05',
    collectionId: 'external:ds-1:doc-1',
    sourceName: 'handbook.pdf',
    chunkIndex: 0,
    score: [],
    isExternalDataset: true,
    remoteDocumentId: 'doc-1',
    canReadExternalSource: true,
    metadata: { remoteChunkId: 'seg-1' }
  }
];

describe('ExternalQuoteSourceReader', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canDownloadSource = true;
    mocks.lastScrollListProps = null;
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.getExternalQuoteSource.mockResolvedValue({
      kind: 'chunks',
      documentId: 'doc-1',
      title: 'handbook.pdf',
      chunks: [{ id: 'seg-1', content: 'Paragraph 1', chunkIndex: 0 }],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('downloads original file via downloadExternalQuoteSource when third-party platform supports downloadDocument', async () => {
    mocks.downloadFetch.mockResolvedValue(undefined);

    await act(async () => {
      root.render(
        React.createElement(ExternalQuoteSourceReader, {
          rawSearch: baseRawSearch,
          metadata: { ...baseMetadata, canDownloadExternalSource: true },
          onClose: vi.fn()
        })
      );
    });

    const openRawBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('chat:read_raw_source')
    );
    expect(openRawBtn).toBeDefined();
    expect(openRawBtn?.disabled).toBe(false);

    await act(async () => {
      openRawBtn?.click();
    });

    expect(mocks.downloadFetch).toHaveBeenCalledTimes(1);
    expect(mocks.downloadFetch).toHaveBeenCalledWith({
      url: '/api/core/chat/record/downloadExternalQuoteSource',
      fallbackFilename: 'handbook.pdf',
      body: {
        appId: '68ad85a7463006c963799a01',
        chatId: 'chat-1',
        chatItemDataId: 'item-1',
        datasetId: '68ad85a7463006c963799a05',
        documentId: 'doc-1',
        quoteId: 'ext-1'
      }
    });
  });

  it('renders disabled gray open-raw button with unsupported tooltip when third-party platform does not support downloading original file', async () => {
    await act(async () => {
      root.render(
        React.createElement(ExternalQuoteSourceReader, {
          rawSearch: baseRawSearch,
          metadata: { ...baseMetadata, canDownloadExternalSource: false },
          onClose: vi.fn()
        })
      );
    });

    const openRawBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('chat:read_raw_source')
    );
    expect(openRawBtn).toBeDefined();
    expect(openRawBtn?.disabled).toBe(true);
    const tooltipWrapper = openRawBtn?.closest('[data-tooltip]');
    expect(tooltipWrapper?.getAttribute('data-tooltip')).toBe(
      'chat:external_source_open_raw_unsupported'
    );
  });

  it('hides open-raw button when canDownloadSource is disabled in share context', async () => {
    mocks.canDownloadSource = false;

    await act(async () => {
      root.render(
        React.createElement(ExternalQuoteSourceReader, {
          rawSearch: baseRawSearch,
          metadata: { ...baseMetadata, canDownloadExternalSource: true },
          onClose: vi.fn()
        })
      );
    });

    const openRawBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('chat:read_raw_source')
    );
    expect(openRawBtn).toBeUndefined();
  });

  it('renders native quote counter navigation and seamlessly appends next pages via infinite scroll instead of pagination buttons', async () => {
    const multiQuoteRawSearch: SearchDataResponseQuoteListItemType[] = [
      ...baseRawSearch,
      {
        id: 'ext-2',
        datasetId: '68ad85a7463006c963799a05',
        collectionId: 'external:ds-1:doc-1',
        sourceName: 'handbook.pdf',
        chunkIndex: 21,
        score: [],
        isExternalDataset: true,
        remoteDocumentId: 'doc-1',
        canReadExternalSource: true,
        metadata: { remoteChunkId: 'seg-21' }
      }
    ];

    mocks.getExternalQuoteSource
      .mockResolvedValueOnce({
        kind: 'chunks',
        documentId: 'doc-1',
        title: 'handbook.pdf',
        chunks: [
          { id: 'seg-1', content: 'First cited chunk', chunkIndex: 0 },
          { id: 'seg-2', content: 'Uncited middle chunk', chunkIndex: 1 }
        ],
        total: 3,
        page: 1,
        pageSize: 20,
        hasMore: true
      })
      .mockResolvedValueOnce({
        kind: 'chunks',
        documentId: 'doc-1',
        title: 'handbook.pdf',
        chunks: [{ id: 'seg-21', content: 'Second cited chunk on page 2', chunkIndex: 21 }],
        total: 3,
        page: 2,
        pageSize: 20,
        hasMore: false
      });

    await act(async () => {
      root.render(
        React.createElement(ExternalQuoteSourceReader, {
          rawSearch: multiQuoteRawSearch,
          metadata: baseMetadata,
          onClose: vi.fn()
        })
      );
    });

    // Renders native `引用 1 / 2` header control with no legacy prev/next pagination buttons
    expect(container.textContent).toContain('common:core.chat.Quote 1');
    expect(container.textContent).toContain('/2');
    expect(container.textContent).not.toContain('external_source_prev_page');
    expect(container.textContent).not.toContain('external_source_next_page');
    expect(mocks.lastScrollListProps?.hasMore).toBe(true);

    // Clicking down arrow switches to quote 2 and auto-fetches page 2 while keeping page 1 content appended
    const downBtn = container.querySelector<HTMLButtonElement>('button[data-nav="down"]');
    expect(downBtn).not.toBeNull();
    expect(downBtn?.disabled).toBe(false);

    await act(async () => {
      downBtn?.click();
    });

    expect(mocks.getExternalQuoteSource).toHaveBeenCalledTimes(2);
    expect(mocks.getExternalQuoteSource.mock.calls[1]?.[0]).toMatchObject({
      page: 2,
      pageSize: 20
    });
    expect(container.textContent).toContain('common:core.chat.Quote 2');
    expect(container.textContent).toContain('First cited chunk');
    expect(container.textContent).toContain('Second cited chunk on page 2');
    expect(mocks.lastScrollListProps?.hasMore).toBe(false);
  });
});
