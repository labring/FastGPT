import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { downloadFetch } from '@/web/common/system/utils';
import { getLogKeys, searchAppChatLogs, updateLogKeys } from '@/web/core/app/api/log';
import { batchDeleteChatHistories } from '@/web/core/chat/history/api';
import { getFeedbackRecordIds, updateFeedbackReadStatus } from '@/web/core/chat/feedback/api';

type ChatBoxProps = React.ComponentProps<
  typeof import('@/components/core/chat/ChatContainer/ChatBox').default
>;

const getLogRows = vi.hoisted(() => vi.fn());
const translate = vi.hoisted(() => vi.fn());
const saveMark = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('next/dynamic', () => ({
  default: (load: () => Promise<{ default: React.ComponentType }>) => {
    const Component = React.lazy(load);
    return (props: React.ComponentProps<typeof Component>) =>
      React.createElement(React.Suspense, null, React.createElement(Component, props));
  }
}));
vi.mock('@/components/core/chat/ChatContainer/ChatBox', () => ({
  default: ({ chatId, onFeedbackSaved }: Pick<ChatBoxProps, 'chatId' | 'onFeedbackSaved'>) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement(
        'button',
        {
          onClick: async () => {
            await saveMark();
            onFeedbackSaved?.({ type: 'markAdded' });
          }
        },
        'mark'
      ),
      ...['a', 'b'].map((dataId) =>
        [true, false].map((isRead) => {
          const label = `${isRead ? 'read' : 'unread'}-${dataId}`;
          return React.createElement(
            'button',
            {
              key: label,
              onClick: async () => {
                await updateFeedbackReadStatus({ appId: 'app-1', chatId, dataId, isRead });
                onFeedbackSaved?.({
                  type: 'read',
                  dataId,
                  isRead
                });
              }
            },
            label
          );
        })
      )
    )
}));
vi.mock('@/web/core/chat/api', () => ({
  getInitChatInfo: vi.fn(async () => ({ title: 'Details', app: { type: AppTypeEnum.simple } }))
}));
vi.mock('@/web/core/chat/feedback/api', () => ({
  getFeedbackRecordIds: vi.fn(async () => ({ dataIds: ['a', 'b'], total: 2 })),
  updateFeedbackReadStatus: vi.fn(async () => undefined)
}));
vi.mock('@/web/core/chat/context/chatItemContext', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
  ChatItemContext: { resetVariables: vi.fn(), setChatBoxData: vi.fn() }
}));
vi.mock('@/web/core/chat/context/chatRecordContext', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
  ChatRecordContext: { chatRecords: [] }
}));
vi.mock('@/pageComponents/chat/ChatQuoteList', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/SandboxEditor/hook', () => ({
  useSandboxEditor: () => ({ SandboxEditorModal: () => null }),
  useSandboxStatus: () => ({ SandboxEntryIcon: () => null })
}));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@/web/core/chat/history/api', () => ({ batchDeleteChatHistories: vi.fn() }));
vi.mock('ahooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ahooks')>()),
  useDebounce: <T>(value: T) => value
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: {} })
}));
vi.mock('@/pageComponents/app/detail/context', () => ({
  AppContext: { appDetail: { name: 'App' } }
}));
vi.mock('use-context-selector', () => ({
  useContextSelector: <T, U>(context: T, selector: (value: T) => U) => selector(context)
}));
vi.mock('@/web/common/system/utils', () => ({ downloadFetch: vi.fn() }));
vi.mock('@/web/core/app/api/log', () => ({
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
      return { run: runAsync, runAsync, data };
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
    setFeedbackType: (type: 'good' | 'bad') => void;
    setUnreadOnly: (unreadOnly: boolean) => void;
  }) =>
    React.createElement(
      React.Fragment,
      null,
      ...(['bad', 'good'] as const).map((type) =>
        React.createElement(
          'button',
          {
            key: type,
            onClick: () => {
              setFeedbackType(type);
              setUnreadOnly(true);
            }
          },
          type === 'bad' ? 'unread-feedback' : 'unread-good'
        )
      )
    ),
  DetailLogsModalFeedbackTypeFilter: ({
    readChanges
  }: React.ComponentProps<
    typeof import('@/pageComponents/app/detail/Logs/FeedbackTypeFilter').DetailLogsModalFeedbackTypeFilter
  >) => React.createElement('output', { 'data-testid': 'read-a' }, String(readChanges.get('a')))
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
    translate.mockImplementation((key: string) => key);
    vi.mocked(getLogKeys).mockResolvedValue({ logKeys: [] });
    vi.mocked(searchAppChatLogs)
      .mockReset()
      .mockImplementation(async () => ({ list: getLogRows() }));
    vi.mocked(updateFeedbackReadStatus).mockReset().mockResolvedValue(undefined);
    vi.mocked(getFeedbackRecordIds).mockReset().mockResolvedValue({ dataIds: [], total: 0 });
    saveMark.mockReset();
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
    await act(async () => vi.dynamicImportSettled());
  };
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent === label);
  const closeDetail = () => click(container.querySelector('button[aria-label="common:Close"]'));
  const logTitles = () => {
    const column = [...container.querySelectorAll('thead th')].findIndex(
      (cell) => cell.textContent === 'app:logs_title'
    );
    return [...container.querySelectorAll<HTMLTableRowElement>('tbody tr')].flatMap((row) => {
      const title = row.cells[column]?.textContent;
      return title ? [title] : [];
    });
  };
  const rowWithTitle = (title: string) =>
    [...container.querySelectorAll<HTMLTableRowElement>('tbody tr')].find((row) =>
      [...row.cells].some((cell) => cell.textContent === title)
    );
  const makeLogs = (...titles: string[]) =>
    titles.map((title) => ({ ...getLogRows()[0], _id: title, chatId: title, title }));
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
  it('uses the export confirmation without total in search mode', async () => {
    await render();
    await setSearch();
    expect(container.querySelector('[data-testid="export-confirm-content"]')?.textContent).toBe(
      'app:logs_export_confirm_tip_without_total'
    );
  });
  it('keeps the cursor after opening, closing and deleting a log', async () => {
    const cursor = { timestamp: 1767312000000, id: '68ad85a7463006c963799a05' };
    vi.mocked(searchAppChatLogs).mockResolvedValueOnce({ list: getLogRows(), nextCursor: cursor });
    await render();
    expect(searchAppChatLogs).toHaveBeenCalledWith(
      expect.objectContaining({ chatSearch: '', searchType: 'title', cursor: undefined }),
      expect.any(AbortController)
    );
    expect(container.querySelector('tbody')?.textContent).toContain('customer-42');
    const row = container.querySelector('tbody tr')!;
    await click(row);
    await closeDetail();
    await click(row.querySelector('[data-testid="export-confirm-content"] + button'));
    expect(row.isConnected).toBe(false);
    expect(searchAppChatLogs).toHaveBeenCalledTimes(1);
    await click(button('common:request_more'));
    expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].cursor).toEqual(cursor);
  });
  it('hides and restores a second-page row after saving feedback across reopened details', async () => {
    const cursor = { timestamp: 1767312000000, id: '68ad85a7463006c963799a05' };
    const nextCursor = { timestamp: 1767311900000, id: '68ad85a7463006c963799a06' };
    const firstSave = Promise.withResolvers<Awaited<ReturnType<typeof updateFeedbackReadStatus>>>();
    const firstUnreadLookup =
      Promise.withResolvers<Awaited<ReturnType<typeof getFeedbackRecordIds>>>();
    vi.mocked(updateFeedbackReadStatus).mockReturnValueOnce(firstSave.promise);
    vi.mocked(getFeedbackRecordIds)
      .mockReturnValueOnce(firstUnreadLookup.promise)
      .mockResolvedValueOnce({ dataIds: [], total: 0 })
      .mockResolvedValueOnce({ dataIds: ['b'], total: 1 });

    await render();
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({ list: makeLogs('First page'), nextCursor: cursor })
      .mockResolvedValueOnce({ list: makeLogs('Before', 'Editing', 'After'), nextCursor })
      .mockResolvedValueOnce({ list: [] });
    await click(button('unread-feedback'));
    await click(button('common:request_more'));
    expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0]).toMatchObject({
      cursor,
      feedbackType: 'bad',
      unreadOnly: true
    });

    const viewport = container.querySelector('table')!.parentElement!;
    viewport.scrollTop = 64;
    await click(rowWithTitle('Editing'));
    await click(button('read-a'));
    await closeDetail();
    await click(rowWithTitle('Editing'));
    await act(async () => firstSave.resolve(undefined));
    expect(getFeedbackRecordIds).toHaveBeenCalledWith({
      appId: 'app-1',
      chatId: 'Editing',
      feedbackType: 'bad',
      unreadOnly: true
    });

    expect(container.querySelector('[data-testid="read-a"]')?.textContent).toBe('true');
    expect(logTitles()).toEqual(['First page', 'Before', 'Editing', 'After']);
    await click(button('read-b'));
    expect(logTitles()).toEqual(['First page', 'Before', 'After']);
    await act(async () => firstUnreadLookup.resolve({ dataIds: ['b'], total: 1 }));
    expect(logTitles()).toEqual(['First page', 'Before', 'After']);
    await click(button('unread-b'));
    await closeDetail();
    expect(logTitles()).toEqual(['First page', 'Before', 'Editing', 'After']);
    expect(viewport.scrollTop).toBe(64);
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);

    await click(button('common:request_more'));
    expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].cursor).toEqual(nextCursor);
  });
  it.each([
    ['title', true],
    ['title', false],
    ['feedback type', true]
  ] as const)(
    'applies a successful read after changing the %s (save first: %s)',
    async (change, saveFirst) => {
      const save = Promise.withResolvers<Awaited<ReturnType<typeof updateFeedbackReadStatus>>>();
      const search = Promise.withResolvers<Awaited<ReturnType<typeof searchAppChatLogs>>>();
      const nextCursor = { timestamp: 1767312000000, id: '68ad85a7463006c963799a05' };
      vi.mocked(updateFeedbackReadStatus).mockReturnValueOnce(save.promise);
      vi.mocked(getFeedbackRecordIds).mockResolvedValueOnce({ dataIds: [], total: 0 });
      getLogRows.mockReturnValue(makeLogs('needle', 'another needle'));

      await render();
      await click(button('unread-feedback'));
      await click(rowWithTitle('needle'));
      await click(button('read-a'));
      await closeDetail();
      vi.mocked(searchAppChatLogs)
        .mockReturnValueOnce(search.promise)
        .mockResolvedValueOnce({ list: [] });
      if (change === 'title') await setSearch();
      else await click(button('unread-good'));

      const finishSave = () => act(async () => save.resolve(undefined));
      const finishSearch = () =>
        act(async () => search.resolve({ list: getLogRows(), nextCursor }));
      await (saveFirst ? finishSave() : finishSearch());
      await (saveFirst ? finishSearch() : finishSave());
      expect(logTitles()).toEqual(['another needle']);
      expect(getFeedbackRecordIds).toHaveBeenCalledWith({
        appId: 'app-1',
        chatId: 'needle',
        feedbackType: change === 'title' ? 'bad' : 'good',
        unreadOnly: true
      });
      expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
      await click(button('common:request_more'));
      expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].cursor).toEqual(nextCursor);
    }
  );
  it.each([1, 2])(
    'keeps the confirmed mark count when a late search reports %s',
    async (markCount) => {
      const save = Promise.withResolvers<void>();
      const search = Promise.withResolvers<Awaited<ReturnType<typeof searchAppChatLogs>>>();
      saveMark.mockReturnValueOnce(save.promise);
      localStorage.setItem(
        'app_log_keys_app-1',
        JSON.stringify([
          { key: 'title', enable: true },
          { key: 'annotatedCount', enable: true }
        ])
      );
      const row = { ...makeLogs('needle')[0], markCount: 1 };
      getLogRows.mockReturnValue([row]);
      await render();
      await click(rowWithTitle('needle'));
      await click(button('mark'));
      await closeDetail();
      vi.mocked(searchAppChatLogs).mockReturnValueOnce(search.promise);
      await setSearch();

      await act(async () => save.resolve());
      await act(async () => search.resolve({ list: [{ ...row, markCount }] }));
      const column = [...container.querySelectorAll('thead th')].findIndex((cell) =>
        cell.textContent?.includes('app:mark_count')
      );
      expect(rowWithTitle('needle')?.cells[column]?.textContent).toBe('2');
    }
  );
  it('keeps a deleted row out of a late search response while accepting its cursor and other rows', async () => {
    const cursor = { timestamp: 1767312000000, id: '68ad85a7463006c963799a05' };
    const deletion = Promise.withResolvers<void>();
    const search = Promise.withResolvers<Awaited<ReturnType<typeof searchAppChatLogs>>>();
    vi.mocked(batchDeleteChatHistories).mockReturnValueOnce(deletion.promise);

    getLogRows.mockReturnValue(makeLogs('needle', 'another needle'));
    await render();
    await click(
      rowWithTitle('needle')?.querySelector('[data-testid="export-confirm-content"] + button')
    );
    expect(batchDeleteChatHistories).toHaveBeenCalledWith({ appId: 'app-1', chatIds: ['needle'] });
    vi.mocked(searchAppChatLogs)
      .mockReturnValueOnce(search.promise)
      .mockResolvedValueOnce({ list: [] });
    await setSearch();
    expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].chatSearch).toBe('needle');

    await act(async () => deletion.resolve());
    await act(async () => search.resolve({ list: getLogRows(), nextCursor: cursor }));
    expect(logTitles()).toEqual(['another needle']);
    await click(button('common:request_more'));
    expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].cursor).toEqual(cursor);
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
