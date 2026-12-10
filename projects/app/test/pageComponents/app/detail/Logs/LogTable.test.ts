import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { downloadFetch } from '@/web/common/system/utils';
import { getLogKeys, searchAppChatLogs, updateLogKeys } from '@/web/core/app/api/log';
import { batchDeleteChatHistories } from '@/web/core/chat/history/api';
import {
  closeCustomFeedback,
  getFeedbackRecordIds,
  updateFeedbackReadStatus
} from '@/web/core/chat/feedback/api';
import { getChatRecords } from '@/web/core/chat/record/api';
import type { ChatFeedbackContextValue } from '@/components/core/chat/ChatContainer/context/chatFeedbackContext';
import { FeedbackTypeEnum } from '@/components/core/chat/ChatContainer/ChatBox/constants';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { useContextSelector } from 'use-context-selector';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';

type ChatBoxProps = React.ComponentProps<
  typeof import('@/components/core/chat/ChatContainer/ChatBox').default
>;

const appId = '68ad85a7463006c963799a04';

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
const FeedbackControls = ({
  records,
  feedback
}: {
  records: ChatSiteItemType[];
  feedback?: ChatFeedbackContextValue;
}) => {
  const ai = records.filter((record) => record.obj === ChatRoleEnum.AI);
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(
      'output',
      { 'data-testid': 'read-a' },
      String(ai.find((record) => record.dataId === 'a')?.isFeedbackRead)
    ),
    ...ai.map((record) =>
      React.createElement(
        'button',
        { key: record.dataId, onClick: feedback?.onToggleFeedbackReadStatus(record) },
        `${record.isFeedbackRead ? 'unread' : 'read'}-${record.dataId}`
      )
    ),
    ...ai.flatMap((record) =>
      (record.customFeedbacks ?? []).map((label, index) =>
        React.createElement('input', {
          key: label,
          type: 'checkbox',
          'aria-label': label,
          checked: false,
          disabled: feedback?.pendingFeedbackIds.includes(record.dataId),
          onChange: feedback?.onCloseCustomFeedback(record, index)
        })
      )
    )
  );
};

vi.mock('@/components/core/chat/ChatContainer/ChatBox', async () => {
  const { ChatRecordContext } = await import('@/web/core/chat/context/chatRecordContext');
  const { ChatFeedbackContext, ChatFeedbackProvider } =
    await import('@/components/core/chat/ChatContainer/context/chatFeedbackContext');
  const Controls = ({ records }: { records: ChatSiteItemType[] }) => {
    const feedback = useContextSelector(ChatFeedbackContext, (value) => value);
    return React.createElement(FeedbackControls, { records, feedback });
  };
  return {
    default: ({ chatId, logFeedback }: Pick<ChatBoxProps, 'chatId' | 'logFeedback'>) => {
      const records = useContextSelector(ChatRecordContext, (value) => value.chatRecords);
      const setChatRecords = useContextSelector(ChatRecordContext, (value) => value.setChatRecords);
      return React.createElement(
        ChatFeedbackProvider,
        {
          chatId,
          sourceKey: `app:${appId}`,
          chatAuthTarget: { appId },
          fbTypes: [FeedbackTypeEnum.log, FeedbackTypeEnum.custom],
          setChatRecords,
          logFeedback
        },
        React.createElement(
          React.Fragment,
          null,
          React.createElement(
            'button',
            {
              onClick: () =>
                logFeedback?.save({ dataId: 'mark', patch: {}, count: 'markCount' }, saveMark)
            },
            'mark'
          ),
          React.createElement(Controls, { records })
        )
      );
    }
  };
});
vi.mock('@/web/core/chat/api', () => ({
  getInitChatInfo: vi.fn(async () => ({ title: 'Details', app: { type: AppTypeEnum.simple } }))
}));
vi.mock('@/web/core/chat/feedback/api', () => ({
  getFeedbackRecordIds: vi.fn(async () => ({ dataIds: ['a', 'b'], total: 2 })),
  updateFeedbackReadStatus: vi.fn(async () => undefined),
  closeCustomFeedback: vi.fn()
}));
vi.mock('@/web/core/chat/context/chatItemContext', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    default: ({ children }: { children: React.ReactNode }) => children,
    ChatItemContext: createContext({ resetVariables: vi.fn(), setChatBoxData: vi.fn() })
  };
});
vi.mock('@/web/core/chat/record/api', () => ({ getChatRecords: vi.fn() }));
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
vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return { AppContext: createContext({ appDetail: { name: 'App' } }) };
});
vi.mock('@/web/common/system/utils', () => ({ downloadFetch: vi.fn() }));
vi.mock('@/web/core/app/api/log', () => ({
  getLogKeys: vi.fn(async () => ({ logKeys: [] })),
  searchAppChatLogs: vi.fn(),
  updateLogKeys: vi.fn()
}));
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
vi.mock('@/pageComponents/app/detail/Logs/FeedbackTypeFilter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/pageComponents/app/detail/Logs/FeedbackTypeFilter')>()),
  default: ({
    setFeedbackType,
    setUnreadOnly
  }: {
    setFeedbackType: (type: 'all' | 'good' | 'bad') => void;
    setUnreadOnly: (unreadOnly: boolean) => void;
  }) =>
    React.createElement(
      React.Fragment,
      null,
      ...(
        [
          ['bad', 'unread-feedback'],
          ['good', 'unread-good'],
          ['all', 'all-feedback']
        ] as const
      ).map(([type, label]) =>
        React.createElement(
          'button',
          {
            key: type,
            onClick: () => {
              setFeedbackType(type);
              setUnreadOnly(true);
            }
          },
          label
        )
      )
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
    translate.mockImplementation((key: string) => key);
    vi.mocked(getLogKeys).mockResolvedValue({ logKeys: [] });
    vi.mocked(searchAppChatLogs)
      .mockReset()
      .mockImplementation(async () => ({ list: getLogRows() }));
    vi.mocked(updateFeedbackReadStatus).mockReset().mockResolvedValue(undefined);
    vi.mocked(getFeedbackRecordIds).mockReset().mockResolvedValue({ dataIds: [], total: 0 });
    vi.mocked(closeCustomFeedback).mockReset().mockResolvedValue(undefined);
    vi.mocked(getChatRecords)
      .mockReset()
      .mockResolvedValue({
        list: ['a', 'b'].map((dataId) => ({
          id: dataId,
          dataId,
          obj: ChatRoleEnum.AI,
          value: [],
          customFeedbacks: dataId === 'a' ? ['First feedback', 'Second feedback'] : undefined
        })),
        total: 2,
        hasMorePrev: false,
        hasMoreNext: false,
        prevCursor: null,
        nextCursor: null
      });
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
            appId,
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
  const openDetail = async (title: string) => {
    await click(rowWithTitle(title));
    await vi.waitFor(async () => {
      await act(async () => vi.dynamicImportSettled());
      expect(button('mark')).toBeDefined();
    });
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
    localStorage.setItem(
      `app_log_keys_${appId}`,
      JSON.stringify([{ key: 'source', enable: true }])
    );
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
      `app_log_keys_${appId}`,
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
    localStorage.setItem(`app_log_keys_${appId}`, JSON.stringify([{ key: 'user', enable: true }]));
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
      appId,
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
    await openDetail('Editing');
    await click(button('read-a'));
    await closeDetail();
    await openDetail('Editing');
    await act(async () => firstSave.resolve(undefined));
    expect(getFeedbackRecordIds).toHaveBeenCalledWith({
      appId,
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
      await openDetail('needle');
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
        appId,
        chatId: 'needle',
        feedbackType: change === 'title' ? 'bad' : 'good',
        unreadOnly: true
      });
      expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
      await click(button('common:request_more'));
      expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].cursor).toEqual(nextCursor);
    }
  );
  it.each([
    { markCount: 1, reopenBeforeSave: false },
    { markCount: 2, reopenBeforeSave: false },
    { markCount: 2, reopenBeforeSave: true }
  ])(
    'keeps the confirmed mark count (search count: $markCount, reopened: $reopenBeforeSave)',
    async ({ markCount, reopenBeforeSave }) => {
      const save = Promise.withResolvers<void>();
      const search = Promise.withResolvers<Awaited<ReturnType<typeof searchAppChatLogs>>>();
      saveMark.mockReturnValueOnce(save.promise);
      localStorage.setItem(
        `app_log_keys_${appId}`,
        JSON.stringify([
          { key: 'title', enable: true },
          { key: 'annotatedCount', enable: true }
        ])
      );
      const row = { ...makeLogs('needle')[0], markCount: 1 };
      getLogRows.mockReturnValue([row]);
      await render();
      await openDetail('needle');
      await click(button('mark'));
      await closeDetail();
      vi.mocked(searchAppChatLogs).mockReturnValueOnce(search.promise);
      await setSearch();

      const finishSave = () => act(async () => save.resolve());
      const finishSearch = () => act(async () => search.resolve({ list: [{ ...row, markCount }] }));
      if (reopenBeforeSave) {
        await finishSearch();
        await openDetail('needle');
        await finishSave();
      } else {
        await finishSave();
        await finishSearch();
      }
      const column = [...container.querySelectorAll('thead th')].findIndex((cell) =>
        cell.textContent?.includes('app:mark_count')
      );
      expect(rowWithTitle('needle')?.cells[column]?.textContent).toBe('2');
    }
  );
  it.each([true, false])(
    'reads a new unread search after a pending restoration settles (saved: %s)',
    async (saved) => {
      const restore = Promise.withResolvers<Awaited<ReturnType<typeof updateFeedbackReadStatus>>>();
      vi.mocked(updateFeedbackReadStatus)
        .mockResolvedValueOnce(undefined)
        .mockReturnValueOnce(restore.promise);
      vi.mocked(getFeedbackRecordIds)
        .mockResolvedValueOnce({ dataIds: [], total: 0 })
        .mockResolvedValueOnce({ dataIds: ['a'], total: 1 });
      const [row, other] = makeLogs('needle', 'another needle');
      getLogRows.mockReturnValue([row, other]);
      const nextCursor = { timestamp: 1767312000000, id: '68ad85a7463006c963799a05' };

      await render();
      await click(button('unread-feedback'));
      await openDetail('needle');
      await click(button('read-a'));
      expect(logTitles()).toEqual(['another needle']);
      await click(button('unread-a'));
      await closeDetail();

      let restored = false;
      vi.mocked(searchAppChatLogs)
        .mockImplementationOnce(async () => ({
          list: restored ? [row, other] : [other],
          nextCursor
        }))
        .mockResolvedValueOnce({ list: [] });
      await setSearch();

      await act(async () => {
        if (saved) {
          restored = true;
          restore.resolve(undefined);
        } else {
          restore.reject(new Error('feedback write failed'));
        }
      });
      expect(logTitles()).toEqual(saved ? ['needle', 'another needle'] : ['another needle']);
      expect(searchAppChatLogs).toHaveBeenCalledTimes(3);
      await click(button('common:request_more'));
      expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].cursor).toEqual(nextCursor);
    }
  );

  it('shares pending and confirmed custom feedback across reopened details', async () => {
    const save = Promise.withResolvers<Awaited<ReturnType<typeof closeCustomFeedback>>>();
    vi.mocked(closeCustomFeedback).mockReturnValueOnce(save.promise);
    await render();
    await openDetail('Question');
    const checkbox = (label: string) =>
      container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    await click(checkbox('First feedback'));
    expect(closeCustomFeedback).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await closeDetail();
    await openDetail('Question');
    expect(checkbox('Second feedback')?.disabled).toBe(true);
    await act(async () => save.resolve(undefined));
    expect(checkbox('First feedback')).toBeNull();
    expect(checkbox('Second feedback')?.disabled).toBe(false);
    await click(checkbox('Second feedback'));
    expect(closeCustomFeedback).toHaveBeenLastCalledWith(expect.objectContaining({ index: 0 }));
    expect(searchAppChatLogs).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'selects a remaining unread message when filtering a reopened detail (batched: %s)',
    async (batched) => {
      const save = Promise.withResolvers<Awaited<ReturnType<typeof updateFeedbackReadStatus>>>();
      const unread = Promise.withResolvers<Awaited<ReturnType<typeof getFeedbackRecordIds>>>();
      vi.mocked(updateFeedbackReadStatus).mockReturnValueOnce(save.promise);
      vi.mocked(getFeedbackRecordIds).mockImplementation((params) =>
        params.unreadOnly ? unread.promise : Promise.resolve({ dataIds: ['b', 'a'], total: 2 })
      );
      await render();
      await openDetail('Question');
      await click(button('read-a'));
      await closeDetail();
      await openDetail('Question');
      const menuItem = (label: string) =>
        [...container.querySelectorAll('[role="menuitem"]')].find(
          (item) => item.textContent === label
        );
      await click(button('app:logs_keys_feedback'));
      await click(menuItem('app:logs_has_bad_feedback'));
      const position = () => button('chat:Next')?.parentElement?.parentElement?.textContent;
      expect(position()).toContain('2/2');
      await click(menuItem('app:logs_unread_only'));
      const finishLookup = () => unread.resolve({ dataIds: ['b', 'a'], total: 2 });
      if (batched) {
        await act(async () => {
          save.resolve(undefined);
          finishLookup();
        });
      } else {
        await act(async () => finishLookup());
        expect(position()).toContain('2/2');
        await act(async () => save.resolve(undefined));
      }
      expect(position()).toContain('1/1');
    }
  );

  it.each([true, false])(
    'keeps a restored conversation around an older unread lookup (restore first: %s)',
    async (restoreFirst) => {
      const oldLookup = Promise.withResolvers<Awaited<ReturnType<typeof getFeedbackRecordIds>>>();
      const restore = Promise.withResolvers<void>();
      const latestLookup =
        Promise.withResolvers<Awaited<ReturnType<typeof getFeedbackRecordIds>>>();
      vi.mocked(getFeedbackRecordIds)
        .mockReturnValueOnce(oldLookup.promise)
        .mockReturnValueOnce(latestLookup.promise);
      const [row, other] = makeLogs('Question', 'Other conversation');
      const nextCursor = { timestamp: 1767312000000, id: '68ad85a7463006c963799a05' };
      let read = false;

      vi.mocked(updateFeedbackReadStatus).mockImplementation(async ({ isRead }) => {
        if (!isRead) await restore.promise;
        read = isRead;
      });
      vi.mocked(getChatRecords).mockImplementation(async () => ({
        list: [{ id: 'a', dataId: 'a', obj: ChatRoleEnum.AI, value: [], isFeedbackRead: read }],
        total: 1,
        hasMorePrev: false,
        hasMoreNext: false,
        prevCursor: null,
        nextCursor: null
      }));
      vi.mocked(searchAppChatLogs).mockImplementation(async ({ unreadOnly }) => ({
        list: unreadOnly && read ? [other] : [row, other],
        nextCursor
      }));

      await render();
      await click(button('unread-feedback'));
      await openDetail('Question');
      await click(button('read-a'));
      await closeDetail();

      await click(button('all-feedback'));
      await openDetail('Question');
      await click(button('unread-a'));
      await closeDetail();
      const finishRestore = () => act(async () => restore.resolve());
      if (restoreFirst) await finishRestore();
      await click(button('unread-feedback'));

      await act(async () => oldLookup.resolve({ dataIds: [], total: 0 }));
      if (!restoreFirst) await finishRestore();
      expect(logTitles()).toEqual(['Question', 'Other conversation']);
      await act(async () => latestLookup.resolve({ dataIds: ['a'], total: 1 }));
      vi.mocked(searchAppChatLogs).mockResolvedValueOnce({ list: [] });
      await click(button('common:request_more'));
      expect(vi.mocked(searchAppChatLogs).mock.lastCall?.[0].cursor).toEqual(nextCursor);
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
    expect(batchDeleteChatHistories).toHaveBeenCalledWith({ appId, chatIds: ['needle'] });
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
    localStorage.setItem(`app_log_search_type_${appId}`, JSON.stringify('chatId'));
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
    expect(JSON.parse(localStorage.getItem(`app_log_search_type_${appId}`) || 'null')).toBe(
      'chatId'
    );
    expect(searchAppChatLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchType: 'chatId', cursor: undefined }),
      expect.any(AbortController)
    );
  });
});
