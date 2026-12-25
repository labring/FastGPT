import { beforeEach, describe, expect, it, vi } from 'vitest';

const hookRuntime = vi.hoisted(() => ({
  cursor: 0,
  refs: [] as Array<{ current: unknown }>,
  callbacks: [] as Array<{ deps?: readonly unknown[]; fn: unknown }>,
  effects: [] as Array<{ deps?: readonly unknown[]; cleanup?: (() => void) | void }>,
  pendingEffects: [] as Array<{
    index: number;
    effect: () => void | (() => void);
    deps?: readonly unknown[];
  }>
}));

const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]) =>
  !prev ||
  !next ||
  prev.length !== next.length ||
  prev.some((item, i) => !Object.is(item, next[i]));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef: <T>(initialValue: T) => {
      const idx = hookRuntime.cursor++;
      return (hookRuntime.refs[idx] ??= { current: initialValue }) as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookRuntime.cursor++;
      const prev = hookRuntime.callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) hookRuntime.callbacks[idx] = { deps, fn };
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

const createFollowHarness = () => {
  const listeners = new Map<string, Set<EventListener>>();
  const scrollTo = vi.fn();
  const container = {
    scrollTop: 0,
    clientWidth: 400,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0 }),
    scrollTo,
    addEventListener: (type: string, fn: EventListener) => {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: Event) => {
      listeners.get(event.type)?.forEach((fn) => fn(event));
      return true;
    }
  };
  const renderedItems = new Map<string, { getBoundingClientRect: () => { top: number } }>();
  const ensureSegmentLoaded = vi.fn();
  const containerRef = { current: container };

  const loadRange = (from: number, to: number) => {
    for (let i = from; i <= to; i++) {
      renderedItems.set(`seg-${i}`, { getBoundingClientRect: () => ({ top: (i - 1) * 100 }) });
    }
  };

  const render = (overrides: Partial<FollowParams> = {}) => {
    hookRuntime.cursor = 0;
    hookRuntime.pendingEffects = [];
    const result = useMediaSegmentAutoFollow({
      scrollContainerRef: containerRef,
      getItemElement: (id) => renderedItems.get(id),
      enabled: true,
      isPlaying: false,
      activeSegmentId: 'seg-1',
      resetKey: 'col-1',
      ensureSegmentLoaded,
      loadedItemCount: renderedItems.size,
      ...overrides
    });
    for (const pending of hookRuntime.pendingEffects) {
      hookRuntime.effects[pending.index]?.cleanup?.();
      hookRuntime.effects[pending.index] = { deps: pending.deps, cleanup: pending.effect() };
    }
    return result;
  };

  loadRange(1, 20);
  return { container, scrollTo, ensureSegmentLoaded, loadRange, render };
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
    const { scrollTo, ensureSegmentLoaded, loadRange, render } = createFollowHarness();
    const controls = render();

    controls.resumeFollowAndScrollToTop('seg-35');
    expect(ensureSegmentLoaded).toHaveBeenCalledWith('seg-35');
    expect(scrollTo).not.toHaveBeenCalled();

    loadRange(21, 40);
    render({ activeSegmentId: 'seg-35' });
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 3400, behavior: 'smooth' });
  });

  it('auto-loads next page during playback and aborts pending scroll after manual user scroll', () => {
    const { container, scrollTo, ensureSegmentLoaded, loadRange, render } = createFollowHarness();
    render({ isPlaying: true, activeSegmentId: 'seg-20' });
    scrollTo.mockClear();

    render({ isPlaying: true, activeSegmentId: 'seg-21' });
    expect(ensureSegmentLoaded).toHaveBeenCalledWith('seg-21');
    expect(scrollTo).not.toHaveBeenCalled();

    container.dispatchEvent(new Event('wheel'));
    loadRange(21, 40);
    render({ isPlaying: true, activeSegmentId: 'seg-21' });
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
