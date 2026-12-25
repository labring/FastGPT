// @vitest-environment jsdom

import React, { useEffect, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CursorPaginationResponse,
  PaginationType,
  PaginationResponseType
} from '@fastgpt/global/openapi/api';
import { useScrollPagination } from '../../hooks/useScrollPagination';
import ScrollList, { type ScrollProps } from '../../components/common/ScrollList';
import MyBox from '../../components/common/MyBox';

const reactGlobals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('../../hooks/useToast', () => ({
  useToast: () => ({ toast: vi.fn() })
}));

vi.mock('../../components/common/MyLoading', () => ({
  default: () => React.createElement('div', { 'data-loading-overlay': '' })
}));

vi.mock('@chakra-ui/react', () => ({
  Box: React.forwardRef<HTMLDivElement, React.PropsWithChildren<Record<string, unknown>>>(
    function MockBox({ children, ...props }, ref) {
      return React.createElement(
        'div',
        {
          ref,
          id: props.id,
          role: props.role,
          onScroll: props.onScroll,
          onClick: props.onClick,
          'data-testid': props['data-testid'],
          'data-overflow': props.overflow,
          'data-h': props.h,
          'data-flex': props.flex,
          'data-mr': props.mr,
          'data-px': props.px
        },
        children
      );
    }
  )
}));

type ListParams = PaginationType & { query: string };
type ListResponse = PaginationResponseType<string>;
type RequestRecord = {
  params: ListParams;
  controller?: AbortController;
  resolve: (response: ListResponse) => void;
  reject: (error: unknown) => void;
};

type HarnessProps = {
  query: string;
  api: (params: ListParams, controller?: AbortController) => Promise<ListResponse>;
  onState: (state: ReturnType<typeof useScrollPagination<{ query: string }, string>>) => void;
  showPaginationTip?: boolean;
  showNoMoreTip?: boolean;
  scrollDataShowNoMoreTip?: boolean;
  refreshApi?: (ids: string[], controller?: AbortController) => Promise<string[]>;
  pageSize?: number;
  scrollDataProps?: Partial<React.ComponentProps<typeof ScrollList>>;
  renderInitialOverlay?: boolean;
  isOperating?: boolean;
  memoConsumer?: boolean;
  disabled?: boolean;
  debounceWait?: number;
  initialPage?: ListResponse;
};

const MemoScrollConsumer = React.memo(function MemoScrollConsumer({
  scrollProps
}: {
  data: string[];
  isInitialLoading: boolean;
  scrollProps: ScrollProps;
}) {
  const props = { ...scrollProps, 'data-testid': 'scroll-data' };
  return React.createElement(
    ScrollList,
    props,
    React.createElement('span', { 'data-testid': 'scroll-content' })
  );
});

const Harness = ({
  query,
  api,
  onState,
  showPaginationTip = true,
  showNoMoreTip = true,
  scrollDataShowNoMoreTip,
  refreshApi,
  pageSize = 10,
  renderInitialOverlay = true,
  isOperating = false,
  memoConsumer = false,
  disabled = false,
  debounceWait,
  initialPage,
  scrollDataProps: extraScrollListProps
}: HarnessProps) => {
  const state = useScrollPagination(api, {
    pageSize,
    params: { query },
    refreshDeps: [query],
    showErrorToast: false,
    showPaginationTip,
    showNoMoreTip,
    disabled,
    debounceWait,
    initialPage,
    manual: !!initialPage,
    refreshByIds: refreshApi ? { getId: (item) => item.split(':')[0], api: refreshApi } : undefined
  });

  useEffect(() => onState(state), [onState, state]);

  const scrollDataProps = {
    'data-testid': 'scroll-data',
    ...(scrollDataShowNoMoreTip !== undefined ? { showNoMoreTip: scrollDataShowNoMoreTip } : {}),
    children: React.createElement('span', { 'data-testid': 'scroll-content' }),
    ...extraScrollListProps
  };
  return React.createElement(
    MyBox,
    {
      id: 'shell',
      position: 'relative',
      overflow: 'hidden',
      isLoading: isOperating || (renderInitialOverlay && state.isInitialLoading)
    },
    memoConsumer
      ? React.createElement(MemoScrollConsumer, {
          data: state.data,
          isInitialLoading: state.isInitialLoading,
          scrollProps: state.scrollProps
        })
      : React.createElement(ScrollList, { ...state.scrollProps, ...scrollDataProps })
  );
};

const createDeferredApi = () => {
  const requests: RequestRecord[] = [];
  const api = vi.fn((params: ListParams, controller?: AbortController) => {
    return new Promise<ListResponse>((resolve, reject) => {
      requests.push({ params, controller, resolve, reject });
    });
  });

  return { api, requests };
};

const createDeferredRefreshApi = () => {
  const requests: {
    ids: string[];
    controller?: AbortController;
    resolve: (list: string[]) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const refreshApi = vi.fn(
    (ids: string[], controller?: AbortController) =>
      new Promise<string[]>((resolve, reject) => {
        requests.push({ ids, controller, resolve, reject });
      })
  );
  return { refreshApi, requests };
};

const renderHarness = async (root: Root, props: HarnessProps) => {
  await act(async () => {
    root.render(React.createElement(Harness, props));
    await Promise.resolve();
  });
};

describe('useScrollPagination', () => {
  it('keeps a manual initial page only for its original query', async () => {
    const root = createRoot(document.createElement('div'));
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    const state = () => onState.mock.lastCall![0];
    const props = { api, onState, initialPage: { list: ['old'], total: 1 } };
    try {
      await renderHarness(root, { ...props, query: 'old' });
      expect(state().data).toEqual(['old']);
      await renderHarness(root, { ...props, query: 'new' });
      expect(state()).toMatchObject({ data: [], total: 0 });
      expect(api).not.toHaveBeenCalled();
      await act(async () => {
        void state().refreshList();
      });
      expect(requests[0].params).toMatchObject({ query: 'new', offset: 0 });
      await act(async () => requests[0].resolve({ list: ['new'], total: 1 }));
      expect(state().data).toEqual(['new']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([false, true])(
    'clears stale rows and queued IDs before debounce or disable (disabled=%s)',
    async (disabled) => {
      vi.useFakeTimers();
      const root = createRoot(document.createElement('div'));
      const { api, requests } = createDeferredApi();
      const { refreshApi, requests: edits } = createDeferredRefreshApi();
      const onState = vi.fn<HarnessProps['onState']>();
      const state = () => onState.mock.lastCall![0];
      const props = { api, refreshApi, onState, debounceWait: 100 };
      try {
        await renderHarness(root, { ...props, query: 'old' });
        await act(async () => vi.advanceTimersByTimeAsync(100));
        await act(async () => requests[0].resolve({ list: ['a', 'b'], total: 3 }));
        await renderHarness(root, { ...props, query: 'old' });
        await act(async () => {
          void state().refreshList({ ids: ['a'] });
          void state().refreshList({ ids: ['b'] });
        });
        await renderHarness(root, { ...props, query: disabled ? 'old' : 'new', disabled });
        expect(edits[0].controller?.signal.aborted).toBe(true);
        expect(state()).toMatchObject({ data: [], response: undefined, total: 0, hasMore: false });
        await act(async () => {
          edits[0].resolve(['a:stale']);
          if (disabled) void state().refreshList({ ids: ['a'] });
          await vi.advanceTimersByTimeAsync(99);
        });
        expect(refreshApi).toHaveBeenCalledOnce();
        expect(api).toHaveBeenCalledOnce();
        await act(async () => vi.advanceTimersByTimeAsync(1));
        if (disabled) {
          expect(api).toHaveBeenCalledOnce();
          await renderHarness(root, { ...props, query: 'new' });
          await act(async () => vi.advanceTimersByTimeAsync(100));
        }
        expect(requests[1].params).toMatchObject({ query: 'new', offset: 0 });
        await act(async () => requests[1].resolve({ list: ['new'], total: 1 }));
        expect(state().data).toEqual(['new']);
      } finally {
        await act(async () => root.unmount());
        vi.useRealTimers();
      }
    }
  );

  it('keeps the server offset after display deduplication and adjusts it after a confirmed deletion', async () => {
    const { api, requests } = createDeferredApi();
    const root = createRoot(document.createElement('div'));
    let state!: Parameters<HarnessProps['onState']>[0];
    await renderHarness(root, {
      api,
      pageSize: 30,
      query: 'first',
      onState: (value) => {
        state = value;
      }
    });
    const rows = Array.from({ length: 30 }, (_, i) => String(i % 28));
    await act(async () => requests[0].resolve({ list: rows, total: 40 }));
    await act(async () => state.setData([...new Set(rows)]));
    expect(state.data).toHaveLength(28);
    await act(async () => {
      void state.loadMore();
      void state.loadMore();
    });
    expect(requests).toHaveLength(2);
    expect(requests[1].params.offset).toBe(30);
    await act(async () => requests[1].resolve({ list: ['next'], total: 40 }));
    await act(async () => {
      state.removeFromPage((rows) => rows.slice(1));
      void state.loadMore();
    });
    expect(requests[2].params.offset).toBe(30);
    await act(async () => root.unmount());
    expect(requests[2].controller?.signal.aborted).toBe(true);
  });

  it.each(['delete first', 'search first', 'same query'])(
    'only deducts rows still present when deletion completes (%s)',
    async (order) => {
      const { api, requests } = createDeferredApi();
      const root = createRoot(document.createElement('div'));
      const onState = vi.fn<HarnessProps['onState']>();
      const state = () => onState.mock.lastCall![0];
      const render = (query: string) => renderHarness(root, { api, pageSize: 20, query, onState });
      const page = (query: string) => ({
        list: Array.from({ length: 20 }, (_, i) => query + i),
        total: 40
      });
      try {
        await render('a');
        await act(async () => requests[0].resolve(page('a')));
        const { removeFromPage } = state();
        const remove = () => removeFromPage((rows) => rows.filter((row) => row !== 'a0'));
        const same = order === 'same query';
        if (same) {
          await act(async () => {
            void state().loadMore();
          });
        } else {
          await render('b');
        }
        if (order === 'search first') await act(async () => requests[1].resolve(page('b')));
        const before = state().data;
        await act(async () => {
          remove();
          remove();
        });
        expect(requests[1].controller?.signal.aborted).toBe(same);
        if (!same) {
          expect(state().total).toBe(order === 'search first' ? 40 : 0);
          expect(state().data).toBe(before);
        }
        if (order !== 'search first') await act(async () => requests[1].resolve(page('b')));
        expect(state()).toMatchObject({
          data: same ? page('a').list.slice(1) : page('b').list,
          total: same ? 39 : 40,
          hasMore: true
        });
        await act(async () => {
          void state().loadMore();
        });
        expect(requests[2].params).toMatchObject({
          query: same ? 'a' : 'b',
          offset: same ? 19 : 20
        });
      } finally {
        await act(async () => root.unmount());
      }
    }
  );

  it('clears unseen records as well as the loaded page when all histories are deleted', async () => {
    const { api, requests } = createDeferredApi();
    const root = createRoot(document.createElement('div'));
    const onState = vi.fn<HarnessProps['onState']>();
    const state = () => onState.mock.lastCall![0];
    try {
      await renderHarness(root, { api, query: 'chat', onState });
      await act(async () => requests[0].resolve({ list: ['a'], total: 40 }));
      await act(async () => {
        void state().loadMore();
      });
      await act(async () => {
        state().removeFromPage('all');
      });
      expect(requests[1].controller?.signal.aborted).toBe(true);
      await act(async () => requests[1].resolve({ list: ['b'], total: 40 }));
      expect(state()).toMatchObject({ data: [], total: 0, hasMore: false, isEmpty: true });
    } finally {
      await act(async () => root.unmount());
    }
  });

  const renderLogs = async (
    root: Root,
    {
      api,
      pageSize
    }: {
      api: () => Promise<CursorPaginationResponse<string, string>>;
      pageSize?: number;
    }
  ) => {
    const useLogs = () =>
      useScrollPagination<Record<string, never>, string, string>(api, {
        mode: 'cursor',
        ...(pageSize !== undefined ? { pageSize } : {})
      });
    let state: ReturnType<typeof useLogs>;
    function Logs() {
      const current = useLogs();
      useEffect(() => {
        state = current;
      });
      return null;
    }
    await act(async () => root.render(React.createElement(Logs)));
    return () => state;
  };

  it('forwards explicit pageSize in cursor mode across initial and next pages', async () => {
    const root = createRoot(document.createElement('div'));
    const api = vi
      .fn()
      .mockResolvedValueOnce({ list: ['a'], nextCursor: 'abc' })
      .mockResolvedValueOnce({ list: ['b'] });
    try {
      const state = await renderLogs(root, { api, pageSize: 50 });
      await act(async () => {
        await state().loadMore();
      });
      expect(api.mock.calls[0][0]).toEqual({ pageSize: 50 });
      expect(api.mock.calls[1][0]).toEqual({ pageSize: 50, cursor: 'abc' });
      expect(state().data).toEqual(['a', 'b']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('continues from the server cursor after a deletion and stops after clearing all rows', async () => {
    const root = createRoot(document.createElement('div'));
    const api = vi
      .fn()
      .mockResolvedValueOnce({ list: ['a', 'b'], nextCursor: 'abc' })
      .mockResolvedValueOnce({ list: ['c'], nextCursor: 'def' })
      .mockResolvedValueOnce({ list: ['new'] });
    try {
      const state = await renderLogs(root, { api });
      await act(async () => {
        state().removeFromPage((rows) => rows.slice(1));
      });
      expect(state().hasMore).toBe(true);
      await act(async () => {
        await state().loadMore();
      });
      expect(api.mock.calls[1][0]).toEqual({ cursor: 'abc' });
      expect(state().data).toEqual(['b', 'c']);
      await act(async () => {
        state().removeFromPage('all');
        await state().loadMore();
      });
      expect(state().data).toEqual([]);
      expect(state().hasMore).toBe(false);
      expect(api).toHaveBeenCalledTimes(2);
      await act(async () => {
        await state().refreshList();
      });
      expect(api.mock.calls[2][0]).toEqual({});
      expect(state().data).toEqual(['new']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('omits the initial cursor and retries a failed page at the same cursor', async () => {
    const root = createRoot(document.createElement('div'));
    const api = vi
      .fn()
      .mockResolvedValueOnce({ list: ['a'], nextCursor: 'abc' })
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce({ list: ['b'] });
    const state = await renderLogs(root, { api });
    await act(async () => {
      await state().loadMore();
    });
    expect(state().error?.message).toBe('failed');
    await act(async () => {
      await state().scrollProps.retry();
    });
    await act(async () => {
      await state().loadMore();
    });
    expect(api.mock.calls.map(([position]) => position)).toEqual([
      {},
      { cursor: 'abc' },
      { cursor: 'abc' }
    ]);
    expect(state().data).toEqual(['a', 'b']);
    expect(state().hasMore).toBe(false);
    await act(async () => root.unmount());
  });

  it('初始化、点击分页、外部操作和刷新共用滚动层，保留 ref、输入与滚动位置', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const onScroll = vi.fn();
    const scrollRef = React.createRef<HTMLDivElement>();
    const host = document.createElement('div');
    const root = createRoot(host);

    const props: HarnessProps = {
      query: 'overlay',
      api,
      onState,
      scrollDataProps: {
        scrollContainerRef: scrollRef,
        flex: '1 0 0',
        h: 0,
        mr: '-16px',
        px: 4,
        onScroll,
        children: React.createElement('input', { defaultValue: '' })
      }
    };
    await renderHarness(root, props);
    const viewport = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
    const shell = host.querySelector('#shell')!;
    const draft = host.querySelector('input')!;
    expect(scrollRef.current).toBe(viewport);
    expect(viewport.parentElement).toBe(shell);
    expect(viewport.getAttribute('data-h')).toBe('0');
    expect(viewport.getAttribute('data-flex')).toBe('1 0 0');
    expect(viewport.getAttribute('data-mr')).toBe('-16px');
    expect(viewport.getAttribute('data-px')).toBe('4');
    expect(viewport.getAttribute('data-overflow')).toBe('auto');
    expect(host.querySelector('[data-loading-overlay]')?.parentElement).toBe(shell);
    expect(onState.mock.lastCall?.[0].isInitialLoading).toBe(true);
    expect(onState.mock.lastCall?.[0].isLoadingMore).toBe(false);
    viewport.scrollTop = 300;
    draft.value = 'unsaved';

    await act(async () => requests[0].resolve({ list: ['one'], total: 2 }));
    expect(host.querySelector('[data-loading-overlay]')).toBeNull();
    await act(async () => {
      viewport.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(requests).toHaveLength(2);
    expect(requests[1].params.offset).toBe(1);
    expect(host.querySelector('[data-loading-overlay]')).toBeNull();
    expect(host.textContent).toContain('common:is_requesting');
    expect(onState.mock.lastCall?.[0].isInitialLoading).toBe(false);
    expect(onState.mock.lastCall?.[0].isLoadingMore).toBe(true);
    await renderHarness(root, { ...props, isOperating: true });
    expect(host.querySelector('[data-loading-overlay]')).not.toBeNull();
    await renderHarness(root, props);
    await act(async () => requests[1].resolve({ list: ['two'], total: 2 }));
    expect(scrollRef.current).toBe(viewport);
    expect(host.querySelector('input')).toBe(draft);
    expect(draft.value).toBe('unsaved');
    expect(viewport.scrollTop).toBe(300);
    await act(async () => viewport.dispatchEvent(new Event('scroll')));
    expect(onScroll).toHaveBeenCalledOnce();
    expect(onScroll.mock.calls[0][0].target).toBe(viewport);
    expect(host.querySelector('[data-loading-overlay]')).toBeNull();
    expect(host.textContent).not.toContain('common:is_requesting');

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshList();
    });
    expect(host.querySelector('[data-loading-overlay]')).not.toBeNull();
    await act(async () => requests[2].resolve({ list: [], total: 0 }));
    expect(host.querySelector('[data-loading-overlay]')).toBeNull();
    expect(scrollRef.current).toBe(viewport);
    expect(host.querySelector('input')).toBe(draft);
    expect(draft.value).toBe('unsaved');
    await act(async () => root.unmount());
  });

  it('外层选择不展示初始化遮罩时，滚动层不会自行创建动画', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);
    await renderHarness(root, {
      query: 'no-overlay',
      api,
      onState,
      renderInitialOverlay: false
    });
    expect(onState.mock.lastCall?.[0].isLoading).toBe(true);
    expect(host.querySelector('[data-loading-overlay]')).toBeNull();
    await act(async () => requests[0].resolve({ list: ['one'], total: 1 }));
    expect(host.querySelector('[data-loading-overlay]')).toBeNull();
    await act(async () => root.unmount());
  });

  it('marks an empty result only after the current request succeeds', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'empty', api, onState });

    expect(onState.mock.lastCall?.[0].isEmpty).toBe(false);

    await act(async () => {
      requests[0].resolve({ list: [], total: 0 });
      await Promise.resolve();
    });

    expect(onState.mock.lastCall?.[0].isEmpty).toBe(true);
    await act(async () => root.unmount());
  });

  it('cancels the previous init request and keeps the latest response', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'first', api, onState });
    await renderHarness(root, { query: 'second', api, onState });

    expect(requests).toHaveLength(2);
    expect(requests[0].params.query).toBe('first');
    expect(requests[1].params.query).toBe('second');
    expect(requests[0].controller?.signal.aborted).toBe(true);

    await act(async () => {
      requests[1].resolve({ list: ['second'], total: 1 });
      await Promise.resolve();
    });

    const latestState = onState.mock.lastCall?.[0];
    expect(latestState?.data).toEqual(['second']);

    await act(async () => {
      requests[0].resolve({ list: ['first'], total: 1 });
      await Promise.resolve();
    });

    expect(onState.mock.lastCall?.[0].data).toEqual(['second']);
    await act(async () => root.unmount());
  });

  it('exposes request errors and allows an explicit refresh retry', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);

    await renderHarness(root, {
      query: 'retry',
      api,
      onState,
      showPaginationTip: false,
      memoConsumer: true
    });

    await act(async () => {
      requests[0].reject(new Error('request failed'));
      await Promise.resolve();
    });

    expect(onState.mock.lastCall?.[0].error).toBeInstanceOf(Error);

    await act(async () => {
      onState.mock.lastCall?.[0].refreshList();
      await Promise.resolve();
    });

    expect(requests).toHaveLength(2);
    await act(async () => requests[1].resolve({ list: ['one', 'two'], total: 4 }));

    const scroller = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
    // 内容收缩至不满视口且 scrollTop 被钳制回 0 时，滚动事件仍能触发补页。
    Object.defineProperties(scroller, {
      scrollHeight: { value: 180, configurable: true },
      clientHeight: { value: 200, configurable: true }
    });
    vi.useFakeTimers();
    try {
      await act(async () => {
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(requests).toHaveLength(3);
      expect(requests[2].params.offset).toBe(2);

      // 隐藏常规分页提示时，续页失败仍暂停自动加载，只允许用户显式重试。
      await act(async () => requests[2].reject(new Error('page 2 failed')));
      expect(onState.mock.lastCall?.[0].error?.message).toBe('page 2 failed');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        scroller.dispatchEvent(new Event('scroll'));
        await vi.advanceTimersByTimeAsync(50);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(requests).toHaveLength(3);
    expect(scroller.querySelectorAll('button')).toHaveLength(1);
    const retry = scroller.querySelector<HTMLButtonElement>('[role="alert"] button');
    expect(retry?.textContent).toBe('common:refresh');
    await act(async () => retry?.click());
    expect(requests[3].params.offset).toBe(2);
    await act(async () => requests[3].resolve({ list: ['three', 'four'], total: 4 }));
    expect(scroller.querySelector('[role="alert"]')).toBeNull();
    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two', 'three', 'four']);
    await act(async () => root.unmount());
  });

  it('keeps cached pages and the scroll container while a silent first-page refresh fails', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);

    await renderHarness(root, { query: 'silent', api, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 4 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    await act(async () => requests[1].resolve({ list: ['three', 'four'], total: 4 }));
    const scrollContainer = host.querySelector('[data-testid="scroll-data"]');

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshList({ silent: true });
    });
    expect(requests[2].params).toEqual({ query: 'silent', offset: 0, pageSize: 10 });
    expect(onState.mock.lastCall?.[0].isLoading).toBe(false);
    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two', 'three', 'four']);
    expect(host.querySelector('[data-testid="scroll-data"]')).toBe(scrollContainer);

    await act(async () => requests[2].reject(new Error('offline')));
    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two', 'three', 'four']);
    expect(onState.mock.lastCall?.[0].total).toBe(4);
    expect(onState.mock.lastCall?.[0].error?.message).toBe('offline');
    await act(async () => {
      void onState.mock.lastCall?.[0].scrollProps.retry();
    });
    expect(requests[3].params.offset).toBe(0);
    await act(async () => requests[3].resolve({ list: ['updated'], total: 1 }));
    expect(onState.mock.lastCall?.[0].data).toEqual(['updated']);
    await act(async () => root.unmount());
  });

  it.each([
    { name: 'all footer tips', options: { showPaginationTip: false } },
    { name: 'hook no-more tip', options: { showNoMoreTip: false } },
    { name: 'ScrollList no-more tip', options: { scrollDataShowNoMoreTip: false } }
  ])('hides $name', async ({ options }) => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);

    await renderHarness(root, { query: 'footer', api, onState, ...options });
    await act(async () => requests[0].resolve({ list: ['one'], total: 1 }));

    expect(host.textContent).not.toContain('common:request_end');
    expect(host.textContent).not.toContain('common:request_more');
    await act(async () => root.unmount());
  });
});

describe('useScrollPagination 自动补页', () => {
  class ResizeObserverMock {
    observe = vi.fn();
    disconnect = vi.fn();

    constructor(public notify: () => void) {
      observers.push(this);
    }
  }
  const observers: ResizeObserverMock[] = [];

  beforeEach(() => {
    observers.length = 0;
    vi.stubGlobal('ResizeObserver', ResizeObserverMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
    '逐页填充首屏，产生可滚动内容后停止（外部 ref：%s）',
    async (externalRef) => {
      const { api, requests } = createDeferredApi();
      const onState = vi.fn();
      const host = document.createElement('div');
      const root = createRoot(host);
      const scrollRef = React.createRef<HTMLDivElement>();
      await renderHarness(root, {
        query: 'fill',
        api,
        onState,
        showPaginationTip: false,
        memoConsumer: !externalRef,
        scrollDataProps: externalRef ? { scrollContainerRef: scrollRef } : undefined
      });
      const scroller = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
      let contentHeight = 200;
      Object.defineProperties(scroller, {
        clientHeight: { value: 600 },
        scrollHeight: { get: () => contentHeight }
      });
      expect(observers[0].observe).toHaveBeenCalledWith(scroller);
      if (externalRef) expect(scrollRef.current).toBe(scroller);

      await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 10 }));
      expect(requests).toHaveLength(2);
      expect(requests[1].params).toEqual({ query: 'fill', offset: 2, pageSize: 10 });

      await act(async () => {
        observers[0].notify();
        scroller.dispatchEvent(new Event('scroll'));
        observers[0].notify();
      });
      expect(requests).toHaveLength(2);

      contentHeight = 400;
      await act(async () => requests[1].resolve({ list: ['three', 'four'], total: 10 }));
      expect(requests).toHaveLength(3);
      expect(requests[2].params.offset).toBe(4);

      contentHeight = 1000;
      await act(async () => requests[2].resolve({ list: ['five', 'six'], total: 10 }));
      expect(requests).toHaveLength(3);
      expect(onState.mock.lastCall?.[0].data).toEqual([
        'one',
        'two',
        'three',
        'four',
        'five',
        'six'
      ]);
      expect(host.querySelector('[data-testid="scroll-data"]')).toBe(scroller);
      await act(async () => root.unmount());
      expect(observers[0].disconnect).toHaveBeenCalledOnce();
    }
  );

  it('容器放大后继续加载，加载完全部数据后停止', async () => {
    const { api, requests } = createDeferredApi();
    const host = document.createElement('div');
    const root = createRoot(host);
    await renderHarness(root, { query: 'resize', api, onState: vi.fn() });
    const scroller = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
    let viewportHeight = 200;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => viewportHeight },
      scrollHeight: { value: 500 }
    });
    await act(async () => requests[0].resolve({ list: ['one'], total: 2 }));
    expect(requests).toHaveLength(1);

    viewportHeight = 800;
    await act(async () => observers[0].notify());
    expect(requests).toHaveLength(2);
    await act(async () => requests[1].resolve({ list: ['two'], total: 2 }));
    await act(async () => observers[0].notify());
    expect(requests).toHaveLength(2);
    await act(async () => root.unmount());
  });

  it.each(['empty', 'error'] as const)('追加返回 %s 时暂停补页，并允许显式刷新', async (result) => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);
    await renderHarness(root, { query: 'pause', api, onState, memoConsumer: true });
    const scroller = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
    Object.defineProperties(scroller, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 200 }
    });
    await act(async () => requests[0].resolve({ list: ['one'], total: 3 }));
    expect(requests).toHaveLength(2);

    await act(async () => {
      if (result === 'empty') requests[1].resolve({ list: [], total: 3 });
      else requests[1].reject(new Error('offline'));
    });
    await act(async () => {
      observers[0].notify();
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(requests).toHaveLength(2);
    expect(onState.mock.lastCall?.[0].data).toEqual(['one']);

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshList();
    });
    expect(requests[2].params.offset).toBe(0);
    await act(async () => requests[2].resolve({ list: ['new'], total: 3 }));
    expect(requests).toHaveLength(4);
    expect(requests[3].params.offset).toBe(1);
    await act(async () => root.unmount());
  });

  it('单向列表滚到顶部不加载，触底后按服务端顺序追加', async () => {
    const { api, requests } = createDeferredApi();
    const root = createRoot(document.createElement('div'));
    const ref = React.createRef<HTMLDivElement>();
    const onState = vi.fn<HarnessProps['onState']>();
    vi.useFakeTimers();
    try {
      await renderHarness(root, {
        query: 'down',
        api,
        onState,
        scrollDataProps: { scrollContainerRef: ref }
      });
      const scroller = ref.current!;
      Object.defineProperties(scroller, {
        clientHeight: { value: 200 },
        scrollHeight: { value: 600 }
      });
      await act(async () => requests[0].resolve({ list: ['one'], total: 2 }));
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(requests).toHaveLength(1);
      await act(async () => {
        scroller.scrollTop = 400;
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(requests[1].params.offset).toBe(1);
      await act(async () => requests[1].resolve({ list: ['two'], total: 2 }));
      expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two']);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it.each(['hidden', 'disabled'] as const)('%s 列表不自动补页', async (mode) => {
    const { api, requests } = createDeferredApi();
    const host = document.createElement('div');
    const root = createRoot(host);
    const props: HarnessProps = {
      query: mode,
      api,
      onState: vi.fn()
    };
    await renderHarness(root, props);
    const scroller = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
    Object.defineProperties(scroller, {
      clientHeight: { value: mode === 'hidden' ? 0 : 600 },
      scrollHeight: { value: 200 }
    });
    if (mode === 'disabled') await renderHarness(root, { ...props, disabled: true });
    await act(async () => requests[0].resolve({ list: ['one'], total: 3 }));
    await act(async () => observers[0].notify());
    expect(requests).toHaveLength(1);
    await act(async () => root.unmount());
  });
});

describe('useScrollPagination.refreshItems', () => {
  it('updates one ID in place while preserving all loaded pages, total and scroll position', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);

    await renderHarness(root, { query: 'ids', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 8 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    await act(async () => requests[1].resolve({ list: ['three', 'four'], total: 8 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    await act(async () => requests[2].resolve({ list: ['five', 'six'], total: 8 }));
    const scrollData = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
    scrollData.scrollTop = 320;

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['four']);
    });
    expect(refreshRequests[0].ids).toEqual(['four']);
    expect(requests).toHaveLength(3);
    expect(onState.mock.lastCall?.[0].isLoading).toBe(false);
    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two', 'three', 'four', 'five', 'six']);

    await act(async () => refreshRequests[0].resolve(['four:updated']));
    expect(onState.mock.lastCall?.[0].data).toEqual([
      'one',
      'two',
      'three',
      'four:updated',
      'five',
      'six'
    ]);
    expect(onState.mock.lastCall?.[0].total).toBe(8);
    expect(host.querySelector('[data-testid="scroll-data"]')).toBe(scrollData);
    expect(scrollData.scrollTop).toBe(320);

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems([]);
    });
    expect(refreshRequests).toHaveLength(1);
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    expect(requests[3].params.offset).toBe(6);
    await act(async () => requests[3].resolve({ list: ['seven', 'eight'], total: 8 }));
    expect(onState.mock.lastCall?.[0].data).toContain('four:updated');
    await act(async () => root.unmount());
  });

  it('retains missing IDs and preserves cached order, total and the next offset', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'missing', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 5 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    await act(async () => requests[1].resolve({ list: ['three', 'four'], total: 5 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['one', 'two', 'four']);
    });
    await act(async () => refreshRequests[0].resolve(['four:updated', 'one:updated', 'unknown']));

    expect(onState.mock.lastCall?.[0].data).toEqual([
      'one:updated',
      'two',
      'three',
      'four:updated'
    ]);
    expect(onState.mock.lastCall?.[0].total).toBe(5);
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    expect(requests[2].params.offset).toBe(4);
    await act(async () => requests[2].resolve({ list: ['five'], total: 5 }));

    const previousData = onState.mock.lastCall?.[0].data;
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems();
    });
    await act(async () => refreshRequests[1].resolve([]));
    expect(onState.mock.lastCall?.[0].data).toBe(previousData);
    expect(onState.mock.lastCall?.[0].total).toBe(5);
    expect(onState.mock.lastCall?.[0].isEmpty).toBe(false);
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['outside-cache']);
    });
    await act(async () => refreshRequests[2].resolve(['outside-cache:updated']));
    expect(onState.mock.lastCall?.[0].data).toBe(previousData);
    await act(async () => root.unmount());
  });

  it('waits for an in-flight page and keeps its result when the ID refresh fails', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'failed', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 6 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['two']);
    });
    expect(requests[1].controller?.signal.aborted).toBe(false);
    expect(refreshRequests).toHaveLength(0);
    await act(async () => requests[1].resolve({ list: ['three', 'four'], total: 6 }));
    expect(refreshRequests[0].ids).toEqual(['two']);
    await act(async () => refreshRequests[0].reject(new Error('offline')));

    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two', 'three', 'four']);
    expect(onState.mock.lastCall?.[0].total).toBe(6);
    expect(onState.mock.lastCall?.[0].error).toBe(null);
    expect(onState.mock.lastCall?.[0].refreshError?.message).toBe('offline');
    expect(onState.mock.lastCall?.[0].isLoading).toBe(false);
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['two']);
    });
    await act(async () => refreshRequests[1].resolve(['two:updated']));
    expect(onState.mock.lastCall?.[0].error).toBe(null);
    expect(onState.mock.lastCall?.[0].refreshError).toBe(null);
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    expect(requests[2].params.offset).toBe(4);
    await act(async () => root.unmount());
  });

  it('keeps the new directory first page when old saves finish late and merges queued IDs', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'old-directory', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'old-only'], total: 2 }));
    const refreshAfterSave = onState.mock.lastCall?.[0].refreshItems;
    await renderHarness(root, { query: 'new-directory', api, refreshApi, onState });
    await act(async () => {
      void refreshAfterSave(['one', 'old-only']);
      void refreshAfterSave(['one', 'two']);
    });

    expect(requests[1].controller?.signal.aborted).toBe(false);
    expect(refreshRequests).toHaveLength(0);
    expect(onState.mock.lastCall?.[0].isLoading).toBe(true);
    await act(async () => requests[1].resolve({ list: ['one', 'two'], total: 3 }));
    expect(refreshRequests[0].ids).toEqual(['one', 'old-only', 'two']);
    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two']);
    await act(async () => refreshRequests[0].resolve(['old-only:updated', 'two:updated']));

    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two:updated']);
    expect(onState.mock.lastCall?.[0].total).toBe(3);
    expect(onState.mock.lastCall?.[0].isLoading).toBe(false);
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    expect(requests[2].params.offset).toBe(2);
    await act(async () => root.unmount());
  });

  it('continues loading on scroll after an ID refresh fails without a pagination footer', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);

    await renderHarness(root, {
      query: 'scroll-after-refresh-error',
      api,
      refreshApi,
      onState,
      showPaginationTip: false
    });
    const scroller = host.querySelector<HTMLDivElement>('[data-testid="scroll-data"]')!;
    Object.defineProperties(scroller, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 200 }
    });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 4 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['two']);
    });
    const refreshError = new Error('offline');
    await act(async () => refreshRequests[0].reject(refreshError));

    await act(async () => {
      scroller.scrollTop = 900;
      scroller.dispatchEvent(new Event('scroll'));
    });

    expect(requests).toHaveLength(2);
    expect(requests[1].params.offset).toBe(2);
    await act(async () => requests[1].resolve({ list: ['three', 'four'], total: 4 }));
    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two', 'three', 'four']);
    expect(onState.mock.lastCall?.[0].error).toBe(null);
    expect(onState.mock.lastCall?.[0].refreshError).toBe(refreshError);
    expect(host.querySelector('[data-testid="scroll-data"]')).toBe(scroller);

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshList();
    });
    expect(onState.mock.lastCall?.[0].refreshError).toBe(null);
    await act(async () => requests[2].resolve({ list: ['one', 'two'], total: 2 }));
    await act(async () => root.unmount());
  });

  it('keeps pagination errors while an ID refresh fails or succeeds', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'separate-errors', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 4 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    const paginationError = new Error('page failed');
    await act(async () => requests[1].reject(paginationError));
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['two']);
    });
    expect(onState.mock.lastCall?.[0].error).toBe(paginationError);

    const refreshError = new Error('refresh failed');
    await act(async () => refreshRequests[0].reject(refreshError));
    expect(onState.mock.lastCall?.[0].error).toBe(paginationError);
    expect(onState.mock.lastCall?.[0].refreshError).toBe(refreshError);

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['two']);
    });
    expect(onState.mock.lastCall?.[0].refreshError).toBe(null);
    await act(async () => refreshRequests[1].resolve(['two:updated']));
    expect(onState.mock.lastCall?.[0].error).toBe(paginationError);
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    expect(onState.mock.lastCall?.[0].error).toBe(null);
    expect(requests[2].params.offset).toBe(2);
    await act(async () => requests[2].resolve({ list: ['three', 'four'], total: 4 }));
    expect(onState.mock.lastCall?.[0].data).toEqual(['one', 'two:updated', 'three', 'four']);
    await act(async () => root.unmount());
  });

  it('discards ID responses after switching filters or unmounting', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'first', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one'], total: 1 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['one']);
    });
    await renderHarness(root, { query: 'second', api, refreshApi, onState });
    expect(refreshRequests[0].controller?.signal.aborted).toBe(true);
    await act(async () => requests[1].resolve({ list: ['two'], total: 1 }));
    await act(async () => refreshRequests[0].resolve(['one:stale']));
    expect(onState.mock.lastCall?.[0].data).toEqual(['two']);

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['two']);
    });
    expect(refreshRequests[1].ids).toEqual(['two']);
    await act(async () => root.unmount());
    expect(refreshRequests[1].controller?.signal.aborted).toBe(true);
    await act(async () => refreshRequests[1].reject(new Error('cancelled')));
  });

  it('serializes overlapping edits and lets the later save update the same ID last', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'overlap', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 4 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['one']);
    });
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshItems(['one', 'two', 'two']);
    });
    expect(refreshRequests[0].controller?.signal.aborted).toBe(false);
    expect(refreshRequests).toHaveLength(1);
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    expect(requests).toHaveLength(1);
    await act(async () => refreshRequests[0].resolve(['one:earlier']));
    expect(refreshRequests[1].ids).toEqual(['one', 'two']);
    await act(async () => refreshRequests[1].resolve(['two:updated', 'one:updated']));
    expect(onState.mock.lastCall?.[0].data).toEqual(['one:updated', 'two:updated']);
    expect(requests).toHaveLength(2);
    expect(requests[1].params.offset).toBe(2);
    await act(async () => requests[1].resolve({ list: ['three', 'four'], total: 4 }));
    expect(onState.mock.lastCall?.[0].data).toEqual([
      'one:updated',
      'two:updated',
      'three',
      'four'
    ]);
    await act(async () => root.unmount());
  });

  it('keeps successive updates that finish before React commits the new cache', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));

    await renderHarness(root, { query: 'batched-render', api, refreshApi, onState });
    await act(async () => requests[0].resolve({ list: ['one', 'two'], total: 2 }));
    await act(async () => {
      const first = onState.mock.lastCall?.[0].refreshItems(['one']);
      refreshRequests[0].resolve(['one:updated']);
      await first;
      const second = onState.mock.lastCall?.[0].refreshItems(['two']);
      refreshRequests[1].resolve(['two:updated']);
      await second;
    });

    expect(onState.mock.lastCall?.[0].data).toEqual(['one:updated', 'two:updated']);
    await act(async () => root.unmount());
  });

  it('rebuilds the loaded range from zero after deleting the first row', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    const state = () => onState.mock.lastCall![0];
    const root = createRoot(document.createElement('div'));
    await renderHarness(root, { api, onState, query: 'list', pageSize: 2 });
    await act(async () => requests[0].resolve({ list: ['a', 'b'], total: 6 }));
    await act(async () => {
      void state().loadMore();
    });
    await act(async () => requests[1].resolve({ list: ['c', 'd'], total: 6 }));
    await act(async () => {
      void state().refreshList({ keepPages: true });
    });
    await act(async () => requests[2].resolve({ list: ['b', 'c'], total: 5 }));
    expect(state().data).toEqual(['a', 'b', 'c', 'd']);
    await act(async () => requests[3].reject(new Error('second page failed')));
    expect(state()).toMatchObject({ data: ['a', 'b', 'c', 'd'], total: 6 });
    await act(async () => {
      void state().scrollProps.retry();
    });
    await act(async () => requests[4].resolve({ list: ['b', 'c'], total: 5 }));
    await act(async () => requests[5].resolve({ list: ['d', 'e'], total: 5 }));
    expect(state().data).toEqual(['b', 'c', 'd', 'e']);
    await act(async () => {
      void state().loadMore();
    });
    expect(requests.map((r) => r.params.offset)).toEqual([0, 2, 0, 2, 0, 2, 4]);
    await act(async () => requests[6].resolve({ list: ['f'], total: 5 }));
    expect(state()).toMatchObject({ data: ['b', 'c', 'd', 'e', 'f'], total: 5, hasMore: false });
    await act(async () => root.unmount());
  });

  it.each(['save', 'page'])(
    'rebuilds through the requested next page when %s starts first',
    async (first) => {
      const { api, requests } = createDeferredApi();
      const onState = vi.fn<HarnessProps['onState']>();
      const state = () => onState.mock.lastCall![0];
      const root = createRoot(document.createElement('div'));
      await renderHarness(root, { api, onState, query: 'apps', pageSize: 3 });
      // 首屏为新建按钮预留一个位置。保存后排序变化，不能拼接旧排序的第二页。
      await act(async () => requests[0].resolve({ list: ['a', 'b'], total: 6 }));
      await act(async () => {
        if (first === 'page') void state().loadMore();
        void state().refreshList({ silent: true, keepPages: true });
        if (first === 'save') void state().loadMore();
      });
      const refresh = first === 'page' ? 2 : 1;
      await act(async () => requests[refresh].resolve({ list: ['b:saved', 'a'], total: 6 }));
      expect(requests.slice(refresh).map((r) => r.params.offset)).toEqual([0, 2]);
      expect(state().data).toEqual(['a', 'b']);
      await act(async () => requests[refresh + 1].resolve({ list: ['c', 'd', 'e'], total: 6 }));
      if (first === 'page') {
        await act(async () => requests[1].resolve({ list: ['obsolete'], total: 3 }));
      }
      expect(state()).toMatchObject({ data: ['b:saved', 'a', 'c', 'd', 'e'], hasMore: true });
      await act(async () => {
        void state().loadMore();
      });
      expect(requests.at(-1)?.params.offset).toBe(5);
      await act(async () => root.unmount());
    }
  );

  it('retries the requested range but discards it when switching folders', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    const state = () => onState.mock.lastCall![0];
    const root = createRoot(document.createElement('div'));
    const props = { api, onState, pageSize: 1 };
    await renderHarness(root, { ...props, query: 'folder-a' });
    await act(async () => requests[0].resolve({ list: ['a'], total: 2 }));
    await act(async () => {
      void state().refreshList({ silent: true, keepPages: true });
      void state().loadMore();
      void state().loadMore();
    });
    await act(async () => requests[1].resolve({ list: ['b'], total: 2 }));
    await act(async () => requests[2].reject(new Error('offline')));
    expect(state().data).toEqual(['a']);
    await act(async () => {
      void state().scrollProps.retry();
    });
    await act(async () => requests[3].resolve({ list: ['b'], total: 2 }));
    expect(requests.map((r) => r.params.offset)).toEqual([0, 0, 1, 0, 1]);
    await renderHarness(root, { ...props, query: 'folder-b' });
    expect(requests[4].controller?.signal.aborted).toBe(true);
    await act(async () => requests[5].resolve({ list: ['new'], total: 2 }));
    await act(async () => requests[4].resolve({ list: ['old'], total: 2 }));
    expect(requests).toHaveLength(6);
    expect(state().data).toEqual(['new']);
    await act(async () => root.unmount());
  });

  it.each(['edit', 'page'])(
    'preserves the saved row and the next page with %s first',
    async (first) => {
      const root = createRoot(document.createElement('div'));
      const { api, requests } = createDeferredApi();
      const { refreshApi, requests: edits } = createDeferredRefreshApi();
      const onState = vi.fn<HarnessProps['onState']>();
      const state = () => onState.mock.lastCall![0];
      await renderHarness(root, { api, refreshApi, onState, query: 'list', pageSize: 1 });
      await act(async () => requests[0].resolve({ list: ['a'], total: 2 }));
      const edit = () => state().refreshList({ ids: ['a'] });
      const more = () => state().loadMore();
      await act(async () => {
        if (first === 'edit') {
          void edit();
          void more();
        } else {
          void more();
          void edit();
        }
      });
      expect(requests.length).toBe(first === 'edit' ? 1 : 2);
      expect(edits.length).toBe(first === 'edit' ? 1 : 0);
      const save = () => edits[0].resolve(['a:saved']);
      const append = () => requests[1].resolve({ list: ['b'], total: 2 });
      await act(async () => (first === 'edit' ? save() : append()));
      await act(async () => (first === 'edit' ? append() : save()));
      expect(requests[1].params.offset).toBe(1);
      expect(state()).toMatchObject({ data: ['a:saved', 'b'], total: 2, hasMore: false });
      await act(async () => root.unmount());
    }
  );

  it('batches all cached IDs at the API limit and commits only after every batch succeeds', async () => {
    const { api, requests } = createDeferredApi();
    const { refreshApi, requests: refreshRequests } = createDeferredRefreshApi();
    const onState = vi.fn();
    const root = createRoot(document.createElement('div'));
    const firstPage = Array.from({ length: 500 }, (_, index) => String(index));
    const cache = [...firstPage, '500', '501'];

    await renderHarness(root, { query: 'batch', api, refreshApi, onState, pageSize: 500 });
    await act(async () => requests[0].resolve({ list: firstPage, total: 600 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    await act(async () => requests[1].resolve({ list: ['500', '501'], total: 600 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].refreshList({ ids: cache });
    });
    expect(refreshRequests[0].ids).toEqual(firstPage);
    await act(async () => refreshRequests[0].resolve(firstPage.map((id) => `${id}:updated`)));
    expect(refreshRequests[1].ids).toEqual(['500', '501']);
    expect(onState.mock.lastCall?.[0].data).toEqual(cache);
    await act(async () => refreshRequests[1].reject(new Error('second batch failed')));
    expect(onState.mock.lastCall?.[0].data).toEqual(cache);

    await act(async () => {
      void onState.mock.lastCall?.[0].refreshList({ ids: cache });
    });
    await act(async () => refreshRequests[2].resolve(firstPage.map((id) => `${id}:updated`)));
    await act(async () => refreshRequests[3].resolve(['501:updated', '500:updated']));
    expect(onState.mock.lastCall?.[0].data).toEqual(cache.map((id) => `${id}:updated`));
    expect(onState.mock.lastCall?.[0].total).toBe(600);
    await act(async () => {
      void onState.mock.lastCall?.[0].loadMore();
    });
    expect(requests[2].params.offset).toBe(502);
    await act(async () => root.unmount());
  });
});
