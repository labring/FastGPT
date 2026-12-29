import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLogKeys, searchAppChatLogs } from '@/web/core/app/api/log';
import { batchDeleteChatHistories } from '@/web/core/chat/history/api';

const translate = vi.hoisted(() => vi.fn((key: string) => key));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: translate, i18n: {} }) }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: translate, i18n: {} })
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/web/core/chat/feedback/api', () => ({ getFeedbackRecordIds: vi.fn() }));
vi.mock('@/web/core/chat/history/api', () => ({ batchDeleteChatHistories: vi.fn() }));
vi.mock('ahooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ahooks')>()),
  useDebounce: <T>(value: T) => value
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: {} })
}));
vi.mock('@/pageComponents/app/detail/context', () => ({ AppContext: {} }));
vi.mock('use-context-selector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('use-context-selector')>()),
  useContextSelector: () => 'App'
}));
vi.mock('@/web/common/system/useExportDownload', () => ({ useExportDownload: () => vi.fn() }));
vi.mock('@/web/core/app/api/log', () => ({
  getLogKeys: vi.fn(async () => ({ logKeys: [] })),
  searchAppChatLogs: vi.fn(),
  updateLogKeys: vi.fn()
}));
vi.mock('@fastgpt/web/components/common/FixedTable', async () => {
  const React = await import('react');
  return {
    FixedTableContainer: React.forwardRef(function FixedTableContainer(
      { children }: any,
      ref: any
    ) {
      return React.createElement('div', { ref }, children);
    })
  };
});
vi.mock('@fastgpt/web/components/common/DateRangePicker', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/Logs/UserFilter', () => ({
  default: () => null,
  parseUserKey: () => ({})
}));
vi.mock('@/pageComponents/app/detail/Logs/UserIpTypeFilter', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/Logs/ErrorCountFilter', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/TagFilter', () => ({
  FilterInput: () => null,
  MultiSelectFilter: () => null,
  createMultiSelectFilter: () => ({ mode: 'all', values: [] }),
  toMultiSelectFilterQuery: () => undefined,
  useCommonFilterLabels: () => ({})
}));
vi.mock('@fastgpt/web/components/common/TagFilter/SingleSelectFilter', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyPopover', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/DndDrag', () => ({
  default: () => null,
  Draggable: () => null
}));

describe('LogTable concurrent row delete with PopoverConfirm', () => {
  let LogTable: typeof import('@/pageComponents/app/detail/Logs/LogTable').default;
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
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('SVGElement', dom.window.SVGElement);
    dom.window.HTMLElement.prototype.scrollTo = vi.fn();
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
    vi.stubGlobal('FocusEvent', dom.window.FocusEvent);
    vi.stubGlobal('KeyboardEvent', dom.window.KeyboardEvent);
    vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('CustomEvent', dom.window.CustomEvent);
    vi.stubGlobal('dispatchEvent', dom.window.dispatchEvent.bind(dom.window));
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
    dom.window.matchMedia = vi.fn(() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {}
    })) as any;

    ChakraProvider = (await import('@chakra-ui/react')).ChakraProvider;
    LogTable = (await import('@/pageComponents/app/detail/Logs/LogTable')).default;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(getLogKeys).mockResolvedValue({ logKeys: [] });
    vi.mocked(searchAppChatLogs).mockResolvedValue({
      list: [
        {
          _id: 'row-a',
          chatId: 'chat-a',
          source: 'api',
          title: 'Log Row A',
          updateTime: new Date(),
          createTime: new Date(),
          messageCount: 2,
          userGoodFeedbackCount: 0,
          userBadFeedbackCount: 0,
          customFeedbacksCount: 0,
          markCount: 0
        } as any,
        {
          _id: 'row-b',
          chatId: 'chat-b',
          source: 'api',
          title: 'Log Row B',
          updateTime: new Date(),
          createTime: new Date(),
          messageCount: 2,
          userGoodFeedbackCount: 0,
          userBadFeedbackCount: 0,
          customFeedbacksCount: 0,
          markCount: 0
        } as any
      ]
    });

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

  it('settles each row PopoverConfirm independently when a second delete succeeds before the first fails', async () => {
    const firstDelete = Promise.withResolvers<void>();
    const secondDelete = Promise.withResolvers<void>();
    const retryDelete = Promise.withResolvers<void>();
    vi.mocked(batchDeleteChatHistories)
      .mockReturnValueOnce(firstDelete.promise)
      .mockReturnValueOnce(secondDelete.promise)
      .mockReturnValueOnce(retryDelete.promise);

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          {},
          React.createElement(LogTable, {
            appId: 'app-1',
            sourceFilter: { mode: 'all', values: [] },
            setSourceFilter: () => {},
            dateRange: { from: new Date(), to: new Date() },
            setDateRange: () => {}
          })
        )
      );
    });

    const rowByTitle = (title: string) =>
      [...container.querySelectorAll('tbody tr')].find((tr) => tr.textContent?.includes(title));
    const confirmButtonInRow = (row: Element, label: string) =>
      [...row.querySelectorAll<HTMLButtonElement>('section[role="dialog"] button')].find((btn) =>
        btn.textContent?.includes(label)
      );

    const rowA = rowByTitle('Log Row A')!;
    const rowB = rowByTitle('Log Row B')!;

    await act(async () => {
      rowA.querySelector<HTMLElement>('[aria-haspopup="dialog"]')!.click();
    });
    await act(async () => {
      confirmButtonInRow(rowA, 'common:Confirm')!.click();
    });

    await act(async () => {
      rowB.querySelector<HTMLElement>('[aria-haspopup="dialog"]')!.click();
    });
    await act(async () => {
      confirmButtonInRow(rowB, 'common:Confirm')!.click();
    });

    // Second delete succeeds while first is still pending.
    await act(async () => secondDelete.resolve());
    expect(rowByTitle('Log Row B')).toBeUndefined();
    expect(rowByTitle('Log Row A')).toBeDefined();

    // First delete rejects later: its PopoverConfirm must unlock for retry or cancel.
    await act(async () => firstDelete.reject(new Error('delete failed')));
    expect(rowByTitle('Log Row A')).toBeDefined();
    const confirmBtnA = confirmButtonInRow(rowA, 'common:Confirm')!;
    const cancelBtnA = confirmButtonInRow(rowA, 'common:Cancel')!;
    expect(confirmBtnA.disabled).toBe(false);
    expect(cancelBtnA.disabled).toBe(false);

    // Retry succeeds and removes Row A.
    await act(async () => {
      confirmBtnA.click();
    });
    await act(async () => retryDelete.resolve());
    expect(rowByTitle('Log Row A')).toBeUndefined();
  });
});
