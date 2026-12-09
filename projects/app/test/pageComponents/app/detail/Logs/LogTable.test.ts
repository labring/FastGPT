import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatLogItemSchema } from '@fastgpt/global/openapi/core/app/log/api';
import { downloadFetch } from '@/web/common/system/utils';
import { getLogKeys, searchAppChatLogs, updateLogKeys } from '@/web/core/app/api/log';

const getLogRows = vi.hoisted(() => vi.fn());
const getLogRow = vi.hoisted(() => vi.fn());
const translate = vi.hoisted(() => vi.fn());

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('next/dynamic', () => ({
  default:
    () =>
    ({ onClose, onFeedbackSaved }: { onClose: () => void; onFeedbackSaved?: () => void }) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement('button', { onClick: onClose }, 'common:Close'),
        React.createElement('button', { onClick: onFeedbackSaved }, 'feedback-saved')
      )
}));
vi.mock('ahooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ahooks')>()),
  useDebounce: <T>(value: T) => value
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: {} })
}));
vi.mock('@/pageComponents/app/detail/context', () => ({ AppContext: {} }));
vi.mock('use-context-selector', () => ({ useContextSelector: () => 'App' }));
vi.mock('@/web/common/system/utils', () => ({ downloadFetch: vi.fn() }));
vi.mock('@/web/core/app/api/log', () => ({
  getAppChatLogRow: getLogRow,
  getLogKeys: vi.fn(async () => ({ logKeys: [] })),
  searchAppChatLogs: vi.fn(),
  updateLogKeys: vi.fn()
}));
vi.mock('@fastgpt/web/hooks/useRequest', async () => {
  const { useEffect, useRef, useState } = await import('react');
  return {
    useRequest: (fn: any, options: any = {}) => {
      const [data, setData] = useState();
      const runAsync = async (...args: any[]) => {
        const result = await fn(...args);
        setData(result);
        await options.onSuccess?.(result);
        return result;
      };
      const initial = useRef({ runAsync, manual: options.manual });
      useEffect(() => {
        if (initial.current.manual === false) void initial.current.runAsync();
      }, []);
      return { runAsync, data };
    }
  };
});
vi.mock('@fastgpt/web/hooks/useTableMultipleSelect', () => ({
  useTableMultipleSelect: () => ({
    selectedItems: [],
    setSelectedItems: vi.fn(),
    isSelecteAll: false,
    selectAllTrigger: vi.fn(),
    isSelected: () => false,
    getRowSelectionProps: (_item: any, props: any) => props,
    FloatingActionBar: () => null
  })
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ openConfirm: () => () => {}, ConfirmModal: () => null })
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
vi.mock('@/pageComponents/app/detail/Logs/FeedbackTypeFilter', () => ({
  default: ({
    setFeedbackType,
    setUnreadOnly
  }: {
    setFeedbackType: (type: 'bad') => void;
    setUnreadOnly: (unread: boolean) => void;
  }) =>
    React.createElement(
      'button',
      {
        onClick: () => {
          setFeedbackType('bad');
          setUnreadOnly(true);
        }
      },
      'unread-dislikes'
    )
}));
vi.mock('@/pageComponents/app/detail/Logs/UserIpTypeFilter', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/Logs/ErrorCountFilter', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', async () => {
  const React = await import('react');
  return {
    default: ({ name, onClick }: any) =>
      onClick ? React.createElement('button', { onClick, 'aria-label': name }, name) : null
  };
});
vi.mock('@fastgpt/web/components/common/TagFilter', async () => {
  const React = await import('react');
  return {
    FilterInput: ({ value = '', onChange, label, placeholder }: any) =>
      React.createElement(
        'div',
        null,
        label,
        React.createElement(
          'button',
          {
            onClick: () => onChange({ target: { value: 'needle' } }),
            'aria-label': placeholder
          },
          value
        )
      ),
    MultiSelectFilter: () => null,
    createMultiSelectFilter: () => ({ mode: 'all', values: [] }),
    toMultiSelectFilterQuery: () => undefined,
    useCommonFilterLabels: () => ({})
  };
});
vi.mock('@fastgpt/web/components/common/TagFilter/SingleSelectFilter', async () => {
  const React = await import('react');
  return {
    default: ({ value, options, onChange }: any) =>
      React.createElement(
        'button',
        {
          'aria-label': 'app:logs_search_type',
          onClick: () => onChange(value === 'title' ? 'chatId' : 'title')
        },
        options.find((option: any) => option.value === value)?.label
      )
  };
});
vi.mock('@fastgpt/web/components/common/Avatar', async () => {
  const React = await import('react');
  return { default: ({ src }: { src?: string }) => React.createElement('img', { src, alt: '' }) };
});
vi.mock('@fastgpt/web/components/common/MyPopover', async () => {
  const React = await import('react');
  return {
    default: ({ Trigger, children }: any) =>
      React.createElement('div', null, Trigger, children({ onClose: () => {} }))
  };
});
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', async () => {
  const React = await import('react');
  return {
    default: ({ content, onConfirm }: any) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement('span', { 'data-testid': 'export-confirm-content' }, content),
        React.createElement('button', { onClick: onConfirm }, 'confirm-export')
      )
  };
});
vi.mock('@fastgpt/web/components/common/DndDrag', async () => {
  const React = await import('react');
  const provided = {
    innerRef: () => {},
    draggableProps: {},
    dragHandleProps: {},
    droppableProps: {}
  };
  return {
    default: ({ children }: any) => children({ provided }),
    Draggable: ({ children }: any) =>
      React.createElement('div', null, children(provided, { isDragging: false }))
  };
});

describe('LogTable identity columns UI', () => {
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
    getLogRow.mockReset();
    translate.mockImplementation((key: string) => key);
    vi.mocked(getLogKeys).mockResolvedValue({ logKeys: [] });
    vi.mocked(searchAppChatLogs).mockImplementation(async () => ({ list: getLogRows() }));
    getLogRows.mockReturnValue([
      {
        _id: 'row',
        chatId: 'chat',
        tmbId: 'member-a',
        source: 'api',
        outLinkUid: 'customer-42',
        sourceMember: { name: 'Member A', status: 'active' },
        authMember: { name: 'Member A', status: 'active' },
        title: 'Question'
      }
    ]);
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
  const render = async (props: Record<string, unknown> = {}) => {
    await act(async () =>
      root.render(
        React.createElement(
          ChakraProvider,
          {},
          React.createElement(LogTable, {
            appId: 'app-1',
            sourceFilter: { mode: 'all', values: [] },
            setSourceFilter: () => {},
            dateRange: { from: new Date(), to: new Date() },
            setDateRange: () => {},
            ...props
          })
        )
      )
    );
  };
  const click = async (element: Element | undefined | null) => {
    expect(element).toBeTruthy();
    await act(async () => element!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  };
  const findButton = (label: string) =>
    [...container.querySelectorAll('button')].find((button) => button.textContent === label);
  const findLog = (title: string) =>
    [...container.querySelectorAll('tbody tr')].find((row) => row.textContent?.includes(title));
  const scrollToNextPage = async () => {
    const scrollContainer = container.querySelector('table')!.parentElement!;
    Object.defineProperties(scrollContainer, {
      clientHeight: { value: 50 },
      scrollHeight: { value: 57 }
    });
    scrollContainer.scrollTop = 7;
    await act(async () => scrollContainer.dispatchEvent(new Event('scroll')));
    return scrollContainer;
  };
  const setSearch = async () => {
    const input = container.querySelector('button[aria-label="app:logs_search_title_placeholder"]');
    expect(input).toBeTruthy();
    await act(async () => {
      input!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
  };
  const authorizerToggle = () =>
    [...container.querySelectorAll('button[aria-label="invisible"]')].find((button) =>
      button.parentElement?.textContent?.includes('app:logs_keys_auth_user')
    );
  it('shows a dash for internal entries and missing names, preserving actual channel names', async () => {
    localStorage.setItem('app_log_keys_app-1', JSON.stringify([{ key: 'source', enable: true }]));
    const base = getLogRows()[0];
    getLogRows.mockReturnValue(
      [
        { publishSource: { type: 'online' } },
        {
          publishSource: { type: 'online', name: 'Old app name' },
          sourceName: 'Legacy app name'
        },
        { publishSource: { type: 'api', id: 'deleted-key' } },
        { publishSource: { type: 'test' }, sourceName: '调试-对话' },
        { publishSource: { type: 'cronJob' }, sourceName: '定时任务应用名' },
        { publishSource: { type: 'api', id: 'key', name: '客服后端' } }
      ].map((row, i) => ({ ...base, ...row, _id: `row-${i}`, chatId: `chat-${i}` }))
    );
    await render();
    const column = [...container.querySelectorAll('thead th')].findIndex(
      (cell) => cell.textContent === 'app:logs_keys_source'
    );
    expect(column).toBeGreaterThanOrEqual(0);
    expect(
      [...container.querySelectorAll('tbody tr')].map(
        (row) => row.querySelectorAll('td')[column]?.textContent
      )
    ).toEqual(['-', '-', '-', '-', '-', '客服后端']);
  });
  it('defaults to user only; toggles authorizer, persists and exports selected columns', async () => {
    await render();
    expect(container.querySelector('thead')?.textContent).toContain('app:logs_keys_user');
    expect(container.querySelector('thead')?.textContent).not.toContain('app:logs_keys_auth_user');
    expect(container.querySelector('tbody')?.textContent).toContain('customer-42');
    expect(container.querySelector('tbody')?.textContent).not.toContain('Member A');
    await click(authorizerToggle());
    expect(container.querySelector('thead')?.textContent).toContain('app:logs_keys_auth_user');
    expect(container.querySelector('tbody')?.textContent).toContain('Member A');
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'confirm-export'
      )
    );
    expect(downloadFetch).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ logKeys: expect.arrayContaining(['user', 'authUser']) })
      })
    );
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(container.querySelector('thead')?.textContent).toContain('app:logs_keys_auth_user');
  });
  it.each(['active', 'leave'])('shows a resolved share visitor with status %s', async (status) => {
    const visitorId = '68ad85a7463006c963799a05';
    getLogRows.mockReturnValue([
      {
        ...getLogRows()[0],
        source: 'share',
        outLinkUid: visitorId,
        sourceMember: { name: 'Share Visitor', avatar: '/share-visitor.svg', status }
      }
    ]);
    await render();
    const body = container.querySelector('tbody');
    expect(body?.textContent).toContain('Share Visitor');
    expect(body?.textContent).not.toContain(visitorId);
    expect(body?.textContent).not.toContain('Member A');
    expect(body?.querySelector('img')?.getAttribute('src')).toBe('/share-visitor.svg');
    expect(body?.textContent?.includes('common:user_leaved')).toBe(status === 'leave');

    await click(authorizerToggle());
    expect(container.querySelector('thead')?.textContent).toContain('app:logs_keys_auth_user');
    expect(container.querySelector('tbody')?.textContent).toContain('Member A');
    expect(container.querySelector('tbody')?.textContent).toContain('Share Visitor');
  });
  it('adds authorizer disabled to old local settings without re-enabling hidden user', async () => {
    localStorage.setItem(
      'app_log_keys_app-1',
      JSON.stringify([
        { key: 'title', enable: true },
        { key: 'user', enable: false }
      ])
    );
    await render();
    expect(container.querySelector('thead')?.textContent).not.toContain('app:logs_keys_user');
    expect(container.querySelector('thead')?.textContent).not.toContain('app:logs_keys_auth_user');
    expect(authorizerToggle()).toBeDefined();
  });
  it('uses normalized team settings on a fresh browser', async () => {
    vi.mocked(getLogKeys).mockResolvedValue({
      logKeys: [
        { key: 'authUser' as any, enable: true },
        { key: 'user' as any, enable: false }
      ]
    });
    await render();
    expect(container.querySelector('thead')?.textContent).toContain('app:logs_keys_auth_user');
    expect(container.querySelector('thead')?.textContent).not.toContain('app:logs_keys_user');
  });
  it('normalizes columns when syncing team settings and saving personal settings to the team', async () => {
    localStorage.setItem('app_log_keys_app-1', JSON.stringify([{ key: 'user', enable: true }]));
    vi.mocked(getLogKeys).mockResolvedValue({
      logKeys: [
        { key: 'authUser' as any, enable: true },
        { key: 'user' as any, enable: false }
      ]
    });
    await render();
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'app:sync_team_app_log_keys'
      )
    );
    expect(container.querySelector('thead')?.textContent).toContain('app:logs_keys_auth_user');
    expect(container.querySelector('thead')?.textContent).not.toContain('app:logs_keys_user');

    await click(
      [...container.querySelectorAll('button[aria-label="visible"]')].find((button) =>
        button.parentElement?.textContent?.includes('app:logs_keys_auth_user')
      )
    );
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'app:save_team_app_log_keys'
      )
    );
    expect(updateLogKeys).toHaveBeenCalledWith({
      appId: 'app-1',
      logKeys: expect.arrayContaining([
        { key: 'user', enable: false },
        { key: 'authUser', enable: false }
      ])
    });
  });
  it('shows search failure and retries the first page without an end marker', async () => {
    vi.mocked(searchAppChatLogs)
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce({ list: [], nextCursor: undefined });
    await render();

    expect(container.textContent).toContain('common:load_failed');
    expect(container.textContent).not.toContain('common:request_end');
    expect(searchAppChatLogs).toHaveBeenCalledTimes(1);

    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'common:refresh'
      )
    );
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(vi.mocked(searchAppChatLogs).mock.calls[1][0].cursor).toBeUndefined();
    expect(container.textContent).not.toContain('common:request_end');
    expect(container.textContent).toContain('app:logs_empty');
  });
  const createPagedLogs = () => {
    const firstLog = ChatLogItemSchema.parse({
      ...getLogRows()[0],
      _id: '68ad85a7463006c963799a05',
      title: 'Question on the first page',
      updateTime: new Date('2026-01-02T00:00:00Z')
    });
    const nextLog = {
      ...firstLog,
      _id: '68ad85a7463006c963799a04',
      chatId: 'next-chat',
      title: 'Question on the next page'
    };
    const cursor = { timestamp: firstLog.updateTime.getTime(), id: firstLog._id };
    return { firstLog, nextLog, cursor };
  };
  it('keeps the loaded page and scroll position when closing log details', async () => {
    const { firstLog, nextLog, cursor } = createPagedLogs();
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({ list: [firstLog], nextCursor: cursor })
      .mockResolvedValueOnce({ list: [nextLog] });
    await render();

    const scrollContainer = await scrollToNextPage();
    expect(searchAppChatLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor }),
      expect.any(AbortController)
    );

    await click(findLog(nextLog.title));
    const closeButton = findButton('common:Close');
    await click(closeButton);

    expect(closeButton?.isConnected).toBe(false);
    expect(container.querySelector('tbody')?.textContent).toContain(nextLog.title);
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(getLogRow).not.toHaveBeenCalled();
    expect(scrollContainer.scrollTop).toBe(7);
  });
  it('removes a later-page log after its last unread dislike is read', async () => {
    const { firstLog, nextLog, cursor } = createPagedLogs();
    const nextCursor = { timestamp: nextLog.updateTime.getTime(), id: nextLog._id };
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({ list: [firstLog], nextCursor: cursor })
      .mockResolvedValueOnce({ list: [firstLog], nextCursor: cursor })
      .mockResolvedValueOnce({ list: [nextLog], nextCursor })
      .mockResolvedValueOnce({ list: [] });
    getLogRow.mockResolvedValueOnce(null);
    await render();
    await click(findButton('unread-dislikes'));
    const scrollContainer = await scrollToNextPage();
    expect(searchAppChatLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor, feedbackType: 'bad', unreadOnly: true }),
      expect.any(AbortController)
    );
    const requestCount = vi.mocked(searchAppChatLogs).mock.calls.length;

    await click(findLog(nextLog.title));
    await click(findButton('feedback-saved'));
    await click(findButton('common:Close'));

    expect(findLog(nextLog.title)).toBeUndefined();
    expect(findLog('Question on the first page')).toBeDefined();
    expect(getLogRow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ logId: nextLog._id, feedbackType: 'bad', unreadOnly: true }),
      expect.any(AbortController)
    );
    expect(searchAppChatLogs).toHaveBeenCalledTimes(requestCount);
    expect(scrollContainer.scrollTop).toBe(7);

    await act(async () => scrollContainer.dispatchEvent(new Event('scroll')));
    expect(searchAppChatLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: nextCursor, feedbackType: 'bad', unreadOnly: true }),
      expect.any(AbortController)
    );
  });
  it('loads the next unread page when feedback removals leave no room to scroll', async () => {
    const { firstLog, nextLog } = createPagedLogs();
    const firstPage = Array.from({ length: 50 }, (_, index) => ({
      ...firstLog,
      _id: (index + 1).toString(16).padStart(24, '0'),
      chatId: `chat-${index + 1}`,
      title: `Unread feedback #${String(index + 1).padStart(2, '0')}`
    }));
    const cursor = { timestamp: firstLog.updateTime.getTime(), id: firstPage[49]._id };
    const nextPage = Promise.withResolvers<{ list: (typeof nextLog)[] }>();
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({ list: [] })
      .mockResolvedValueOnce({ list: firstPage, nextCursor: cursor })
      .mockReturnValueOnce(nextPage.promise);

    const rowHeight = 57;
    const viewportHeight = 10 * rowHeight;
    let remainingRows = firstPage.length;
    getLogRow.mockImplementation(async () => {
      remainingRows -= 1;
      return null;
    });
    await render();
    await click(findButton('unread-dislikes'));
    const scrollContainer = container.querySelector('table')!.parentElement!;
    Object.defineProperties(scrollContainer, {
      clientHeight: { value: viewportHeight },
      scrollHeight: { get: () => Math.max(viewportHeight, remainingRows * rowHeight) }
    });

    for (const [index, row] of firstPage.entries()) {
      await click(findLog(row.title));
      await click(findButton('feedback-saved'));
      await click(findButton('common:Close'));
      if (index === 38) expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
      if (index === 39) {
        expect(searchAppChatLogs).toHaveBeenLastCalledWith(
          expect.objectContaining({ cursor, feedbackType: 'bad', unreadOnly: true }),
          expect.any(AbortController)
        );
        expect(findLog(firstPage[40].title)).toBeDefined();
      }
    }

    expect(scrollContainer.scrollTop).toBe(0);
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(container.textContent).not.toContain('app:logs_empty');
    await act(async () => nextPage.resolve({ list: [nextLog] }));
    expect(findLog(nextLog.title)).toBeDefined();
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
  });
  it('restores a hidden log at its original position when feedback matches again', async () => {
    const { firstLog, nextLog, cursor } = createPagedLogs();
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({ list: [firstLog], nextCursor: cursor })
      .mockResolvedValueOnce({ list: [firstLog], nextCursor: cursor })
      .mockResolvedValueOnce({ list: [nextLog] });
    const refreshedTitle = 'Refreshed question';
    getLogRow
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...nextLog, title: refreshedTitle });
    await render();
    await click(findButton('unread-dislikes'));
    await scrollToNextPage();
    await click(findLog(nextLog.title));
    await click(findButton('feedback-saved'));
    expect(findLog(nextLog.title)).toBeUndefined();
    await click(findButton('feedback-saved'));
    expect(container.querySelectorAll('tbody tr')[1]?.textContent).toContain(refreshedTitle);
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
  });
  it('discards a row refresh when the list query changes', async () => {
    const { nextLog } = createPagedLogs();
    vi.mocked(searchAppChatLogs).mockResolvedValue({ list: [nextLog] });
    const refresh = Promise.withResolvers<null>();
    getLogRow.mockReturnValueOnce(refresh.promise);
    await render();
    await click(findLog(nextLog.title));
    await click(findButton('feedback-saved'));
    await click(findButton('common:Close'));

    await setSearch();
    expect(getLogRow.mock.lastCall?.[1].signal.aborted).toBe(true);
    await act(async () => refresh.resolve(null));
    expect(findLog(nextLog.title)).toBeDefined();
  });
  it('uses the export confirmation without total in search mode', async () => {
    await render();
    await setSearch();
    expect(container.querySelector('[data-testid="export-confirm-content"]')?.textContent).toBe(
      'app:logs_export_confirm_tip_without_total'
    );
  });
  it('loads logs without a search term', async () => {
    await render();
    expect(searchAppChatLogs).toHaveBeenCalledWith(
      expect.objectContaining({ chatSearch: '', searchType: 'title', cursor: undefined }),
      expect.any(AbortController)
    );
    expect(container.querySelector('tbody')?.textContent).toContain('customer-42');
    expect(container.textContent).toContain('common:request_end');
  });
  it('restores the selected ID mode and exports with the same filter', async () => {
    localStorage.setItem('app_log_search_type_app-1', JSON.stringify('chatId'));
    await render();
    expect(searchAppChatLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchType: 'chatId' }),
      expect.any(AbortController)
    );
    await click(
      container.querySelector('button[aria-label="app:logs_search_chat_id_placeholder"]')
    );
    expect(searchAppChatLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchType: 'chatId', chatSearch: 'needle' }),
      expect.any(AbortController)
    );
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'confirm-export'
      )
    );
    expect(downloadFetch).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ searchType: 'chatId', chatSearch: 'needle' })
      })
    );
  });
  it('switches the search mode and remembers it', async () => {
    await render();
    await click(container.querySelector('button[aria-label="app:logs_search_type"]'));
    expect(JSON.parse(localStorage.getItem('app_log_search_type_app-1') || 'null')).toBe('chatId');
    expect(searchAppChatLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchType: 'chatId', cursor: undefined }),
      expect.any(AbortController)
    );
  });
});
