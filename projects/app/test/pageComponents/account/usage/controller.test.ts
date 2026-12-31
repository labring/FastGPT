import { JSDOM } from 'jsdom';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useUsageFilterController,
  type UsageFilterController
} from '@/pageComponents/account/usage/useUsageFilterController';
import type { UsageSubjectFilter } from '@fastgpt/global/support/wallet/usage/filter';
import type {
  GetUsageBodyType,
  GetUsageDashboardBodyType,
  UsageFilterOptionsBody,
  UsageFilterOptionsResponse
} from '@fastgpt/global/openapi/support/wallet/usage/api';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { contextFor } from './fixtures';

const mocks = vi.hoisted(() => ({
  getUserUsages: vi.fn(),
  getDashboardData: vi.fn(),
  options: vi.fn(),
  downloadFetch: vi.fn(),
  toast: vi.fn(),
  t: (key: string) => key
}));
vi.mock('@/web/support/wallet/usage/api', () => ({
  getUserUsages: mocks.getUserUsages,
  getDashboardData: mocks.getDashboardData,
  getUsageFilterOptions: mocks.options
}));
vi.mock('@/web/common/system/useExportDownload', () => ({
  useExportDownload: () => mocks.downloadFetch
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: mocks.t })
}));

vi.mock('next/router', () => ({ useRouter: () => ({ query: {}, replace: vi.fn() }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));

const team = '100000000000000000000001',
  a = '200000000000000000000001',
  b = '200000000000000000000002';
const filters = {
  dateRange: { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-03T00:00:00Z') },
  sceneFilter: { mode: 'all' as const, values: [] },
  projectName: 'App',
  unit: 'day' as const
};
const mapping = { objectMap: {}, categoryMap: {}, title: 'Time,Member,Type,Object,Tokens,Points' };

const normalizeSubjectFilter = (
  subjectFilter?: UsageFilterOptionsBody['subjectFilter']
): UsageSubjectFilter | undefined =>
  subjectFilter
    ? {
        type: subjectFilter.type,
        ids: subjectFilter.ids.map(String)
      }
    : undefined;

const optionsFor = (body: UsageFilterOptionsBody, manage = true): UsageFilterOptionsResponse => ({
  context: contextFor(normalizeSubjectFilter(body.subjectFilter), manage),
  list: [],
  total: 0,
  hasMore: false,
  breadcrumbs: []
});

describe('useUsageFilterController', () => {
  let dom: JSDOM, root: Root, controller: UsageFilterController;
  const ChildObserver = ({ ctrl }: { ctrl: UsageFilterController }) => {
    const { fetchDashboard, queryKey } = ctrl;
    React.useEffect(() => {
      void fetchDashboard();
    }, [fetchDashboard, queryKey]);
    return null;
  };
  const Harness = (props: {
    teamId?: string;
    canManage?: boolean;
    filters?: typeof filters;
    withChild?: boolean;
  }) => {
    controller = useUsageFilterController({
      teamId: props.teamId ?? team,
      canManage: props.canManage ?? true,
      filters: props.filters ?? filters
    });
    return props.withChild ? React.createElement(ChildObserver, { ctrl: controller }) : null;
  };
  const flush = () =>
    act(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
  const render = async (props: React.ComponentProps<typeof Harness> = {}) => {
    await act(async () => root.render(React.createElement(Harness, props)));
    await flush();
  };

  beforeEach(async () => {
    dom = new JSDOM('<!doctype html><div id="host"></div>', {
      url: 'http://localhost',
      pretendToBeVisual: true
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.getUserUsages.mockReset().mockImplementation(async (body: GetUsageBodyType) => ({
      list: [],
      total: 10,
      context: contextFor(body.subjectFilter)
    }));
    mocks.getDashboardData
      .mockReset()
      .mockImplementation(async (body: GetUsageDashboardBodyType) => ({
        list: [],
        context: contextFor(body.subjectFilter)
      }));
    mocks.options
      .mockReset()
      .mockImplementation(async (body: UsageFilterOptionsBody) => optionsFor(body));
    mocks.downloadFetch.mockReset().mockResolvedValue(undefined);
    mocks.toast.mockReset();
    root = createRoot(document.getElementById('host')!);
    await render();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('updates selection, resets on team change before child effects, and ignores clicking the active type', async () => {
    await render({ withChild: true });
    await act(async () =>
      controller.toggleItem({ id: a, name: 'Member A', status: TeamMemberStatusEnum.active })
    );
    expect(controller.subjectFilter).toEqual({ type: 'member', ids: [a] });

    mocks.options.mockClear();
    await act(async () => controller.changeType('member'));
    expect(mocks.options).not.toHaveBeenCalled();

    mocks.getDashboardData.mockClear();
    await render({ teamId: b, withChild: true });
    expect(controller.subjectFilter).toEqual({ type: 'member', ids: [] });
    expect(mocks.getDashboardData).toHaveBeenCalledTimes(1);
    expect(mocks.getDashboardData).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectFilter: { type: 'member', ids: [] },
        expectedScope: 'team'
      })
    );
  });

  it('clears selection while keeping the active subject type and resetting department directory', async () => {
    await act(async () => controller.changeType('department'));
    const selected: UsageSubjectFilter = {
      type: 'department',
      ids: [a]
    };
    mocks.options.mockImplementation(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body),
      list: [
        {
          id: body.departmentDirectoryId ? a : b,
          name: body.departmentDirectoryId ? 'Sub Dept' : 'Root Dept',
          status: TeamMemberStatusEnum.active
        }
      ]
    }));
    await act(async () => controller.open());
    await act(async () => controller.navigate(a));
    await act(async () => controller.searchOptions('sub'));
    await act(async () =>
      controller.toggleItem({ id: a, name: 'Sub Dept', status: TeamMemberStatusEnum.active })
    );
    await flush();
    expect(controller.subjectFilter).toEqual(selected);
    expect(controller.context?.selectedItems).toMatchObject([{ id: a, name: 'Sub Dept' }]);

    await act(async () => controller.clear());
    expect(controller.subjectFilter).toEqual({ type: 'department', ids: [] });
    expect(controller.context?.selectedItems).toEqual([]);
    expect(controller.directoryId).toBe('');
    expect(controller.search).toBe('');
    await flush();
    expect(controller.options.map((item) => item.id)).toEqual([b]);
  });

  it('ignores stale options, usage and export responses after selection, type, permission, team or date changes', async () => {
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const pendingUsagesResponse = deferred<unknown>();
    mocks.getUserUsages.mockImplementationOnce(() => pendingUsagesResponse.promise);
    const pendingUsages = controller.fetchUsages({
      ...controller.requestParams,
      pageNum: 1,
      pageSize: 10
    });
    await act(async () =>
      controller.toggleItem({ id: a, name: 'Member A', status: TeamMemberStatusEnum.active })
    );
    await act(async () => {
      pendingUsagesResponse.resolve({
        list: [],
        total: 1,
        context: contextFor({ type: 'member', ids: [] })
      });
      await pendingUsages;
    });
    expect(controller.subjectFilter).toEqual({ type: 'member', ids: [a] });

    await act(async () => controller.changeType('department'));
    await act(async () => controller.open());
    await flush();

    const deptResponse = optionsFor({
      intent: 'options',
      subjectFilter: { type: 'department', ids: [a] },
      expectedScope: 'team'
    });
    const pendingBrowse = deferred<UsageFilterOptionsResponse>();
    mocks.options.mockImplementationOnce(() => pendingBrowse.promise);
    await act(async () => controller.navigate(a));
    mocks.options.mockImplementationOnce(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body),
      list: [{ id: b, name: 'Group B', status: TeamMemberStatusEnum.active }]
    }));
    await act(async () => controller.changeType('group'));
    await flush();
    await act(async () => pendingBrowse.resolve(deptResponse));
    await flush();
    expect(controller.subjectFilter).toEqual({ type: 'group', ids: [] });
    expect(controller.options.map((item) => item.id)).toEqual([b]);

    await act(async () => controller.changeType('department'));
    await flush();
    const pendingPermBrowse = deferred<UsageFilterOptionsResponse>();
    mocks.options.mockImplementationOnce(() => pendingPermBrowse.promise);
    await act(async () => controller.navigate(a));
    await render({ canManage: false });
    await act(async () => pendingPermBrowse.resolve(deptResponse));
    await flush();
    expect(controller.canManageMembers).toBe(false);
    expect(controller.subjectFilter).toEqual({ type: 'member', ids: [] });

    await render({ canManage: true });
    const signing = deferred<void>();
    mocks.downloadFetch.mockImplementationOnce(() => signing.promise);
    let pendingExport!: Promise<void>;
    await act(async () => {
      pendingExport = controller.exportUsage(mapping);
    });
    await flush();
    await render({
      filters: {
        ...filters,
        dateRange: { from: new Date('2026-11-02T00:00:00Z'), to: new Date('2026-11-04T00:00:00Z') }
      }
    });
    await act(async () => {
      signing.resolve();
      await pendingExport;
    });
    expect(mocks.downloadFetch.mock.calls[0][1].isCurrent()).toBe(false);
  });

  it('consumes paired dashboard data and context from a single request without separate validation races', async () => {
    await act(async () => controller.changeType('group'));
    await act(async () =>
      controller.toggleItem({ id: a, name: 'Group A', status: TeamMemberStatusEnum.active })
    );
    expect(controller.subjectFilter).toEqual({ type: 'group', ids: [a] });
    const groupQueryKey = controller.queryKey;

    mocks.options.mockClear();
    mocks.getDashboardData.mockResolvedValueOnce({
      list: [{ date: new Date('2026-11-01T00:00:00Z'), totalPoints: 20 }],
      context: {
        ...contextFor({ type: 'group', ids: [] }),
        notices: ['GROUP_INVALID'],
        selectionChanged: true,
        resetPagination: true
      }
    });

    let points: Awaited<ReturnType<typeof controller.fetchDashboard>> = [];
    await act(async () => {
      points = await controller.fetchDashboard();
    });
    expect(mocks.options).not.toHaveBeenCalled();
    expect(points).toEqual([{ date: '2026-11-01', totalPoints: 20 }]);
    expect(controller.subjectFilter).toEqual({ type: 'group', ids: [] });
    expect(controller.queryKey).not.toBe(groupQueryKey);
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:group_invalid'
    });

    await act(async () => controller.changeType('department'));
    expect(controller.subjectFilter).toEqual({ type: 'department', ids: [] });
    mocks.getDashboardData.mockResolvedValueOnce({
      list: [{ date: new Date('2026-11-01T00:00:00Z'), totalPoints: 10 }],
      context: {
        ...contextFor({ type: 'department', ids: [] }, false),
        notices: ['PERMISSION_CHANGED'],
        scopeChanged: true,
        resetPagination: true
      }
    });
    await act(async () => {
      points = await controller.fetchDashboard();
    });
    expect(points).toEqual([{ date: '2026-11-01', totalPoints: 10 }]);
    expect(controller.canManageMembers).toBe(false);
    expect(controller.subjectFilter).toEqual({ type: 'member', ids: [] });
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:permission_changed'
    });
  });

  it('invalidates self context and refreshes team scope when canManage elevates from false to true', async () => {
    await render({ canManage: false });
    mocks.getUserUsages.mockImplementationOnce(async (body: GetUsageBodyType) => ({
      list: [],
      total: 1,
      context: contextFor(body.subjectFilter, false)
    }));
    await act(async () => {
      await controller.fetchUsages({
        ...controller.requestParams,
        pageNum: 1,
        pageSize: 10
      });
    });
    expect(controller.canManageMembers).toBe(false);
    expect(controller.requestParams.expectedScope).toBe('self');
    const selfQueryKey = controller.queryKey;

    let resolveLateSelf!: (value: unknown) => void;
    mocks.getUserUsages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateSelf = resolve;
        })
    );
    const pendingSelf = controller.fetchUsages({
      ...controller.requestParams,
      pageNum: 1,
      pageSize: 10
    });

    mocks.options.mockClear();
    await render({ canManage: true });
    expect(controller.canManageMembers).toBe(true);
    expect(controller.context).toBeUndefined();
    expect(controller.requestParams.expectedScope).toBe('team');
    expect(controller.queryKey).not.toBe(selfQueryKey);

    await act(async () => {
      resolveLateSelf({
        list: [],
        total: 1,
        context: contextFor({ type: 'member', ids: [] }, false)
      });
      await pendingSelf;
    });
    expect(controller.canManageMembers).toBe(true);
    expect(controller.requestParams.expectedScope).toBe('team');

    await act(async () => controller.open());
    await flush();
    expect(controller.isOpen).toBe(true);
    expect(mocks.options).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: 'options',
        expectedScope: 'team'
      }),
      expect.anything()
    );
  });

  it('browses, searches, navigates, appends options, and handles ORG_PATH_RESET in a single options call', async () => {
    mocks.options.mockImplementation(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body),
      list: [{ id: a, name: 'Option A', status: TeamMemberStatusEnum.active }],
      total: 2,
      hasMore: body.intent === 'options' && (body.pagination?.offset ?? 0) === 0
    }));
    await act(async () => controller.open());
    await flush();
    expect(controller.options).toHaveLength(1);

    await act(async () => controller.loadMore());
    await flush();
    expect(controller.options).toHaveLength(2);

    await act(async () => controller.changeType('department'));
    await flush();
    mocks.options.mockImplementationOnce(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body),
      context: {
        ...contextFor(normalizeSubjectFilter(body.subjectFilter)),
        subjectFilter: { type: 'department', ids: [] },
        notices: ['ORG_PATH_RESET'],
        selectionChanged: true,
        resetPagination: true
      },
      list: [{ id: b, name: 'Root Dept', status: TeamMemberStatusEnum.active }],
      total: 1,
      hasMore: false
    }));
    await act(async () => controller.navigate(a));
    await flush();

    expect(controller.directoryId).toBe('');
    expect(controller.options.map((item) => item.id)).toEqual([b]);
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:organization_updated'
    });
  });

  it('uses the new directory offset when ORG_PATH_RESET arrives during append', async () => {
    await act(async () => controller.changeType('department'));
    mocks.options.mockImplementation(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body),
      list: [
        { id: a, name: 'before' },
        { id: b, name: 'after' }
      ],
      total: 4
    }));
    await act(async () => controller.open());
    await flush();
    mocks.options.mockImplementationOnce(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body),
      context: {
        ...contextFor(normalizeSubjectFilter(body.subjectFilter)),
        notices: ['ORG_PATH_RESET'],
        resetPagination: true
      },
      list: [{ id: b, name: 'root' }],
      total: 3
    }));
    await act(async () => controller.loadMore());
    await flush();
    expect(mocks.options.mock.lastCall?.[0].pagination.offset).toBe(2);
    expect(controller.options.map((item) => item.id)).toEqual([b]);
    await act(async () => controller.loadMore());
    expect(mocks.options.mock.lastCall?.[0].pagination.offset).toBe(1);
  });

  it('closes options and blocks management when permission is lost', async () => {
    await act(async () => controller.open());
    await flush();
    expect(controller.isOpen).toBe(true);

    mocks.options.mockImplementationOnce(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body, false),
      context: {
        ...contextFor(normalizeSubjectFilter(body.subjectFilter), false),
        notices: ['PERMISSION_CHANGED'],
        scopeChanged: true,
        resetPagination: true
      }
    }));

    await act(async () => controller.searchOptions('x'));
    await flush();

    expect(controller.canManageMembers).toBe(false);
    expect(controller.isOpen).toBe(false);
    expect(controller.options).toEqual([]);
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:permission_changed'
    });
  });

  it('toggles parent and child departments independently without options RPCs and syncs invalid departments on query', async () => {
    await act(async () => controller.changeType('department'));
    await act(async () => controller.open());
    await flush();
    mocks.options.mockClear();

    await act(async () => {
      controller.toggleItem({
        id: a,
        name: 'Parent Dept',
        status: TeamMemberStatusEnum.active,
        hasChildren: true
      });
    });
    await act(async () => {
      controller.toggleItem({
        id: b,
        name: 'Child Dept',
        status: TeamMemberStatusEnum.active,
        hasChildren: false
      });
    });
    expect(mocks.options).not.toHaveBeenCalled();
    expect(controller.subjectFilter).toEqual({ type: 'department', ids: [a, b] });
    expect(controller.context?.selectedItems.map((item) => item.name)).toEqual([
      'Parent Dept',
      'Child Dept'
    ]);

    await act(async () => {
      controller.toggleItem({
        id: b,
        name: 'Child Dept',
        status: TeamMemberStatusEnum.active
      });
    });
    expect(controller.subjectFilter).toEqual({ type: 'department', ids: [a] });

    const validFilter: UsageSubjectFilter = { type: 'department', ids: [a] };
    mocks.getDashboardData.mockResolvedValueOnce({
      list: [{ date: new Date('2026-11-01T00:00:00Z'), totalPoints: 12 }],
      context: {
        ...contextFor(validFilter),
        notices: ['DEPARTMENT_INVALID'],
        selectionChanged: true,
        resetPagination: true
      }
    });
    await act(async () => {
      await controller.fetchDashboard();
    });

    expect(controller.subjectFilter).toEqual(validFilter);
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:department_invalid'
    });
  });

  it('refreshes only once when two clicks share a rejected export', async () => {
    const signing = Promise.withResolvers<void>();
    mocks.downloadFetch.mockReturnValue(signing.promise);
    mocks.options.mockClear();
    mocks.toast.mockClear();
    await act(async () => {
      const requests = [controller.exportUsage(mapping), controller.exportUsage(mapping)];
      signing.reject(new Error('USAGE_FILTER_CHANGED'));
      await Promise.all(requests);
    });
    expect(mocks.downloadFetch).toHaveBeenCalledOnce();
    expect(mocks.options).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledOnce();
    expect(controller.exporting).toBe(false);
  });

  it('ignores a late conflict refresh after a new export with identical filters', async () => {
    mocks.downloadFetch.mockRejectedValueOnce(new Error('USAGE_PERMISSION_CHANGED'));
    const refresh = Promise.withResolvers<UsageFilterOptionsResponse>();
    mocks.options.mockClear().mockReturnValueOnce(refresh.promise);
    mocks.toast.mockClear();
    let pending!: Promise<void>;
    await act(async () => {
      pending = controller.exportUsage(mapping);
    });
    expect(mocks.options).toHaveBeenCalledOnce();
    await act(async () => controller.exportUsage(mapping));
    await act(async () => {
      refresh.resolve(optionsFor(mocks.options.mock.calls[0][0], false));
      await pending;
    });
    expect(mocks.downloadFetch).toHaveBeenCalledTimes(2);
    expect(controller.canManageMembers).toBe(true);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('refreshes the selection once when signing returns a filter conflict', async () => {
    mocks.downloadFetch.mockRejectedValueOnce(new Error('USAGE_FILTER_CHANGED'));
    mocks.options.mockClear();
    mocks.options.mockImplementationOnce(async (body: UsageFilterOptionsBody) => ({
      ...optionsFor(body),
      context: {
        ...contextFor(normalizeSubjectFilter(body.subjectFilter)),
        notices: ['GROUP_INVALID'],
        selectionChanged: true,
        resetPagination: true
      }
    }));
    await act(async () => controller.exportUsage(mapping));
    await flush();
    expect(mocks.downloadFetch).toHaveBeenCalledOnce();
    expect(mocks.options).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:group_invalid'
    });
  });

  it('warns when the selected group still exists but its membership changed before download', async () => {
    mocks.downloadFetch.mockRejectedValueOnce(new Error('USAGE_FILTER_CHANGED'));
    mocks.toast.mockClear();
    await act(async () => controller.exportUsage(mapping));
    await flush();
    expect(mocks.toast).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:organization_updated'
    });
  });

  it('keeps ordinary member export active across stable self responses and surfaces download errors', async () => {
    await render({ canManage: false });

    let resolveDashboard!: (value: unknown) => void;
    let finishSigning!: () => void;
    mocks.getDashboardData.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDashboard = resolve;
        })
    );
    mocks.options.mockClear();
    mocks.downloadFetch.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSigning = resolve;
        })
    );

    const pendingDashboard = controller.fetchDashboard();
    let pendingExport!: Promise<void>;
    await act(async () => {
      pendingExport = controller.exportUsage(mapping);
    });

    await act(async () => {
      resolveDashboard({
        list: [{ date: new Date('2026-11-01T00:00:00Z'), totalPoints: 3 }],
        context: contextFor({ type: 'member', ids: [] }, false)
      });
      await pendingDashboard;
    });

    await act(async () => {
      expect(mocks.options).not.toHaveBeenCalled();
      expect(mocks.downloadFetch.mock.calls[0][1].isCurrent()).toBe(true);
      finishSigning();
      await pendingExport;
    });

    expect(mocks.downloadFetch).toHaveBeenCalledTimes(1);
    expect(mocks.downloadFetch).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectFilter: { type: 'member', ids: [] },
        expectedScope: 'self'
      }),
      expect.objectContaining({ isCurrent: expect.any(Function) })
    );

    mocks.downloadFetch.mockRejectedValueOnce(new Error('CSV stream broken'));
    await act(async () => {
      await controller.exportUsage(mapping);
    });

    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'error',
      title: 'CSV stream broken'
    });
  });
  it('keeps newest table rows when an old selection request finishes last', async () => {
    let pagination: Pick<
      ReturnType<typeof usePagination>,
      'data' | 'total' | 'pageNum' | 'isLoading' | 'error'
    >;
    const Combined = () => {
      controller = useUsageFilterController({ teamId: team, canManage: true, filters });
      pagination = usePagination(controller.fetchUsages, {
        params: controller.requestParams,
        refreshDeps: [controller.queryKey]
      });
      return null;
    };
    let resolveOld!: (value: unknown) => void;
    let resolveNew!: (value: unknown) => void;
    mocks.getUserUsages.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveOld = r;
        })
    );
    await act(async () => root.render(React.createElement(Combined)));
    await flush();
    expect(resolveOld).toBeTypeOf('function');
    mocks.getUserUsages.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveNew = r;
        })
    );
    await act(async () =>
      controller.toggleItem({ id: b, name: 'Member B', status: TeamMemberStatusEnum.active })
    );
    await act(async () => {
      await vi.waitFor(() => expect(resolveNew).toBeTypeOf('function'));
    });
    await act(async () => {
      resolveNew({
        list: [{ id: 'new-B' }],
        total: 1,
        context: contextFor({ type: 'member', ids: [b] })
      });
    });
    await flush();
    expect(pagination!.data).toEqual([{ id: 'new-B' }]);
    await act(async () => {
      resolveOld({ list: [{ id: 'old-all' }], total: 5, context: contextFor() });
    });
    await flush();
    expect(controller.subjectFilter).toEqual({ type: 'member', ids: [b] });
    expect(pagination!.data).toEqual([{ id: 'new-B' }]);
    expect(pagination!).toMatchObject({ total: 1, pageNum: 1, isLoading: false, error: null });
  });

  it('skips unknown context notices without triggering blank warning toasts', async () => {
    mocks.getDashboardData.mockResolvedValueOnce({
      list: [{ date: new Date('2026-11-01T00:00:00Z'), totalPoints: 5 }],
      context: {
        ...contextFor({ type: 'member', ids: [] }),
        notices: [UNKNOWN_ENUM_VALUE]
      }
    });
    await act(async () => {
      await controller.fetchDashboard();
    });
    expect(mocks.toast).not.toHaveBeenCalled();

    mocks.getDashboardData.mockResolvedValueOnce({
      list: [{ date: new Date('2026-11-01T00:00:00Z'), totalPoints: 6 }],
      context: {
        ...contextFor({ type: 'member', ids: [] }),
        notices: [UNKNOWN_ENUM_VALUE, 'GROUP_INVALID']
      }
    });
    await act(async () => {
      await controller.fetchDashboard();
    });
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'account_usage:group_invalid'
    });
  });
});
