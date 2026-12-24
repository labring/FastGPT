import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useMemoizedFn, useThrottleFn } from 'ahooks';
import { isChatScrollAtBottom, shouldShowChatScrollToBottomButton } from '../utils/scrollUtils';

/**
 * 管理 ChatBox 的滚动容器和生成中跟随底部逻辑。
 *
 * 这个 hook 只提供滚动能力，不决定哪些业务时机要滚动。records loaded、发送消息、
 * 恢复生成、问题引导等流程仍由调用方判断时机后调用 `autoScrollToBottom` 或
 * `generatingScroll`。
 *
 * 输出约定：
 * - `ScrollContainerRef` 绑定到聊天记录滚动容器。
 * - `scrollToBottom` 用于用户明确要求滚到底部，支持 smooth/auto 和延迟。
 * - `autoScrollToBottom` 在存在阅读锚点时改为一次定位，随后保留用户的阅读位置。
 * - `generatingScroll` 用于流式生成中根据用户意图跟随底部，避免打断用户查看历史。
 * - `isScrollAtBottom` 只描述当前滚动位置。
 * - `isScrollToBottomButtonVisible` 只在用户主动离开底部后展示，避免流式内容追加或图片
 *   加载造成瞬时距离变化时按钮闪烁。
 *
 * 关键边界：
 * - `scrollToBottom` 保留 DOM 未挂载时的延迟重试，因为 ChatBox 有动态加载记录、
 *   home/chat 分支切换和恢复生成占位消息，调用时机可能早于滚动容器真实出现。
 * - 用户主动向上滚动后，当前轮生成不再自动吸附底部；滚回底部或显式点击回到底部后恢复。
 * - 内容高度变化时只看 `shouldFollowGeneratingRef`，不再用底部距离反推吸底意图，避免图片加载等
 *   异步撑高内容时丢失吸底。
 * - 带 `data-chat-scroll-anchor` 的内容优先从顶部阅读；标记值变化代表新方案，自动滚动
 *   和尺寸补偿都遵循该约定，用户主动回到底部仍然有效。
 */
export const useChatScroll = ({ hasMoreNext = false } = {}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef(0);
  const shouldFollowGeneratingRef = useRef(true);
  const positionedAnchorRef = useRef<{ element: HTMLElement; key: string | null }>();
  const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(null);
  const ScrollContainerRef = useMemo(
    () =>
      ({
        get current() {
          return scrollContainerRef.current;
        },
        set current(container: HTMLDivElement | null) {
          if (scrollContainerRef.current === container) return;
          scrollContainerRef.current = container;
          setScrollContainer(container);
        }
      }) as MutableRefObject<HTMLDivElement | null>,
    []
  );
  const [isScrollAtBottom, setIsScrollAtBottom] = useState(true);
  const [isScrollToBottomButtonVisible, setIsScrollToBottomButtonVisible] = useState(false);

  /**
   * 同步用户是否已经滚动到底部。
   *
   * 这个状态只服务 UI 提示，不参与生成中的自动贴底逻辑，避免额外状态改变影响流式
   * token 的滚动节奏。没有可滚动内容时视为已经在底部，因此不会展示回到底部按钮。
   */
  const syncScrollAtBottom = useMemoizedFn(
    ({ fromScroll = false }: { fromScroll?: boolean } = {}) => {
      const container = scrollContainerRef.current;
      if (!container) {
        shouldFollowGeneratingRef.current = true;
        lastScrollTopRef.current = 0;
        setIsScrollAtBottom(true);
        setIsScrollToBottomButtonVisible(false);
        return;
      }

      const scrollState = {
        scrollTop: container.scrollTop,
        clientHeight: container.clientHeight,
        scrollHeight: container.scrollHeight
      };
      const nextIsScrollAtBottom = isChatScrollAtBottom(scrollState);

      // 历史窗口底部还有下一页，追加记录时保留阅读位置。只有对话末尾才恢复跟随。
      if (hasMoreNext) {
        shouldFollowGeneratingRef.current = false;
      } else if (nextIsScrollAtBottom) {
        shouldFollowGeneratingRef.current = true;
      } else if (fromScroll && container.scrollTop < lastScrollTopRef.current - 1) {
        shouldFollowGeneratingRef.current = false;
      }
      lastScrollTopRef.current = container.scrollTop;

      setIsScrollAtBottom(nextIsScrollAtBottom);
      setIsScrollToBottomButtonVisible(
        !nextIsScrollAtBottom &&
          shouldShowChatScrollToBottomButton({
            ...scrollState,
            userHasLeftBottom: !shouldFollowGeneratingRef.current
          })
      );
    }
  );

  /** 每个阅读锚点只定位一次，后续内容渲染不再抢占用户的滚动位置。 */
  const syncScrollAnchor = useMemoizedFn(({ position = true }: { position?: boolean } = {}) => {
    const container = scrollContainerRef.current;
    const anchor = container?.querySelector<HTMLElement>('[data-chat-scroll-anchor]');
    if (!container || !anchor) {
      positionedAnchorRef.current = undefined;
      return false;
    }

    const key = anchor.getAttribute('data-chat-scroll-anchor');
    const previous = positionedAnchorRef.current;
    positionedAnchorRef.current = { element: anchor, key };
    if (position && (previous?.element !== anchor || previous?.key !== key)) {
      shouldFollowGeneratingRef.current = false;
      container.scrollTo({
        top:
          container.scrollTop +
          anchor.getBoundingClientRect().top -
          container.getBoundingClientRect().top -
          container.clientTop,
        behavior: 'auto'
      });
    }
    return true;
  });

  /**
   * 内容尺寸变化后的吸底补偿。
   *
   * 图片加载、代码块渲染和 Markdown 重排都会在用户没有滚动的情况下改变 scrollHeight；
   * 只要用户意图仍是吸底，就直接补滚到底部。若用户已主动上滚，`shouldFollowGeneratingRef`
   * 为 false，不会打断阅读历史。
   */
  const syncAfterContentChange = useMemoizedFn(() => {
    if (syncScrollAnchor()) {
      syncScrollAtBottom();
      return;
    }
    syncScrollAtBottom();
    if (!shouldFollowGeneratingRef.current) return;

    const container = scrollContainerRef.current;
    if (!container) return;

    container.scrollTo({
      top: container.scrollHeight,
      behavior: 'auto'
    });
    syncScrollAtBottom();
  });

  /**
   * 调度到底部的滚动；自动请求执行时重新检查锚点，避免旧延迟回调覆盖新方案的位置。
   *
   * `delay` 用于等待 React 渲染新消息或新高度；内部 `runScroll` 的二次重试用于等待
   * scroll 容器挂载完成。这里不把失败暴露给调用方，因为原 ChatBox 行为就是尽力滚动。
   */
  const scheduleScrollToBottom = useMemoizedFn(
    ({
      behavior,
      delay,
      automatic
    }: {
      behavior: 'smooth' | 'auto';
      delay: number;
      automatic: boolean;
    }) => {
      const runScroll = () => {
        if (!scrollContainerRef.current) {
          setTimeout(runScroll, 500);
          return;
        }

        if (automatic && syncScrollAnchor()) {
          syncScrollAtBottom();
          return;
        }
        // 用户显式回到底部时仅记录当前锚点，避免后续自动请求再次把同一方案拉回顶部。
        if (!automatic) syncScrollAnchor({ position: false });
        shouldFollowGeneratingRef.current = true;
        scrollContainerRef.current.scrollTo({
          top: scrollContainerRef.current.scrollHeight,
          behavior
        });
        syncScrollAtBottom();
      };

      setTimeout(() => {
        runScroll();
      }, delay);
    }
  );

  const scrollToBottom = useMemoizedFn((behavior: 'smooth' | 'auto' = 'smooth', delay = 0) => {
    scheduleScrollToBottom({ behavior, delay, automatic: false });
  });
  const autoScrollToBottom = useMemoizedFn((behavior: 'smooth' | 'auto' = 'smooth', delay = 0) => {
    scheduleScrollToBottom({ behavior, delay, automatic: true });
  });

  const { run: generatingScroll } = useThrottleFn(
    (force?: boolean) => {
      if (!scrollContainerRef.current) return;
      if (syncScrollAnchor()) {
        syncScrollAtBottom();
        return;
      }
      if (!shouldFollowGeneratingRef.current && !force) return;

      autoScrollToBottom('auto');
    },
    {
      wait: 100
    }
  );

  useEffect(() => {
    const container = scrollContainer;
    if (!container) {
      syncScrollAtBottom();
      return;
    }

    syncScrollAnchor();
    syncScrollAtBottom();
    const handleScroll = () => syncScrollAtBottom({ fromScroll: true });
    const handleResize = () => syncAfterContentChange();

    container.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleResize);

    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            syncAfterContentChange();
          });
    resizeObserver?.observe(container);

    const mutationObserver =
      typeof MutationObserver === 'undefined'
        ? undefined
        : new MutationObserver(() => {
            syncAfterContentChange();
          });
    mutationObserver?.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-chat-scroll-anchor']
    });

    return () => {
      container.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleResize);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [scrollContainer, syncAfterContentChange, syncScrollAnchor, syncScrollAtBottom]);

  return {
    ScrollContainerRef,
    scrollToBottom,
    autoScrollToBottom,
    generatingScroll,
    isScrollAtBottom,
    isScrollToBottomButtonVisible
  };
};
