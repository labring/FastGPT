// @vitest-environment jsdom

import React, { act } from 'react';
import { ChakraProvider } from '@chakra-ui/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';

import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import type { GetUsageBodyType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import type { DateRangeType } from '@fastgpt/web/components/common/DateRangePicker';
import type { UsageFilterController } from '@/pageComponents/account/usage/useUsageFilterController';
import UsagePage from '@/pages/account/usage';
import { contextFor } from './fixtures';

const mocks = vi.hoisted(() => ({
  getUserUsages: vi.fn(),
  getDashboardData: vi.fn(),
  getUsageFilterOptions: vi.fn(),
  download: vi.fn(),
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
  detail: vi.fn(),
  latestController: undefined as UsageFilterController | undefined,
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
  default: () => (props: unknown) => {
    mocks.detail(props);
    return null;
  }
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
vi.mock('@/web/common/system/useExportDownload', () => ({
  useExportDownload: () => mocks.download
}));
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

describe('UsageTableList', () => {
  let container: HTMLDivElement;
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

  const openTypeFilter = async () => {
    const trigger = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.startsWith('account_usage:user_type')
    );
    if (!trigger) throw new Error('Missing usage type filter');
    await act(async () => trigger.click());
    await flush();
    return trigger;
  };

  const clickOption = async (label: string) => {
    const option = Array.from(document.querySelectorAll('button, label')).find(
      (element) => element.textContent === label
    );
    if (!(option instanceof HTMLElement)) throw new Error(label);
    await act(async () => option.click());
    await flush();
  };

  const findClearButton = () =>
    Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_usage:clear_filters'
    );

  const expectGenericEmptyState = () => {
    expect(document.body.textContent).toContain('account_usage:no_usage_records');
    expect(document.body.textContent).not.toContain('account_usage:no_matching_records');
    expect(findClearButton()).toBeUndefined();
  };

  const expectFilteredEmptyState = () => {
    expect(document.body.textContent).toContain('account_usage:no_matching_records');
    expect(document.body.textContent).not.toContain('account_usage:no_usage_records');
    const clearButton = findClearButton();
    expect(clearButton).toBeDefined();
    return clearButton!;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('React', React);
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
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

    mocks.latestDateSuccess = undefined;
    mocks.download.mockReset();
    mocks.toast.mockReset();
    mocks.getUserUsages.mockReset().mockImplementation(async (body: GetUsageBodyType) => ({
      list: [],
      total: 0,
      context: contextFor(body.subjectFilter, mocks.userInfo.team.permission.hasManagePer)
    }));

    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    container.remove();
    vi.unstubAllGlobals();
  });

  it('opens details with one request and uses the returned order instead of the stale summary', async () => {
    const summary = {
      id: '68ee0bd23d17260b7829b139',
      time: new Date(),
      source: UNKNOWN_ENUM_VALUE,
      totalPoints: 0,
      totalTokens: 0,
      list: []
    };
    const detail = {
      ...summary,
      totalPoints: 1,
      totalTokens: 5,
      list: [{ moduleName: 'Chat', amount: 1, totalTokens: 5 }]
    };
    const page = { total: 1, context: contextFor() };
    mocks.getUserUsages.mockResolvedValue({ ...page, list: [summary] });
    await renderPage();
    expect(mocks.getUserUsages).toHaveBeenCalledWith(
      expect.objectContaining({ summaryOnly: true })
    );
    mocks.getUserUsages.mockClear().mockResolvedValue({ ...page, list: [detail] });
    await clickOption('account_usage:details');
    expect(mocks.getUserUsages).toHaveBeenCalledTimes(1);
    expect(mocks.getUserUsages.mock.calls[0][0].usageId).toBe(summary.id);
    expect(mocks.getUserUsages.mock.calls[0][0].summaryOnly).not.toBe(true);
    expect(mocks.detail).toHaveBeenCalledWith(expect.objectContaining({ usage: detail }));
  });

  it('limits scenes to one category and falls back to the full category on last deselection', async () => {
    await renderPage();
    const params = () => mocks.getUserUsages.mock.lastCall?.[0];
    expect(
      Array.from(document.querySelectorAll('thead:not([aria-hidden]) th'), (th) => th.textContent)
    ).toEqual([
      'common:user.Time',
      'account_usage:member',
      'account_usage:category_scene',
      'account_usage:related_object',
      'account_usage:token_length',
      'account_usage:total_points',
      'account_usage:details'
    ]);
    const typeTrigger = await openTypeFilter();
    const clear = () =>
      Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent === 'common:Clear'
      );
    expect(clear()?.disabled).toBe(true);
    expect(document.body.textContent).toContain('account_usage:all_selected');
    expect(document.body.textContent).not.toContain('account_usage:source');
    await clickOption('account_usage:category_debug');
    expect(clear()?.disabled).toBe(false);
    expect(params().usageCategory).toBe('debug');
    expect(params().usageScenes).toBeUndefined();
    await clickOption('account_usage:category_app');
    expect(params().usageScenes).toEqual(['app']);
    expect(document.body.textContent).toContain(
      'account_usage:category_debug-account_usage:category_app'
    );
    await clickOption('account_usage:category_app');
    expect(params().usageCategory).toBe('debug');
    expect(params().usageScenes).toBeUndefined();
    await clickOption('account_usage:category_node');
    await clickOption('account_usage:category_app');
    expect(document.body.textContent).toContain(
      'account_usage:category_debug-account_usage:scene_count'
    );
    const active = document.querySelectorAll('button[aria-pressed="true"] > :not(style)');
    expect(Array.from(active, (element) => element.textContent)).toContain('2');
    await clickOption('account_usage:category_dataset');
    expect(params().usageCategory).toBe('dataset');
    expect(params().usageScenes).toBeUndefined();
    await clickOption('account_usage:category_training');
    expect(params().usageScenes).toEqual(['training']);
    clear()?.focus();
    await clickOption('common:Clear');
    expect(params().usageCategory).toBeUndefined();
    expect(params().usageScenes).toBeUndefined();
    expect(clear()?.disabled).toBe(true);
    expect(document.activeElement?.textContent).toBe('common:All');
    expect(typeTrigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('exports the selected scenes and translated names for current and legacy usage records', async () => {
    await renderPage();
    await openTypeFilter();
    await clickOption('account_usage:category_dataset');
    await clickOption('account_usage:category_training');
    const confirm = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'confirm export'
    );
    await act(async () => confirm?.click());

    expect(mocks.download).toHaveBeenCalledTimes(1);
    const [body] = mocks.download.mock.calls[0];
    expect(body).toMatchObject({
      usageCategory: 'dataset',
      usageScenes: ['training'],
      categoryMap: {
        dataset: 'account_usage:category_dataset',
        training: 'account_usage:category_training'
      }
    });
    expect(body.title).toBe(
      'common:user.Time,account_usage:member,account_usage:category_scene,account_usage:related_object,account_usage:token_length,account_usage:total_points'
    );
    expect(body.appNameMap).toMatchObject({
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

  it('clears both subject and type filters while keeping the selected date range on UsagePage', async () => {
    await renderPage();
    expectGenericEmptyState();

    const customRange: DateRangeType = {
      from: new Date('2026-11-01T00:00:00.000Z'),
      to: new Date('2026-11-05T00:00:00.000Z')
    };
    await openTypeFilter();
    await clickOption('account_usage:category_debug');
    await clickOption('account_usage:category_app');
    await clickOption('account_usage:category_node');
    await act(async () => {
      mocks.latestDateSuccess?.(customRange);
      mocks.latestController?.changeType('department');
      mocks.latestController?.toggleItem({
        id: '300000000000000000000001',
        name: 'Engineering',
        status: TeamMemberStatusEnum.active
      });
    });
    await flush();

    const dateStartBeforeClear = mocks.latestController?.requestParams.dateStart;
    const dateEndBeforeClear = mocks.latestController?.requestParams.dateEnd;
    expect(mocks.latestController?.subjectFilter).toEqual({
      type: 'department',
      ids: ['300000000000000000000001']
    });
    expect(mocks.latestController?.requestParams).toMatchObject({
      usageCategory: 'debug',
      usageScenes: ['app', 'node']
    });

    const clearButton = expectFilteredEmptyState();
    await act(async () => {
      clearButton.click();
    });
    await flush();

    expect(mocks.latestController?.subjectFilter).toEqual({ type: 'department', ids: [] });
    expect(mocks.latestController?.requestParams.usageCategory).toBeUndefined();
    expect(mocks.latestController?.requestParams.usageScenes).toBeUndefined();
    expect(mocks.latestController?.requestParams.sourceChannel).toBeUndefined();
    expect(mocks.latestController?.requestParams.dateStart).toBe(dateStartBeforeClear);
    expect(mocks.latestController?.requestParams.dateEnd).toBe(dateEndBeforeClear);
    expectGenericEmptyState();
  });

  it('clears type filter for admins and ordinary members without touching subject type', async () => {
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
      });
      await openTypeFilter();
      await clickOption('account_usage:category_debug');

      const clearButton = expectFilteredEmptyState();
      await act(async () => {
        clearButton.click();
      });
      await flush();

      expect(mocks.latestController?.requestParams.usageCategory).toBeUndefined();
      expect(mocks.latestController?.requestParams.usageScenes).toBeUndefined();
      expect(mocks.latestController?.requestParams.sourceChannel).toBeUndefined();
      expect(mocks.latestController?.subjectFilter).toEqual({
        type: hasManagePer ? 'group' : 'member',
        ids: []
      });
      expectGenericEmptyState();

      await act(async () => root.unmount());
      root = createRoot(container);
    }
  });

  it.each([
    ['Legacy App', 'Legacy App'],
    ['core.dataset.training.Auto mode', 'common:core.dataset.training.Auto mode']
  ])('shows the legacy object %s with an unknown source', async (appName, expected) => {
    mocks.getUserUsages.mockResolvedValue({
      list: [
        {
          id: '68ee0bd23d17260b7829b139',
          time: new Date('2026-11-01T00:00:00.000Z'),
          appName,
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
    expect(document.body.textContent).toContain('common:UnKnow');
    expect(document.body.textContent).toContain(expected);
  });

  it('deduplicates single-scene categories in the type filter trigger', async () => {
    await renderPage();
    const trigger = await openTypeFilter();
    await clickOption('account_usage:category_tts');
    await clickOption('account_usage:category_tts');
    expect(trigger.textContent).toContain('account_usage:category_tts');
    expect(trigger.textContent).not.toContain(
      'account_usage:category_tts-account_usage:category_tts'
    );
  });

  it('clears detail modal and stale loading state across filter changes without reviving old details', async () => {
    const summary = {
      id: '68ee0bd23d17260b7829b139',
      time: new Date(),
      source: UNKNOWN_ENUM_VALUE,
      totalPoints: 0,
      totalTokens: 0,
      list: []
    };
    const detail = {
      ...summary,
      totalPoints: 1,
      totalTokens: 5,
      list: [{ moduleName: 'Chat', amount: 1, totalTokens: 5 }]
    };
    const page = { total: 1, context: contextFor() };
    mocks.getUserUsages.mockResolvedValue({ ...page, list: [summary] });
    await renderPage();

    mocks.getUserUsages.mockResolvedValueOnce({ ...page, list: [detail] });
    await clickOption('account_usage:details');
    expect(mocks.detail).toHaveBeenCalledWith(expect.objectContaining({ usage: detail }));

    // Switch filter and switch back: old detail must not reopen automatically
    mocks.detail.mockClear();
    await openTypeFilter();
    await clickOption('account_usage:category_debug');
    await clickOption('common:All');
    expect(mocks.detail).not.toHaveBeenCalled();
  });
});
