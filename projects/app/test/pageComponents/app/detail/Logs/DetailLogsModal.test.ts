/* eslint-disable react/no-children-prop -- mock Provider 需要显式透传 children。 */
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getInitChatInfo } from '@/web/core/chat/api';

const mocks = vi.hoisted(() => ({
  getInitChatInfo: vi.fn(),
  onTriggerRefresh: undefined as (() => void) | undefined
}));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@/web/core/chat/api', () => ({ getInitChatInfo: mocks.getInitChatInfo }));
vi.mock('@fastgpt/web/hooks/useRequest', async () => {
  const { useEffect, useRef, useState } = await import('react');
  return {
    useRequest: (fn: any, options: any = {}) => {
      const [data, setData] = useState();
      const latest = useRef({ fn, options });
      latest.current = { fn, options };
      const refreshKey = options.refreshDeps?.join(':');
      useEffect(() => {
        if (latest.current.options.manual !== false) return;
        void Promise.resolve()
          .then(() => latest.current.fn())
          .then((res) => setData(res))
          .catch((err) => latest.current.options.onError?.(err));
      }, [refreshKey]);
      return { data };
    }
  };
});
vi.mock('next/dynamic', async () => {
  const React = await import('react');
  return {
    default: () =>
      function DynamicStub({ onTriggerRefresh }: { onTriggerRefresh?: () => void }) {
        mocks.onTriggerRefresh = onTriggerRefresh;
        return React.createElement('div', { 'data-testid': 'chat-box-stub' });
      }
  };
});
vi.mock('@/web/core/chat/context/chatItemContext', async () => {
  const React = await import('react');
  return {
    default: ({ children }: any) => React.createElement(React.Fragment, null, children),
    ChatItemContext: {}
  };
});
vi.mock('@/web/core/chat/context/chatRecordContext', async () => {
  const React = await import('react');
  return {
    default: ({ children }: any) => React.createElement(React.Fragment, null, children),
    ChatRecordContext: {}
  };
});
vi.mock('use-context-selector', () => ({
  useContextSelector: (_ctx: any, selector: any) =>
    selector({
      resetVariables: () => {},
      setChatBoxData: () => {},
      pluginRunTab: 'input',
      setPluginRunTab: () => {},
      datasetCiteData: undefined,
      setCiteModalData: () => {},
      chatRecords: []
    })
}));
vi.mock('@/pageComponents/chat/ChatQuoteList', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/Logs/FeedbackTypeFilter', () => ({
  DetailLogsModalFeedbackTypeFilter: () => null
}));
vi.mock('@/pageComponents/chat/SandboxEditor/hook', () => ({
  useSandboxStatus: () => ({ SandboxEntryIcon: () => null }),
  useSandboxEditor: () => ({ SandboxEditorModal: () => null, onOpenSandboxModal: () => {} })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', async () => {
  const React = await import('react');
  return {
    default: ({ children }: any) => React.createElement(React.Fragment, null, children)
  };
});

describe('DetailLogsModal refresh notification', () => {
  let DetailLogsModal: typeof import('@/pageComponents/app/detail/Logs/DetailLogsModal').default;
  let ChakraProvider: typeof import('@chakra-ui/react').ChakraProvider;
  let dom: JSDOM;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://fastgpt.test',
      pretendToBeVisual: true
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('SVGElement', dom.window.SVGElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    dom.window.matchMedia = vi.fn(() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {}
    })) as any;

    vi.clearAllMocks();
    mocks.onTriggerRefresh = undefined;
    vi.mocked(getInitChatInfo).mockResolvedValue({
      title: 'Test Chat',
      variables: {},
      app: { type: 'simple', chatConfig: { variables: [] } }
    } as any);

    ChakraProvider = (await import('@chakra-ui/react')).ChakraProvider;
    DetailLogsModal = (await import('@/pageComponents/app/detail/Logs/DetailLogsModal')).default;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  const renderModal = async ({
    onClose,
    onRefreshLog
  }: {
    onClose: () => void;
    onRefreshLog: () => void;
  }) => {
    await act(async () => {
      root.render(
        React.createElement(ChakraProvider, {
          children: React.createElement(DetailLogsModal, {
            appId: 'app-1',
            chatId: 'chat-1',
            onClose,
            onRefreshLog
          })
        })
      );
      await Promise.resolve();
    });
  };

  const clickClose = async () => {
    const closeButton = container.querySelector('button[aria-label="common:Close"]');
    expect(closeButton).toBeTruthy();
    await act(async () => {
      closeButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  it('does not trigger row refresh when closed without mutations', async () => {
    const onClose = vi.fn();
    const onRefreshLog = vi.fn();
    await renderModal({ onClose, onRefreshLog });

    await clickClose();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRefreshLog).not.toHaveBeenCalled();
  });

  it('coalesces mutations while open and refreshes once on close', async () => {
    const onClose = vi.fn();
    const onRefreshLog = vi.fn();
    await renderModal({ onClose, onRefreshLog });

    expect(mocks.onTriggerRefresh).toBeTypeOf('function');
    mocks.onTriggerRefresh!();
    mocks.onTriggerRefresh!();
    expect(onRefreshLog).not.toHaveBeenCalled();

    await clickClose();
    await clickClose();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRefreshLog).toHaveBeenCalledTimes(1);
  });

  it('still refreshes the row if an in-flight mutation finishes after closing', async () => {
    const onClose = vi.fn();
    const onRefreshLog = vi.fn();
    await renderModal({ onClose, onRefreshLog });

    const triggerRefresh = mocks.onTriggerRefresh!;
    await clickClose();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRefreshLog).not.toHaveBeenCalled();

    triggerRefresh();
    expect(onRefreshLog).toHaveBeenCalledTimes(1);
  });

  it('closes without triggering row refresh when loading chat detail fails', async () => {
    vi.mocked(getInitChatInfo).mockRejectedValueOnce(new Error('not found'));
    const onClose = vi.fn();
    const onRefreshLog = vi.fn();
    await renderModal({ onClose, onRefreshLog });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRefreshLog).not.toHaveBeenCalled();
  });
});
