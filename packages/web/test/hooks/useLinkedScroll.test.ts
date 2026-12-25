// @vitest-environment jsdom

import React, { act, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ScrollList from '../../components/common/ScrollList';
import type { LinkedPaginationParams } from '@fastgpt/global/openapi/api';
import { useLinkedScroll } from '../../hooks/useLinkedScroll';
import MyBox from '../../components/common/MyBox';

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('../../components/common/MyLoading', () => ({
  default: () => React.createElement('div', { 'data-loading-overlay': '' })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: React.forwardRef<
    HTMLDivElement,
    React.PropsWithChildren<{
      id?: string;
      overflow?: string;
      onScroll?: React.UIEventHandler<HTMLDivElement>;
    }>
  >(function ScrollContainer({ children, id, overflow, onScroll }, ref) {
    return React.createElement(
      'div',
      {
        id,
        onScroll,
        'data-overflow': overflow,
        ref: (element: HTMLDivElement | null) => {
          if (element && !element.scrollTo) element.scrollTo = vi.fn();
          if (typeof ref === 'function') ref(element);
          else if (ref) ref.current = element;
        }
      },
      children
    );
  })
}));

type Response = {
  list: { id: string }[];
  prevCursor: string | null;
  nextCursor: string | null;
};
type Params = LinkedPaginationParams<string> & { chatId: string };
type HarnessProps = {
  chatId: string;
  currentData?: { id: string };
  renderInitialOverlay?: boolean;
  scrollRef?: React.RefObject<HTMLDivElement>;
  onScroll?: React.UIEventHandler<HTMLDivElement>;
  getScrollTarget?: (element: HTMLElement) => HTMLElement;
  renderScrollAnchor?: boolean;
};

describe('useLinkedScroll', () => {
  let root: Root;
  let state: ReturnType<typeof useLinkedScroll<{ id: string }, string>>;
  let requests: { params: Params; resolve: (response: Response) => void }[];
  let container: HTMLDivElement;

  const api = vi.fn(
    (params: Params) => new Promise<Response>((resolve) => requests.push({ params, resolve }))
  );
  const Harness = ({
    chatId,
    currentData,
    renderInitialOverlay = true,
    scrollRef,
    onScroll,
    getScrollTarget,
    renderScrollAnchor = false
  }: HarnessProps) => {
    const params = useMemo(() => ({ chatId }), [chatId]);
    state = useLinkedScroll<{ id: string }, string>((position) => api({ ...params, ...position }), {
      queryKey: params,
      currentId: currentData?.id,
      initialCursor: currentData?.id,
      getItemId: (item) => item.id,
      showErrorToast: false,
      getScrollTarget
    });
    const scrollProps = {
      id: 'scroll-viewport',
      scrollContainerRef: scrollRef,
      onScroll,
      children: [
        'Composer',
        React.createElement('input', { key: 'draft', defaultValue: 'draft' }),
        ...state.dataList.map(({ id }) =>
          React.createElement(
            'div',
            {
              key: id,
              ref: (element: HTMLDivElement | null) => {
                state.itemRefs.current.set(id, element);
              }
            },
            renderScrollAnchor
              ? React.createElement('div', { 'data-chat-scroll-anchor': 'preview-' + id })
              : null
          )
        )
      ]
    };
    return React.createElement(
      MyBox,
      {
        id: 'scroll-shell',
        position: 'relative',
        overflow: 'hidden',
        isLoading: renderInitialOverlay && state.isInitialLoading
      },
      React.createElement(ScrollList, { ...state.scrollProps, ...scrollProps })
    );
  };
  const render = async (chatId: string, props: Omit<HarnessProps, 'chatId'> = {}) => {
    await act(async () => root.render(React.createElement(Harness, { chatId, ...props })));
  };
  const resolve = async (index: number, id: string) => {
    await act(async () =>
      requests[index].resolve({ list: [{ id }], prevCursor: null, nextCursor: null })
    );
  };

  /** 调用方选择记录内部的方案节点，普通记录仍以自身作为定位目标。 */
  const getInnerScrollTarget = (element: HTMLElement) =>
    element.querySelector<HTMLElement>('[data-chat-scroll-anchor]') ?? element;

  /** 方案比消息开头低 771px，并保留容器偏移和当前滚动量，验证实际定位坐标。 */
  const mockScrollPositions = (viewport: HTMLDivElement) => {
    viewport.scrollTop = 300;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const top = (() => {
        if (this === viewport) return 20;
        if (this.hasAttribute('data-chat-scroll-anchor')) return 891;
        return 120;
      })();
      return new DOMRect(0, top, 500, 400);
    });
  };

  beforeEach(() => {
    // web workspace 的 Vitest 使用 classic JSX；生产 Next 构建使用自动 JSX runtime。
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    requests = [];
    api.mockClear();
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('uses dataId for scrolling and pagination without an id alias', async () => {
    vi.useFakeTimers();
    type ChatResponse = {
      list: { dataId: string; role: string }[];
      prevCursor: string | null;
      nextCursor: string | null;
    };
    let chatState!: ReturnType<typeof useLinkedScroll<ChatResponse['list'][number], string>>;
    const chatRequests: { params: Params; resolve: (response: ChatResponse) => void }[] = [];
    const chatApi = (params: Params) =>
      new Promise<ChatResponse>((resolve) => chatRequests.push({ params, resolve }));
    const ChatHarness = () => {
      const params = useMemo(() => ({ chatId: 'chat' }), []);
      chatState = useLinkedScroll<ChatResponse['list'][number], string>(
        (position) => chatApi({ ...params, ...position }),
        {
          queryKey: params,
          initialCursor: 'round',
          currentId: 'round',
          getItemId: (item) => item.dataId
        }
      );
      const scrollProps = {
        children: chatState.dataList.map((item) =>
          React.createElement('div', {
            key: item.role,
            ref: (element: HTMLDivElement | null) => {
              chatState.itemRefs.current.set(item.dataId, element);
            }
          })
        )
      };
      return React.createElement(ScrollList, { ...chatState.scrollProps, ...scrollProps });
    };
    await act(async () => root.render(React.createElement(ChatHarness)));
    expect(chatRequests[0].params.cursor).toBe('round');
    await act(async () =>
      chatRequests[0].resolve({
        list: [
          { dataId: 'round', role: 'Human' },
          { dataId: 'round', role: 'AI' }
        ],
        prevCursor: 'round',
        nextCursor: 'round'
      })
    );
    await act(async () => chatState.scrollToItem('round'));
    expect(chatState.itemRefs.current.get('round')).toBeInstanceOf(HTMLElement);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(chatRequests[1].params).toMatchObject({ direction: 'next', cursor: 'round' });
    expect(chatRequests[2].params).toMatchObject({ direction: 'prev', cursor: 'round' });
    expect(chatRequests.every(({ params }) => !Object.hasOwn(params, 'role'))).toBe(true);
    await act(async () => {
      chatRequests[1].resolve({ list: [], prevCursor: 'round', nextCursor: null });
      chatRequests[2].resolve({ list: [], prevCursor: null, nextCursor: 'round' });
    });
    expect(chatState.dataList).toHaveLength(2);
  });

  it.each(['prev', 'next'] as const)(
    'ignores an older %s page after a complete refresh replaces the window',
    async (direction) => {
      vi.useFakeTimers();
      await render('first');
      await act(async () =>
        requests[0].resolve({
          list: [{ id: 'old-anchor' }],
          prevCursor: direction === 'prev' ? 'old-anchor' : null,
          nextCursor: direction === 'next' ? 'old-anchor' : null
        })
      );
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(requests[1].params.cursor).toBe('old-anchor');

      await act(async () => {
        void state.loadInitData({ refresh: true, scrollWhenFinish: false });
      });
      await resolve(2, 'fresh-record');
      await act(async () =>
        requests[1].resolve({
          list: [{ id: 'stale-page' }],
          prevCursor: 'stale-page',
          nextCursor: 'stale-page'
        })
      );
      expect(state.dataList).toEqual([{ id: 'fresh-record' }]);
      expect(state.hasMorePrev).toBe(false);
      expect(state.hasMoreNext).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(requests).toHaveLength(3);
    }
  );

  it('keeps the latest complete refresh when responses finish in reverse order', async () => {
    await render('first');
    await resolve(0, 'first-record');
    await act(async () => {
      void state.loadInitData({ refresh: true, scrollWhenFinish: false });
      void state.loadInitData({ refresh: true, scrollWhenFinish: false });
    });
    expect(requests).toHaveLength(3);

    await resolve(2, 'fresh-record');
    await act(async () =>
      requests[1].resolve({
        list: [{ id: 'stale-refresh' }],
        prevCursor: 'stale-refresh',
        nextCursor: 'stale-refresh'
      })
    );
    expect(state.dataList).toEqual([{ id: 'fresh-record' }]);
    expect(state.hasMorePrev).toBe(false);
    expect(state.hasMoreNext).toBe(false);
    expect(container.querySelector('[data-loading-overlay]')).toBeNull();
  });

  it('keeps an in-flight page when focusing an already loaded record', async () => {
    vi.useFakeTimers();
    const scrollRef = React.createRef<HTMLDivElement>();
    await render('first', { currentData: { id: 'first-record' }, scrollRef });
    await act(async () =>
      requests[0].resolve({
        list: [{ id: 'first-record' }],
        prevCursor: 'first-record',
        nextCursor: null
      })
    );
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(requests[1].params.cursor).toBe('first-record');

    vi.mocked(scrollRef.current!.scrollTo).mockClear();
    await act(async () => {
      await state.loadInitData();
    });
    expect(requests).toHaveLength(2);
    expect(scrollRef.current!.scrollTo).toHaveBeenCalledOnce();

    await resolve(1, 'previous-record');
    expect(state.dataList).toEqual([{ id: 'previous-record' }, { id: 'first-record' }]);
  });

  it('keeps a loaded record in view when a superseded anchor response arrives', async () => {
    const loaded = { id: 'loaded-record' };
    await render('first', { currentData: loaded });
    await resolve(0, loaded.id);

    await render('first', { currentData: { id: 'other-window' } });
    expect(requests[1]?.params.cursor).toBe('other-window');
    await render('first', { currentData: loaded });
    expect(requests).toHaveLength(2);

    await resolve(1, 'other-window');
    expect(state.dataList).toEqual([loaded]);
  });

  describe('getScrollTarget', () => {
    it.each([
      {
        target: 'the inner preview',
        customTarget: true,
        renderScrollAnchor: true,
        expectedTop: 1171
      },
      {
        target: 'the record when no resolver is supplied',
        customTarget: false,
        renderScrollAnchor: true,
        expectedTop: 400
      },
      {
        target: 'the record when no preview exists',
        customTarget: true,
        renderScrollAnchor: false,
        expectedTop: 400
      }
    ])(
      'uses $target for initial restoration and scrollToItem',
      async ({ customTarget, renderScrollAnchor, expectedTop }) => {
        const scrollRef = React.createRef<HTMLDivElement>();
        const getScrollTarget = vi.fn(getInnerScrollTarget);
        await render('first', {
          currentData: { id: 'first-record' },
          scrollRef,
          renderScrollAnchor,
          getScrollTarget: customTarget ? getScrollTarget : undefined
        });
        const viewport = scrollRef.current!;
        mockScrollPositions(viewport);

        await resolve(0, 'first-record');
        expect(viewport.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: expectedTop });
        const record = state.itemRefs.current.get('first-record')!;
        expect(record.parentElement).toBe(viewport);
        if (customTarget) expect(getScrollTarget).toHaveBeenLastCalledWith(record);
        else expect(getScrollTarget).not.toHaveBeenCalled();

        vi.mocked(viewport.scrollTo).mockClear();
        await act(async () => state.scrollToItem('first-record'));
        expect(viewport.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: expectedTop });
        expect(state.itemRefs.current.get('first-record')).toBe(record);
        expect(requests).toHaveLength(1);
      }
    );

    it('uses the latest resolver without reloading records when the callback changes', async () => {
      const scrollRef = React.createRef<HTMLDivElement>();
      const props = { scrollRef, renderScrollAnchor: true };
      await render('first', props);
      const viewport = scrollRef.current!;
      mockScrollPositions(viewport);
      await resolve(0, 'first-record');
      expect(viewport.scrollTo).toHaveBeenLastCalledWith({ top: 400 });

      const getScrollTarget = vi.fn(getInnerScrollTarget);
      await render('first', { ...props, getScrollTarget });
      vi.mocked(viewport.scrollTo).mockClear();
      await act(async () => state.scrollToItem('first-record'));
      expect(viewport.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 1171 });
      expect(getScrollTarget).toHaveBeenCalledExactlyOnceWith(
        state.itemRefs.current.get('first-record')
      );

      await render('first', props);
      vi.mocked(viewport.scrollTo).mockClear();
      await act(async () => state.scrollToItem('first-record'));
      expect(viewport.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 400 });
      expect(requests).toHaveLength(1);
    });

    it.each(['prev', 'next'] as const)(
      'keeps the %s pagination cursor and scroll compensation when focusing an inner preview',
      async (direction) => {
        vi.useFakeTimers();
        const scrollRef = React.createRef<HTMLDivElement>();
        const getScrollTarget = vi.fn(getInnerScrollTarget);
        await render('first', {
          currentData: { id: 'first-record' },
          scrollRef,
          getScrollTarget,
          renderScrollAnchor: true
        });
        const viewport = scrollRef.current!;
        Object.defineProperties(viewport, {
          scrollHeight: { get: () => (state.itemRefs.current.get('page-record') ? 1900 : 1400) },
          clientHeight: { value: 400 }
        });
        viewport.scrollTop = direction === 'prev' ? 100 : 900;
        await act(async () =>
          requests[0].resolve({
            list: [{ id: 'first-record' }],
            prevCursor: direction === 'prev' ? 'first-record' : null,
            nextCursor: direction === 'next' ? 'first-record' : null
          })
        );
        await act(async () => vi.advanceTimersByTimeAsync(250));
        expect(requests[1].params.cursor).toBe('first-record');

        getScrollTarget.mockClear();
        await act(async () => {
          await state.loadInitData();
        });
        expect(requests).toHaveLength(2);
        expect(getScrollTarget).toHaveBeenCalledExactlyOnceWith(
          state.itemRefs.current.get('first-record')
        );
        getScrollTarget.mockClear();

        await resolve(1, 'page-record');
        await act(async () => vi.advanceTimersByTimeAsync(250));
        const expectedIds =
          direction === 'prev' ? ['page-record', 'first-record'] : ['first-record', 'page-record'];
        expect(state.dataList.map(({ id }) => id)).toEqual(expectedIds);
        expect(viewport.scrollTop).toBe(direction === 'prev' ? 600 : 900);
        expect(getScrollTarget).not.toHaveBeenCalled();
        expect(requests).toHaveLength(2);
      }
    );
  });

  it.each(['prev', 'next'] as const)(
    'commits only the %s cursor when both pages are pending',
    async (first) => {
      await render('thread');
      await act(async () =>
        requests[0].resolve({ list: [{ id: 'b' }], prevCursor: 'before', nextCursor: 'after' })
      );
      await act(async () => {
        void state.scrollProps.linked.prev.load();
        void state.scrollProps.linked.next.load();
      });
      const prev = () =>
        requests[1].resolve({ list: [{ id: 'a' }], prevCursor: 'older', nextCursor: null });
      const next = () =>
        requests[2].resolve({ list: [{ id: 'c' }], prevCursor: null, nextCursor: 'newer' });
      await act(async () => (first === 'prev' ? prev() : next()));
      expect(state).toMatchObject({ hasMorePrev: true, hasMoreNext: true, isLoadingMore: true });
      await act(async () => (first === 'prev' ? next() : prev()));
      expect(state.dataList.map((row) => row.id)).toEqual(['a', 'b', 'c']);
      await act(async () => {
        void state.scrollProps.linked.prev.load();
        void state.scrollProps.linked.next.load();
      });
      expect(requests.slice(1).map((r) => r.params.cursor)).toEqual([
        'before',
        'after',
        'older',
        'newer'
      ]);
      await resolve(3, 'first');
      expect(state).toMatchObject({ hasMorePrev: false, hasMoreNext: true });
      await resolve(4, 'last');
      expect(state).toMatchObject({ hasMorePrev: false, hasMoreNext: false });
    }
  );

  it.each([0, 300])('向前插入前后保留阅读位置，包括请求期间下滚 %i px', async (distance) => {
    vi.useFakeTimers();
    const scrollRef = React.createRef<HTMLDivElement>();
    await render('quotes', { scrollRef });
    await act(async () =>
      requests[0].resolve({ list: [{ id: 'quote' }], prevCursor: 'prev', nextCursor: 'next' })
    );

    const viewport = scrollRef.current!;
    const quote = state.itemRefs.current.get('quote')!;
    // jsdom 不排版，按实际挂载的分块与顶部提示模拟首项位置。
    document.body.append(container);
    Object.defineProperty(quote, 'getClientRects', {
      value: () => [quote.getBoundingClientRect()]
    });
    Object.defineProperty(viewport, 'scrollHeight', {
      get: () => (state.itemRefs.current.get('newer') ? 900 : 0)
    });
    vi.spyOn(quote, 'getBoundingClientRect').mockImplementation(() => {
      const hint = viewport.firstElementChild?.textContent === 'common:is_requesting' ? 27 : 0;
      const inserted = state.itemRefs.current.get('older') ? 500 : 0;
      return new DOMRect(0, hint + inserted - viewport.scrollTop, 320, 100);
    });

    const initialTop = quote.getBoundingClientRect().top;
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(requests[1].params.direction).toBe('next');
    expect(requests[2].params.direction).toBe('prev');
    await resolve(1, 'newer');
    viewport.scrollTop = distance;
    const readingTop = quote.getBoundingClientRect().top;
    await resolve(2, 'older');
    expect(quote.getBoundingClientRect().top).toBe(readingTop);
    expect(readingTop).toBe(initialTop - distance);
  });

  it('keeps local replacement and new anchors when an older pagination request finishes', async () => {
    vi.useFakeTimers();
    await render('first');
    await act(async () =>
      requests[0].resolve({
        list: [{ id: 'old-anchor' }],
        prevCursor: 'old-anchor',
        nextCursor: null
      })
    );
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(requests[1].params.cursor).toBe('old-anchor');

    await act(async () =>
      state.replaceDataList({
        list: [{ id: 'retained-anchor' }],
        prevCursor: 'retained-anchor',
        nextCursor: null
      })
    );
    await act(async () =>
      requests[1].resolve({
        list: [{ id: 'deleted-stale-record' }],
        prevCursor: null,
        nextCursor: null
      })
    );
    expect(state.dataList).toEqual([{ id: 'retained-anchor' }]);
    expect(state.itemRefs.current.get('old-anchor')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(requests[2].params.cursor).toBe('retained-anchor');
    await act(async () =>
      requests[2].resolve({
        list: [{ id: 'previous-record' }],
        prevCursor: null,
        nextCursor: null
      })
    );
    expect(state.dataList).toEqual([{ id: 'previous-record' }, { id: 'retained-anchor' }]);
  });

  it('clears pagination anchors when the complete window is removed locally', async () => {
    vi.useFakeTimers();
    await render('first');
    await resolve(0, 'first-record');
    await act(async () => state.replaceDataList({ list: [], prevCursor: null, nextCursor: null }));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(state.dataList).toEqual([]);
    expect(state.itemRefs.current.get('first-record')).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('loads once on mount and ignores renders with unchanged params', async () => {
    await render('first');
    await render('first');
    expect(requests).toHaveLength(1);
    await resolve(0, 'first-record');
    expect(state.dataList).toEqual([{ id: 'first-record' }]);
  });

  it('loads the new chat before the first request settles and ignores the stale response', async () => {
    await render('first');
    await render('second');
    expect(requests.map(({ params }) => params.chatId)).toEqual(['first', 'second']);

    await resolve(1, 'second-record');
    await resolve(0, 'first-record');
    expect(state.dataList).toEqual([{ id: 'second-record' }]);
  });

  it('clears the previous records when switching after initialization', async () => {
    await render('first');
    await resolve(0, 'first-record');
    await render('second');
    expect(state.dataList).toEqual([]);
    expect(state.response).toBeUndefined();
    expect(requests).toHaveLength(2);
    await resolve(1, 'second-record');
    expect(state.dataList).toEqual([{ id: 'second-record' }]);
  });

  it.each([undefined, false])(
    'leaves initial loading presentation to the outer layout: %s',
    async (renderInitialOverlay) => {
      await render('first', { renderInitialOverlay });
      expect(!!container.querySelector('[data-loading-overlay]')).toBe(
        renderInitialOverlay !== false
      );
      expect(container.textContent).toBe('Composer');
      await resolve(0, 'first-record');
      expect(container.querySelector('[data-loading-overlay]')).toBeNull();

      await render('second', { renderInitialOverlay });
      expect(!!container.querySelector('[data-loading-overlay]')).toBe(
        renderInitialOverlay !== false
      );
      await resolve(1, 'second-record');
      expect(container.querySelector('[data-loading-overlay]')).toBeNull();
    }
  );

  it('keeps the overlay outside the viewport and preserves its ref, draft and scroll position across refreshes', async () => {
    const scrollRef = React.createRef<HTMLDivElement>();
    const scrollTargets: EventTarget[] = [];
    const onScroll = vi.fn((event: React.UIEvent<HTMLDivElement>) => {
      scrollTargets.push(event.currentTarget);
    });
    await render('first', { scrollRef, onScroll });

    const viewport = scrollRef.current!;
    const draft = container.querySelector('input')!;
    const shell = container.querySelector('#scroll-shell');
    expect(viewport.id).toBe('scroll-viewport');
    expect(viewport.parentElement).toBe(shell);
    expect(viewport.getAttribute('data-overflow')).toBe('auto');
    expect(shell?.getAttribute('data-overflow')).toBe('hidden');
    expect(container.querySelector('[data-loading-overlay]')?.parentElement).toBe(shell);
    viewport.scrollTop = 300;
    draft.value = 'unsaved draft';

    await resolve(0, 'first-record');

    expect(scrollRef.current).toBe(viewport);
    expect(container.querySelector('input')).toBe(draft);
    expect(draft.value).toBe('unsaved draft');
    expect(viewport.scrollTop).toBe(300);
    expect(container.querySelector('[data-loading-overlay]')).toBeNull();

    await act(async () => {
      void state.loadInitData({ refresh: true, scrollWhenFinish: false });
    });
    const overlay = container.querySelector('[data-loading-overlay]');
    expect(overlay?.parentElement).toBe(shell);
    expect(viewport.contains(overlay)).toBe(false);
    expect(scrollRef.current).toBe(viewport);
    await resolve(1, 'refreshed-record');
    expect(scrollRef.current).toBe(viewport);
    expect(viewport.scrollTop).toBe(300);
    expect(draft.value).toBe('unsaved draft');
    await act(async () => viewport.dispatchEvent(new Event('scroll')));
    expect(onScroll).toHaveBeenCalledOnce();
    expect(scrollTargets).toEqual([viewport]);
  });

  it('exposes append loading separately from initialization and clears the request text', async () => {
    vi.useFakeTimers();
    const scrollRef = React.createRef<HTMLDivElement>();
    await render('first', { scrollRef });
    expect(container.querySelector('[data-loading-overlay]')).not.toBeNull();
    await act(async () =>
      requests[0].resolve({
        list: [{ id: 'first-record' }],
        prevCursor: null,
        nextCursor: 'first-record'
      })
    );
    const viewport = scrollRef.current!;
    viewport.scrollTop = 300;
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(requests[1].params.cursor).toBe('first-record');
    expect(state.isLoading).toBe(true);
    expect(state.isInitialLoading).toBe(false);
    expect(state.isLoadingMore).toBe(true);
    expect(container.querySelector('[data-loading-overlay]')).toBeNull();
    expect(container.textContent).toContain('common:is_requesting');

    await resolve(1, 'next-record');
    expect(state.dataList).toEqual([{ id: 'first-record' }, { id: 'next-record' }]);
    expect(container.textContent).not.toContain('common:is_requesting');
    expect(state.isLoadingMore).toBe(false);
  });
});

describe('useLinkedScroll concurrency', () => {
  it('preserves the opposite cursor after prepending and aborts both directions on query change', async () => {
    const root = createRoot(document.createElement('div'));
    const api = vi
      .fn()
      .mockResolvedValueOnce({ list: ['b'], prevCursor: 'before', nextCursor: 'after' })
      .mockResolvedValueOnce({ list: ['a'], prevCursor: 'older', nextCursor: null })
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ list: ['c'], prevCursor: null, nextCursor: null });
    let state!: ReturnType<typeof useLinkedScroll<string, string>>;
    function Thread({ id }: { id: string }) {
      const current = useLinkedScroll<string, string>(api, {
        queryKey: id,
        getItemId: (item) => item
      });
      React.useEffect(() => {
        state = current;
      });
      return null;
    }
    await act(async () => root.render(React.createElement(Thread, { id: 'one' })));
    await act(async () => {
      await state.scrollProps.linked.prev.load();
    });
    expect(state.dataList).toEqual(['a', 'b']);
    await act(async () => {
      void state.scrollProps.linked.next.load();
      void state.scrollProps.linked.prev.load();
      void state.scrollProps.linked.prev.load();
    });
    expect(api.mock.calls.map(([p]) => p.cursor)).toEqual([undefined, 'before', 'after', 'older']);
    const controllers = api.mock.calls.slice(2).map(([, controller]) => controller);
    expect(controllers[0]).not.toBe(controllers[1]);
    expect(controllers.every((c) => !c.signal.aborted)).toBe(true);
    await act(async () => root.render(React.createElement(Thread, { id: 'two' })));
    expect(controllers.every((c) => c.signal.aborted)).toBe(true);
    expect(state.dataList).toEqual(['c']);
    await act(async () => root.unmount());
  });
});
