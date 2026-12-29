import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getLogs: vi.fn(),
  download: vi.fn(),
  date: {} as Record<string, any>,
  member: {} as Record<string, any>,
  event: {} as Record<string, any>,
  total: 326
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('next/router', () => ({ useRouter: () => ({ query: { page: '3' } }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: false }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' }
  })
}));
vi.mock('@/web/support/user/team/operantionLog/api', () => ({ getOperationLogs: mocks.getLogs }));
vi.mock('@/web/common/system/useExportDownload', () => ({
  useExportDownload: () => mocks.download
}));
vi.mock('@fastgpt/web/components/common/DateRangePicker', () => ({
  default: (props: Record<string, any>) => {
    mocks.date = props;
    return null;
  }
}));
vi.mock('@/components/support/user/TeamMemberFilter', () => ({
  default: (props: Record<string, any>) => {
    mocks.member = props;
    return null;
  }
}));
vi.mock('@fastgpt/web/components/common/TagFilter', async () => ({
  ...(await vi.importActual('@fastgpt/web/components/common/TagFilter/multiSelectFilterUtils')),
  MultiSelectFilter: (props: Record<string, any>) => {
    mocks.event = props;
    return null;
  },
  useCommonFilterLabels: () => ({})
}));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src }: { src?: string }) => React.createElement('span', { 'data-avatar': src ?? '' })
}));
vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ children, colorSchema }: React.PropsWithChildren<{ colorSchema?: string }>) =>
    React.createElement('span', { 'data-tag-schema': colorSchema ?? '' }, children)
}));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: ({ text }: { text: React.ReactNode }) => text
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({
    Trigger,
    content,
    onConfirm
  }: {
    Trigger: React.ReactElement<{ onClick?: () => void }>;
    content: string;
    onConfirm: () => Promise<unknown> | unknown;
  }) => {
    const [open, setOpen] = React.useState(false);
    return React.createElement(
      React.Fragment,
      null,
      React.cloneElement(Trigger, { onClick: () => setOpen(true) }),
      open
        ? React.createElement(
            'div',
            { 'data-testid': 'export-confirm-popover' },
            React.createElement('span', { 'data-testid': 'export-confirm-content' }, content),
            React.createElement(
              'button',
              {
                'data-testid': 'export-confirm-submit',
                onClick: () => void Promise.resolve(onConfirm()).then(() => setOpen(false))
              },
              'common:Confirm'
            )
          )
        : null
    );
  }
}));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children)
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: React.forwardRef<
    HTMLDivElement,
    React.PropsWithChildren<{ footer?: React.ReactNode }>
  >(function MockFixedTable({ children, footer }, ref) {
    return React.createElement('div', { ref }, children, footer);
  })
}));
vi.mock('ahooks', async () => {
  const actual = await vi.importActual<typeof import('ahooks')>('ahooks');
  return {
    ...actual,
    useRequest: (service: () => Promise<unknown>, options: Record<string, any> = {}) => {
      const key = JSON.stringify(options.refreshDeps ?? []);
      const run = actual.useMemoizedFn(service);
      React.useEffect(() => {
        if (options.manual === false) void run();
      }, [options.manual, key, run]);
      return { run, runAsync: run, loading: false };
    }
  };
});
vi.mock('@chakra-ui/react', () => {
  const container = (tag: string) =>
    React.forwardRef<HTMLElement, React.PropsWithChildren<Record<string, any>>>(
      function MockContainer({ children, onClick, colSpan }, ref) {
        return React.createElement(tag, { ref, onClick, colSpan }, children);
      }
    );
  return {
    Box: container('div'),
    Flex: container('div'),
    HStack: container('div'),
    Link: container('a'),
    Table: container('table'),
    Tbody: container('tbody'),
    Td: container('td'),
    Th: container('th'),
    Thead: container('thead'),
    Tr: container('tr'),
    Button: ({ children, onClick, isDisabled }: React.PropsWithChildren<Record<string, any>>) =>
      React.createElement('button', { onClick, disabled: isDisabled }, children)
  };
});

import Audit from '@/pageComponents/account/team/Audit';

let host: HTMLDivElement;
let root: Root;
const render = async () => {
  await act(async () => root.render(React.createElement(Audit, { Tabs: null })));
};
const exportButton = () =>
  Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'common:Export'
  )!;
const exportConfirmButton = () =>
  host.querySelector<HTMLButtonElement>('[data-testid="export-confirm-submit"]')!;

describe('audit filters and export interactions', () => {
  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost',
      pretendToBeVisual: true
    });
    vi.stubGlobal('React', React);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    mocks.total = 326;
    mocks.getLogs.mockReset().mockImplementation(async () => ({
      total: mocks.total,
      list: mocks.total
        ? [
            {
              _id: '1',
              event: 'LOGIN',
              timestamp: '2026-01-01T00:00:00.000Z',
              sourceMember: { name: 'Owner', status: 'active' }
            }
          ]
        : []
    }));
    mocks.download.mockReset().mockResolvedValue(undefined);
    window.localStorage.setItem('fastgpt:pagination:page-size:account-team-audit', '50');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    window.localStorage.clear();
    window.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('resets to page one on confirmed filters, retains page size and exports every match without pagination', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 0, 3, 12, 30, 45));
    await render();
    expect(mocks.getLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 100, pageSize: 50 }),
      expect.any(AbortController)
    );
    expect(mocks.member.activeOnly).toBe(false);
    expect(mocks.date.historyLimitDays).toBe(null);
    await act(async () =>
      mocks.date.onSuccess({
        from: new Date(2020, 0, 1),
        to: new Date(2020, 0, 2, 23, 59, 59, 999)
      })
    );
    await act(async () => mocks.member.onChange({ mode: 'selected', values: ['member-a'] }));
    await act(async () => mocks.event.onChange({ mode: 'selected', values: ['LOGIN'] }));
    expect(mocks.getLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 0, pageSize: 50, tmbIds: ['member-a'], events: ['LOGIN'] }),
      expect.any(AbortController)
    );
    await act(async () => exportButton().click());
    expect(mocks.download).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="export-confirm-content"]')?.textContent).toBe(
      'account_team:audit_export_confirm_tip:{"total":326}'
    );
    await act(async () => exportConfirmButton().click());
    const downloadBody = mocks.download.mock.calls[0][0];
    expect(downloadBody).toMatchObject({
      dateStart: expect.stringContaining('2020-01-01'),
      dateEnd: expect.stringContaining('2020-01-02'),
      tmbIds: ['member-a'],
      events: ['LOGIN'],
      locale: 'en'
    });
    expect(downloadBody).not.toHaveProperty('pageNum');
    expect(downloadBody).not.toHaveProperty('pageSize');
    expect(mocks.getLogs.mock.lastCall![0]).not.toHaveProperty('timezone');
    expect(downloadBody).not.toHaveProperty('timezone');
  });

  it('resets date range, member filter, and event filter to defaults', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 0, 3, 12, 30));
    mocks.total = 0;
    await render();
    await act(async () => mocks.member.onChange({ mode: 'selected', values: ['old-member'] }));
    await act(async () => mocks.event.onChange({ mode: 'selected', values: ['LOGIN'] }));
    await act(async () =>
      mocks.date.onSuccess({ from: new Date(2020, 0, 1), to: new Date(2020, 0, 2) })
    );
    expect(exportButton().disabled).toBe(true);
    const reset = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === 'account_team:audit_reset_filters'
    )!;
    await act(async () => reset.click());
    expect(mocks.getLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ tmbIds: undefined, events: undefined }),
      expect.any(AbortController)
    );
    expect(mocks.member.value).toEqual({ mode: 'all', values: [] });
    expect(mocks.event.value).toEqual({ mode: 'all', values: [] });
    expect(mocks.date.dateRange).toEqual({
      from: new Date(2025, 11, 28, 0, 0, 0, 0),
      to: new Date(2026, 0, 3, 23, 59, 59, 999)
    });
  });

  it('blocks duplicate exports while a download is pending', async () => {
    let finish!: () => void;
    mocks.download.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    await render();
    await act(async () => exportButton().click());
    await act(async () => {
      exportConfirmButton().click();
      exportConfirmButton().click();
    });
    expect(mocks.download).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await act(async () => exportButton().click());
    await act(async () => exportConfirmButton().click());
    expect(mocks.download).toHaveBeenCalledTimes(2);
    await act(async () => finish());
  });

  it('shows the fallback reason even when the transfer recipient is hydrated', async () => {
    mocks.getLogs.mockResolvedValue({
      total: 1,
      list: [
        {
          _id: '68ad85a7463006c963799b11',
          event: 'CONFIRM_LEAVE_TEAM',
          timestamp: '2026-11-29T12:00:00.000Z',
          sourceMember: { name: 'Owner Wang', avatar: '/a.png', status: 'active' },
          transferTargetMember: { name: 'Current Owner', avatar: '/b.png', status: 'active' },
          metadata: {
            fallbackReason: 'effective_target_inactive',
            transferTmbId: '68ad85a7463006c963799b02'
          }
        }
      ]
    });
    await render();
    const detail = host.querySelectorAll('tbody tr td')[4]?.textContent;
    expect(detail).toContain('account_team:audit_detail_transfer_fallback');
    expect(detail).toContain('Current Owner');
    expect(detail).not.toContain('audit_detail_transfer_recipient_label');
  });

  it('renders real UserBox with status badges for active, pendingLeave, forbidden, and leave transfer targets', async () => {
    const cases = [
      { event: 'CONFIRM_LEAVE_TEAM', name: 'Target Active', status: 'active', badge: null },
      {
        event: 'CONFIRM_LEAVE_TEAM',
        name: 'Target Pending',
        status: 'pendingLeave',
        badge: 'common:user_leaved'
      },
      {
        event: 'KICK_OUT_TEAM',
        name: 'Target Forbidden',
        status: 'forbidden',
        badge: 'account_team:forbidden'
      },
      { event: 'LEAVE_TEAM', name: 'Target Leave', status: 'leave', badge: 'common:user_leaved' }
    ] as const;
    mocks.getLogs.mockResolvedValue({
      total: cases.length,
      list: cases.map((c, idx) => ({
        _id: `68ad85a7463006c963799b1${idx}`,
        event: c.event,
        timestamp: `2026-11-29T12:0${idx}:00.000Z`,
        sourceMember: { name: 'Owner Wang', avatar: '/a.png', status: 'active' },
        transferTargetMember: { name: c.name, avatar: `/${c.status}.png`, status: c.status },
        metadata: { memberName: `Leaving ${idx}`, transferTargetName: c.name }
      }))
    });
    await render();

    const detailCells = Array.from(host.querySelectorAll('tbody tr')).map(
      (tr) => tr.querySelectorAll('td')[4]
    );
    expect(detailCells).toHaveLength(cases.length);
    cases.forEach((c, idx) => {
      expect(detailCells[idx]?.textContent).toContain(c.name);
      const tag = detailCells[idx]?.querySelector('[data-tag-schema]');
      if (c.badge === null) {
        expect(detailCells[idx]?.querySelector(`[data-avatar="/${c.status}.png"]`)).not.toBeNull();
        expect(tag).toBeNull();
      } else {
        expect(tag?.getAttribute('data-tag-schema')).toBe('gray');
        expect(tag?.textContent).toBe(c.badge);
      }
    });
  });
});
