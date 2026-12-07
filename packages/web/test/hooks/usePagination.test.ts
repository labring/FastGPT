// @vitest-environment jsdom

import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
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
  isPc: false,
  toast: vi.fn()
}));

vi.mock('next/router', () => ({
  useRouter: () => mocks.router
}));

vi.mock('../../hooks/useSystem', () => ({
  useSystem: () => ({ isPc: mocks.isPc })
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

vi.mock('../../components/common/MyMenu', () => ({
  default: ({ menuList }: { menuList: { children: { label: string; onClick: () => void }[] }[] }) =>
    menuList.flatMap(({ children }) =>
      children.map(({ label, onClick }) =>
        React.createElement('button', { key: label, onClick }, label)
      )
    )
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

vi.mock('ahooks', async () => {
  const actual = await vi.importActual<typeof import('ahooks')>('ahooks');
  const { useEffect: useReactEffect } = await vi.importActual<typeof import('react')>('react');

  return {
    ...actual,
    useRequest: (
      service: () => Promise<unknown>,
      options: { manual?: boolean; refreshDeps?: unknown[] } = {}
    ) => {
      const refreshDepsKey = JSON.stringify(options.refreshDeps ?? []);

      useReactEffect(() => {
        if (options.manual === false) {
          void service();
        }
      }, [options.manual, refreshDepsKey]);

      return { runAsync: service };
    }
  };
});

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
  type?: 'button' | 'scroll';
  forceFirstPage?: boolean;
};

const Harness = ({ api, onState, onError, type = 'scroll', forceFirstPage }: HarnessProps) => {
  const state = usePagination(api, {
    type,
    onError,
    forceFirstPage,
    storeToQuery: true,
    defaultPageSize: 1
  });

  useLayoutEffect(() => {
    const container = document.querySelector('#scroll-data');
    if (!(container instanceof HTMLDivElement)) return;

    Object.defineProperty(container, 'clientHeight', {
      configurable: true,
      value: 100
    });
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      value: 100
    });
  });

  useEffect(() => onState(state), [onState, state]);

  if (forceFirstPage !== undefined) return React.createElement(state.Pagination);

  return React.createElement(
    state.ScrollData,
    // children 由第三个参数传入，补齐 createElement 对必需 props 的类型约束。
    { id: 'scroll-data' } as React.ComponentProps<typeof state.ScrollData>,
    React.createElement('span', null, state.data.join(','))
  );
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
    mocks.isPc = false;
    mocks.toast.mockReset();
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    { trigger: 'page size change', pageSize: 10 },
    { trigger: 'list refresh', pageSize: 1 }
  ])('loads page one when a $trigger overlaps a page reset', async ({ trigger, pageSize }) => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    const props = { api, onState, type: 'button' } as const;
    mocks.router.query = { page: '2' };
    mocks.isPc = true;
    await renderHarness(root, { ...props, forceFirstPage: false });
    expect(requests[0].params.pageNum).toBe(2);
    await act(async () => requests[0].resolve({ list: ['old second page'], total: 30 }));

    await renderHarness(root, { ...props, forceFirstPage: true });
    await act(async () => {
      void onState.mock.lastCall?.[0].getData(1);
    });
    await act(async () => {
      if (trigger === 'page size change') {
        const option = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent === '10'
        );
        if (!option) throw new Error('Missing page size option');
        option.click();
      } else {
        void onState.mock.lastCall?.[0].getData(2);
      }
    });

    expect(requests.map(({ params }) => [params.pageNum, params.pageSize])).toEqual([
      [2, 1],
      [1, 1],
      [1, pageSize]
    ]);
    await act(async () => requests[2].resolve({ list: ['latest first page'], total: 30 }));
    await act(async () => requests[1].resolve({ list: ['stale first page'], total: 30 }));
    expect(onState.mock.lastCall?.[0]).toMatchObject({ pageNum: 1, data: ['latest first page'] });
    expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith({
      pathname: '/test',
      query: { page: 1 }
    });
  });

  it('stops automatic retries after a failed scroll page and allows manual retry', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn();

    await renderHarness(root, { api, onState });
    expect(requests[0]?.params.pageNum).toBe(1);

    await act(async () => {
      requests[0].resolve({ list: ['first'], total: 2 });
      await Promise.resolve();
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });

    expect(requests[1]?.params.pageNum).toBe(2);

    await act(async () => {
      requests[1].reject(new Error('request failed'));
      await Promise.resolve();
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });

    expect(requests).toHaveLength(2);
    expect(onState.mock.lastCall?.[0].error).toBeInstanceOf(Error);

    await act(async () => {
      onState.mock.lastCall?.[0].getData(2);
      await Promise.resolve();
    });

    expect(requests).toHaveLength(3);
    expect(requests[2]?.params.pageNum).toBe(2);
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
    await renderHarness(root, { api, onState, type: 'button' });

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

  it('preserves scroll items on an invalid next page and accepts a valid empty refresh', async () => {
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
    await renderHarness(root, { api, onState, onError, type: 'button' });
    await act(async () => requests[0].reject(reason));
    expect(onState.mock.lastCall?.[0]).toMatchObject({ data: [], isLoading: false });
    expect(onError).toHaveBeenCalledExactlyOnceWith(reason);
    expect(mocks.toast).toHaveBeenCalledTimes(toastCount);
  });

  it('ignores an old success while the latest page is still loading', async () => {
    const { api, requests } = createDeferredApi();
    const onState = vi.fn<HarnessProps['onState']>();
    await renderHarness(root, { api, onState, type: 'button' });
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
      await renderHarness(root, { api, onState, onError, type: 'button' });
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
        type: 'button',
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
          React.createElement(state.Pagination)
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
      void latestState?.getData(2, undefined, true);
    });
    await act(async () => {
      requests[1].resolve({ list: ['p2'], total: 30 });
      await Promise.resolve();
      vi.advanceTimersByTime(32);
    });
    expect(scroller.scrollTop).toBe(1900);

    // 2. 用户在页面顶部触发刷新时，不得把视口向下拽到底部区块
    scroller.scrollTop = 100;
    await act(async () => {
      void latestState?.getData(1, undefined, true);
    });
    await act(async () => {
      requests[2].resolve({ list: ['p1-fresh'], total: 30 });
      await Promise.resolve();
      vi.advanceTimersByTime(32);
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
        type: 'button',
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
        React.createElement(state.Pagination)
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
      void latestState?.getData(2, undefined, true);
    });
    await act(async () => {
      requests[1].resolve({ list: ['p2'], total: 30 });
      await Promise.resolve();
      vi.advanceTimersByTime(32);
    });
    expect(scroller.scrollTop).toBe(0);

    container.remove();
  });
});
