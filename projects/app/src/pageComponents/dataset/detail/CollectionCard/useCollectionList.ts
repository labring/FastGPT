import { useEffect, useMemo, useRef, useState } from 'react';
import { useDebounceFn, useMemoizedFn } from 'ahooks';
import { useRouter } from 'next/router';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import type { CollectionTagFilterItem } from '@fastgpt/global/core/dataset/type';
import { getDatasetCollections } from '@/web/core/dataset/api/collection';
import type { CollectionListHeaderSelection } from './CollectionListHeaderMenu';

export const defaultCollectionListSort = { sortBy: 'updateTime', sortOrder: 'desc' } as const;
type Sort = { selection?: CollectionListHeaderSelection; pending: boolean };

/** 统一集合列表的条件、首页查询与后台刷新，复用公共分页的请求和结果管理。 */
export const useCollectionList = (datasetId: string, permissionEnabled = false) => {
  const { query } = useRouter();
  const parentId = typeof query.parentId === 'string' ? query.parentId : '';
  const [searchText, setSearchInput] = useState('');
  const [querySearch, setQuerySearch] = useState('');
  const [tagFilters, setTagFilters] = useState<CollectionTagFilterItem[]>([]);
  const [sort, setSort] = useState<Sort>({ pending: false });
  const { selection: headerSelection, pending: sortPending } = sort;
  const scope = useMemo(
    () => ({ datasetId, parentId, searchText: querySearch, tagFilters, permissionEnabled }),
    [datasetId, parentId, permissionEnabled, querySearch, tagFilters]
  );
  const [loadedScope, setLoadedScope] = useState(scope);
  const [loadedSelection, setLoadedSelection] = useState<CollectionListHeaderSelection>();
  const previousScope = useRef(scope);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const firstPagePending = scope !== loadedScope || sortPending;
  const pagination = usePagination(getDatasetCollections, {
    maxPageSize: 100,
    pageSizeCacheKey: 'dataset-detail-collections',
    storeToQuery: true,
    scrollContainerRef,
    autoRefresh: false,
    refreshDeps: [scope],
    forceFirstPage: firstPagePending,
    params: {
      datasetId,
      parentId,
      searchText: querySearch,
      tagFilters,
      ...defaultCollectionListSort,
      ...headerSelection?.params
    },
    onChange: () => {
      setLoadedScope(scope);
      setLoadedSelection(headerSelection);
      if (sortPending)
        setSort((current) => (current === sort ? { ...sort, pending: false } : current));
    },
    onError: () => {
      if (!sortPending) return;
      setSort((current) =>
        current === sort ? { selection: loadedSelection, pending: false } : current
      );
    }
  });

  const { getData, pageNum, isInitialLoading, refresh, poll: pollCollections } = pagination;
  const { run: scheduleSearch, flush: flushSearch } = useDebounceFn(setQuerySearch, { wait: 100 });
  const setSearchText = useMemoizedFn((text: string) => {
    setSearchInput(text);
    scheduleSearch(text);
  });
  const setHeaderSelection = useMemoizedFn((selection?: CollectionListHeaderSelection) => {
    flushSearch();
    if (selection?.value !== headerSelection?.value) setSort({ selection, pending: true });
  });

  useEffect(() => {
    // 换范围（含搜索与排序同时变更）由分页 Hook 加载。这里只处理同范围排序及失败回退。
    if (previousScope.current === scope && firstPagePending) void getData(1);
    previousScope.current = scope;
  }, [firstPagePending, getData, sort, scope]);

  const refreshCollections = useMemoizedFn(({ firstPage = false } = {}) =>
    refresh({ firstPage, queueIfLoading: true })
  );

  return {
    collections: pagination.data,
    paginationProps: pagination.paginationProps,
    total: pagination.total,
    isInitialLoading,
    pageNum,
    pageSize: pagination.pageSize,
    scrollContainerRef,
    searchText,
    setSearchText,
    tagFilters,
    setTagFilters,
    headerSelection,
    setHeaderSelection,
    refreshCollections,
    pollCollections
  };
};
