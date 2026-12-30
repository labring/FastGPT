import { useExportDownload } from '@/web/common/system/useExportDownload';
import { exportPaths } from '@fastgpt/global/openapi/download';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMemoizedFn } from 'ahooks';
import dayjs from 'dayjs';
import { getLocalDateRange } from '@fastgpt/global/common/time/dateRange';
import { formatToISOWithTimezone } from '@fastgpt/global/common/string/time';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type {
  UsageCommonFilters,
  UsageFilterContext,
  UsageSubjectFilter,
  UsageFilterOption
} from '@fastgpt/global/support/wallet/usage/filter';
import type {
  UsageFilterOptionsResponse,
  ExportUsageBodyType,
  GetUsageBodyType
} from '@fastgpt/global/openapi/support/wallet/usage/api';
import {
  getDashboardData,
  getUsageFilterOptions,
  getUserUsages
} from '@/web/support/wallet/usage/api';

import { toMultiSelectFilterQuery } from '@fastgpt/web/components/common/TagFilter/multiSelectFilterUtils';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import type { PaginationProps, OffsetPaginationParams } from '@fastgpt/global/openapi/api';
import type { UsageFilterParams } from './type';

const defaultSubjectFilter = (): UsageSubjectFilter => ({ type: 'member', ids: [] });

/** 统一管理使用记录与仪表盘的主体筛选、候选项浏览及导出前校验。 */
export const useUsageFilterController = ({
  teamId,
  canManage,
  filters
}: {
  teamId?: string;
  canManage: boolean;
  filters: UsageFilterParams;
}) => {
  const { toast } = useToast();
  const { t } = useSafeTranslation();
  const [authState, setAuthState] = useState({ teamId, canManage, version: 0 });
  const [subjectFilter, setSubjectFilter] = useState<UsageSubjectFilter>(defaultSubjectFilter);
  const [context, setContext] = useState<UsageFilterContext>();
  const [directory, setDirectory] = useState<UsageFilterOptionsResponse>();
  const [search, setSearch] = useState('');
  const [directoryId, setDirectoryId] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  if (authState.teamId !== teamId || authState.canManage !== canManage) {
    setAuthState({ teamId, canManage, version: authState.version + 1 });
    setSubjectFilter(defaultSubjectFilter());
    setContext(undefined);
    setDirectory(undefined);
    setSearch('');
    setDirectoryId('');
    setIsOpen(false);
    setExporting(false);
  }

  // 复制日期并统一自然日闭区间，列表、仪表盘和 XLSX 导出共用同一时间边界。
  const commonFilters = useMemo((): UsageCommonFilters & { dateStart: string; dateEnd: string } => {
    const range = getLocalDateRange(
      filters.dateRange.from ?? new Date(),
      filters.dateRange.to ?? new Date()
    );
    return {
      dateStart: formatToISOWithTimezone(range.from),
      dateEnd: formatToISOWithTimezone(range.to),
      usageCategory: filters.usageCategory,
      usageScenes: toMultiSelectFilterQuery(filters.sceneFilter),
      projectName: filters.projectName
    };
  }, [filters]);

  const filtersKey = useMemo(
    () => JSON.stringify({ commonFilters, unit: filters.unit }),
    [commonFilters, filters.unit]
  );

  const canManageMembers = context?.canManageMembers ?? canManage;
  const expectedScope = context?.scope ?? (canManage ? ('team' as const) : ('self' as const));

  const requestParams = useMemo(
    () => ({
      ...commonFilters,
      subjectFilter,
      expectedScope
    }),
    [commonFilters, expectedScope, subjectFilter]
  );

  const queryKey = useMemo(
    () => JSON.stringify({ teamId, requestParams, unit: filters.unit }),
    [filters.unit, requestParams, teamId]
  );

  // 保存同步突变所需的最新快照，防止团队、权限、筛选或主体变化后迟到响应回写。
  const stateRef = useRef({
    authVersion: 0,
    version: 0,
    subject: subjectFilter,
    scope: expectedScope,
    canManage,
    directoryId: '',
    search: '',
    open: false
  });
  const exportRef = useRef<{ isCurrent: () => boolean; pending: boolean } | null>(null);

  const getLatest = useMemoizedFn(() => ({
    teamId,
    filtersKey,
    authVersion: authState.version
  }));

  const {
    data: options,
    setData: setOptions,
    isLoading: optionsLoading,
    scrollProps,
    refreshList,
    loadMore,
    reset: cancelOptions
  } = useScrollPagination(requestOptions, { pageSize: 50, manual: true, showNoMoreTip: false });

  const syncAuthRef = useMemoizedFn(() => {
    if (stateRef.current.authVersion === authState.version) return;
    Object.assign(stateRef.current, {
      authVersion: authState.version,
      version: stateRef.current.version + 1,
      subject: defaultSubjectFilter(),
      scope: canManage ? ('team' as const) : ('self' as const),
      canManage,
      directoryId: '',
      search: '',
      open: false
    });
    exportRef.current = null;
    cancelOptions();
    setOptions([]);
  });

  /** 记录请求发起时的控制快照，防止团队、权限、筛选或主体变化后迟到响应回写。 */
  const captureSnapshot = useMemoizedFn((checks: { filters?: boolean; subject?: boolean } = {}) => {
    syncAuthRef();
    const { version } = stateRef.current;
    const subjectKey = JSON.stringify(stateRef.current.subject);
    const start = getLatest();
    return () => {
      syncAuthRef();
      const current = getLatest();
      return (
        stateRef.current.version === version &&
        current.authVersion === start.authVersion &&
        current.teamId === start.teamId &&
        (!checks.filters || current.filtersKey === start.filtersKey) &&
        (!checks.subject || JSON.stringify(stateRef.current.subject) === subjectKey)
      );
    };
  });

  const resetBrowseState = useMemoizedFn(() => {
    stateRef.current.directoryId = '';
    stateRef.current.search = '';
    setDirectoryId('');
    setSearch('');
    setOptions([]);
    setDirectory(undefined);
  });

  const closeOptions = useMemoizedFn(() => {
    syncAuthRef();
    cancelOptions();
    stateRef.current.open = false;
    setIsOpen(false);
  });

  /** 应用服务端规范化后的筛选上下文与变更提示。 */
  const applyContext = useMemoizedFn((next: UsageFilterContext) => {
    syncAuthRef();
    const authChanged =
      stateRef.current.canManage !== next.canManageMembers ||
      stateRef.current.scope !== next.scope ||
      next.scopeChanged;
    stateRef.current.subject = next.subjectFilter;
    stateRef.current.scope = next.scope;
    stateRef.current.canManage = next.canManageMembers;
    setSubjectFilter((prev) =>
      JSON.stringify(prev) === JSON.stringify(next.subjectFilter) ? prev : next.subjectFilter
    );
    setContext(next);

    if (next.notices.includes('ORG_PATH_RESET')) {
      resetBrowseState();
    }
    if (authChanged) {
      stateRef.current.version += 1;
      if (!next.canManageMembers) {
        closeOptions();
        resetBrowseState();
      }
    }

    const messages = {
      ORG_PATH_RESET: t('account_usage:organization_updated'),
      DEPARTMENT_INVALID: t('account_usage:department_invalid'),
      GROUP_INVALID: t('account_usage:group_invalid'),
      PERMISSION_CHANGED: t('account_usage:permission_changed')
    };
    for (const notice of next.notices) {
      if (notice === UNKNOWN_ENUM_VALUE) continue;
      toast({ status: 'warning', title: messages[notice] });
    }
  });

  /** 目录失效时响应已含根目录首批，直接替换列表和续页位置。 */
  async function requestOptions(pagination: OffsetPaginationParams, controller: AbortController) {
    const isCurrent = captureSnapshot();
    const state = stateRef.current;
    const response = await getUsageFilterOptions(
      {
        intent: 'options',
        subjectFilter: state.subject,
        expectedScope: state.scope,
        searchKey: state.search,
        pagination,
        ...(state.subject.type === 'department' ? { departmentDirectoryId: state.directoryId } : {})
      },
      controller
    );
    if (!controller.signal.aborted && isCurrent() && state.open && state.canManage) {
      applyContext(response.context);
      if (response.context.canManageMembers) setDirectory(response);
    } else controller.abort();
    return {
      list: response.list,
      total: response.total,
      replace: response.context.notices.includes('ORG_PATH_RESET')
    };
  }
  const loadOptions = useMemoizedFn(() => {
    syncAuthRef();
    if (stateRef.current.canManage && stateRef.current.open) void refreshList();
  });

  /** 同步更新成员、部门或群组选择，并乐观保留已知标签展示资料。 */
  const changeSubject = useMemoizedFn(
    (next: UsageSubjectFilter, selectedItem?: UsageFilterOption) => {
      syncAuthRef();
      stateRef.current.version += 1;
      stateRef.current.subject = next;
      cancelOptions();
      setSubjectFilter(next);
      setContext((previous) => {
        if (!previous) return previous;
        const knownItems = new Map(
          (previous.subjectFilter.type === next.type ? previous.selectedItems : []).map((item) => [
            item.id,
            item
          ])
        );
        if (selectedItem) knownItems.set(selectedItem.id, selectedItem);
        return {
          ...previous,
          subjectFilter: next,
          selectedItems: next.ids.flatMap((id) => {
            const item = knownItems.get(id);
            return item ? [item] : [];
          })
        };
      });
    }
  );

  const clear = useMemoizedFn(() => {
    syncAuthRef();
    const type = stateRef.current.subject.type;
    if (type === 'department') resetBrowseState();
    changeSubject({ type, ids: [] });
    if (type === 'department' && stateRef.current.open) loadOptions();
  });

  const syncQueryContext = useMemoizedFn((next?: UsageFilterContext) => {
    if (!next) return;
    applyContext(next);
    if (
      (next.selectionChanged || next.scopeChanged) &&
      stateRef.current.open &&
      next.canManageMembers
    ) {
      loadOptions();
    }
  });

  const fetchDetail = useMemoizedFn(async (usageId: string) => {
    const isCurrent = captureSnapshot({ filters: true, subject: true });
    try {
      const response = await getUserUsages({ ...requestParams, usageId, pageNum: 1, pageSize: 1 });
      if (!isCurrent()) return;
      syncQueryContext(response.context);
      const detail = response.list.find((row) => row.id === usageId);
      if (!detail) toast({ status: 'warning', title: t('account_usage:no_matching_records') });
      return detail;
    } catch (error) {
      if (isCurrent()) toast({ status: 'error', title: getErrorMessage(error) });
    }
  });

  /** 供 UsageTable 的 usePagination 调用，并在返回时同步服务端规范化后的筛选上下文。 */
  const fetchUsages = useMemoizedFn(
    async (params: PaginationProps<GetUsageBodyType>, cancelToken?: AbortController) => {
      const isCurrent = captureSnapshot({ filters: true, subject: true });
      const response = await getUserUsages({
        ...params,
        summaryOnly: true,
        subjectFilter: stateRef.current.subject,
        expectedScope: stateRef.current.scope
      });
      if (!cancelToken?.signal.aborted && isCurrent()) syncQueryContext(response.context);
      return { list: response.list, total: response.total };
    }
  );

  /** 供 Dashboard 的 useRequest 调用，消费同一次服务端范围解析返回的趋势数据与筛选上下文。 */
  const fetchDashboard = useMemoizedFn(async () => {
    const isCurrent = captureSnapshot({ filters: true, subject: true });
    const response = await getDashboardData({
      ...commonFilters,
      unit: filters.unit,
      subjectFilter: stateRef.current.subject,
      expectedScope: stateRef.current.scope
    });
    const items = Array.isArray(response) ? response : response.list;
    if (!Array.isArray(response) && isCurrent()) {
      syncQueryContext(response.context);
    }
    return items.map((item) => ({
      ...item,
      date: dayjs(item.date).format('YYYY-MM-DD')
    }));
  });

  /** 签票同时校验范围与权限，只有 409 冲突时才刷新筛选状态。 */
  const download = useExportDownload(exportPaths.exportUsage);
  const exportUsage = useMemoizedFn(
    async (
      mapping: Pick<ExportUsageBodyType, 'appNameMap' | 'sourcesMap' | 'categoryMap' | 'title'>
    ) => {
      if (exportRef.current?.pending && exportRef.current.isCurrent()) return;
      const submission = {
        isCurrent: captureSnapshot({ filters: true, subject: true }),
        pending: true
      };
      exportRef.current = submission;
      // 409 触发的范围刷新可能晚于下一次导出，同一筛选重试也须使旧校验失效。
      const isExportCurrent = () => exportRef.current === submission && submission.isCurrent();
      const requestCommonFilters = commonFilters;
      setExporting(true);
      const handleError = async (cause: unknown) => {
        if (!isExportCurrent()) return;
        const message = getErrorMessage(cause);
        if (message === 'USAGE_PERMISSION_CHANGED' || message === 'USAGE_FILTER_CHANGED') {
          const refreshed = await getUsageFilterOptions({
            intent: 'validate',
            subjectFilter: stateRef.current.subject,
            expectedScope: stateRef.current.scope
          }).catch((refreshCause) => {
            if (isExportCurrent()) {
              toast({ status: 'error', title: getErrorMessage(refreshCause) });
            }
            return undefined;
          });
          if (refreshed && isExportCurrent()) {
            const { context } = refreshed;
            syncQueryContext(context);
            // 组或部门仍存在但成员集合已变化时，重新校验可能没有失效通知。
            if (!context.notices.length) {
              toast({
                status: 'warning',
                title:
                  message === 'USAGE_PERMISSION_CHANGED'
                    ? t('account_usage:permission_changed')
                    : t('account_usage:organization_updated')
              });
            }
          }
          return;
        }
        toast({ status: 'error', title: message });
      };
      try {
        if (!isExportCurrent()) return;
        await download(
          {
            ...requestCommonFilters,
            ...mapping,
            subjectFilter: stateRef.current.subject,
            expectedScope: stateRef.current.scope
          },
          { isCurrent: isExportCurrent }
        );
      } catch (cause) {
        return handleError(cause);
      } finally {
        submission.pending = false;
        if (exportRef.current === submission) setExporting(false);
      }
    }
  );

  useEffect(() => {
    syncAuthRef();
  }, [authState.version, syncAuthRef]);

  useEffect(() => {
    const state = stateRef.current;
    return () => {
      state.version += 1;
    };
  }, []);

  return {
    subjectFilter,
    context,
    options,
    directory,
    search,
    directoryId,
    isOpen,
    optionsLoading,
    exporting,
    requestParams,
    queryKey,
    canManageMembers,
    clear,
    fetchDetail,
    fetchUsages,
    fetchDashboard,
    exportUsage,
    changeType: (type: UsageSubjectFilter['type']) => {
      syncAuthRef();
      if (type === stateRef.current.subject.type) return;
      resetBrowseState();
      changeSubject({ type, ids: [] });
      if (stateRef.current.open) loadOptions();
    },
    toggleItem: (item: UsageFilterOption) => {
      syncAuthRef();
      const subject = stateRef.current.subject;
      changeSubject(
        {
          type: subject.type,
          ids: subject.ids.includes(item.id)
            ? subject.ids.filter((id) => id !== item.id)
            : [...subject.ids, item.id]
        },
        item
      );
    },
    open: () => {
      syncAuthRef();
      if (stateRef.current.canManage) {
        stateRef.current.open = true;
        setIsOpen(true);
        loadOptions();
      }
    },
    close: closeOptions,
    searchOptions: (value: string) => {
      syncAuthRef();
      if (value === stateRef.current.search) return;
      stateRef.current.search = value;
      setSearch(value);
      loadOptions();
    },
    navigate: (id: string) => {
      syncAuthRef();
      stateRef.current.directoryId = id;
      stateRef.current.search = '';
      setDirectoryId(id);
      setSearch('');
      loadOptions();
    },
    scrollProps,
    loadMore
  };
};
export type UsageFilterController = ReturnType<typeof useUsageFilterController>;
