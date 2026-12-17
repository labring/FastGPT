import { beforeEach, describe, expect, it, vi } from 'vitest';

type EffectEntry = {
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
};

const hookRuntime = vi.hoisted(() => ({
  cursor: 0,
  refs: [] as Array<{ current: unknown }>,
  callbacks: [] as Array<{ deps?: readonly unknown[]; fn: unknown }>,
  effects: [] as EffectEntry[],
  pendingEffects: [] as Array<{
    index: number;
    effect: () => void | (() => void);
    deps?: readonly unknown[];
  }>
}));

const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]) => {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((item, idx) => !Object.is(item, next[idx]));
};

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef: <T>(initialValue: T) => {
      const idx = hookRuntime.cursor++;
      if (!hookRuntime.refs[idx]) {
        hookRuntime.refs[idx] = { current: initialValue };
      }
      return hookRuntime.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookRuntime.cursor++;
      const prev = hookRuntime.callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookRuntime.callbacks[idx] = { deps, fn };
      }
      return hookRuntime.callbacks[idx].fn as T;
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookRuntime.cursor++;
      const prev = hookRuntime.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookRuntime.pendingEffects.push({ index: idx, effect, deps });
      }
    }
  };
});

import { useMediaSegmentAutoFollow } from '@/components/core/dataset/MediaSegmentPlayer/useMediaSegmentAutoFollow';

type FollowParams = Parameters<typeof useMediaSegmentAutoFollow>[0];

const createFakeScrollContainer = () => {
  const listeners = new Map<string, Set<EventListener>>();
  const scrollTo = vi.fn();
  const container = {
    scrollTop: 0,
    clientWidth: 400,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0 }),
    scrollTo,
    addEventListener: (type: string, listener: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent: (event: Event) => {
      listeners.get(event.type)?.forEach((fn) => fn(event));
      return true;
    }
  };
  return { container, scrollTo };
};

const createFakeItemElement = (top: number) => ({
  getBoundingClientRect: () => ({ top })
});

const renderFollowHook = (params: FollowParams) => {
  hookRuntime.cursor = 0;
  hookRuntime.pendingEffects = [];
  const result = useMediaSegmentAutoFollow(params);
  for (const pending of hookRuntime.pendingEffects) {
    hookRuntime.effects[pending.index]?.cleanup?.();
    const cleanup = pending.effect();
    hookRuntime.effects[pending.index] = { deps: pending.deps, cleanup };
  }
  return result;
};

describe('useMediaSegmentAutoFollow cross-page pagination', () => {
  beforeEach(() => {
    hookRuntime.effects.forEach((entry) => entry?.cleanup?.());
    hookRuntime.cursor = 0;
    hookRuntime.refs = [];
    hookRuntime.callbacks = [];
    hookRuntime.effects = [];
    hookRuntime.pendingEffects = [];
  });

  it('loads missing pages and scrolls to target segment on cross-page click', () => {
    const { container, scrollTo } = createFakeScrollContainer();
    const renderedItems = new Map<string, ReturnType<typeof createFakeItemElement>>();
    for (let i = 1; i <= 20; i++) {
      renderedItems.set(`seg-${i}`, createFakeItemElement((i - 1) * 100));
    }
    const ensureSegmentLoaded = vi.fn();
    const containerRef = { current: container };
    const getItemElement = (id: string) => renderedItems.get(id);

    const controls = renderFollowHook({
      scrollContainerRef: containerRef,
      getItemElement,
      enabled: true,
      isPlaying: false,
      activeSegmentId: 'seg-1',
      resetKey: 'col-1',
      ensureSegmentLoaded,
      loadedItemCount: 20
    });

    // 仅渲染前 20 项时点击第 35 段：触发按需翻页，未出现 DOM 前不误滚。
    controls.resumeFollowAndScrollToTop('seg-35');
    expect(ensureSegmentLoaded).toHaveBeenCalledWith('seg-35');
    expect(scrollTo).not.toHaveBeenCalled();

    // 模拟第 2 页（21..40）加载并渲染完成。
    for (let i = 21; i <= 40; i++) {
      renderedItems.set(`seg-${i}`, createFakeItemElement((i - 1) * 100));
    }
    renderFollowHook({
      scrollContainerRef: containerRef,
      getItemElement,
      enabled: true,
      isPlaying: false,
      activeSegmentId: 'seg-35',
      resetKey: 'col-1',
      ensureSegmentLoaded,
      loadedItemCount: 40
    });

    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 3400, behavior: 'smooth' });
  });

  it('auto-loads next page during continuous playback and aborts pending scroll when user manually scrolls', () => {
    const { container, scrollTo } = createFakeScrollContainer();
    const renderedItems = new Map<string, ReturnType<typeof createFakeItemElement>>();
    for (let i = 1; i <= 20; i++) {
      renderedItems.set(`seg-${i}`, createFakeItemElement((i - 1) * 100));
    }
    const ensureSegmentLoaded = vi.fn();
    const containerRef = { current: container };
    const getItemElement = (id: string) => renderedItems.get(id);

    renderFollowHook({
      scrollContainerRef: containerRef,
      getItemElement,
      enabled: true,
      isPlaying: true,
      activeSegmentId: 'seg-20',
      resetKey: 'col-1',
      ensureSegmentLoaded,
      loadedItemCount: 20
    });
    scrollTo.mockClear();

    // 连续播放跨到第 21 段（尚未渲染）：请求翻页。
    renderFollowHook({
      scrollContainerRef: containerRef,
      getItemElement,
      enabled: true,
      isPlaying: true,
      activeSegmentId: 'seg-21',
      resetKey: 'col-1',
      ensureSegmentLoaded,
      loadedItemCount: 20
    });
    expect(ensureSegmentLoaded).toHaveBeenCalledWith('seg-21');
    expect(scrollTo).not.toHaveBeenCalled();

    // 翻页尚未返回前用户手动滚轮打断跟随：翻页落盘后不得再抢占滚动位置。
    container.dispatchEvent(new Event('wheel'));
    for (let i = 21; i <= 40; i++) {
      renderedItems.set(`seg-${i}`, createFakeItemElement((i - 1) * 100));
    }
    renderFollowHook({
      scrollContainerRef: containerRef,
      getItemElement,
      enabled: true,
      isPlaying: true,
      activeSegmentId: 'seg-21',
      resetKey: 'col-1',
      ensureSegmentLoaded,
      loadedItemCount: 40
    });
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
