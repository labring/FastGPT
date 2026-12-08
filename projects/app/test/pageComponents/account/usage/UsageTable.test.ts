import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { ChakraProvider } from '@chakra-ui/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import type { GetUsageBodyType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import type {
  UsageFilterContext,
  UsageSubjectFilter
} from '@fastgpt/global/support/wallet/usage/filter';
import type { MultiSelectFilterValue } from '@fastgpt/web/components/common/TagFilter';
import UsageTableList from '@/pageComponents/account/usage/UsageTable';
import type { UsageFilterController } from '@/pageComponents/account/usage/useUsageFilterController';
import UsagePage from '@/pages/account/usage';

const mocks = vi.hoisted(() => ({
  getUserUsages: vi.fn(),
  getDashboardData: vi.fn(),
  getUsageFilterOptions: vi.fn(),
  toast: vi.fn(),
  userInfo: {
    team: {
      teamId: '100000000000000000000001',
      tmbId: '200000000000000000000001',
      permission: {
        hasManagePer: true
      }
    }
  },
  latestController: undefined as UsageFilterController | undefined,
  latestSourceChange: undefined as
    | ((value: MultiSelectFilterValue<UsageSourceEnum>) => void)
    | undefined,
  latestSourceValue: undefined as MultiSelectFilterValue<UsageSourceEnum> | undefined,
  latestDateSuccess: undefined as ((range: { from: Date; to: Date }) => void) | undefined
}));

vi.mock('@/web/support/wallet/usage/api', () => ({
  getUserUsages: mocks.getUserUsages,
  getDashboardData: mocks.getDashboardData,
  getUsageFilterOptions: mocks.getUsageFilterOptions
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: mocks.userInfo })
}));
vi.mock('next/router', () => ({
  useRouter: () => ({ query: {}, replace: vi.fn(), pathname: '/account/usage' })
}));
vi.mock('next/dynamic', () => ({
  default: () => () => null
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: true })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: ({ Button }: { Button: React.ReactNode }) =>
    React.createElement(React.Fragment, null, Button)
}));
vi.mock('@/pageComponents/account/AccountContainer', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'account-container' }, children)
}));
vi.mock('@/pageComponents/account/usage/UsageExportButton', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/account/usage/UsageRechargeModal', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/account/usage/UsageSubjectFilter', () => ({
  default: ({ controller }: { controller: UsageFilterController }) => {
    mocks.latestController = controller;
    return null;
  }
}));
vi.mock('@fastgpt/web/components/common/DateRangePicker', () => ({
  default: ({ onSuccess }: { onSuccess?: (range: { from: Date; to: Date }) => void }) => {
    mocks.latestDateSuccess = onSuccess;
    return null;
  }
}));
vi.mock('@fastgpt/web/components/common/Tabs/FillRowTabs', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/TagFilter', async () => {
  const actual = await vi.importActual<typeof import('@fastgpt/web/components/common/TagFilter')>(
    '@fastgpt/web/components/common/TagFilter'
  );
  return {
    ...actual,
    useCommonFilterLabels: () => ({
      all: 'common:All',
      searchPlaceholder: 'common:Search',
      emptyText: 'common:No_data',
      selectedSelf: 'common:filter_me'
    }),
    MultiSelectFilter: ({
      value,
      onChange
    }: {
      value: MultiSelectFilterValue<UsageSourceEnum>;
      onChange: (next: MultiSelectFilterValue<UsageSourceEnum>) => void;
    }) => {
      mocks.latestSourceValue = value;
      mocks.latestSourceChange = onChange;
      return null;
    }
  };
});

const contextFor = (
  subjectFilter: UsageSubjectFilter = { type: 'member', ids: [] },
  manage = true
): UsageFilterContext => ({
  canManageMembers: manage,
  scope: manage ? 'team' : 'self',
  subjectFilter: manage ? subjectFilter : { type: 'member', ids: [] },
  selectedItems: !manage
    ? []
    : subjectFilter.ids.map((id) => ({ id, name: id, status: TeamMemberStatusEnum.active })),
  notices: [],
  selectionChanged: false,
  scopeChanged: false,
  resetPagination: false
});

const createController = (
  overrides: Partial<UsageFilterController> = {}
): UsageFilterController => ({
  canManageMembers: true,
  subjectFilter: { type: 'member', ids: [] },
  context: undefined,
  isOpen: false,
  optionsLoading: false,
  exporting: false,
  search: '',
  directoryId: '',
  options: [],
  directory: undefined,
  requestParams: {
    dateStart: '2026-12-01T00:00:00.000Z',
    dateEnd: '2026-12-08T23:59:59.999Z',
    sources: undefined,
    projectName: '',
    subjectFilter: { type: 'member', ids: [] },
    expectedScope: 'team'
  },
  queryKey: 'key',
  open: vi.fn(),
  close: vi.fn(),
  changeType: vi.fn(),
  toggleItem: vi.fn(),
  clear: vi.fn(),
  searchOptions: vi.fn(),
  navigate: vi.fn(),
  loadMore: vi.fn(),
  fetchUsages: vi.fn(async () => ({ list: [], total: 0 })),
  fetchDashboard: vi.fn(),
  exportUsage: vi.fn(),
  ...overrides
});

describe('UsageTableList empty state', () => {
  let dom: JSDOM;
  let root: Root;

  const flush = () =>
    act(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

  const renderElement = async (element: React.ReactElement) => {
    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, element));
    });
    await flush();
  };

  const findClearButton = () =>
    Array.from(dom.window.document.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_usage:clear_filters'
    );

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost',
      pretendToBeVisual: true
    });
    vi.stubGlobal('React', React);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('SVGElement', dom.window.SVGElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
    vi.stubGlobal('FocusEvent', dom.window.FocusEvent);
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      dom.window.setTimeout(() => cb(0), 0)
    );
    vi.stubGlobal('cancelAnimationFrame', dom.window.clearTimeout.bind(dom.window));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    mocks.userInfo = {
      team: {
        teamId: '100000000000000000000001',
        tmbId: '200000000000000000000001',
        permission: {
          hasManagePer: true
        }
      }
    };
    mocks.latestController = undefined;
    mocks.latestSourceChange = undefined;
    mocks.latestSourceValue = undefined;
    mocks.latestDateSuccess = undefined;
    mocks.toast.mockReset();
    mocks.getUserUsages.mockReset().mockImplementation(async (body: GetUsageBodyType) => ({
      list: [],
      total: 0,
      context: contextFor(body.subjectFilter, mocks.userInfo.team.permission.hasManagePer)
    }));

    root = createRoot(dom.window.document.getElementById('root')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      name: 'default unfiltered admin state',
      overrides: {
        canManageMembers: true,
        subjectFilter: { type: 'member' as const, ids: [] }
      }
    },
    {
      name: 'department type selected with no specific ids',
      overrides: {
        canManageMembers: true,
        subjectFilter: { type: 'department' as const, ids: [] }
      }
    },
    {
      name: 'group type selected with no specific ids',
      overrides: {
        canManageMembers: true,
        subjectFilter: { type: 'group' as const, ids: [] }
      }
    },
    {
      name: 'ordinary member with no source filter even if subjectFilter has stale ids',
      overrides: {
        canManageMembers: false,
        subjectFilter: { type: 'member' as const, ids: ['200000000000000000000002'] }
      }
    }
  ])('renders generic no_usage_records without clear button for $name', async ({ overrides }) => {
    const onClearFilters = vi.fn();
    const controller = createController(overrides);

    await renderElement(
      React.createElement(UsageTableList, {
        controller,
        Tabs: null,
        Selectors: null,
        onClearFilters
      })
    );

    expect(dom.window.document.body.textContent).toContain('account_usage:no_usage_records');
    expect(dom.window.document.body.textContent).not.toContain('account_usage:no_matching_records');
    expect(findClearButton()).toBeUndefined();
  });

  it.each([
    {
      name: 'selected member filter',
      overrides: {
        canManageMembers: true,
        subjectFilter: { type: 'member' as const, ids: ['200000000000000000000002'] }
      }
    },
    {
      name: 'selected department filter',
      overrides: {
        canManageMembers: true,
        subjectFilter: { type: 'department' as const, ids: ['300000000000000000000001'] }
      }
    },
    {
      name: 'selected group filter',
      overrides: {
        canManageMembers: true,
        subjectFilter: { type: 'group' as const, ids: ['400000000000000000000001'] }
      }
    },
    {
      name: 'selected source filter as admin',
      overrides: {
        canManageMembers: true,
        requestParams: {
          dateStart: '2026-12-01T00:00:00.000Z',
          dateEnd: '2026-12-08T23:59:59.999Z',
          sources: [UsageSourceEnum.share],
          projectName: '',
          subjectFilter: { type: 'member' as const, ids: [] },
          expectedScope: 'team' as const
        }
      }
    },
    {
      name: 'selected source filter as ordinary member',
      overrides: {
        canManageMembers: false,
        requestParams: {
          dateStart: '2026-12-01T00:00:00.000Z',
          dateEnd: '2026-12-08T23:59:59.999Z',
          sources: [UsageSourceEnum.api],
          projectName: '',
          subjectFilter: { type: 'member' as const, ids: [] },
          expectedScope: 'self' as const
        }
      }
    }
  ])('renders filtered empty state and invokes onClearFilters for $name', async ({ overrides }) => {
    const onClearFilters = vi.fn();
    const controller = createController(overrides);

    await renderElement(
      React.createElement(UsageTableList, {
        controller,
        Tabs: null,
        Selectors: null,
        onClearFilters
      })
    );

    expect(dom.window.document.body.textContent).toContain('account_usage:no_matching_records');
    expect(dom.window.document.body.textContent).not.toContain('account_usage:no_usage_records');
    const clearButton = findClearButton();
    expect(clearButton).toBeDefined();

    await act(async () => {
      clearButton!.click();
    });
    expect(onClearFilters).toHaveBeenCalledTimes(1);
  });

  it('clears both subject and source filters while keeping the selected date range on UsagePage', async () => {
    await renderElement(React.createElement(UsagePage));

    expect(dom.window.document.body.textContent).toContain('account_usage:no_usage_records');
    expect(findClearButton()).toBeUndefined();

    const customRange = {
      from: new Date('2026-11-01T00:00:00.000Z'),
      to: new Date('2026-11-05T00:00:00.000Z')
    };
    await act(async () => {
      mocks.latestDateSuccess?.(customRange);
      mocks.latestController?.changeType('department');
      mocks.latestController?.toggleItem({
        id: '300000000000000000000001',
        name: 'Engineering',
        status: TeamMemberStatusEnum.active
      });
      mocks.latestSourceChange?.({ mode: 'selected', values: [UsageSourceEnum.share] });
    });
    await flush();

    const dateStartBeforeClear = mocks.latestController?.requestParams.dateStart;
    const dateEndBeforeClear = mocks.latestController?.requestParams.dateEnd;
    expect(mocks.latestController?.subjectFilter).toEqual({
      type: 'department',
      ids: ['300000000000000000000001']
    });
    expect(mocks.latestSourceValue).toEqual({
      mode: 'selected',
      values: [UsageSourceEnum.share]
    });
    expect(dom.window.document.body.textContent).toContain('account_usage:no_matching_records');

    const clearButton = findClearButton();
    expect(clearButton).toBeDefined();
    await act(async () => {
      clearButton!.click();
    });
    await flush();

    expect(mocks.latestController?.subjectFilter).toEqual({ type: 'department', ids: [] });
    expect(mocks.latestSourceValue).toEqual({ mode: 'all', values: [] });
    expect(mocks.latestController?.requestParams.sources).toBeUndefined();
    expect(mocks.latestController?.requestParams.dateStart).toBe(dateStartBeforeClear);
    expect(mocks.latestController?.requestParams.dateEnd).toBe(dateEndBeforeClear);
    expect(dom.window.document.body.textContent).toContain('account_usage:no_usage_records');
    expect(findClearButton()).toBeUndefined();
  });

  it('clears source filter for ordinary members without calling subject clear on UsagePage', async () => {
    mocks.userInfo = {
      team: {
        teamId: '100000000000000000000001',
        tmbId: '200000000000000000000001',
        permission: {
          hasManagePer: false
        }
      }
    };

    await renderElement(React.createElement(UsagePage));

    expect(dom.window.document.body.textContent).toContain('account_usage:no_usage_records');
    expect(findClearButton()).toBeUndefined();

    await act(async () => {
      mocks.latestSourceChange?.({ mode: 'selected', values: [UsageSourceEnum.api] });
    });
    await flush();

    expect(dom.window.document.body.textContent).toContain('account_usage:no_matching_records');
    const clearButton = findClearButton();
    expect(clearButton).toBeDefined();

    await act(async () => {
      clearButton!.click();
    });
    await flush();

    expect(mocks.latestSourceValue).toEqual({ mode: 'all', values: [] });
    expect(dom.window.document.body.textContent).toContain('account_usage:no_usage_records');
    expect(findClearButton()).toBeUndefined();
  });
});
