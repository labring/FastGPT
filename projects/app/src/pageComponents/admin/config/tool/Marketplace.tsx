'use client';
import ScrollList from '@fastgpt/web/components/common/ScrollList';

import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import {
  Box,
  Button,
  Checkbox,
  Flex,
  Grid,
  Input,
  InputGroup,
  Text,
  VStack
} from '@chakra-ui/react';
import { useRouter } from 'next/router';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import MySelect from '@fastgpt/web/components/common/MySelect';
import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { useDebounceFn } from 'ahooks';
import ToolCard, { type ToolCardItemType } from '@fastgpt/web/components/core/plugin/tool/ToolCard';
import ToolTagFilterBox, {
  type MarketplaceSourceFilterValue
} from '@fastgpt/web/components/core/plugin/tool/TagFilterBox';
import ToolDetailDrawer from '@fastgpt/web/components/core/plugin/tool/ToolDetailDrawer';
import BatchActionBar from '@fastgpt/web/components/common/BatchActionBar';
import BatchUpdateDrawer from '@fastgpt/web/components/core/plugin/tool/BatchUpdateDrawer';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { intallPluginWithUrl } from '@/web/core/plugin/admin/api';
import {
  deleteTeamPlugin,
  getTeamSystemPluginList,
  installTeamPluginWithUrl
} from '@/web/core/plugin/team/api';
import {
  getMarketPlaceToolTags,
  getMarketplaceDownloadURL,
  getMarketplaceToolDetail,
  getMarketplaceTools,
  getMarketplaceToolVersions
} from '@/web/core/plugin/marketplace/api';
import {
  getAdminModerationPluginList,
  postAdminDeleteModerationPlugin,
  postAdminRestoreModerationPlugin
} from '@/web/core/plugin/admin/moderation/api';
import {
  getAdminExternalDatasetPluginList,
  postAdminDisableExternalDatasetPlugin,
  postAdminRestoreExternalDatasetPlugin
} from '@/web/core/plugin/admin/externalDataset/api';
import {
  MarketplaceOfficialSource,
  MarketplaceCommunitySource,
  type MarketplaceSourceFilterType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import {
  buildMarketplaceBatchDownloadUrls,
  buildMarketplaceDisplayTools,
  buildTeamPluginInstallBatches,
  createMarketplaceTabRecord,
  executeAdminBatchPluginInstall,
  executeTeamBatchPluginInstall,
  hasMarketplaceToolUpdate,
  mergeInstalledPluginsByTab,
  reconcileUnknownBatchTools,
  updateMarketplaceInstalledPluginStatus,
  getInstallErrorReason,
  getInstallFailureMessage,
  type BatchInstallExecutionResult
} from '@/web/core/plugin/marketplace/utils';
import {
  MARKETPLACE_PLUGIN_TYPES,
  type MarketplacePluginType
} from '@fastgpt/global/core/plugin/marketplace/type';
import { getAdminSystemTools, putAdminUpdateSystemTool } from '@/web/core/plugin/admin/tool/api';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { getDocPath } from '@/web/common/system/doc';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { isTeamPluginSource, splitCombineToolId } from '@fastgpt/global/core/app/tool/utils';
import { PluginStatusEnum, type PluginStatusType } from '@fastgpt/global/core/plugin/type';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { ToastHandledError, getErrText } from '@fastgpt/global/common/error/utils';

type QueryValue = string | string[] | undefined;
type QueryRecord = Record<string, QueryValue>;
type ActiveMarketplaceOperation = {
  kind: 'install' | 'update' | 'uninstall';
  tab: MarketplaceTab;
  toolIds: ReadonlySet<string>;
  source: 'single' | 'list' | 'drawer';
};
export type MarketplaceTab = MarketplacePluginType;
const TOOL_GRID_TEMPLATE_COLUMNS =
  'repeat(auto-fill, minmax(min(max(300px, calc((100% - 6.25rem) / 6)), 100%), 1fr))';

const getComparableQueryValue = (value: QueryValue) =>
  Array.isArray(value) ? value.join('\0') : (value ?? '');

const isSameQuery = (currentQuery: QueryRecord, nextQuery: QueryRecord) => {
  const queryKeys = new Set([...Object.keys(currentQuery), ...Object.keys(nextQuery)]);

  return Array.from(queryKeys).every(
    (key) => getComparableQueryValue(currentQuery[key]) === getComparableQueryValue(nextQuery[key])
  );
};

// Custom hook for managing URL search params
const useSearchParams = () => {
  const router = useRouter();
  const { search, tags, source, type, tab } = router.query;

  const activeTab: MarketplaceTab =
    type === 'moderation' || tab === 'moderation'
      ? 'moderation'
      : type === 'externalDataset' || tab === 'externalDataset'
        ? 'externalDataset'
        : 'tool';
  const searchText = typeof search === 'string' ? search : '';
  const tagIds = useMemoEnhance(() => {
    return typeof tags === 'string' ? tags.split(',').filter(Boolean) : [];
  }, [tags]);
  const sourceFilter = useMemoEnhance(() => {
    return source === 'official' || source === 'community'
      ? (source as MarketplaceSourceFilterValue)
      : undefined;
  }, [source]);

  const updateParams = useCallback(
    (params: {
      newSearch?: string;
      newTags?: string[];
      newSource?: MarketplaceSourceFilterValue;
      newTab?: MarketplaceTab;
    }) => {
      const { newSearch, newTags, newSource, newTab } = params;
      const nextQuery = { ...router.query };

      if (newTab !== undefined) {
        if (newTab === 'moderation' || newTab === 'externalDataset') {
          nextQuery.type = newTab;
          delete nextQuery.tags;
        } else {
          delete nextQuery.type;
          delete nextQuery.tab;
        }
      }
      if (newSearch !== undefined) {
        if (newSearch) {
          nextQuery.search = newSearch;
        } else {
          delete nextQuery.search;
        }
      }
      if (newTags !== undefined) {
        if (newTags.length > 0) {
          nextQuery.tags = newTags.join(',');
        } else {
          delete nextQuery.tags;
        }
      }
      if (newSource !== undefined) {
        nextQuery.source = newSource;
      } else if ('newSource' in params) {
        delete nextQuery.source;
      }

      // router.replace 会触发全局 NProgress。query 没变时直接跳过，避免浅路由空转循环。
      if (isSameQuery(router.query, nextQuery)) return;

      router.replace(
        {
          pathname: router.pathname,
          query: nextQuery
        },
        undefined,
        { shallow: true }
      );
    },
    [router]
  );

  return { activeTab, searchText, tagIds, sourceFilter, updateParams };
};

const getSystemToolRawPluginId = (toolId: string) => {
  try {
    const { source, pluginId } = splitCombineToolId(toolId);
    return source === AppToolSourceEnum.systemTool ? pluginId : undefined;
  } catch {
    return undefined;
  }
};

export const ToolkitMarketplace = ({ mode = 'admin' }: { mode?: 'admin' | 'team' }) => {
  const { t, i18n } = useSafeTranslation();
  const router = useRouter();
  const { copyData } = useCopyData();
  const { feConfigs } = useSystemStore();
  const marketplaceUrl = feConfigs.marketplaceUrl ?? '';
  const { toast } = useToast();

  // Use custom hook for URL params management
  const { activeTab, searchText, tagIds, sourceFilter, updateParams } = useSearchParams();

  const [selectedTool, setSelectedTool] = useState<ToolCardItemType | null>(null);
  const [activeOperation, setActiveOperation] = useState<ActiveMarketplaceOperation | null>(null);
  const activeOperationRef = useRef<ActiveMarketplaceOperation | null>(null);

  const isOperating = Boolean(activeOperation);
  const isBatchListOperating = activeOperation?.source === 'list';
  const isBatchUpdateOperating = activeOperation?.source === 'drawer';

  const startOperation = useCallback((operation: ActiveMarketplaceOperation) => {
    if (activeOperationRef.current) return false;
    activeOperationRef.current = operation;
    setActiveOperation(operation);
    return true;
  }, []);

  const endOperation = useCallback(() => {
    activeOperationRef.current = null;
    setActiveOperation(null);
  }, []);

  const installingOrDeletingToolIds = useMemo(() => {
    if (
      !activeOperation ||
      activeOperation.tab !== activeTab ||
      activeOperation.kind === 'update'
    ) {
      return new Set<string>();
    }
    return activeOperation.toolIds;
  }, [activeOperation, activeTab]);
  const updatingToolIds = useMemo(() => {
    if (
      !activeOperation ||
      activeOperation.tab !== activeTab ||
      activeOperation.kind !== 'update'
    ) {
      return new Set<string>();
    }
    return activeOperation.toolIds;
  }, [activeOperation, activeTab]);

  const { openConfirm: openUninstallConfirm, ConfirmModal: UninstallConfirmModal } = useConfirm({
    type: 'delete'
  });

  const [showBatchUpdateDrawer, setShowBatchUpdateDrawer] = useState(false);

  // Type filter
  const [installedFilter, setInstalledFilter] = useState<boolean>(false);

  // Batch selection state
  const [isBatchMode, setIsBatchMode] = useState(false);
  const [selectedToolIds, setSelectedToolIds] = useState<string[]>([]);
  const selectedToolIdsRef = useRef<string[]>([]);
  const [selectionEpoch, setSelectionEpoch] = useState(0);
  const selectionEpochRef = useRef(0);
  useEffect(() => {
    selectedToolIdsRef.current = selectedToolIds;
  }, [selectedToolIds]);
  useEffect(() => {
    selectionEpochRef.current = selectionEpoch;
  }, [selectionEpoch]);
  const updateSelectedToolIds = useCallback((updater: (prev: string[]) => string[]) => {
    const next = updater(selectedToolIdsRef.current);
    selectedToolIdsRef.current = next;
    setSelectedToolIds(next);
    return next;
  }, []);
  const tagIdsKey = tagIds.join(',');
  const [prevBatchState, setPrevBatchState] = useState({
    activeTab,
    searchText,
    tagIdsKey,
    sourceFilter,
    installedFilter,
    isBatchMode
  });

  // 渲染阶段同步清理：离开批量模式或筛选条件变化时立即清空已选项并递增代际，
  // 即使筛选往返切回原值也不会让旧提交响应恢复历史勾选。
  if (
    prevBatchState.activeTab !== activeTab ||
    prevBatchState.searchText !== searchText ||
    prevBatchState.tagIdsKey !== tagIdsKey ||
    prevBatchState.sourceFilter !== sourceFilter ||
    prevBatchState.installedFilter !== installedFilter ||
    prevBatchState.isBatchMode !== isBatchMode
  ) {
    setPrevBatchState({
      activeTab,
      searchText,
      tagIdsKey,
      sourceFilter,
      installedFilter,
      isBatchMode
    });
    setSelectionEpoch((prev) => prev + 1);
    if (selectedToolIds.length > 0) {
      setSelectedToolIds([]);
    }
  }

  const handleToggleBatchMode = useCallback(() => {
    setIsBatchMode((prev) => {
      if (prev) {
        updateSelectedToolIds(() => []);
      }
      return !prev;
    });
  }, [updateSelectedToolIds]);

  // Input value for controlled component
  const [inputValue, setInputValue] = useState(searchText);
  const [prevSearchText, setPrevSearchText] = useState(searchText);

  // Render-phase sync: When URL query param updates (hydration, browser navigation, or external filter change),
  // sync to local input value without an Effect.
  if (searchText !== prevSearchText) {
    setPrevSearchText(searchText);
    setInputValue(searchText);
  }

  // Event-driven URL updater: debounced only upon user typing in the input
  const { run: debounceUpdateUrl, cancel: cancelDebounceUpdateUrl } = useDebounceFn(
    (term: string) => {
      updateParams({ newSearch: term });
    },
    { wait: 500 }
  );

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value;
      setInputValue(value);
      debounceUpdateUrl(value);
    },
    [debounceUpdateUrl]
  );

  const handleClearSearch = useCallback(() => {
    setInputValue('');
    cancelDebounceUpdateUrl();
    updateParams({ newSearch: '' });
  }, [cancelDebounceUpdateUrl, updateParams]);

  // Handle tag selection - update URL immediately
  const handleTagSelect = useCallback(
    (newTags: string[]) => {
      updateParams({ newTags });
    },
    [updateParams]
  );

  // Control search box expansion based on focus and input value
  const [isSearchExpanded, setIsSearchExpanded] = useState(false);
  const handleSearchFocus = useCallback(() => {
    setIsSearchExpanded(true);
  }, []);
  const handleSearchBlur = useCallback(() => {
    if (!inputValue) {
      setIsSearchExpanded(false);
    }
  }, [inputValue]);

  const {
    data: tools,
    isLoading: loadingTools,
    error: toolsError,
    scrollProps
  } = useScrollPagination(getMarketplaceTools, {
    params: {
      type: activeTab,
      searchKey: searchText || undefined,
      tags: activeTab === 'tool' && tagIds.length > 0 ? tagIds : undefined,
      source: sourceFilter
    }
  });

  const fetchInstalledPluginsData = useCallback(async () => {
    if (mode === 'team') {
      const tools = await getTeamSystemPluginList({ source: 'all' });
      const allSystemPluginTools = tools.flatMap((tool) => {
        const id = getSystemToolRawPluginId(tool.id);
        if (!id) return [];
        const teamTool = tool as typeof tool & {
          source?: string;
          teamInstallStatus?: string;
        };
        if (!isTeamPluginSource(teamTool.source) || teamTool.teamInstallStatus !== 'installed') {
          return [];
        }

        return [
          {
            id,
            type: 'tool' as MarketplaceTab,
            systemToolId: tool.id,
            source: tool.source,
            enabled: false,
            referencedDatasetCount: 0,
            status: tool.status,
            version: teamTool.installedVersion ?? tool.version,
            etag: teamTool.installedEtag ?? tool.etag,
            name: tool.name,
            description: tool.intro,
            icon: tool.avatar,
            author: tool.author,
            tags: tool.tags
          }
        ];
      });
      const list = allSystemPluginTools.filter((tool) => tool.status !== PluginStatusEnum.Offline);

      return {
        ids: new Set(list.map((item) => item.id)),
        map: new Map(list.map((item) => [item.id, item])),
        allMap: new Map(allSystemPluginTools.map((item) => [item.id, item])),
        list,
        tabErrors: createMarketplaceTabRecord(false),
        tabErrorReasons: createMarketplaceTabRecord<unknown>(undefined),
        tabErrorReason: undefined as unknown
      };
    }

    // mode === 'admin'：分别保留 tool、moderation、externalDataset 的读取成败，禁止把单类清单失败静默转为成功空数组。
    const [toolsResult, moderationResult, externalDatasetResult] = await Promise.allSettled([
      getAdminSystemTools({}),
      getAdminModerationPluginList({ includeDeleted: true }),
      getAdminExternalDatasetPluginList()
    ]);
    const toolFailed = toolsResult.status === 'rejected';
    const moderationFailed = moderationResult.status === 'rejected';
    const externalDatasetFailed = externalDatasetResult.status === 'rejected';

    if (toolFailed && moderationFailed && externalDatasetFailed) {
      throw toolsResult.reason;
    }

    const tools = toolsResult.status === 'fulfilled' ? toolsResult.value : [];
    const moderationList = moderationResult.status === 'fulfilled' ? moderationResult.value : [];
    const externalDatasetList =
      externalDatasetResult.status === 'fulfilled' ? externalDatasetResult.value : [];

    const allSystemPluginTools = tools.flatMap((tool) => {
      const id = getSystemToolRawPluginId(tool.id);
      if (!id) return [];

      return [
        {
          id,
          type: 'tool' as MarketplaceTab,
          systemToolId: tool.id,
          source: undefined as string | undefined,
          enabled: false,
          referencedDatasetCount: 0,
          status: tool.status,
          version: tool.version,
          etag: tool.etag,
          name: tool.name,
          description: tool.intro,
          icon: tool.avatar,
          author: tool.author,
          tags: tool.tags
        }
      ];
    });

    const moderationInstalledTools = moderationList.map((item) => ({
      id: item.pluginId,
      type: 'moderation' as MarketplaceTab,
      systemToolId: item.pluginId,
      source: item.source,
      enabled: Boolean(item.enabled),
      referencedDatasetCount: 0,
      status: item.deleted ? PluginStatusEnum.Offline : PluginStatusEnum.Normal,
      version: item.version || '',
      etag: item.etag || '',
      name: { en: item.name, 'zh-CN': item.name },
      description: item.description ? { en: item.description, 'zh-CN': item.description } : '',
      icon: item.icon || '',
      author: item.author || '',
      tags: []
    }));

    const externalDatasetInstalledTools = externalDatasetList.map((item) => ({
      id: item.pluginId,
      type: 'externalDataset' as MarketplaceTab,
      systemToolId: item.pluginId,
      source: undefined as string | undefined,
      enabled: item.installationStatus !== 'disabled',
      referencedDatasetCount: item.referencedDatasetCount ?? 0,
      status:
        item.installationStatus === 'disabled' ? PluginStatusEnum.Offline : PluginStatusEnum.Normal,
      version: item.version || '',
      etag: item.etag || '',
      name: item.name,
      description: item.description ?? '',
      icon: item.avatar || '',
      author: '',
      tags: []
    }));

    allSystemPluginTools.push(...moderationInstalledTools, ...externalDatasetInstalledTools);
    const list = allSystemPluginTools.filter((tool) => tool.status !== PluginStatusEnum.Offline);

    const tabErrorReasons: Record<MarketplaceTab, unknown> = {
      tool: toolFailed ? toolsResult.reason : undefined,
      moderation: moderationFailed ? moderationResult.reason : undefined,
      externalDataset: externalDatasetFailed ? externalDatasetResult.reason : undefined
    };

    return {
      ids: new Set(list.map((item) => item.id)),
      map: new Map(list.map((item) => [item.id, item])),
      allMap: new Map(allSystemPluginTools.map((item) => [item.id, item])),
      list,
      tabErrors: {
        tool: toolFailed,
        moderation: moderationFailed,
        externalDataset: externalDatasetFailed
      } as Record<MarketplaceTab, boolean>,
      tabErrorReasons,
      tabErrorReason:
        tabErrorReasons.tool ?? tabErrorReasons.moderation ?? tabErrorReasons.externalDataset
    };
  }, [mode]);

  type InstalledPluginsData = Awaited<ReturnType<typeof fetchInstalledPluginsData>>;
  const [systemInstalledPlugins, setSystemInstalledPlugins] = useState<
    InstalledPluginsData | undefined
  >(undefined);
  const systemInstalledPluginsRef = useRef<InstalledPluginsData | undefined>(undefined);
  const [loadedInstalledTabs, setLoadedInstalledTabs] = useState<Record<MarketplaceTab, boolean>>(
    () => createMarketplaceTabRecord(false)
  );
  const loadedInstalledTabsRef = useRef<Record<MarketplaceTab, boolean>>(
    createMarketplaceTabRecord(false)
  );
  const [installedTabErrors, setInstalledTabErrors] = useState<Record<MarketplaceTab, boolean>>(
    () => createMarketplaceTabRecord(false)
  );
  const installedTabErrorsRef = useRef<Record<MarketplaceTab, boolean>>(
    createMarketplaceTabRecord(false)
  );
  const [unverifiedUnknownTabs, setUnverifiedUnknownTabs] = useState<
    Record<MarketplaceTab, boolean>
  >(() => createMarketplaceTabRecord(false));
  const unverifiedUnknownTabsRef = useRef<Record<MarketplaceTab, boolean>>(
    createMarketplaceTabRecord(false)
  );
  const [loadingInstalledPlugins, setLoadingInstalledPlugins] = useState(false);
  const installedLoadSeqRef = useRef(0);
  const activeTabRef = useRef<MarketplaceTab>(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  const notifiedTabErrorRef = useRef<Set<MarketplaceTab>>(new Set());

  const loadInstalledPlugins = useCallback(
    async ({
      showErrorToast = false,
      isManual = false
    }: { showErrorToast?: boolean; isManual?: boolean } = {}) => {
      const seq = ++installedLoadSeqRef.current;
      setLoadingInstalledPlugins(true);
      try {
        const data = await fetchInstalledPluginsData();
        if (seq !== installedLoadSeqRef.current) {
          return {
            ok: true as const,
            isLatest: false as const,
            data: undefined
          };
        }

        const merged = mergeInstalledPluginsByTab({
          previous: systemInstalledPluginsRef.current,
          incoming: data
        });
        const nextLoaded = createMarketplaceTabRecord(false);
        const nextUnknown = { ...unverifiedUnknownTabsRef.current };
        MARKETPLACE_PLUGIN_TYPES.forEach((tab) => {
          nextLoaded[tab] = loadedInstalledTabsRef.current[tab] || !merged.tabErrors[tab];
          if (isManual && !merged.tabErrors[tab]) {
            nextUnknown[tab] = false;
          }
        });
        systemInstalledPluginsRef.current = merged;
        loadedInstalledTabsRef.current = nextLoaded;
        installedTabErrorsRef.current = merged.tabErrors;
        unverifiedUnknownTabsRef.current = nextUnknown;

        setSystemInstalledPlugins(merged);
        setLoadedInstalledTabs(nextLoaded);
        setInstalledTabErrors(merged.tabErrors);
        setUnverifiedUnknownTabs(nextUnknown);

        MARKETPLACE_PLUGIN_TYPES.forEach((tab) => {
          if (!merged.tabErrors[tab]) {
            notifiedTabErrorRef.current.delete(tab);
          }
        });

        const currentTab = activeTabRef.current;
        if (showErrorToast && merged.tabErrors[currentTab]) {
          notifiedTabErrorRef.current.add(currentTab);
          toast({
            title: getErrText(
              merged.tabErrorReasons?.[currentTab] ?? merged.tabErrorReason,
              t('common:load_failed')
            ),
            status: 'error'
          });
        }

        return {
          ok: true as const,
          isLatest: true as const,
          data: merged
        };
      } catch (error) {
        if (seq !== installedLoadSeqRef.current) {
          return {
            ok: false as const,
            isLatest: false as const,
            data: undefined
          };
        }

        const nextErrors = createMarketplaceTabRecord(true);
        installedTabErrorsRef.current = nextErrors;
        setInstalledTabErrors(nextErrors);
        if (showErrorToast) {
          toast({
            title: getErrText(error, t('common:load_failed')),
            status: 'error'
          });
        }
        return {
          ok: false as const,
          isLatest: true as const,
          data: undefined
        };
      } finally {
        if (seq === installedLoadSeqRef.current) {
          setLoadingInstalledPlugins(false);
        }
      }
    },
    [fetchInstalledPluginsData, t, toast]
  );

  const loadInstalledPluginsRef = useRef(loadInstalledPlugins);
  useEffect(() => {
    loadInstalledPluginsRef.current = loadInstalledPlugins;
  }, [loadInstalledPlugins]);

  useEffect(() => {
    void loadInstalledPluginsRef.current({ showErrorToast: true });
  }, [mode]);

  const mutateInstalledPlugins = useCallback(
    (updater: (current: InstalledPluginsData | undefined) => InstalledPluginsData | undefined) => {
      setSystemInstalledPlugins((current) => {
        const next = updater(current);
        systemInstalledPluginsRef.current = next;
        return next;
      });
    },
    []
  );

  const isActiveTabLoaded = loadedInstalledTabs[activeTab];
  const isActiveTabError = installedTabErrors[activeTab];
  const isActiveTabUnknown = unverifiedUnknownTabs[activeTab];
  const canWriteActiveTab =
    isActiveTabLoaded && !isActiveTabError && !isActiveTabUnknown && !isOperating;

  const canWriteTabNow = useCallback(
    (tab: MarketplaceTab) =>
      !activeOperationRef.current &&
      loadedInstalledTabsRef.current[tab] &&
      !installedTabErrorsRef.current[tab] &&
      !unverifiedUnknownTabsRef.current[tab],
    []
  );

  const completeSinglePluginWrite = useCallback(
    async ({
      tab,
      needsRefresh,
      kind
    }: {
      tab: MarketplaceTab;
      needsRefresh: boolean;
      kind: 'install' | 'update' | 'uninstall';
    }) => {
      const successTitle =
        kind === 'update'
          ? t('common:update_success')
          : kind === 'uninstall'
            ? t('app:custom_plugin_uninstall_success')
            : t('common:Success');

      if (!needsRefresh) {
        toast({
          title: successTitle,
          status: 'success'
        });
        return;
      }

      const refreshRes = await loadInstalledPlugins({ showErrorToast: false });
      const tabRefreshed = refreshRes.isLatest && refreshRes.ok && !refreshRes.data?.tabErrors[tab];
      if (!refreshRes.isLatest) {
        return;
      }
      toast({
        title: tabRefreshed ? successTitle : t('app:toolkit_batch_refresh_failed'),
        status: tabRefreshed ? 'success' : 'warning'
      });
    },
    [loadInstalledPlugins, t, toast]
  );

  // 切换到首载部分失败的 tab 时提醒一次；写后刷新失败由对应操作自己提示，避免重复弹窗。
  useEffect(() => {
    if (
      loadedInstalledTabs[activeTab] ||
      !installedTabErrors[activeTab] ||
      !systemInstalledPlugins ||
      notifiedTabErrorRef.current.has(activeTab)
    ) {
      return;
    }
    notifiedTabErrorRef.current.add(activeTab);
    toast({
      title: getErrText(
        systemInstalledPlugins.tabErrorReasons?.[activeTab] ??
          systemInstalledPlugins.tabErrorReason,
        t('common:load_failed')
      ),
      status: 'error'
    });
  }, [activeTab, installedTabErrors, loadedInstalledTabs, systemInstalledPlugins, t, toast]);

  const { data: allTags = [] } = useRequest(getMarketPlaceToolTags, {
    manual: false
  });

  const { data: marketplaceVersions } = useRequest(
    () => getMarketplaceToolVersions(undefined, activeTab),
    {
      manual: false,
      refreshDeps: [activeTab]
    }
  );

  const installPluginByDownloadUrl = useCallback(
    async ({
      tool,
      downloadUrl,
      version,
      fallbackError
    }: {
      tool: ToolCardItemType;
      downloadUrl: string;
      version?: string;
      fallbackError: string;
    }) => {
      if (mode === 'team') {
        try {
          const installResult = await installTeamPluginWithUrl({
            downloadUrls: [downloadUrl],
            plugins: [
              {
                pluginId: tool.id,
                version: version || tool.version || '',
                etag: tool.etag || '',
                marketplaceToolId: tool.id,
                marketplaceSource: tool.source
              }
            ]
          });
          const failureMessage = getInstallFailureMessage({
            installResult,
            language: i18n.language,
            fallback: fallbackError
          });
          if (failureMessage) {
            return Promise.reject(failureMessage);
          }
        } catch (error) {
          if (error instanceof ToastHandledError) {
            throw error;
          }
          return Promise.reject(
            getInstallErrorReason({
              error,
              language: i18n.language,
              fallback: fallbackError
            })
          );
        }
        return;
      }

      const installResult = await intallPluginWithUrl({
        downloadUrls: [downloadUrl]
      });
      const failureMessage = getInstallFailureMessage({
        installResult,
        language: i18n.language,
        fallback: fallbackError
      });
      if (failureMessage) {
        return Promise.reject(failureMessage);
      }
    },
    [i18n.language, mode]
  );

  // Controler
  const handleInstallTool = useCallback(
    async (tool: ToolCardItemType, version?: string) => {
      const targetType = tool.type ?? activeTabRef.current;
      if (tool.installed || !canWriteTabNow(targetType)) {
        return;
      }
      if (
        !startOperation({
          kind: 'install',
          tab: targetType,
          toolIds: new Set([tool.id]),
          source: 'single'
        })
      ) {
        return;
      }

      const cachedOffline = systemInstalledPluginsRef.current?.allMap.get(tool.id);
      const offlineTool = cachedOffline?.type === targetType ? cachedOffline : undefined;
      const shouldReinstallOfflineTool = offlineTool?.status === PluginStatusEnum.Offline;
      const updateSystemToolStatus = async (systemToolId: string, status: PluginStatusType) => {
        await putAdminUpdateSystemTool({
          id: systemToolId,
          status
        });
        mutateInstalledPlugins((current) => {
          const updated = updateMarketplaceInstalledPluginStatus({
            data: current,
            pluginId: tool.id,
            status
          });
          return updated && current ? { ...current, ...updated } : current;
        });
      };

      try {
        if (mode === 'team') {
          const downloadUrl = await getMarketplaceDownloadURL({
            toolId: tool.id,
            version,
            type: tool.type
          });
          if (!downloadUrl) {
            throw new Error(t('common:Error'));
          }
          await installPluginByDownloadUrl({
            tool,
            downloadUrl,
            version,
            fallbackError: t('common:Error')
          });
        } else if (targetType === 'moderation' && shouldReinstallOfflineTool) {
          try {
            await postAdminRestoreModerationPlugin({ pluginId: tool.id });
          } catch (err) {
            if (err instanceof ToastHandledError) {
              throw err;
            }
            const downloadUrl = await getMarketplaceDownloadURL({
              toolId: tool.id,
              version,
              type: tool.type || 'moderation'
            });
            if (!downloadUrl) throw err;

            await installPluginByDownloadUrl({
              tool,
              downloadUrl,
              version,
              fallbackError: t('common:Error')
            });
          }
        } else if (targetType === 'externalDataset' && shouldReinstallOfflineTool) {
          try {
            await postAdminRestoreExternalDatasetPlugin({ pluginId: tool.id });
          } catch (err) {
            if (err instanceof ToastHandledError) {
              throw err;
            }
            const downloadUrl = await getMarketplaceDownloadURL({
              toolId: tool.id,
              version,
              type: tool.type || 'externalDataset'
            });
            if (!downloadUrl) throw err;

            await installPluginByDownloadUrl({
              tool,
              downloadUrl,
              version,
              fallbackError: t('common:Error')
            });
          }
        } else if (shouldReinstallOfflineTool && offlineTool) {
          await updateSystemToolStatus(offlineTool.systemToolId, PluginStatusEnum.Normal);
        } else {
          const downloadUrl = await getMarketplaceDownloadURL({
            toolId: tool.id,
            version,
            type: tool.type
          });
          if (!downloadUrl) {
            throw new Error(t('common:Error'));
          }

          await installPluginByDownloadUrl({
            tool,
            downloadUrl,
            version,
            fallbackError: t('common:Error')
          });
        }

        setSelectedTool((prev) => {
          if (!prev || prev.id !== tool.id) return prev;
          return shouldReinstallOfflineTool ? null : { ...prev, installed: true, update: false };
        });
        await completeSinglePluginWrite({
          tab: targetType,
          needsRefresh:
            mode === 'team' ||
            targetType === 'moderation' ||
            targetType === 'externalDataset' ||
            !shouldReinstallOfflineTool,
          kind: 'install'
        });
      } catch (error) {
        if (!(error instanceof ToastHandledError)) {
          toast({
            title: getErrText(error, t('common:Error')),
            status: 'error'
          });
        }
      } finally {
        endOperation();
      }
    },
    [
      canWriteTabNow,
      completeSinglePluginWrite,
      endOperation,
      installPluginByDownloadUrl,
      mode,
      mutateInstalledPlugins,
      startOperation,
      t,
      toast
    ]
  );

  const handleUpdateTool = useCallback(
    async (tool: ToolCardItemType, version?: string) => {
      const targetType = tool.type ?? activeTabRef.current;
      if (!tool.installed || !tool.update || !canWriteTabNow(targetType)) {
        return;
      }
      if (
        !startOperation({
          kind: 'update',
          tab: targetType,
          toolIds: new Set([tool.id]),
          source: 'single'
        })
      ) {
        return;
      }

      try {
        // Get download URL
        const downloadUrl = await getMarketplaceDownloadURL({
          toolId: tool.id,
          version,
          type: tool.type
        });
        if (!downloadUrl) {
          return Promise.reject(t('app:toolkit_update_failed'));
        }

        // Call install interface for update
        await installPluginByDownloadUrl({
          tool,
          downloadUrl,
          version,
          fallbackError: t('app:toolkit_update_failed')
        });

        // If the currently selected tool is the tool to be updated, update its status
        setSelectedTool((prev) =>
          prev && prev.id === tool.id ? { ...prev, installed: true, update: false } : prev
        );
        await completeSinglePluginWrite({
          tab: targetType,
          needsRefresh: true,
          kind: 'update'
        });
      } finally {
        endOperation();
      }
    },
    [
      canWriteTabNow,
      completeSinglePluginWrite,
      endOperation,
      installPluginByDownloadUrl,
      startOperation,
      t
    ]
  );

  const handleSingleUpdateTool = useCallback(
    async (tool: ToolCardItemType, version?: string) => {
      try {
        await handleUpdateTool(tool, version);
      } catch (error) {
        if (!(error instanceof ToastHandledError)) {
          toast({
            title: getErrText(error, t('app:toolkit_update_failed')),
            status: 'error'
          });
        }
      }
    },
    [handleUpdateTool, t, toast]
  );

  const handleUninstallTool = useCallback(
    async (tool: ToolCardItemType) => {
      const targetType = tool.type ?? activeTabRef.current;
      if (!tool.installed || !canWriteTabNow(targetType)) {
        return;
      }

      const installedTool = systemInstalledPluginsRef.current?.list.find(
        (item) => item.id === tool.id && item.type === targetType
      );
      const systemToolId = tool.associatedPluginId || installedTool?.systemToolId;
      if (!systemToolId) return;

      if (
        !startOperation({
          kind: 'uninstall',
          tab: targetType,
          toolIds: new Set([tool.id]),
          source: 'single'
        })
      ) {
        return;
      }

      try {
        if (targetType === 'moderation') {
          await postAdminDeleteModerationPlugin({
            pluginId: tool.id,
            ...(installedTool?.source ? { source: installedTool.source } : {})
          });
        } else if (targetType === 'externalDataset') {
          await postAdminDisableExternalDatasetPlugin({
            pluginId: tool.id
          });
        } else if (mode === 'team') {
          await deleteTeamPlugin({
            pluginId: systemToolId
          });
        } else {
          await putAdminUpdateSystemTool({
            id: systemToolId,
            status: PluginStatusEnum.Offline
          });
          mutateInstalledPlugins((current) => {
            const updated = updateMarketplaceInstalledPluginStatus({
              data: current,
              pluginId: tool.id,
              status: PluginStatusEnum.Offline
            });
            return updated && current ? { ...current, ...updated } : current;
          });
        }

        setSelectedTool((prev) =>
          prev && prev.id === tool.id ? { ...prev, installed: false, update: false } : prev
        );
        await completeSinglePluginWrite({
          tab: targetType,
          needsRefresh:
            mode === 'team' || targetType === 'moderation' || targetType === 'externalDataset',
          kind: 'uninstall'
        });
      } catch (error) {
        if (!(error instanceof ToastHandledError)) {
          toast({
            title: getErrText(error, t('common:Error')),
            status: 'error'
          });
        }
      } finally {
        endOperation();
      }
    },
    [
      canWriteTabNow,
      completeSinglePluginWrite,
      endOperation,
      mode,
      mutateInstalledPlugins,
      startOperation,
      t,
      toast
    ]
  );

  const openMarketplaceUninstallConfirm = useCallback(
    (tool: ToolCardItemType) => {
      const targetType = tool.type ?? activeTab;
      if (!tool.installed || !canWriteTabNow(targetType)) {
        return;
      }
      const toolName = selectPluginText(tool.name, i18n.language) || tool.id;
      const installedTool = systemInstalledPlugins?.list.find(
        (item) => item.id === tool.id && item.type === targetType
      );
      const isLastModerationPlugin =
        activeTab === 'moderation' &&
        (systemInstalledPlugins?.list.filter((item) => item.type === 'moderation').length ?? 0) <=
          1;

      if (activeTab === 'moderation' && !isLastModerationPlugin && installedTool?.enabled) {
        toast({
          status: 'warning',
          title: t('admin:moderation.disable_before_delete')
        });
        return;
      }

      const referencedDatasetCount = installedTool?.referencedDatasetCount ?? 0;

      openUninstallConfirm({
        title:
          activeTab === 'moderation' && isLastModerationPlugin
            ? t('admin:moderation.uninstall_last_plugin_title')
            : t('app:toolkit_uninstall'),
        customContent:
          activeTab === 'moderation'
            ? isLastModerationPlugin
              ? t('admin:moderation.confirm_uninstall_last_plugin')
              : t('app:confirm_uninstall_moderation')
            : activeTab === 'externalDataset' && referencedDatasetCount > 0
              ? t('marketplace:confirm_disable_external_dataset_with_refs', {
                  count: referencedDatasetCount
                })
              : t('app:confirm_uninstall_tool'),
        confirmText: t('app:toolkit_uninstall'),
        confirmButtonVariant: 'dangerOutline',
        inputConfirmText: toolName,
        onConfirm: () => handleUninstallTool(tool)
      })();
    },
    [
      activeTab,
      canWriteTabNow,
      handleUninstallTool,
      i18n.language,
      openUninstallConfirm,
      systemInstalledPlugins,
      t,
      toast
    ]
  );

  const heroSectionRef = useRef<HTMLDivElement>(null);
  const [showCompactSearch, setShowCompactSearch] = useState(false);
  useEffect(() => {
    const heroSection = heroSectionRef.current;
    if (!heroSection) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        const shouldShowCompact = !entry.isIntersecting;
        setShowCompactSearch(shouldShowCompact);
      },
      {
        threshold: 0
      }
    );

    observer.observe(heroSection);

    return () => {
      observer.disconnect();
    };
  }, []);

  const displayTools: ToolCardItemType[] = useMemo(
    () =>
      buildMarketplaceDisplayTools({
        tools,
        allTags,
        language: i18n.language,
        activeTab,
        installedFilter,
        systemInstalledPlugins
      }),
    [tools, i18n.language, allTags, activeTab, installedFilter, systemInstalledPlugins]
  );

  // Calculate updatable tools based on full version data from marketplace
  const updatableTools = useMemo(() => {
    if (!systemInstalledPlugins || !marketplaceVersions) return [];

    // 仅匹配当前 Tab 类型的市场版本，防止切 Tab 刷新间隙用旧 Tab 的同名插件版本误判可更新。
    const marketplaceVersionMap = new Map(
      marketplaceVersions
        .filter((item) => (item.type ?? 'tool') === activeTab)
        .map((item) => [item.toolId, item])
    );

    // Filter installed plugins that match the current tab and have updates available
    const updatableList = systemInstalledPlugins.list
      .filter((installedPlugin) => {
        if ((installedPlugin.type ?? 'tool') !== activeTab) return false;
        const marketplaceTool = marketplaceVersionMap.get(installedPlugin.id);
        return hasMarketplaceToolUpdate({
          installedVersion: installedPlugin.version,
          installedEtag: installedPlugin.etag,
          marketplaceVersion: marketplaceTool?.version,
          marketplaceEtag: marketplaceTool?.etag
        });
      })
      .map((installedPlugin) => {
        const marketplaceTool = marketplaceVersionMap.get(installedPlugin.id);

        // Use system installed plugin info directly
        return {
          id: installedPlugin.id,
          name: selectPluginText(installedPlugin.name || installedPlugin.id, i18n.language),
          description: selectPluginText(installedPlugin.description, i18n.language),
          icon: installedPlugin.icon || '',
          author: installedPlugin.author || '',
          tags: installedPlugin.tags || [],
          installed: true,
          update: true,
          version: marketplaceTool?.version,
          etag: marketplaceTool?.etag,
          downloadCount: 0,
          type: installedPlugin.type ?? marketplaceTool?.type
        };
      });

    return isActiveTabLoaded && !isActiveTabError && !isActiveTabUnknown ? updatableList : [];
  }, [
    systemInstalledPlugins,
    marketplaceVersions,
    i18n.language,
    activeTab,
    isActiveTabLoaded,
    isActiveTabError,
    isActiveTabUnknown
  ]);

  const executeBatchInstallOrUpdate = useCallback(
    async ({
      tab,
      toolIds,
      tools: targetTools,
      fallbackError
    }: {
      tab: MarketplaceTab;
      toolIds: string[];
      tools: ToolCardItemType[];
      fallbackError: string;
    }): Promise<BatchInstallExecutionResult> => {
      if (mode === 'team') {
        const batches = buildTeamPluginInstallBatches({
          marketplaceUrl,
          toolIds,
          tools: targetTools,
          type: tab
        });
        if (batches.length === 0) {
          return Promise.reject(fallbackError);
        }
        return executeTeamBatchPluginInstall({
          batches,
          installBatch: installTeamPluginWithUrl,
          language: i18n.language,
          fallbackError
        });
      }

      const downloadUrls = buildMarketplaceBatchDownloadUrls({
        marketplaceUrl,
        toolIds,
        type: tab
      });
      if (downloadUrls.length === 0) {
        return Promise.reject(fallbackError);
      }

      return executeAdminBatchPluginInstall({
        downloadUrls,
        toolIds,
        installAdmin: intallPluginWithUrl,
        language: i18n.language,
        fallbackError
      });
    },
    [i18n.language, marketplaceUrl, mode]
  );

  const runAndFinalizeBatchInstall = useCallback(
    async ({
      tab,
      toolIds,
      tools: targetTools,
      fallbackError,
      successToastTitle
    }: {
      tab: MarketplaceTab;
      toolIds: string[];
      tools: ToolCardItemType[];
      fallbackError: string;
      successToastTitle: string;
    }) => {
      const execution = await executeBatchInstallOrUpdate({
        tab,
        toolIds,
        tools: targetTools,
        fallbackError
      });

      const refreshResult = execution.needsRefresh
        ? await loadInstalledPlugins({ showErrorToast: false })
        : { ok: true as const, isLatest: true as const, data: undefined };
      const tabRefreshed =
        !execution.needsRefresh ||
        (refreshResult.isLatest && refreshResult.ok && !refreshResult.data?.tabErrors[tab]);

      // 仅对回执未知项做正向版本+ETag 核对；证据不足时标记当前页签待确认并禁止直接重发。
      const { confirmedCount: unknownConfirmedCount, unresolvedUnknownIds } =
        reconcileUnknownBatchTools({
          targetTools,
          tab,
          unknownToolIds: execution.unknownToolIds,
          refreshedList: tabRefreshed ? systemInstalledPluginsRef.current?.list : undefined
        });

      const hasUnresolvedUnknown = unresolvedUnknownIds.length > 0;
      if (hasUnresolvedUnknown) {
        const nextUnknown = {
          ...unverifiedUnknownTabsRef.current,
          [tab]: true
        };
        unverifiedUnknownTabsRef.current = nextUnknown;
        setUnverifiedUnknownTabs(nextUnknown);
      }

      const allFailures = [
        ...execution.failed,
        ...execution.unexecutedToolIds.map((toolId) => ({
          toolId,
          reason: t('app:toolkit_batch_unexecuted')
        }))
      ];
      const firstReason = allFailures[0]?.reason ?? execution.errorReason;

      if (hasUnresolvedUnknown) {
        toast({
          title: t('app:toolkit_batch_status_unknown'),
          description: execution.errorReason,
          status: 'warning'
        });
      } else if (!tabRefreshed) {
        toast({
          title: t('app:toolkit_batch_refresh_failed'),
          description: allFailures.length > 0 ? firstReason : undefined,
          status: 'warning'
        });
      } else if (allFailures.length === 0) {
        toast({
          title: successToastTitle,
          status: 'success'
        });
      } else if (execution.confirmedSuccessCount + unknownConfirmedCount > 0) {
        toast({
          title: t('common:batch_partial_failed'),
          description: firstReason,
          status: 'warning'
        });
      } else {
        toast({
          title: firstReason || fallbackError,
          status: 'error'
        });
      }

      return { tabRefreshed, allFailures, hasUnresolvedUnknown };
    },
    [executeBatchInstallOrUpdate, loadInstalledPlugins, t, toast]
  );

  const selectedToolIdSet = useMemo(() => new Set(selectedToolIds), [selectedToolIds]);
  const selectableTools = useMemo(
    () =>
      isActiveTabLoaded && !isActiveTabError && !isActiveTabUnknown
        ? displayTools.filter((tool) => !tool.installed || Boolean(tool.update))
        : [],
    [displayTools, isActiveTabError, isActiveTabLoaded, isActiveTabUnknown]
  );
  const selectableToolIds = useMemo(
    () => selectableTools.map((tool) => tool.id),
    [selectableTools]
  );
  const selectableToolIdSet = useMemo(() => new Set(selectableToolIds), [selectableToolIds]);
  const selectedTools = useMemo(
    () => selectableTools.filter((tool) => selectedToolIdSet.has(tool.id)),
    [selectableTools, selectedToolIdSet]
  );
  const installableSelectedTools = useMemo(
    () => selectedTools.filter((tool) => !tool.installed),
    [selectedTools]
  );
  const updatableSelectedTools = useMemo(
    () => selectedTools.filter((tool) => tool.installed && Boolean(tool.update)),
    [selectedTools]
  );
  const batchOperableSelectedTools = useMemo(
    () => [...installableSelectedTools, ...updatableSelectedTools],
    [installableSelectedTools, updatableSelectedTools]
  );
  const isAllSelected = useMemo(
    () =>
      selectableToolIds.length > 0 && selectableToolIds.every((id) => selectedToolIdSet.has(id)),
    [selectableToolIds, selectedToolIdSet]
  );
  const isIndeterminate = batchOperableSelectedTools.length > 0 && !isAllSelected;
  const batchOperationLabel = useMemo(() => {
    if (installableSelectedTools.length > 0 && updatableSelectedTools.length > 0) {
      return t('app:toolkit_batch_install_update');
    }
    if (updatableSelectedTools.length > 0) {
      return t('app:toolkit_batch_update');
    }
    return t('app:toolkit_batch_install');
  }, [installableSelectedTools.length, t, updatableSelectedTools.length]);

  const onToggleSelectTool = useCallback(
    (toolId: string) => {
      if (!canWriteActiveTab || !selectableToolIdSet.has(toolId)) return;
      updateSelectedToolIds((prev) =>
        prev.includes(toolId) ? prev.filter((id) => id !== toolId) : [...prev, toolId]
      );
    },
    [canWriteActiveTab, selectableToolIdSet, updateSelectedToolIds]
  );

  const onSelectAllTools = useCallback(
    (checked: boolean) => {
      if (!canWriteActiveTab) return;
      updateSelectedToolIds(() => (checked ? [...selectableToolIds] : []));
    },
    [canWriteActiveTab, selectableToolIds, updateSelectedToolIds]
  );

  const handleBatchInstallOrUpdate = useCallback(async () => {
    const currentTab = activeTabRef.current;
    if (batchOperableSelectedTools.length === 0 || !canWriteTabNow(currentTab)) return;

    const submitEpoch = selectionEpochRef.current;
    const targetTools = batchOperableSelectedTools;
    const toolIds = targetTools.map((tool) => tool.id);
    const hasInstallTarget = targetTools.some((tool) => !tool.installed);
    const hasUpdateTarget = targetTools.some((tool) => Boolean(tool.installed && tool.update));
    const fallbackError =
      hasUpdateTarget && !hasInstallTarget ? t('app:toolkit_update_failed') : t('common:Error');

    if (
      !startOperation({
        kind: hasUpdateTarget && !hasInstallTarget ? 'update' : 'install',
        tab: currentTab,
        toolIds: new Set(toolIds),
        source: 'list'
      })
    ) {
      return;
    }

    try {
      const { tabRefreshed, allFailures, hasUnresolvedUnknown } = await runAndFinalizeBatchInstall({
        tab: currentTab,
        toolIds,
        tools: targetTools,
        fallbackError,
        successToastTitle: t('common:Success')
      });
      const failedIds = allFailures.map((item) => item.toolId);
      const failedIdSet = new Set(failedIds);

      if (tabRefreshed && !hasUnresolvedUnknown) {
        setSelectedTool((prev) =>
          prev && toolIds.includes(prev.id) && !failedIdSet.has(prev.id)
            ? { ...prev, installed: true, update: false }
            : prev
        );
      }

      if (selectionEpochRef.current === submitEpoch) {
        if (!tabRefreshed || hasUnresolvedUnknown) {
          updateSelectedToolIds(() => []);
        } else if (failedIds.length === 0) {
          updateSelectedToolIds(() => []);
          setIsBatchMode(false);
        } else {
          updateSelectedToolIds(() => failedIds);
        }
      }
    } catch (error) {
      if (!(error instanceof ToastHandledError)) {
        toast({
          title: getErrText(error, fallbackError),
          status: 'error'
        });
      }
    } finally {
      endOperation();
    }
  }, [
    batchOperableSelectedTools,
    canWriteTabNow,
    endOperation,
    runAndFinalizeBatchInstall,
    startOperation,
    t,
    toast,
    updateSelectedToolIds
  ]);

  const handleBatchUpdate = useCallback(
    async (requestedToolIds: string[]) => {
      const currentTab = activeTabRef.current;
      if (!canWriteTabNow(currentTab)) {
        return { failures: [], allSucceeded: false };
      }
      const requestedSet = new Set(requestedToolIds);
      const targetTools = updatableTools.filter((tool) => requestedSet.has(tool.id));
      if (targetTools.length === 0) {
        return { failures: [], allSucceeded: false };
      }

      const targetToolIds = targetTools.map((tool) => tool.id);
      if (
        !startOperation({
          kind: 'update',
          tab: currentTab,
          toolIds: new Set(targetToolIds),
          source: 'drawer'
        })
      ) {
        return { failures: [], allSucceeded: false };
      }

      try {
        const { tabRefreshed, allFailures, hasUnresolvedUnknown } =
          await runAndFinalizeBatchInstall({
            tab: currentTab,
            toolIds: targetToolIds,
            tools: targetTools,
            fallbackError: t('app:toolkit_update_failed'),
            successToastTitle: t('common:update_success')
          });

        return {
          failures: allFailures,
          allSucceeded: allFailures.length === 0 && tabRefreshed && !hasUnresolvedUnknown
        };
      } finally {
        endOperation();
      }
    },
    [canWriteTabNow, endOperation, runAndFinalizeBatchInstall, startOperation, t, updatableTools]
  );

  const activeSelectedTool = useMemo(() => {
    if (!selectedTool) return null;
    const targetType = selectedTool.type ?? activeTab;
    return (
      displayTools.find(
        (tool) => tool.id === selectedTool.id && (tool.type ?? activeTab) === targetType
      ) ?? selectedTool
    );
  }, [activeTab, displayTools, selectedTool]);

  if (toolsError && !loadingTools) {
    return (
      <Box h={'full'} position={'relative'}>
        <MyIconButton
          icon={'common/closeLight'}
          size={'6'}
          onClick={() => router.back()}
          position={'absolute'}
          zIndex={'999'}
          top={4}
          left={4}
        />
        <MyBox
          bg={'white'}
          h={'full'}
          position={'relative'}
          display={'flex'}
          flexDirection={'column'}
          alignItems={'center'}
          justifyContent={'center'}
        >
          <VStack whiteSpace={'pre-wrap'} justifyContent={'center'} pb={16}>
            <MyIcon name="empty" w={16} color={'transparent'} />
            <Box mt={4} fontSize={'sm'} textAlign={'center'}>
              {t('marketplace:plugin_offline_tips')}
            </Box>
            <Flex fontSize={'sm'} alignItems={'center'} mt={4}>
              {t('marketplace:plugin_offline_url')}：{marketplaceUrl.replace('https://', '')}
              <Button
                variant={'whiteBase'}
                size={'xs'}
                ml={6}
                onClick={() => copyData(marketplaceUrl)}
              >
                {t('common:Copy')}
              </Button>
            </Flex>
          </VStack>
        </MyBox>
      </Box>
    );
  }

  return (
    <Box h={'full'}>
      <MyBox
        bg={'white'}
        h={'full'}
        position={'relative'}
        display={'flex'}
        flexDirection={'column'}
        isLoading={loadingTools && displayTools.length === 0}
      >
        <Box px={8} flexShrink={0} position={'relative'} zIndex={'999'}>
          <MyIconButton
            icon={'common/closeLight'}
            size={'6'}
            onClick={() => router.back()}
            position={'absolute'}
            top={4}
            zIndex={1000}
            {...(showCompactSearch ? { right: 4 } : { left: 4 })}
          />
          {!showCompactSearch && (
            <Flex gap={3} position={'absolute'} right={4} top={4}>
              {(activeTab === 'tool' || activeTab === 'externalDataset') &&
                updatableTools.length > 0 && (
                  <Button variant="whitePrimary" onClick={() => setShowBatchUpdateDrawer(true)}>
                    {t('marketplace:toolkit_updatable')} ({updatableTools.length})
                  </Button>
                )}
              {feConfigs?.docUrl && (
                <>
                  <Button
                    variant="primary"
                    onClick={() => {
                      const url = getDocPath('/plugin/system-tool-development');
                      if (url) {
                        window.open(url, '_blank');
                      }
                    }}
                  >
                    {t('marketplace:plugin_development')}
                  </Button>
                </>
              )}
            </Flex>
          )}

          <Box
            h={showCompactSearch ? ['auto', '90px'] : '0'}
            overflow={'hidden'}
            position={'absolute'}
            bg={'white'}
            right={0}
            left={0}
            roundedTop={'md'}
            px={[4, 8]}
            pb={showCompactSearch ? [3, 0] : 0}
            borderBottom={showCompactSearch ? ['1px solid', 'none'] : 'none'}
            borderColor={'myGray.150'}
          >
            <Box
              opacity={showCompactSearch ? 1 : 0}
              transition={'opacity 0.15s ease-out'}
              pointerEvents={showCompactSearch ? 'auto' : 'none'}
            >
              <Flex
                mt={[0, 2]}
                pt={[3, 4]}
                pr={[10, 0]}
                alignItems={'center'}
                flexWrap={['wrap', 'nowrap']}
                rowGap={2}
                columnGap={[2, 0]}
              >
                {mode === 'admin' && (
                  <Flex
                    p={'2px'}
                    bg={'myGray.100'}
                    borderRadius={'6px'}
                    border={'1px solid'}
                    borderColor={'myGray.200'}
                    alignItems={'center'}
                    mr={[0, 3]}
                    maxW={'full'}
                    minW={0}
                    overflowX={'auto'}
                    flexShrink={[1, 0]}
                    userSelect={'none'}
                  >
                    <Button
                      size={'xs'}
                      h={'26px'}
                      px={3}
                      flexShrink={0}
                      borderRadius={'4px'}
                      fontSize={'12px'}
                      fontWeight={activeTab === 'tool' ? 'semibold' : 'normal'}
                      bg={activeTab === 'tool' ? 'white' : 'transparent'}
                      color={activeTab === 'tool' ? 'myGray.900' : 'myGray.600'}
                      boxShadow={activeTab === 'tool' ? 'sm' : 'none'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => updateParams({ newTab: 'tool' })}
                    >
                      {t('marketplace:tab_system_tool')}
                    </Button>
                    <Button
                      size={'xs'}
                      h={'26px'}
                      px={3}
                      flexShrink={0}
                      borderRadius={'4px'}
                      fontSize={'12px'}
                      fontWeight={activeTab === 'moderation' ? 'semibold' : 'normal'}
                      bg={activeTab === 'moderation' ? 'white' : 'transparent'}
                      color={activeTab === 'moderation' ? 'myGray.900' : 'myGray.600'}
                      boxShadow={activeTab === 'moderation' ? 'sm' : 'none'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => updateParams({ newTab: 'moderation' })}
                    >
                      {t('marketplace:tab_moderation')}
                    </Button>
                    <Button
                      size={'xs'}
                      h={'26px'}
                      px={3}
                      flexShrink={0}
                      borderRadius={'4px'}
                      fontSize={'12px'}
                      fontWeight={activeTab === 'externalDataset' ? 'semibold' : 'normal'}
                      bg={activeTab === 'externalDataset' ? 'white' : 'transparent'}
                      color={activeTab === 'externalDataset' ? 'myGray.900' : 'myGray.600'}
                      boxShadow={activeTab === 'externalDataset' ? 'sm' : 'none'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => updateParams({ newTab: 'externalDataset' })}
                    >
                      {t('marketplace:tab_external_dataset')}
                    </Button>
                  </Flex>
                )}
                <Flex
                  alignItems={'center'}
                  transition={'all 0.3s'}
                  w={isSearchExpanded ? ['full', '320px'] : 'auto'}
                  mr={[0, 4]}
                  flexShrink={0}
                >
                  {isSearchExpanded ? (
                    <InputGroup>
                      <MyIcon
                        position={'absolute'}
                        zIndex={10}
                        left={2.5}
                        name={'common/searchLight'}
                        w={5}
                        color={'primary.600'}
                        top={'50%'}
                        transform={'translateY(-50%)'}
                      />
                      <Input
                        px={8}
                        h={8}
                        borderRadius={'sm'}
                        placeholder={t('marketplace:toolkit_marketplace_search_placeholder')}
                        value={inputValue}
                        onChange={handleSearchChange}
                        onFocus={handleSearchFocus}
                        onBlur={handleSearchBlur}
                      />
                      {inputValue && (
                        <MyIcon
                          position={'absolute'}
                          zIndex={10}
                          right={2.5}
                          name={'common/closeLight'}
                          w={4}
                          top={'50%'}
                          transform={'translateY(-50%)'}
                          color={'myGray.500'}
                          cursor={'pointer'}
                          onClick={handleClearSearch}
                        />
                      )}
                    </InputGroup>
                  ) : (
                    <Flex
                      alignItems={'center'}
                      justifyContent={'center'}
                      cursor={'pointer'}
                      borderRadius={'sm'}
                      _hover={{ borderColor: 'primary.600' }}
                      px={2}
                      h={8}
                      border={'1px solid'}
                      borderColor={'myGray.200'}
                      onClick={() => setIsSearchExpanded(true)}
                    >
                      <MyIcon name={'common/searchLight'} w={5} color={'primary.600'} mr={2} />
                      <Box fontSize={'16px'} fontWeight={'medium'} color={'myGray.500'}>
                        {t('common:Search')}
                      </Box>
                    </Flex>
                  )}
                </Flex>
                <Box flex={['1 1 160px', 1]} minW={0} overflow={'auto'} mr={[0, 3]} mb={[0, -1]}>
                  {activeTab === 'tool' ? (
                    <ToolTagFilterBox
                      tags={allTags}
                      selectedTagIds={tagIds}
                      onTagSelect={handleTagSelect}
                      selectedSource={sourceFilter}
                      onSourceSelect={(source) => updateParams({ newSource: source })}
                      variant="marketplace"
                    />
                  ) : (
                    <Flex alignItems={'center'} gap={2} fontSize={'xs'} color={'myGray.600'}>
                      <Text whiteSpace={'nowrap'} fontSize={'12px'} fontWeight={'medium'}>
                        {t('app:logs_source')}:
                      </Text>
                      <MySelect
                        w={'110px'}
                        h={'32px'}
                        fontSize={'xs'}
                        value={sourceFilter ?? 'all'}
                        list={[
                          { label: t('common:All'), value: 'all' },
                          {
                            label: t('app:toolkit_official'),
                            value: MarketplaceOfficialSource
                          },
                          {
                            label: t('app:toolkit_community'),
                            value: MarketplaceCommunitySource
                          }
                        ]}
                        onChange={(val) =>
                          updateParams({
                            newSource:
                              val === 'all' ? undefined : (val as MarketplaceSourceFilterType)
                          })
                        }
                      />
                    </Flex>
                  )}
                </Box>
                <Button
                  size={'sm'}
                  mr={[0, 10]}
                  ml={['auto', 0]}
                  flexShrink={0}
                  variant={'grayBase'}
                  px={'14px'}
                  iconSpacing={'6px'}
                  {...(isBatchMode && {
                    color: 'primary.600',
                    bg: 'primary.50',
                    _hover: {
                      color: 'primary.600',
                      bg: 'primary.100'
                    }
                  })}
                  leftIcon={<MyIcon name={'common/checkSquareBroken'} w={'16px'} h={'16px'} />}
                  onClick={handleToggleBatchMode}
                >
                  {t('app:toolkit_batch_install')}
                </Button>
              </Flex>
            </Box>
          </Box>
        </Box>

        <ScrollList {...scrollProps} flex={1} pb={isBatchMode ? 20 : 3}>
          <VStack ref={heroSectionRef} w={'full'} gap={8} px={8} pt={4} pb={8} mt={8}>
            <Box
              position={'relative'}
              display={'inline-flex'}
              px={4}
              py={1}
              borderRadius={'4px'}
              fontSize={'11px'}
              fontWeight={'medium'}
              lineHeight={'16px'}
              letterSpacing={'0.5px'}
              bgGradient={'linear(180deg, #F9BDFD 0%, #80B8FF 100%)'}
              _before={{
                content: '""',
                position: 'absolute',
                inset: 0,
                borderRadius: '4px',
                padding: '1px',
                background: 'linear-gradient(180deg, #F9BDFD 0%, #80B8FF 100%)',
                WebkitMask: 'linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)',
                WebkitMaskComposite: 'xor',
                maskComposite: 'exclude'
              }}
              sx={{
                WebkitBackgroundClip: 'text',
                WebkitTextFillColor: 'transparent'
              }}
            >
              Assets for FastGPT
            </Box>
            <Box fontSize={'45px'} fontWeight={'semibold'} color={'black'}>
              {t('marketplace:toolkit_marketplace_title')}
            </Box>

            {mode === 'admin' && (
              <Flex
                p={'3px'}
                bg={'myGray.100'}
                borderRadius={'8px'}
                border={'1px solid'}
                borderColor={'myGray.200'}
                alignItems={'center'}
                gap={1}
                maxW={'full'}
                overflowX={'auto'}
                userSelect={'none'}
              >
                <Button
                  size={'sm'}
                  h={'28px'}
                  px={4}
                  flexShrink={0}
                  borderRadius={'6px'}
                  fontSize={'13px'}
                  fontWeight={activeTab === 'tool' ? 'semibold' : 'normal'}
                  bg={activeTab === 'tool' ? 'white' : 'transparent'}
                  color={activeTab === 'tool' ? 'myGray.900' : 'myGray.600'}
                  boxShadow={activeTab === 'tool' ? 'sm' : 'none'}
                  _hover={{ color: 'myGray.900' }}
                  onClick={() => updateParams({ newTab: 'tool' })}
                >
                  {t('marketplace:tab_system_tool')}
                </Button>
                <Button
                  size={'sm'}
                  h={'28px'}
                  px={4}
                  flexShrink={0}
                  borderRadius={'6px'}
                  fontSize={'13px'}
                  fontWeight={activeTab === 'moderation' ? 'semibold' : 'normal'}
                  bg={activeTab === 'moderation' ? 'white' : 'transparent'}
                  color={activeTab === 'moderation' ? 'myGray.900' : 'myGray.600'}
                  boxShadow={activeTab === 'moderation' ? 'sm' : 'none'}
                  _hover={{ color: 'myGray.900' }}
                  onClick={() => updateParams({ newTab: 'moderation' })}
                >
                  {t('marketplace:tab_moderation')}
                </Button>
                <Button
                  size={'sm'}
                  h={'28px'}
                  px={4}
                  flexShrink={0}
                  borderRadius={'6px'}
                  fontSize={'13px'}
                  fontWeight={activeTab === 'externalDataset' ? 'semibold' : 'normal'}
                  bg={activeTab === 'externalDataset' ? 'white' : 'transparent'}
                  color={activeTab === 'externalDataset' ? 'myGray.900' : 'myGray.600'}
                  boxShadow={activeTab === 'externalDataset' ? 'sm' : 'none'}
                  _hover={{ color: 'myGray.900' }}
                  onClick={() => updateParams({ newTab: 'externalDataset' })}
                >
                  {t('marketplace:tab_external_dataset')}
                </Button>
              </Flex>
            )}

            <Box>
              <InputGroup position={'relative'}>
                <MyIcon
                  position={'absolute'}
                  zIndex={10}
                  left={2.5}
                  name={'common/searchLight'}
                  w={5}
                  top={'50%'}
                  transform={'translateY(-50%)'}
                  color={'myGray.600'}
                />
                <Input
                  fontSize="sm"
                  bg={'white'}
                  pl={8}
                  w={['calc(100vw - 64px)', '560px']}
                  maxW={'560px'}
                  h={12}
                  borderRadius={'10px'}
                  placeholder={t('marketplace:toolkit_marketplace_search_placeholder')}
                  value={inputValue}
                  onChange={handleSearchChange}
                  onFocus={handleSearchFocus}
                  onBlur={handleSearchBlur}
                />
              </InputGroup>
            </Box>
          </VStack>

          <Box px={8} pb={6}>
            <Flex
              mt={2}
              mb={4}
              alignItems={'center'}
              flexWrap={'wrap'}
              gap={3}
              opacity={showCompactSearch ? 0 : 1}
              transition={'opacity 0.15s ease-out'}
              pointerEvents={showCompactSearch ? 'none' : 'auto'}
              userSelect={'none'}
            >
              <Box flex={'1 1 280px'} minW={0} overflow={'auto'} mb={-1}>
                {activeTab === 'tool' ? (
                  <ToolTagFilterBox
                    tags={allTags}
                    selectedTagIds={tagIds}
                    onTagSelect={handleTagSelect}
                    selectedSource={sourceFilter}
                    onSourceSelect={(source) => updateParams({ newSource: source })}
                    variant="marketplace"
                  />
                ) : (
                  <Flex alignItems={'center'} gap={2} fontSize={'xs'} color={'myGray.600'}>
                    <Text whiteSpace={'nowrap'} fontSize={'12px'} fontWeight={'medium'}>
                      {t('app:logs_source')}:
                    </Text>
                    <MySelect
                      w={'110px'}
                      h={'32px'}
                      fontSize={'xs'}
                      value={sourceFilter ?? 'all'}
                      list={[
                        { label: t('common:All'), value: 'all' },
                        {
                          label: t('app:toolkit_official'),
                          value: MarketplaceOfficialSource
                        },
                        {
                          label: t('app:toolkit_community'),
                          value: MarketplaceCommunitySource
                        }
                      ]}
                      onChange={(val) =>
                        updateParams({
                          newSource:
                            val === 'all' ? undefined : (val as MarketplaceSourceFilterType)
                        })
                      }
                    />
                  </Flex>
                )}
              </Box>
              <Flex alignItems={'center'} gap={3} flexShrink={0} ml={'auto'}>
                <Checkbox
                  size={'sm'}
                  isChecked={installedFilter}
                  onChange={(event) => {
                    setInstalledFilter(event.target.checked);
                  }}
                  whiteSpace={'nowrap'}
                  fontSize={'12px'}
                  lineHeight={'16px'}
                  fontWeight={'medium'}
                  letterSpacing={'0.5px'}
                >
                  {t('marketplace:toolkit_uninstalled_only')}
                </Checkbox>
                <Button
                  size={'sm'}
                  variant={'grayBase'}
                  px={'14px'}
                  iconSpacing={'6px'}
                  {...(isBatchMode && {
                    color: 'primary.600',
                    bg: 'primary.50',
                    _hover: {
                      color: 'primary.600',
                      bg: 'primary.100'
                    }
                  })}
                  leftIcon={<MyIcon name={'common/checkSquareBroken'} w={'16px'} h={'16px'} />}
                  onClick={handleToggleBatchMode}
                >
                  {t('app:toolkit_batch_install')}
                </Button>
              </Flex>
            </Flex>
            {!loadingInstalledPlugins && (isActiveTabUnknown || isActiveTabError) && (
              <Flex
                mb={4}
                px={4}
                py={2.5}
                borderRadius={'md'}
                bg={isActiveTabUnknown ? 'orange.50' : 'red.50'}
                border={'1px solid'}
                borderColor={isActiveTabUnknown ? 'orange.200' : 'red.200'}
                alignItems={'center'}
                justifyContent={'space-between'}
                gap={3}
              >
                <Text fontSize={'sm'} color={isActiveTabUnknown ? 'orange.700' : 'red.600'}>
                  {isActiveTabUnknown
                    ? t('app:toolkit_batch_status_unknown')
                    : isActiveTabLoaded
                      ? t('app:toolkit_batch_refresh_failed')
                      : t('common:load_failed')}
                </Text>
                <Button
                  size={'xs'}
                  variant={'whiteBase'}
                  isLoading={loadingInstalledPlugins}
                  onClick={() =>
                    void loadInstalledPlugins({ showErrorToast: true, isManual: true })
                  }
                >
                  {t('common:refresh')}
                </Button>
              </Flex>
            )}
            {displayTools.length > 0 ? (
              <Grid
                gridTemplateColumns={TOOL_GRID_TEMPLATE_COLUMNS}
                gridGap={5}
                alignItems={'stretch'}
              >
                {displayTools.map((tool) => {
                  const canSelect = selectableToolIdSet.has(tool.id);
                  return (
                    <ToolCard
                      key={tool.id}
                      item={tool}
                      mode="admin"
                      variant="marketplace"
                      isInstallingOrDeleting={installingOrDeletingToolIds.has(tool.id)}
                      isUpdating={updatingToolIds.has(tool.id)}
                      onInstall={
                        canWriteActiveTab && !tool.installed
                          ? () => handleInstallTool(tool)
                          : undefined
                      }
                      onDelete={
                        canWriteActiveTab && tool.installed
                          ? () => {
                              openMarketplaceUninstallConfirm(tool);
                              return Promise.resolve();
                            }
                          : undefined
                      }
                      onUpdate={
                        canWriteActiveTab && tool.installed && tool.update
                          ? () => handleSingleUpdateTool(tool)
                          : undefined
                      }
                      onClickCard={() => setSelectedTool(tool)}
                      showActionButton={!tool.installed && canWriteActiveTab}
                      isBatchMode={isBatchMode}
                      isSelected={selectedToolIdSet.has(tool.id)}
                      canSelect={canSelect && !isOperating}
                      disabledSelectTip={
                        tool.installed && !tool.update
                          ? t('marketplace:toolkit_already_installed_tip')
                          : undefined
                      }
                      onToggleSelect={() => onToggleSelectTool(tool.id)}
                    />
                  );
                })}
              </Grid>
            ) : (
              <EmptyTip />
            )}
          </Box>
        </ScrollList>
        {isBatchMode && (
          <BatchActionBar
            isAllSelected={isAllSelected}
            isIndeterminate={isIndeterminate}
            selectedCount={batchOperableSelectedTools.length}
            isSelectAllDisabled={!canWriteActiveTab || selectableToolIds.length === 0}
            onSelectAll={onSelectAllTools}
            actions={
              <Button
                size={'sm'}
                variant={'primary'}
                isLoading={isBatchListOperating}
                isDisabled={batchOperableSelectedTools.length === 0 || isOperating}
                onClick={() => void handleBatchInstallOrUpdate()}
              >
                {batchOperationLabel}
              </Button>
            }
          />
        )}
      </MyBox>

      {!!activeSelectedTool && (
        <ToolDetailDrawer
          onClose={() => setSelectedTool(null)}
          selectedTool={activeSelectedTool}
          showPoint={false}
          onToggleInstall={
            canWriteActiveTab && !activeSelectedTool.installed
              ? (_, version) => handleInstallTool(activeSelectedTool, version)
              : undefined
          }
          onDelete={
            canWriteActiveTab && activeSelectedTool.installed
              ? () => {
                  openMarketplaceUninstallConfirm(activeSelectedTool);
                  return Promise.resolve();
                }
              : undefined
          }
          onUpdate={
            canWriteActiveTab && activeSelectedTool.installed && activeSelectedTool.update
              ? (version) => handleSingleUpdateTool(activeSelectedTool, version)
              : undefined
          }
          isUpdating={updatingToolIds.has(activeSelectedTool.id)}
          isLoading={installingOrDeletingToolIds.has(activeSelectedTool.id)}
          mode="admin"
          showActionButton={canWriteActiveTab && !activeSelectedTool.installed}
          onFetchDetail={async (toolId: string, version?: string) =>
            await getMarketplaceToolDetail({ toolId, version, type: activeSelectedTool.type })
          }
          onFetchVersions={(toolId?: string) =>
            getMarketplaceToolVersions(toolId, activeSelectedTool.type)
          }
        />
      )}

      {showBatchUpdateDrawer && (
        <BatchUpdateDrawer
          isOpen={showBatchUpdateDrawer}
          onClose={() => setShowBatchUpdateDrawer(false)}
          updatableTools={updatableTools}
          onBatchUpdate={handleBatchUpdate}
          onUpdate={handleUpdateTool}
          onDelete={openMarketplaceUninstallConfirm}
          isBatchUpdating={isBatchUpdateOperating}
          isOperating={isOperating}
          refreshAlertText={
            isActiveTabUnknown
              ? t('app:toolkit_batch_status_unknown')
              : isActiveTabError
                ? isActiveTabLoaded
                  ? t('app:toolkit_batch_refresh_failed')
                  : t('common:load_failed')
                : undefined
          }
          onRefresh={() => void loadInstalledPlugins({ showErrorToast: true, isManual: true })}
          isRefreshing={loadingInstalledPlugins}
          canDeleteTool={(tool) => canWriteActiveTab && Boolean(tool.installed)}
          onFetchDetail={async (toolId: string, version?: string) => {
            const current = updatableTools.find((t) => t.id === toolId);
            return await getMarketplaceToolDetail({ toolId, version, type: current?.type });
          }}
          onFetchVersions={(toolId?: string) => {
            const current = updatableTools.find((t) => t.id === toolId);
            return getMarketplaceToolVersions(toolId, current?.type);
          }}
        />
      )}
      <UninstallConfirmModal />
    </Box>
  );
};

export default ToolkitMarketplace;
