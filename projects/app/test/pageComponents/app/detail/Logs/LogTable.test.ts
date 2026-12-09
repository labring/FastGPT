import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadFetch } from '@/web/common/system/utils';
import { getLogKeys, searchAppChatLogs, updateLogKeys } from '@/web/core/app/api/log';

const getLogRows = vi.hoisted(() => vi.fn());
const translate = vi.hoisted(() => vi.fn());
const setSelectedItemsMock = vi.hoisted(() => vi.fn());
const detailModalState = vi.hoisted(() => ({
  onLogMutation: undefined as ((mutation: Promise<boolean>) => void) | undefined,
  onClose: undefined as (() => void) | undefined
}));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('next/dynamic', async () => {
  const React = await import('react');
  return {
    default: () =>
      function DetailLogsModalStub({
        chatId,
        onClose,
        onLogMutation
      }: {
        chatId: string;
        onClose: () => void;
        onLogMutation?: (mutation: Promise<boolean>) => void;
      }) {
        detailModalState.onLogMutation = onLogMutation;
        detailModalState.onClose = onClose;
        return React.createElement(
          'div',
          { 'data-testid': 'detail-logs-modal', 'data-chat-id': chatId },
          React.createElement('button', { onClick: onClose }, 'close-detail'),
          React.createElement(
            'button',
            {
              onClick: () => {
                onLogMutation?.(Promise.resolve(true));
                onClose();
              }
            },
            'mutate-and-close-detail'
          )
        );
      }
  };
});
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
    setSelectedItems: setSelectedItemsMock,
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
      return React.createElement('div', { ref, 'data-testid': 'log-table-container' }, children);
    })
  };
});
vi.mock('@fastgpt/web/components/common/DateRangePicker', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/Logs/UserFilter', () => ({
  default: () => null,
  parseUserKey: () => ({})
}));
vi.mock('@/pageComponents/app/detail/Logs/FeedbackTypeFilter', () => ({ default: () => null }));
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
    detailModalState.onLogMutation = undefined;
    detailModalState.onClose = undefined;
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

  it('preserves loaded pages, cursor, and scroll position when closing detail modal without changes', async () => {
    const base = getLogRows()[0];
    const page1Cursor = { timestamp: 2000, id: '68ad85a7463006c963799a01' };
    const page2Cursor = { timestamp: 1000, id: '68ad85a7463006c963799a02' };
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Page 1 Log' }],
        nextCursor: page1Cursor
      })
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-2', chatId: 'chat-2', title: 'Page 2 Log' }],
        nextCursor: page2Cursor
      })
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-3', chatId: 'chat-3', title: 'Page 3 Log' }],
        nextCursor: undefined
      });

    await render();
    const scrollContainer = container.querySelector(
      '[data-testid="log-table-container"]'
    ) as HTMLDivElement;
    Object.defineProperty(scrollContainer, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scrollContainer, 'scrollHeight', { value: 1000, configurable: true });
    scrollContainer.scrollTop = 550;

    await act(async () => {
      scrollContainer.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(container.querySelector('tbody')?.textContent).toContain('Page 2 Log');

    const page2Row = [...container.querySelectorAll('tbody tr')].find((row) =>
      row.textContent?.includes('Page 2 Log')
    );
    await click(page2Row);
    expect(
      container.querySelector('[data-testid="detail-logs-modal"]')?.getAttribute('data-chat-id')
    ).toBe('chat-2');

    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'close-detail'
      )
    );

    expect(container.querySelector('[data-testid="detail-logs-modal"]')).toBeNull();
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(scrollContainer.scrollTop).toBe(550);
    expect(container.querySelector('tbody')?.textContent).toContain('Page 1 Log');
    expect(container.querySelector('tbody')?.textContent).toContain('Page 2 Log');

    // 继续向下滚动时仍沿用第 2 页游标请求第 3 页，未被重置回首页。
    await act(async () => {
      scrollContainer.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(vi.mocked(searchAppChatLogs).mock.calls[2][0].cursor).toEqual(page2Cursor);
    expect(container.querySelector('tbody')?.textContent).toContain('Page 3 Log');
  });

  it('silently updates only the mutated row in place without resetting pagination or scroll', async () => {
    localStorage.setItem(
      'app_log_keys_app-1',
      JSON.stringify([
        { key: 'title', enable: true },
        { key: 'annotatedCount', enable: true },
        { key: 'customFeedback', enable: true }
      ])
    );
    const base = getLogRows()[0];
    const page1Cursor = { timestamp: 2000, id: '68ad85a7463006c963799a01' };
    const page2Cursor = { timestamp: 1000, id: '68ad85a7463006c963799a02' };
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [
          {
            ...base,
            _id: 'row-1',
            chatId: 'chat-1',
            title: 'Page 1 Log',
            markCount: 0,
            customFeedbacksCount: 1
          }
        ],
        nextCursor: page1Cursor
      })
      .mockResolvedValueOnce({
        list: [
          {
            ...base,
            _id: 'row-2',
            chatId: 'chat-2',
            title: 'Page 2 Log',
            markCount: 1,
            customFeedbacksCount: 2
          }
        ],
        nextCursor: page2Cursor
      })
      .mockResolvedValueOnce({
        list: [
          {
            ...base,
            _id: 'row-2',
            chatId: 'chat-2',
            title: 'Page 2 Log',
            markCount: 3,
            customFeedbacksCount: 1
          }
        ],
        nextCursor: undefined
      });

    await render();
    const scrollContainer = container.querySelector(
      '[data-testid="log-table-container"]'
    ) as HTMLDivElement;
    Object.defineProperty(scrollContainer, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scrollContainer, 'scrollHeight', { value: 1000, configurable: true });
    scrollContainer.scrollTop = 550;
    await act(async () => {
      scrollContainer.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });

    const page2Row = [...container.querySelectorAll('tbody tr')].find((row) =>
      row.textContent?.includes('Page 2 Log')
    );
    await click(page2Row);
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );

    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(vi.mocked(searchAppChatLogs).mock.calls[2][0]).toEqual(
      expect.objectContaining({
        chatId: 'chat-2',
        chatSearch: undefined,
        searchType: 'title',
        cursor: undefined
      })
    );
    expect(scrollContainer.scrollTop).toBe(550);
    const rows = [...container.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Page 1 Log');
    expect(rows[1].textContent).toContain('Page 2 Log');
    expect(rows[1].textContent).toContain('3');
  });

  it('removes a mutated row in place when it no longer matches active filters and continues cursor if list empties', async () => {
    const base = getLogRows()[0];
    const nextCursor = { timestamp: 2000, id: '68ad85a7463006c963799a01' };
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'First Unread' }],
        nextCursor
      })
      .mockResolvedValueOnce({ list: [], nextCursor: undefined })
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-2', chatId: 'chat-2', title: 'Second Unread' }],
        nextCursor: undefined
      });

    await render();
    setSelectedItemsMock.mockClear();
    await click(container.querySelector('tbody tr'));
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );

    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(vi.mocked(searchAppChatLogs).mock.calls[2][0].cursor).toEqual(nextCursor);
    expect(setSelectedItemsMock).toHaveBeenCalledWith(expect.any(Function));
    expect(container.querySelector('tbody')?.textContent).not.toContain('First Unread');
    expect(container.querySelector('tbody')?.textContent).toContain('Second Unread');
  });

  it('ignores stale in-flight row refreshes after filters reset and swallows silent row refresh errors', async () => {
    const base = getLogRows()[0];
    let resolveRowRefresh!: (val: { list: any[] }) => void;
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Initial Log' }],
        nextCursor: undefined
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRowRefresh = resolve;
          })
      )
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-2', chatId: 'chat-2', title: 'Filtered Log' }],
        nextCursor: undefined
      })
      .mockRejectedValueOnce(new Error('network blip'));

    await render();
    await click(container.querySelector('tbody tr'));
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );

    const rowRefreshController = vi.mocked(searchAppChatLogs).mock.calls[1][1] as AbortController;
    expect(rowRefreshController.signal.aborted).toBe(false);

    // 切换筛选条件触发整表重置，应取消在途单行同步并忽略其迟到响应。
    await setSearch();
    expect(rowRefreshController.signal.aborted).toBe(true);

    await act(async () => {
      resolveRowRefresh({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Stale Updated Log' }]
      });
      await Promise.resolve();
    });
    expect(container.querySelector('tbody')?.textContent).toContain('Filtered Log');
    expect(container.querySelector('tbody')?.textContent).not.toContain('Stale Updated Log');

    // 单行静默同步失败不应破坏现有列表或显示整表加载失败。
    await click(container.querySelector('tbody tr'));
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );
    expect(container.querySelector('tbody')?.textContent).toContain('Filtered Log');
    expect(container.textContent).not.toContain('common:load_failed');
  });

  it('waits for in-flight undo mutation before refreshing so reverted unread log is not removed', async () => {
    const base = getLogRows()[0];
    let resolveUndo!: (succeeded: boolean) => void;
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Unread Log', markCount: 0 }],
        nextCursor: undefined
      })
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Unread Log', markCount: 1 }],
        nextCursor: undefined
      });

    await render();
    await click(container.querySelector('tbody tr'));

    // 1. 先标已读并成功落库，再发起标回未读（仍在途），随后立即关闭抽屉。
    await act(async () => {
      detailModalState.onLogMutation?.(Promise.resolve(true));
      await Promise.resolve();
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveUndo = resolve;
        })
      );
      detailModalState.onClose?.();
      await Promise.resolve();
    });

    // 在途撤销尚未结算前不得提前回查或移除行。
    expect(searchAppChatLogs).toHaveBeenCalledTimes(1);
    expect(container.querySelector('tbody')?.textContent).toContain('Unread Log');

    // 2. 撤销写入落库后再按最终状态回查一次，记录保留并更新。
    await act(async () => {
      resolveUndo(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(vi.mocked(searchAppChatLogs).mock.calls[1][0]).toEqual(
      expect.objectContaining({ chatId: 'chat-1', cursor: undefined })
    );
    expect(container.querySelector('tbody')?.textContent).toContain('Unread Log');
  });

  it('still refreshes after a failed follow-up write when an earlier write had succeeded, and skips when all fail', async () => {
    const base = getLogRows()[0];
    let resolveSecond!: (succeeded: boolean) => void;
    let resolveOnlyFailed!: (succeeded: boolean) => void;
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [
          { ...base, _id: 'row-1', chatId: 'chat-1', title: 'Row One' },
          { ...base, _id: 'row-2', chatId: 'chat-2', title: 'Row Two' }
        ],
        nextCursor: undefined
      })
      .mockResolvedValueOnce({ list: [], nextCursor: undefined });

    await render();

    // Row 1: 第一次写成功，第二次撤销失败 -> 结算后仍需回查并按第一次落库结果移除。
    await click(container.querySelectorAll('tbody tr')[0]);
    await act(async () => {
      detailModalState.onLogMutation?.(Promise.resolve(true));
      await Promise.resolve();
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveSecond = resolve;
        })
      );
      detailModalState.onClose?.();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSecond(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(container.querySelector('tbody')?.textContent).not.toContain('Row One');

    // Row 2: 唯一写入失败 -> 结算后不触发回查。
    await click(container.querySelectorAll('tbody tr')[0]);
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveOnlyFailed = resolve;
        })
      );
      detailModalState.onClose?.();
      resolveOnlyFailed(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(container.querySelector('tbody')?.textContent).toContain('Row Two');
  });

  it('preserves active title search filter when refreshing a mutated row and removes renamed rows', async () => {
    const base = getLogRows()[0];
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Initial' }],
        nextCursor: undefined
      })
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'needle match' }],
        nextCursor: undefined
      })
      .mockResolvedValueOnce({
        list: [],
        nextCursor: undefined
      });

    await render();
    await setSearch();
    expect(container.querySelector('tbody')?.textContent).toContain('needle match');

    await click(container.querySelector('tbody tr'));
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );

    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(vi.mocked(searchAppChatLogs).mock.calls[2][0]).toEqual(
      expect.objectContaining({
        chatId: 'chat-1',
        chatSearch: 'needle',
        searchType: 'title',
        cursor: undefined
      })
    );
    expect(container.querySelector('tbody')?.textContent).not.toContain('needle match');
  });

  it('rejects late mutation completions after table unmount while allowing active table refresh after modal close', async () => {
    const base = getLogRows()[0];
    let resolveAfterClose!: (succeeded: boolean) => void;
    let resolveAfterUnmount!: (succeeded: boolean) => void;
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Before Save' }],
        nextCursor: undefined
      })
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'After Late Save' }],
        nextCursor: undefined
      });

    await render();

    // 1. 正常关闭抽屉后，活跃列表仍处理迟到的保存完成通知。
    await click(container.querySelector('tbody tr'));
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveAfterClose = resolve;
        })
      );
      detailModalState.onClose?.();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAfterClose(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(container.querySelector('tbody')?.textContent).toContain('After Late Save');

    // 2. 列表卸载后（如切换到日志统计或离开页面），迟到的写入完成通知不得再发起搜索请求。
    await click(container.querySelector('tbody tr'));
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveAfterUnmount = resolve;
        })
      );
    });
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      resolveAfterUnmount(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
  });

  it('aborts an in-flight row refresh if the user reopens the same log and starts another write', async () => {
    const base = getLogRows()[0];
    let resolveFirstRefresh!: (val: { list: any[] }) => void;
    let resolveUndo!: (succeeded: boolean) => void;
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Unread Log' }],
        nextCursor: undefined
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRefresh = resolve;
          })
      )
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Unread Log Restored' }],
        nextCursor: undefined
      });

    await render();
    await click(container.querySelector('tbody tr'));
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    const firstRefreshController = vi.mocked(searchAppChatLogs).mock.calls[1][1] as AbortController;
    expect(firstRefreshController.signal.aborted).toBe(false);

    // 第一次回查尚未返回时重新打开同一日志并发起撤销写入，旧回查应被中止，不能提前删行。
    await click(container.querySelector('tbody tr'));
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveUndo = resolve;
        })
      );
    });
    expect(firstRefreshController.signal.aborted).toBe(true);

    await act(async () => {
      resolveFirstRefresh({ list: [] });
      await Promise.resolve();
    });
    expect(container.querySelector('tbody')?.textContent).toContain('Unread Log');

    await act(async () => {
      detailModalState.onClose?.();
      resolveUndo(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(container.querySelector('tbody')?.textContent).toContain('Unread Log Restored');
  });

  it('defers an in-flight row refresh when the same log drawer reopens before undo, and re-syncs on close', async () => {
    const base = getLogRows()[0];
    let resolveFirstRefresh!: (val: { list: any[] }) => void;
    let resolveUndo!: (succeeded: boolean) => void;
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Unread Log' }],
        nextCursor: undefined
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRefresh = resolve;
          })
      )
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Unread Log Reverted' }],
        nextCursor: undefined
      });

    await render();
    await click(container.querySelector('tbody tr'));
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    const firstRefreshController = vi.mocked(searchAppChatLogs).mock.calls[1][1] as AbortController;

    // 回查在途时重开同一条日志（此时尚未发起撤销写入），旧回查被中止，即使其空结果先返回也不得提前删行。
    await click(container.querySelector('tbody tr'));
    expect(firstRefreshController.signal.aborted).toBe(true);
    await act(async () => {
      resolveFirstRefresh({ list: [] });
      await Promise.resolve();
    });
    expect(container.querySelector('tbody')?.textContent).toContain('Unread Log');

    // 用户随后点击撤销并关闭抽屉，待撤销落库后按最终状态同步并保留该行。
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveUndo = resolve;
        })
      );
      detailModalState.onClose?.();
      resolveUndo(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(container.querySelector('tbody')?.textContent).toContain('Unread Log Reverted');
  });

  it('re-syncs on close if the user reopens a log during an in-flight refresh and closes without further edits', async () => {
    const base = getLogRows()[0];
    let resolveFirstRefresh!: (val: { list: any[] }) => void;
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Read Target' }],
        nextCursor: undefined
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRefresh = resolve;
          })
      )
      .mockResolvedValueOnce({
        list: [],
        nextCursor: undefined
      });

    await render();
    await click(container.querySelector('tbody tr'));
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );

    // 重开同一日志中断在途回查后直接关闭，仍应补发回查并移除不再满足筛选的行。
    await click(container.querySelector('tbody tr'));
    await act(async () => {
      resolveFirstRefresh({ list: [] });
      await Promise.resolve();
    });
    expect(container.querySelector('tbody')?.textContent).toContain('Read Target');

    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'close-detail'
      )
    );
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(container.querySelector('tbody')?.textContent).not.toContain('Read Target');
  });

  it('keeps tracking an in-flight mutation across filter switches and isolates mutations by appId', async () => {
    const base = getLogRows()[0];
    let resolveMutationA!: (succeeded: boolean) => void;
    let resolveMutationB!: (succeeded: boolean) => void;
    let resolveFilteredListB!: (val: { list: any[] }) => void;
    let resolveOtherAppMutation!: (succeeded: boolean) => void;

    vi.mocked(searchAppChatLogs)
      // 1. 初始加载
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'needle old' }],
        nextCursor: undefined
      })
      // 2. 场景 A：切换标题搜索后先载入旧状态
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'needle old' }],
        nextCursor: undefined
      })
      // 3. 场景 A：写入落库后按新筛选同步该行
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'needle updated' }],
        nextCursor: undefined
      })
      // 4. 场景 B：切换搜索类型时列表仍在途
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFilteredListB = resolve;
          })
      )
      // 5. 场景 B：列表落盘后补发单行同步
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'needle synced after load' }],
        nextCursor: undefined
      })
      // 6. 场景 C：切换到 app-2 后加载同 chatId 的记录
      .mockResolvedValue({
        list: [{ ...base, _id: 'row-app2', chatId: 'chat-1', title: 'App 2 Log' }],
        nextCursor: undefined
      });

    await render();

    // 场景 A：写入在途时关闭抽屉并切换标题筛选，新列表先返回旧数据，写入随后落库仍需按新筛选同步。
    await click(container.querySelector('tbody tr'));
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveMutationA = resolve;
        })
      );
      detailModalState.onClose?.();
    });
    await setSearch();
    expect(searchAppChatLogs).toHaveBeenCalledTimes(2);
    expect(container.querySelector('tbody')?.textContent).toContain('needle old');

    await act(async () => {
      resolveMutationA(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(vi.mocked(searchAppChatLogs).mock.calls[2][0]).toEqual(
      expect.objectContaining({
        appId: 'app-1',
        chatId: 'chat-1',
        chatSearch: 'needle',
        searchType: 'title',
        cursor: undefined
      })
    );
    expect(container.querySelector('tbody')?.textContent).toContain('needle updated');

    // 场景 B：写入在途时切换筛选，写入先于新列表返回结算，待新列表返回命中该行时立即补发同步。
    await click(container.querySelector('tbody tr'));
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveMutationB = resolve;
        })
      );
      detailModalState.onClose?.();
    });
    await click(container.querySelector('button[aria-label="app:logs_search_type"]'));
    expect(searchAppChatLogs).toHaveBeenCalledTimes(4);

    await act(async () => {
      resolveMutationB(true);
      await Promise.resolve();
    });
    // 列表尚未返回前不提前回查。
    expect(searchAppChatLogs).toHaveBeenCalledTimes(4);

    await act(async () => {
      resolveFilteredListB({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'needle stale' }]
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(5);
    expect(vi.mocked(searchAppChatLogs).mock.calls[4][0]).toEqual(
      expect.objectContaining({
        appId: 'app-1',
        chatId: 'chat-1',
        searchType: 'chatId',
        cursor: undefined
      })
    );
    expect(container.querySelector('tbody')?.textContent).toContain('needle synced after load');

    // 场景 C：app-1 的在途写入在切换到 app-2 后落库，不得误刷 app-2 的同 chatId 记录。
    await click(container.querySelector('tbody tr'));
    await act(async () => {
      detailModalState.onLogMutation?.(
        new Promise<boolean>((resolve) => {
          resolveOtherAppMutation = resolve;
        })
      );
      detailModalState.onClose?.();
    });
    await render({ appId: 'app-2' });
    const callsAfterAppSwitch = vi.mocked(searchAppChatLogs).mock.calls.length;
    expect(callsAfterAppSwitch).toBeGreaterThanOrEqual(6);

    await act(async () => {
      resolveOtherAppMutation(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchAppChatLogs).toHaveBeenCalledTimes(callsAfterAppSwitch);
    expect(container.querySelector('tbody')?.textContent).toContain('App 2 Log');
  });

  it('keeps cached row and selection when mixed-version backend ignores chatId and returns a paginated first page', async () => {
    const base = getLogRows()[0];
    const page1Cursor = { timestamp: 2000, id: '68ad85a7463006c963799a01' };
    vi.mocked(searchAppChatLogs)
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Page 1 Log' }],
        nextCursor: page1Cursor
      })
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-2', chatId: 'chat-2', title: 'Page 2 Log' }],
        nextCursor: undefined
      })
      // 模拟旧版后端忽略 chatId，返回普通首屏并带有 nextCursor。
      .mockResolvedValueOnce({
        list: [{ ...base, _id: 'row-1', chatId: 'chat-1', title: 'Page 1 Log' }],
        nextCursor: page1Cursor
      });

    await render();
    const scrollContainer = container.querySelector(
      '[data-testid="log-table-container"]'
    ) as HTMLDivElement;
    Object.defineProperty(scrollContainer, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scrollContainer, 'scrollHeight', { value: 1000, configurable: true });
    scrollContainer.scrollTop = 550;
    await act(async () => {
      scrollContainer.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });

    setSelectedItemsMock.mockClear();
    const page2Row = [...container.querySelectorAll('tbody tr')].find((row) =>
      row.textContent?.includes('Page 2 Log')
    );
    await click(page2Row);
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'mutate-and-close-detail'
      )
    );

    expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
    expect(container.querySelector('tbody')?.textContent).toContain('Page 2 Log');
    expect(setSelectedItemsMock).not.toHaveBeenCalled();
  });
});
