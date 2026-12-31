// @vitest-environment jsdom

import React, { useEffect, useRef, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
import Pagination from '../../components/common/Pagination';
import { usePagination } from '../../hooks/usePagination';

const reactGlobals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  router: {
    query: {},
    pathname: '/test',
    replace: vi.fn()
  },
  toast: vi.fn()
}));

vi.mock('next/router', () => ({
  useRouter: () => mocks.router
}));

vi.mock('../../hooks/useSystem', () => ({
  useSystem: () => ({ isPc: false })
}));

vi.mock('../../hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('../../components/common/Icon', () => ({
  default: () => null
}));

vi.mock('@chakra-ui/react', () => ({
  Box: React.forwardRef<HTMLDivElement, React.ComponentProps<'div'>>(function MockBox(
    { children, id },
    ref
  ) {
    return React.createElement('div', { id, ref }, children);
  }),
  Flex: React.forwardRef<HTMLDivElement, React.ComponentProps<'div'>>(function MockFlex(
    { children, onClick },
    ref
  ) {
    return React.createElement('div', { onClick, ref }, children);
  })
}));

type TestItem = string;
type TestResponse = PaginationResponse<TestItem>;
type TestRequest = {
  params: PaginationProps;
  resolve: (response: TestResponse) => void;
  reject: (error: unknown) => void;
};

const createDeferredApi = () => {
  const requests: TestRequest[] = [];
  const api = vi.fn((params: PaginationProps) => {
    return new Promise<TestResponse>((resolve, reject) => {
      requests.push({ params, resolve, reject });
    });
  });

  return { api, requests };
};

type HarnessProps = {
  api: (params: PaginationProps) => Promise<TestResponse>;
  onState: (state: ReturnType<typeof usePagination<unknown, TestItem>>) => void;
  onError?: (error: unknown) => void;

  query?: string;
  forceFirstPage?: boolean;
};

const Harness = ({ api, onState, onError, forceFirstPage, query }: HarnessProps) => {
  const state = usePagination(api, {
    onError,
    forceFirstPage,
    refreshDeps: [query],
    storeToQuery: true,
    defaultPageSize: 1
  });

  useEffect(() => onState(state), [onState, state]);
  return React.createElement(Pagination, state.paginationProps);
};

const renderHarness = async (root: Root, props: HarnessProps) => {
  await act(async () => {
    root.render(React.createElement(Harness, props));
    await Promise.resolve();
  });
};

describe('usePagination', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('React', React);
    vi.useFakeTimers();
    mocks.router.query = {};
    mocks.router.replace.mockReset();
    mocks.toast.mockReset();
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('ignores an obsolete page size that exceeds the endpoint limit', async () => {
    const { api, requests } = createDeferredApi();
    const key = 'fastgpt:pagination:page-size:limit';
    const getItem = vi.fn(() => '200');
    vi.stubGlobal('localStorage', { getItem });
    function Table() {
      const { paginationProps } = usePagination(api, {
        pageSizeCacheKey: 'limit',
        defaultPageSize: 20,
        pageSizeOptions: [20, 50],
        maxPageSize: 50
      });
      return React.createElement(Pagination, paginationProps);
    }
    await act(async () => root.render(React.createElement(Table)));
    expect(getItem).toHaveBeenCalledWith(key);
    expect(requests[0].params).toEqual({ offset: 0, pageSize: 20 });
  });

  it.each(['team', 'filter'])(
    'clears rows and queued writes when the %s changes',
    async (change) => {
      const { api, requests } = createDeferredApi();
      const done = vi.fn();
      let state!: Parameters<HarnessProps['onState']>[0];
      function Table({ team, filter }: { team: string; filter: string }) {
        const page = usePagination<{ filter: { dates: Date[] } }, string>(api, {
          params: { filter: { dates: [new Date(filter === 'all' ? 0 : 1)] } },
          refreshDeps: [team]
        });
        useEffect(() => {
          state = page;
        });
        return null;
      }
      const render = (team: string, filter: string) =>
        act(async () => root.render(React.createElement(Table, { team, filter })));

      mocks.router.query = { page: '3' };
      await render('a', 'all');
      await act(async () => requests[0].resolve({ list: ['private'], total: 65 }));
      await render('a', 'all');
      expect(api).toHaveBeenCalledTimes(1);
      await act(async () => {
        void state.getData(2);
      });
      void state.refresh({ queueIfLoading: true }).then(done);

      await render(change === 'team' ? 'b' : 'a', change === 'team' ? 'all' : 'mine');
      expect(state).toMatchObject({
        data: [],
        total: 0,
        response: undefined,
        isInitialLoading: true
      });
      expect(done).toHaveBeenCalledOnce();
      expect(requests.map(({ params }) => params.offset)).toEqual([40, 20, 0]);
      await act(async () => requests[1].resolve({ list: ['stale'], total: 65 }));
      expect(state.isLoading).toBe(true);
      await act(async () => requests[2].reject(new Error('unavailable')));
      expect(state).toMatchObject({ data: [], total: 0, response: undefined, isLoading: false });
      expect(api).toHaveBeenCalledTimes(3);
    }
  );

  it.each([21, 0])(
    'commits only the final page when page eight shrinks to %i rows',
    async (total) => {
      const { api, requests } = createDeferredApi();
      const onSuccess = vi.fn();
      mocks.router.query = { page: '8' };
      function Table() {
        usePagination(api, { storeToQuery: true, onSuccess, defaultPageSize: 20 });
        return null;
      }
      await act(async () => root.render(React.createElement(Table)));
      await act(async () => requests[0].resolve({ list: [], total }));
      const list = total ? ['last'] : [];
      const pageNum = total ? 2 : 1;
      if (total) {
        expect(onSuccess).not.toHaveBeenCalled();
        expect(mocks.router.replace).not.toHaveBeenCalled();
        await act(async () => requests[1].resolve({ list, total }));
      }
      expect(requests.map(({ params }) => params.offset)).toEqual(total ? [140, 20] : [140]);
      expect(onSuccess).toHaveBeenCalledExactlyOnceWith({ list, total }, { pageNum, pageSize: 20 });
      expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith({
        pathname: '/test',
        query: { page: pageNum }
      });
    }
  );

  it.each(['success', 'retry'])(
    'syncs the URL only after page one is accepted on a query change (%s)',
    async (scenario) => {
      const { api, requests } = createDeferredApi();
      const onState = vi.fn<HarnessProps['onState']>();
      mocks.router.query = { page: '3', tab: 'bills' };
      await renderHarness(root, { api, onState, query: 'old' });
      await act(async () => requests[0].resolve({ list: ['third'], total: 3 }));
      await renderHarness(root, { api, onState, query: 'new' });
      if (scenario === 'retry') {
        await act(async () => requests[1].reject(new Error('unavailable')));
        await act(async () => {
          void onState.mock.lastCall![0].refresh();
        });
      }
      expect(mocks.router.replace).not.toHaveBeenCalled();
      const firstPage = requests.at(-1)!;
      expect(firstPage.params.offset).toBe(0);
      await act(async () => firstPage.resolve({ list: ['first'], total: 3 }));
      expect(onState.mock.lastCall![0].pageNum).toBe(1);
      expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith({
        pathname: '/test',
        query: { page: 1, tab: 'bills' }
      });
    }
  );

  it('leaves an omitted page out of the URL on initial load', async () => {
    const { api, requests } = createDeferredApi();
    await renderHarness(root, { api, onState: vi.fn() });
    await act(async () => requests[0].resolve({ list: ['first'], total: 3 }));
    expect(mocks.router.replace).not.toHaveBeenCalled();
  });

  it('resets a pending URL page on filter change and coalesces writes ahead of polling', async () => {
    const { api, requests } = createDeferredApi();
    mocks.router.query = { page: '3' };
    let state!: Parameters<HarnessProps['onState']>[0];
    const onState: HarnessProps['onState'] = (value) => {
      state = value;
    };
    await renderHarness(root, { api, onState, query: 'old' });
    await renderHarness(root, { api, onState, query: 'new' });
    expect(requests.map((r) => r.params.offset)).toEqual([2, 0]);
    await act(async () => requests[1].resolve({ list: ['first'], total: 4 }));
    await act(async () => {
      void state.getData(2);
    });
    const done = vi.fn();
    const first = state.refresh({ queueIfLoading: true });
    const second = state.refresh({ firstPage: true, queueIfLoading: true });
    const finished = Promise.all([first, second]).then(done);
    await act(async () => {
      await state.poll();
      requests[2].resolve({ list: ['second'], total: 4 });
    });
    expect(requests.map((r) => r.params.offset)).toEqual([2, 0, 1, 0]);
    expect(done).not.toHaveBeenCalled();
    await act(async () => {
      requests[3].resolve({ list: ['updated'], total: 4 });
      await finished;
      requests[0].resolve({ list: ['old'], total: 4 });
    });
    expect(done).toHaveBeenCalledTimes(1);
    expect(state.data).toEqual(['updated']);
  });

  it.each([
    { trigger: 'page size change', pageSize: 10 },
    { trigger: 'list refresh', pageSize: 1 }
  ])('loads page one when a $trigger overlaps a page reset', async ({ trigger, pageSize }) => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    const props = { api, onState } as const;
    mocks.router.query = { page: '2' };
    await renderHarness(root, { ...props, forceFirstPage: false });
    expect(requests[0].params.offset).toBe(1);
    await act(async () => requests[0].resolve({ list: ['old second page'], total: 30 }));

    await renderHarness(root, { ...props, forceFirstPage: true });
    await act(async () => {
      void onState.mock.lastCall?.[0].getData(1);
    });
    await act(async () => {
      if (trigger === 'page size change') {
        void onState.mock.lastCall?.[0].paginationProps.onPageSizeChange(10);
      } else {
        void onState.mock.lastCall?.[0].getData(2);
      }
    });

    expect(requests.map(({ params }) => [params.offset, params.pageSize])).toEqual([
      [1, 1],
      [0, 1],
      [0, pageSize]
    ]);
    await act(async () => requests[2].resolve({ list: ['latest first page'], total: 30 }));
    await act(async () => requests[1].resolve({ list: ['stale first page'], total: 30 }));
    expect(onState.mock.lastCall?.[0]).toMatchObject({ pageNum: 1, data: ['latest first page'] });
    expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith({
      pathname: '/test',
      query: { page: 1 }
    });
  });

  it.each([
    [5, 2, 2],
    [4, 10, 3],
    [3, 0, 1]
  ])('falls back at most once from page %i with total %i', async (page, total, expected) => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    mocks.router.query = { page: String(page) };
    await renderHarness(root, { api, onState });
    await act(async () => requests[0].resolve({ list: [], total }));
    if (total) {
      expect(requests[1].params).toEqual({ offset: expected - 1, pageSize: 1 });
      await act(async () => requests[1].resolve({ list: [], total }));
    }
    expect(requests).toHaveLength(total ? 2 : 1);
    expect(onState.mock.lastCall?.[0].pageNum).toBe(expected);
    expect(mocks.router.replace).toHaveBeenLastCalledWith({
      pathname: '/test',
      query: { page: expected }
    });
  });

  it.each([
    { label: 'missing response', response: undefined },
    { label: 'null response', response: null },
    { label: 'missing list', response: { total: 10 } },
    { label: 'null list', response: { total: 10, list: null } },
    { label: 'non-array list', response: { total: 10, list: {} } }
  ])('preserves the current page on $label and allows retry', async ({ response }) => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    await renderHarness(root, { api, onState });

    await act(async () => requests[0].resolve({ list: ['first'], total: 2 }));
    await act(async () => {
      void onState.mock.lastCall?.[0].getData(2);
    });
    await act(async () => {
      // 模拟接口违反 TypeScript 合约的实际响应，校验状态不会被污染。
      requests[1].resolve(response as TestResponse);
    });

    expect(onState.mock.lastCall?.[0]).toMatchObject({
      data: ['first'],
      total: 2,
      pageNum: 1,
      isLoading: false,
      error: expect.any(Error)
    });
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));

    await act(async () => {
      void onState.mock.lastCall?.[0].getData(2);
    });
    await act(async () => requests[2].resolve({ list: ['second'], total: 2 }));
    expect(onState.mock.lastCall?.[0]).toMatchObject({
      data: ['second'],
      pageNum: 2,
      isLoading: false,
      error: null
    });
  });

  it('preserves page items on an invalid next page and accepts a valid empty refresh', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    await renderHarness(root, { api, onState });
    await act(async () => requests[0].resolve({ list: ['first'], total: 2 }));

    await act(async () => {
      void onState.mock.lastCall?.[0].getData(2);
    });
    await act(async () => requests[1].resolve({ total: 10 } as TestResponse));
    expect(onState.mock.lastCall?.[0]).toMatchObject({
      data: ['first'],
      total: 2,
      pageNum: 1,
      isLoading: false,
      error: expect.any(Error)
    });

    await act(async () => {
      void onState.mock.lastCall?.[0].getData(1);
    });
    await act(async () => requests[2].resolve({ list: [], total: 0 }));
    expect(onState.mock.lastCall?.[0]).toMatchObject({
      data: [],
      total: 0,
      isLoading: false,
      error: null
    });
  });

  it.each([
    { reason: null, toastCount: 1 },
    { reason: { code: 'ERR_CANCELED' }, toastCount: 0 }
  ])('settles loading after rejection with $reason', async ({ reason, toastCount }) => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    const onError = vi.fn();
    await renderHarness(root, { api, onState, onError });
    await act(async () => requests[0].reject(reason));
    expect(onState.mock.lastCall?.[0]).toMatchObject({ data: [], isLoading: false });
    if (toastCount) expect(onError).toHaveBeenCalledExactlyOnceWith(reason, 1);
    else expect(onError).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledTimes(toastCount);
  });

  it('extracts readable message and preserves cause for non-Error API rejection objects', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    const onError = vi.fn();
    await renderHarness(root, { api, onState, onError });

    const error500 = {
      code: 500,
      statusText: 'error',
      message: 'stubbed failure: PR9403 events 500 banner check',
      data: null
    };
    await act(async () => requests[0].reject(error500));
    const state500 = onState.mock.lastCall?.[0];
    expect(state500?.error).toBeInstanceOf(Error);
    expect(state500?.error?.message).toBe('stubbed failure: PR9403 events 500 banner check');
    expect(state500?.error?.cause).toBe(error500);
    expect(onError).toHaveBeenLastCalledWith(error500, 1);
    expect(mocks.toast).toHaveBeenLastCalledWith({
      title: 'stubbed failure: PR9403 events 500 banner check',
      status: 'error'
    });

    await act(async () => {
      void state500?.getData(1);
    });
    const error501 = {
      code: 501,
      statusText: 'not_implemented',
      message: 'OceanBase queue events not adapted yet',
      data: null
    };
    await act(async () => requests[1].reject(error501));
    const state501 = onState.mock.lastCall?.[0];
    expect(state501?.error).toBeInstanceOf(Error);
    expect(state501?.error?.message).toBe('OceanBase queue events not adapted yet');
    expect(state501?.error?.cause).toBe(error501);
    expect(mocks.toast).toHaveBeenLastCalledWith({
      title: 'OceanBase queue events not adapted yet',
      status: 'error'
    });

    await act(async () => {
      void state501?.getData(1);
    });
    const emptyErr = {};
    await act(async () => requests[2].reject(emptyErr));
    const stateEmpty = onState.mock.lastCall?.[0];
    expect(stateEmpty?.error?.message).toBe('common:core.chat.error.data_error');
    expect(stateEmpty?.error?.cause).toBe(emptyErr);

    await act(async () => {
      void stateEmpty?.getData(1);
    });
    const nativeErr = new Error('network down');
    await act(async () => requests[3].reject(nativeErr));
    expect(onState.mock.lastCall?.[0]?.error).toBe(nativeErr);
  });

  it('ignores an old success while the latest page is still loading', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    await renderHarness(root, { api, onState });
    await act(async () => {
      void onState.mock.lastCall?.[0].getData(2);
    });

    await act(async () => requests[0].resolve({ list: ['old'], total: 10 }));
    expect(onState.mock.lastCall?.[0]).toMatchObject({
      data: [],
      total: 0,
      pageNum: 1,
      isLoading: true,
      error: null
    });

    await act(async () => requests[1].resolve({ list: ['latest'], total: 2 }));
    expect(onState.mock.lastCall?.[0]).toMatchObject({
      data: ['latest'],
      total: 2,
      pageNum: 2,
      isLoading: false,
      error: null
    });
  });

  it.each([new Error('old request failed'), { code: 'ERR_CANCELED' }])(
    'ignores an old rejection without clearing current loading or showing an error: %j',
    async (reason) => {
      const { api, requests } = createDeferredApi();
      const onState = vi.fn<HarnessProps['onState']>();
      const onError = vi.fn();
      await renderHarness(root, { api, onState, onError });
      await act(async () => {
        void onState.mock.lastCall?.[0].getData(2);
      });

      await act(async () => requests[0].reject(reason));
      expect(onState.mock.lastCall?.[0]).toMatchObject({ isLoading: true, error: null });
      expect(onError).not.toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();

      await act(async () => requests[1].resolve({ list: ['latest'], total: 2 }));
      expect(onState.mock.lastCall?.[0]).toMatchObject({
        data: ['latest'],
        pageNum: 2,
        isLoading: false,
        error: null
      });
    }
  );

  it('scrolls ancestor container back to scrollContainerRef top on page change without pulling viewport downward', async () => {
    const { api, requests } = createDeferredApi();
    let latestState: ReturnType<typeof usePagination<unknown, TestItem>> | undefined;
    let ancestorEl: HTMLDivElement | null = null;
    let sectionEl: HTMLDivElement | null = null;

    const SectionHarness = () => {
      const sectionRef = useRef<HTMLDivElement>(null);
      const state = usePagination(api, {
        defaultPageSize: 1,
        scrollContainerRef: sectionRef
      });

      useEffect(() => {
        latestState = state;
      }, [state]);

      return React.createElement(
        'div',
        {
          ref: (node: HTMLDivElement | null) => {
            ancestorEl = node;
          },
          style: { overflowY: 'auto', paddingTop: '20px' }
        },
        React.createElement(
          'div',
          {
            ref: (node: HTMLDivElement | null) => {
              sectionEl = node;
              (sectionRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
            }
          },
          React.createElement(Pagination, state.paginationProps)
        )
      );
    };

    document.body.appendChild(container);
    await act(async () => {
      root.render(React.createElement(SectionHarness));
      await Promise.resolve();
    });

    if (!ancestorEl || !sectionEl) throw new Error('Missing scroll harness elements');
    const scroller: HTMLDivElement = ancestorEl;
    const section: HTMLDivElement = sectionEl;

    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 3000 });
    Object.defineProperty(section, 'clientHeight', { configurable: true, value: 800 });
    Object.defineProperty(section, 'scrollHeight', { configurable: true, value: 800 });

    const sectionOffsetInScroller = 1920;
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 56, 0, 0));
    vi.spyOn(section, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 56 + sectionOffsetInScroller - scroller.scrollTop, 0, 0)
    );

    await act(async () => requests[0].resolve({ list: ['p1'], total: 30 }));

    // 1. 滚动到列表底部切换下一页：应回到该区块顶部（扣除容器 20px paddingTop -> 1900），而不是回页顶 0
    scroller.scrollTop = 2400;
    await act(async () => {
      void latestState?.getData(2, { scroll: true });
    });
    await act(async () => {
      requests[1].resolve({ list: ['p2'], total: 30 });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(scroller.scrollTop).toBe(1900);

    // 2. 用户在页面顶部触发刷新时，不得把视口向下拽到底部区块
    scroller.scrollTop = 100;
    await act(async () => {
      void latestState?.getData(1, { scroll: true });
    });
    await act(async () => {
      requests[2].resolve({ list: ['p1-fresh'], total: 30 });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(scroller.scrollTop).toBe(100);

    container.remove();
  });

  it('keeps scrolling scrollContainerRef itself to 0 when it is the scroll container', async () => {
    const { api, requests } = createDeferredApi();
    let latestState: ReturnType<typeof usePagination<unknown, TestItem>> | undefined;
    let tableScrollEl: HTMLDivElement | null = null;

    const OwnScrollerHarness = () => {
      const tableRef = useRef<HTMLDivElement>(null);
      const state = usePagination(api, {
        defaultPageSize: 1,
        scrollContainerRef: tableRef
      });

      useEffect(() => {
        latestState = state;
      }, [state]);

      return React.createElement(
        'div',
        {
          ref: (node: HTMLDivElement | null) => {
            tableScrollEl = node;
            (tableRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
          },
          style: { overflowY: 'auto' }
        },
        React.createElement(Pagination, state.paginationProps)
      );
    };

    document.body.appendChild(container);
    await act(async () => {
      root.render(React.createElement(OwnScrollerHarness));
      await Promise.resolve();
    });

    if (!tableScrollEl) throw new Error('Missing table scroll element');
    const scroller: HTMLDivElement = tableScrollEl;
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1200 });

    await act(async () => requests[0].resolve({ list: ['p1'], total: 30 }));
    scroller.scrollTop = 500;
    await act(async () => {
      void latestState?.getData(2, { scroll: true });
    });
    await act(async () => {
      requests[1].resolve({ list: ['p2'], total: 30 });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(scroller.scrollTop).toBe(0);

    container.remove();
  });
});
