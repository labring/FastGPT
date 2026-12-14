import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  LogFeedbackChange,
  TrackLogFeedback
} from '@/components/core/chat/ChatContainer/context/chatFeedbackContext';
import { getInitChatInfo } from '@/web/core/chat/api';
import { getFeedbackRecordIds } from '@/web/core/chat/feedback/api';

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));
vi.mock('@/web/core/chat/api', () => ({ getInitChatInfo: vi.fn() }));
vi.mock('@/web/core/chat/feedback/api', () => ({ getFeedbackRecordIds: vi.fn() }));
vi.mock('@/pageComponents/chat/ChatQuoteList', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/SandboxEditor/hook', () => ({
  useSandboxEditor: () => ({ SandboxEditorModal: () => null }),
  useSandboxStatus: () => ({ SandboxEntryIcon: () => null })
}));
vi.mock('@/web/core/chat/context/chatItemContext', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    ChatItemContext: createContext({ resetVariables: vi.fn(), setChatBoxData: vi.fn() }),
    default: ({ children }: React.PropsWithChildren) => children
  };
});
vi.mock('@/web/core/chat/context/chatRecordContext', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    ChatRecordContext: createContext({ chatRecords: [] }),
    default: ({
      children,
      feedbackRecordId
    }: React.PropsWithChildren<{ feedbackRecordId?: string }>) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement('output', { 'data-record-anchor': true }, feedbackRecordId),
        children
      )
  };
});
const target = { appId: 'app-1', chatId: 'chat-1' };
const orderedIds = ['first', 'middle', 'last'];
const readChange = (dataId: string, isRead: boolean): LogFeedbackChange => ({
  type: 'read',
  record: { dataId, userGoodFeedback: 'yes' },
  isRead
});
const saveRead = vi.hoisted(() =>
  vi.fn<(dataId: string, isRead: boolean) => Promise<LogFeedbackChange>>()
);

// 聊天反馈提供者有独立用例，这里通过同一个保存入口控制确认时序。
vi.mock('next/dynamic', () => ({
  default:
    () =>
    ({ trackLogFeedback }: { trackLogFeedback: TrackLogFeedback }) =>
      orderedIds.map((dataId) =>
        React.createElement(
          'button',
          { key: dataId, onClick: () => trackLogFeedback(saveRead(dataId, dataId !== 'first')) },
          `toggle-${dataId}`
        )
      )
}));

describe('DetailLogsModal feedback navigation and close', () => {
  let dom: JSDOM;
  let root: Root;
  const onClose = vi.fn();

  beforeEach(() => {
    dom = new JSDOM('<div id="root"></div>', {
      url: 'https://fastgpt.test',
      pretendToBeVisual: true
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('SVGElement', dom.window.SVGElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.resetAllMocks();
    vi.mocked(getInitChatInfo).mockResolvedValue({
      ...target,
      title: 'Log detail',
      app: { name: 'App', type: AppTypeEnum.simple, intro: '', pluginInputs: [] }
    });
    vi.mocked(getFeedbackRecordIds).mockImplementation(async ({ unreadOnly }) => {
      const dataIds = unreadOnly ? ['middle', 'last'] : orderedIds;
      return { dataIds, total: dataIds.length };
    });
    saveRead.mockImplementation(async (dataId, isRead) => readChange(dataId, isRead));
    root = createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  const render = async () => {
    const { ChakraProvider } = await import('@chakra-ui/react');
    const { default: DetailLogsModal } =
      await import('@/pageComponents/app/detail/Logs/DetailLogsModal');
    await act(async () =>
      root.render(
        React.createElement(
          ChakraProvider,
          {},
          React.createElement(DetailLogsModal, { ...target, onClose })
        )
      )
    );
  };
  const click = async (label: string) => {
    const button = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === label || button.getAttribute('aria-label') === label
    );
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };
  const expectPosition = (position: string, dataId: string) => {
    expect(document.body.textContent).toContain(position);
    expect(document.querySelector('[data-record-anchor]')?.textContent).toBe(dataId);
  };
  const selectFeedback = async () => {
    await click('app:logs_keys_feedback');
    await click('app:logs_has_any_feedback');
  };

  it('moves after the read is confirmed and restores unread feedback in message order', async () => {
    await render();
    await selectFeedback();
    await click('app:logs_unread_only');
    expectPosition('2/2', 'last');
    vi.mocked(getFeedbackRecordIds).mockClear();

    const save = Promise.withResolvers<LogFeedbackChange>();
    saveRead.mockReturnValueOnce(save.promise);
    await click('toggle-last');
    expectPosition('2/2', 'last');
    await act(async () => save.resolve(readChange('last', true)));
    expectPosition('1/1', 'middle');

    await click('toggle-first');
    expectPosition('2/2', 'middle');
    await click('chat:Previous');
    expectPosition('1/2', 'first');
    expect(getFeedbackRecordIds).not.toHaveBeenCalled();
  });

  it('applies a confirmed read to an older unread response that arrives later', async () => {
    await render();
    await selectFeedback();
    const unread = Promise.withResolvers<Awaited<ReturnType<typeof getFeedbackRecordIds>>>();
    vi.mocked(getFeedbackRecordIds).mockImplementation(({ unreadOnly }) =>
      unreadOnly
        ? unread.promise
        : Promise.resolve({ dataIds: orderedIds, total: orderedIds.length })
    );
    await click('app:logs_unread_only');
    await click('toggle-last');
    await act(async () => unread.resolve({ dataIds: ['middle', 'last'], total: 2 }));
    expectPosition('1/1', 'middle');
  });

  it.each(['confirmed', 'pending'])(
    'passes the %s save to the list when initialization fails',
    async (status) => {
      const init = Promise.withResolvers<Awaited<ReturnType<typeof getInitChatInfo>>>();
      const save = Promise.withResolvers<LogFeedbackChange>();
      vi.mocked(getInitChatInfo).mockReturnValueOnce(init.promise);
      saveRead.mockReturnValueOnce(save.promise);
      await render();
      await click('toggle-last');
      if (status === 'confirmed') await act(async () => save.resolve(readChange('last', true)));

      await act(async () => init.reject(new Error('Initialization failed')));
      if (status === 'pending') {
        expect(onClose).not.toHaveBeenCalled();
        await click('common:Close');
        await act(async () => save.resolve(readChange('last', true)));
      }

      expect(onClose).toHaveBeenCalledExactlyOnceWith([
        { type: 'read', record: { dataId: 'last', userGoodFeedback: 'yes' }, isRead: true }
      ]);
    }
  );
});
