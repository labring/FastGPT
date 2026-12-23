import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { ChakraProvider } from '@chakra-ui/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import type { GetUsageBodyType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import type { DateRangeType } from '@fastgpt/web/components/common/DateRangePicker';
import type { MultiSelectFilterValue } from '@fastgpt/web/components/common/TagFilter/multiSelectFilterUtils';
import type { UsageFilterController } from '@/pageComponents/account/usage/useUsageFilterController';
import UsagePage from '@/pages/account/usage';
import { contextFor } from './fixtures';

const mocks = vi.hoisted(() => ({
  getUserUsages: vi.fn(),
  getDashboardData: vi.fn(),
  getUsageFilterOptions: vi.fn(),
  downloadFetch: vi.fn(),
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
  selectCategory: undefined as ((value: 'appRun' | 'stt') => void) | undefined,
  latestSourceValue: undefined as MultiSelectFilterValue<UsageSourceEnum> | undefined,
  latestDateSuccess: undefined as ((range: DateRangeType) => void) | undefined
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
  useSafeTranslation: () => ({
    t: (key: string) => (key === 'common:support.wallet.usage.Optimize Prompt' ? '提示词优化' : key)
  })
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
vi.mock('@/web/common/system/utils', () => ({ downloadFetch: mocks.downloadFetch }));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({ onConfirm }: { onConfirm: () => void }) =>
    React.createElement('button', { onClick: onConfirm }, 'confirm export')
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
  default: ({ onSuccess }: { onSuccess?: (range: DateRangeType) => void }) => {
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
    SingleSelectFilter: ({ onChange }: { onChange: (value: 'appRun' | 'stt') => void }) => {
      mocks.selectCategory = onChange;
      return null;
    },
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

describe('UsageTableList empty state', () => {
  let dom: JSDOM;
  let root: Root;

  const flush = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

  const renderPage = async () => {
    await act(async () => {
      root.render(React.createElement(ChakraProvider, null, React.createElement(UsagePage)));
    });
    await flush();
  };

  const findClearButton = () =>
    Array.from(dom.window.document.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_usage:clear_filters'
    );

  const expectGenericEmptyState = () => {
    expect(dom.window.document.body.textContent).toContain('account_usage:no_usage_records');
    expect(dom.window.document.body.textContent).not.toContain('account_usage:no_matching_records');
    expect(findClearButton()).toBeUndefined();
  };

  const expectFilteredEmptyState = () => {
    expect(dom.window.document.body.textContent).toContain('account_usage:no_matching_records');
    expect(dom.window.document.body.textContent).not.toContain('account_usage:no_usage_records');
    const clearButton = findClearButton();
    expect(clearButton).toBeDefined();
    return clearButton!;
  };

  beforeEach(() => {
    vi.useFakeTimers();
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
    vi.stubGlobal('Image', dom.window.Image);
    vi.stubGlobal('SVGElement', dom.window.SVGElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
    vi.stubGlobal('FocusEvent', dom.window.FocusEvent);
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0)
    );
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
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
    mocks.downloadFetch.mockReset();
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
    vi.useRealTimers();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('exports translated project names for current and legacy usage records', async () => {
    await renderPage();
    mocks.getUsageFilterOptions.mockResolvedValueOnce({ context: contextFor(undefined, true) });
    const confirm = Array.from(dom.window.document.querySelectorAll('button')).find(
      (button) => button.textContent === 'confirm export'
    );
    await act(async () => confirm?.click());

    expect(mocks.downloadFetch).toHaveBeenCalledTimes(1);
    expect(mocks.downloadFetch.mock.calls[0][0].body.appNameMap).toMatchObject({
      'common:support.wallet.usage.Optimize Prompt': '提示词优化',
      'common:support.wallet.usage.Code Copilot': 'common:support.wallet.usage.Code Copilot',
      'account_usage:pdf_enhanced_parse': 'account_usage:pdf_enhanced_parse',
      'common:core.app.Question Guide': 'common:core.app.Question Guide',
      'core.app.Question Guide': 'common:core.app.Question Guide',
      'common:support.wallet.usage.Whisper': 'common:support.wallet.usage.Whisper',
      'support.wallet.usage.Whisper': 'common:support.wallet.usage.Whisper',
      'core.dataset.training.Auto mode': 'common:core.dataset.training.Auto mode'
    });
  });

  it('renders generic no_usage_records without clear button for unfiltered admin states', async () => {
    await renderPage();
    expectGenericEmptyState();

    for (const type of ['department', 'group'] as const) {
      await act(async () => {
        mocks.latestController?.changeType(type);
      });
      await flush();
      expectGenericEmptyState();
    }

    await act(async () => {
      mocks.latestSourceChange?.({ mode: 'selected', values: [] });
    });
    await flush();
    expectGenericEmptyState();
  });

  it('renders generic no_usage_records for ordinary members even if context carries stale subject ids', async () => {
    mocks.userInfo = {
      team: {
        teamId: '100000000000000000000001',
        tmbId: '200000000000000000000001',
        permission: {
          hasManagePer: false
        }
      }
    };
    // 首次响应带回残留主体 ID 会改变 queryKey 并触发分页刷新，刷新时持续返回同一上下文以验证收敛后的空态。
    mocks.getUserUsages.mockResolvedValue({
      list: [],
      total: 0,
      context: {
        ...contextFor({ type: 'member', ids: [] }, false),
        subjectFilter: { type: 'member', ids: ['200000000000000000000002'] }
      }
    });

    await renderPage();
    expect(mocks.getUserUsages).toHaveBeenCalledTimes(2);
    expect(mocks.latestController?.canManageMembers).toBe(false);
    expect(mocks.latestController?.subjectFilter.ids).toEqual(['200000000000000000000002']);
    expectGenericEmptyState();
  });

  it.each([
    {
      type: 'member' as const,
      id: '200000000000000000000002',
      name: 'Member B'
    },
    {
      type: 'department' as const,
      id: '300000000000000000000001',
      name: 'Engineering'
    },
    {
      type: 'group' as const,
      id: '400000000000000000000001',
      name: 'Core Group'
    }
  ])(
    'renders filtered empty state and clears selected $type filter while keeping subject type',
    async ({ type, id, name }) => {
      await renderPage();

      await act(async () => {
        mocks.latestController?.changeType(type);
        mocks.latestController?.toggleItem({
          id,
          name,
          status: TeamMemberStatusEnum.active
        });
      });
      await flush();

      const clearButton = expectFilteredEmptyState();
      await act(async () => {
        clearButton.click();
      });
      await flush();

      expect(mocks.latestController?.subjectFilter).toEqual({ type, ids: [] });
      expectGenericEmptyState();
    }
  );

  it('clears both subject and source filters while keeping the selected date range on UsagePage', async () => {
    await renderPage();
    expectGenericEmptyState();

    const customRange: DateRangeType = {
      from: new Date('2026-11-01T00:00:00.000Z'),
      to: new Date('2026-11-05T00:00:00.000Z')
    };
    await act(async () => {
      mocks.selectCategory?.('appRun');
    });
    await flush();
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

    const clearButton = expectFilteredEmptyState();
    await act(async () => {
      clearButton.click();
    });
    await flush();

    expect(mocks.latestController?.subjectFilter).toEqual({ type: 'department', ids: [] });
    expect(mocks.latestController?.requestParams.usageCategory).toBeUndefined();
    expect(mocks.latestController?.requestParams.usageSubcategories).toBeUndefined();
    expect(mocks.latestController?.requestParams.dateStart).toBe(dateStartBeforeClear);
    expect(mocks.latestController?.requestParams.dateEnd).toBe(dateEndBeforeClear);
    expectGenericEmptyState();
  });

  it('clears source filter for admins and ordinary members without touching subject type', async () => {
    for (const hasManagePer of [true, false]) {
      mocks.userInfo = {
        team: {
          teamId: '100000000000000000000001',
          tmbId: '200000000000000000000001',
          permission: { hasManagePer }
        }
      };

      await renderPage();
      expectGenericEmptyState();

      await act(async () => {
        if (hasManagePer) {
          mocks.latestController?.changeType('group');
        }
        mocks.selectCategory?.('appRun');
      });
      await flush();

      const clearButton = expectFilteredEmptyState();
      await act(async () => {
        clearButton.click();
      });
      await flush();

      expect(mocks.latestController?.requestParams.usageCategory).toBeUndefined();
      expect(mocks.latestController?.requestParams.usageSubcategories).toBeUndefined();
      expect(mocks.latestController?.subjectFilter).toEqual({
        type: hasManagePer ? 'group' : 'member',
        ids: []
      });
      expectGenericEmptyState();

      await act(async () => root.unmount());
      root = createRoot(dom.window.document.getElementById('root')!);
    }
  });

  it('renders common:UnKnow for rows with unknown usage source', async () => {
    mocks.getUserUsages.mockResolvedValue({
      list: [
        {
          id: '68ee0bd23d17260b7829b139',
          time: new Date('2026-11-01T00:00:00.000Z'),
          appName: 'Legacy App',
          source: UNKNOWN_ENUM_VALUE,
          totalPoints: 3,
          list: [],
          sourceMember: { name: 'Member A', status: TeamMemberStatusEnum.active }
        }
      ],
      total: 1,
      context: contextFor({ type: 'member', ids: [] }, true)
    });

    await renderPage();
    expect(dom.window.document.body.textContent).toContain('common:UnKnow');
  });
});
