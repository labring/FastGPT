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
import { useDebounceFn, useSet } from 'ahooks';
import ToolCard, { type ToolCardItemType } from '@fastgpt/web/components/core/plugin/tool/ToolCard';
import ToolTagFilterBox, {
  type MarketplaceSourceFilterValue
} from '@fastgpt/web/components/core/plugin/tool/TagFilterBox';
import ToolDetailDrawer from '@fastgpt/web/components/core/plugin/tool/ToolDetailDrawer';
import BatchUpdateDrawer from '@fastgpt/web/components/core/plugin/tool/BatchUpdateDrawer';
import ModelPresetCard, {
  buildMarketplaceModelPresets,
  getMarketplaceModelPresetTotalCount,
  type ModelPresetCardItem
} from '@fastgpt/web/components/core/plugin/modelPreset/ModelPresetCard';
import ModelPresetDrawer from '@fastgpt/web/components/core/plugin/modelPreset/ModelPresetDrawer';
import { ModelPresetSyncAction, useModelPresetSync } from '@/pageComponents/model/ModelPresetMenu';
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
  getMarketplaceDownloadURLs,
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
  buildMarketplaceDisplayTools,
  getBatchUpdateFailures,
  getInstallErrorReason,
  getInstallFailureMessage,
  hasMarketplaceToolUpdate,
  parseTeamInstallFailure,
  resolveEmbeddedMarketplaceTab,
  summarizeBatchUpdateResult,
  updateMarketplaceInstalledPluginStatus
} from '@/web/core/plugin/marketplace/utils';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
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
import { ToastHandledError } from '@fastgpt/global/common/error/utils';

type QueryValue = string | string[] | undefined;
type QueryRecord = Record<string, QueryValue>;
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
const useSearchParams = (mode: 'admin' | 'team') => {
  const router = useRouter();
  const { search, tags, source, type, tab } = router.query;

  const activeTab: MarketplaceTab = resolveEmbeddedMarketplaceTab({ type, tab, mode });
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
        if (newTab === 'moderation' || newTab === 'externalDataset' || newTab === 'model') {
          nextQuery.type = newTab;
          delete nextQuery.tags;
          if (newTab === 'model') {
            delete nextQuery.source;
          }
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
  const { activeTab, searchText, tagIds, sourceFilter, updateParams } = useSearchParams(mode);

  const [selectedTool, setSelectedTool] = useState<ToolCardItemType | null>(null);
  const [selectedModelPresetId, setSelectedModelPresetId] = useState<string | null>(null);
  const handleTabChange = useCallback(
    (nextTab: MarketplaceTab) => {
      setSelectedTool(null);
      setSelectedModelPresetId(null);
      updateParams({ newTab: nextTab });
    },
    [updateParams]
  );
  const [installingOrDeletingToolIds, installingOrDeletingToolIdsDispatch] = useSet<string>();
  const [updatingToolIds, updatingToolIdsDispatch] = useSet<string>();
  const operatingPromisesRef = useRef<Map<string, Promise<void>>>(new Map());
  const { openConfirm: openUninstallConfirm, ConfirmModal: UninstallConfirmModal } = useConfirm({
    type: 'delete'
  });

  const [showBatchUpdateDrawer, setShowBatchUpdateDrawer] = useState(false);

  // Type filter
  const [installedFilter, setInstalledFilter] = useState<boolean>(false);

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
    total: toolsTotal,
    isLoading: loadingTools,
    error: toolsError,
    scrollProps
  } = useScrollPagination(getMarketplaceTools, {
    params: {
      type: activeTab,
      searchKey: searchText || undefined,
      tags: activeTab === 'tool' && tagIds.length > 0 ? tagIds : undefined,
      source: activeTab === 'model' ? undefined : sourceFilter
    }
  });

  const {
    data: systemInstalledPlugins,
    mutate: mutateInstalledPlugins,
    runAsync: refreshInstalledPlugins
  } = useRequest(
    async () => {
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
        const list = allSystemPluginTools.filter(
          (tool) => tool.status !== PluginStatusEnum.Offline
        );

        return {
          ids: new Set(list.map((item) => item.id)),
          map: new Map(list.map((item) => [item.id, item])),
          allMap: new Map(allSystemPluginTools.map((item) => [item.id, item])),
          list
        };
      }

      // mode === 'admin'
      const [tools, moderationList, externalDatasetList] = await Promise.all([
        getAdminSystemTools({}),
        getAdminModerationPluginList({ includeDeleted: true }).catch(() => []),
        getAdminExternalDatasetPluginList().catch(() => [])
      ]);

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
          item.installationStatus === 'disabled'
            ? PluginStatusEnum.Offline
            : PluginStatusEnum.Normal,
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

      return {
        ids: new Set(list.map((item) => item.id)),
        map: new Map(list.map((item) => [item.id, item])),
        allMap: new Map(allSystemPluginTools.map((item) => [item.id, item])),
        list
      };
    },
    {
      manual: false
    }
  );

  const { data: allTags = [] } = useRequest(getMarketPlaceToolTags, {
    manual: false
  });

  const { data: marketplaceVersions } = useRequest(
    () =>
      activeTab === 'model'
        ? Promise.resolve([])
        : getMarketplaceToolVersions(undefined, activeTab),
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
  const { runAsync: handleInstallTool } = useRequest(
    async (tool: ToolCardItemType, version?: string) => {
      const existingPromise = operatingPromisesRef.current.get(tool.id);
      if (existingPromise) {
        await existingPromise;
        return;
      }

      const offlineTool = systemInstalledPlugins?.allMap.get(tool.id);
      const shouldReinstallOfflineTool = offlineTool?.status === PluginStatusEnum.Offline;
      const updateSystemToolStatus = async (systemToolId: string, status: PluginStatusType) => {
        await putAdminUpdateSystemTool({
          id: systemToolId,
          status
        });
        mutateInstalledPlugins((current) =>
          updateMarketplaceInstalledPluginStatus({
            data: current,
            pluginId: tool.id,
            status
          })
        );
      };

      const operationPromise = (async () => {
        installingOrDeletingToolIdsDispatch.add(tool.id);

        try {
          if (mode === 'team') {
            const downloadUrl = await getMarketplaceDownloadURL({
              toolId: tool.id,
              version,
              type: tool.type
            });
            if (!downloadUrl) {
              return Promise.reject(t('common:Error'));
            }
            await installPluginByDownloadUrl({
              tool,
              downloadUrl,
              version,
              fallbackError: t('common:Error')
            });
          } else if (activeTab === 'moderation' && shouldReinstallOfflineTool) {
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
          } else if (activeTab === 'externalDataset' && shouldReinstallOfflineTool) {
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
              return Promise.reject(t('common:Error'));
            }

            await installPluginByDownloadUrl({
              tool,
              downloadUrl,
              version,
              fallbackError: t('common:Error')
            });
          }

          if (selectedTool?.id === tool.id && shouldReinstallOfflineTool) {
            setSelectedTool(null);
          } else if (selectedTool?.id === tool.id) {
            setSelectedTool((prev) => (prev ? { ...prev, installed: true, update: false } : null));
          }
          if (
            mode === 'team' ||
            activeTab === 'moderation' ||
            activeTab === 'externalDataset' ||
            !shouldReinstallOfflineTool
          ) {
            await refreshInstalledPlugins();
          }
          toast({
            title: t('common:Success'),
            status: 'success'
          });
        } finally {
          installingOrDeletingToolIdsDispatch.remove(tool.id);
          operatingPromisesRef.current.delete(tool.id);
        }
      })();
      operatingPromisesRef.current.set(tool.id, operationPromise);

      await operationPromise;
    },
    {
      manual: true
    }
  );

  const handleUpdateTool = useCallback(
    async (tool: ToolCardItemType, version?: string) => {
      const existingPromise = operatingPromisesRef.current.get(tool.id);
      if (existingPromise) {
        await existingPromise;
        return;
      }

      const operationPromise = (async () => {
        updatingToolIdsDispatch.add(tool.id);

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
          if (selectedTool?.id === tool.id) {
            setSelectedTool((prev) => (prev ? { ...prev, installed: true, update: false } : null));
          }
          await refreshInstalledPlugins();
        } finally {
          updatingToolIdsDispatch.remove(tool.id);
          operatingPromisesRef.current.delete(tool.id);
        }
      })();

      operatingPromisesRef.current.set(tool.id, operationPromise);
      await operationPromise;
    },
    [installPluginByDownloadUrl, updatingToolIdsDispatch, selectedTool, refreshInstalledPlugins, t]
  );

  const { runAsync: handleSingleUpdateTool } = useRequest(
    (tool: ToolCardItemType, version?: string) => handleUpdateTool(tool, version),
    {
      manual: true,
      successToast: t('common:update_success')
    }
  );

  const { runAsync: handleUninstallTool } = useRequest(
    async (tool: ToolCardItemType) => {
      const existingPromise = operatingPromisesRef.current.get(tool.id);
      if (existingPromise) {
        await existingPromise;
        return;
      }

      const targetType = tool.type ?? activeTab;
      const installedTool =
        systemInstalledPlugins?.list.find(
          (item) => item.id === tool.id && item.type === targetType
        ) ?? systemInstalledPlugins?.map.get(tool.id);
      const systemToolId = tool.associatedPluginId || installedTool?.systemToolId;
      if (!systemToolId) return;

      const operationPromise = (async () => {
        installingOrDeletingToolIdsDispatch.add(tool.id);

        try {
          if (activeTab === 'moderation') {
            await postAdminDeleteModerationPlugin({
              pluginId: tool.id,
              ...(installedTool?.source ? { source: installedTool.source } : {})
            });
          } else if (activeTab === 'externalDataset') {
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
            mutateInstalledPlugins((current) =>
              updateMarketplaceInstalledPluginStatus({
                data: current,
                pluginId: tool.id,
                status: PluginStatusEnum.Offline
              })
            );
          }

          if (selectedTool?.id === tool.id) {
            setSelectedTool((prev) => (prev ? { ...prev, installed: false, update: false } : null));
          }
          if (mode === 'team' || activeTab === 'moderation' || activeTab === 'externalDataset') {
            await refreshInstalledPlugins();
          }
        } finally {
          installingOrDeletingToolIdsDispatch.remove(tool.id);
          operatingPromisesRef.current.delete(tool.id);
        }
      })();

      operatingPromisesRef.current.set(tool.id, operationPromise);
      await operationPromise;
    },
    {
      manual: true,
      successToast: t('app:custom_plugin_uninstall_success')
    }
  );

  const openMarketplaceUninstallConfirm = useCallback(
    (tool: ToolCardItemType) => {
      const toolName = selectPluginText(tool.name, i18n.language) || tool.id;
      const targetType = tool.type ?? activeTab;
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

  const displayModelPresets: ModelPresetCardItem[] = useMemo(
    () => (activeTab === 'model' ? buildMarketplaceModelPresets(tools, i18n.language) : []),
    [activeTab, tools, i18n.language]
  );

  const displayModelPresetTotal = useMemo(
    () =>
      activeTab === 'model'
        ? getMarketplaceModelPresetTotalCount({
            rawCount: tools?.length ?? 0,
            filteredCount: displayModelPresets.length,
            total: toolsTotal
          })
        : 0,
    [activeTab, displayModelPresets.length, tools?.length, toolsTotal]
  );

  const modelPresetSync = useModelPresetSync({
    enabled: mode === 'admin' && activeTab === 'model'
  });

  const selectedModelPreset = useMemo(() => {
    if (activeTab !== 'model' || !selectedModelPresetId) return null;
    return displayModelPresets.find((item) => item.id === selectedModelPresetId) ?? null;
  }, [activeTab, displayModelPresets, selectedModelPresetId]);

  const displayTools: ToolCardItemType[] = useMemo(
    () =>
      activeTab === 'model'
        ? []
        : buildMarketplaceDisplayTools({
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
    if (activeTab === 'model' || !systemInstalledPlugins || !marketplaceVersions) return [];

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

    return updatableList;
  }, [systemInstalledPlugins, marketplaceVersions, i18n.language, activeTab]);

  const { runAsync: handleBatchUpdate, loading: isBatchUpdating } = useRequest(
    async (toolIds: string[]) => {
      if (toolIds.length === 0) return [];

      // 1. Batch get download URLs
      const downloadUrls = await getMarketplaceDownloadURLs(toolIds, activeTab);
      if (
        downloadUrls.length !== toolIds.length ||
        downloadUrls.some((url) => typeof url !== 'string' || !url)
      ) {
        return Promise.reject(t('app:toolkit_update_failed'));
      }

      const updatableToolMap = new Map(updatableTools.map((tool) => [tool.id, tool]));
      const selectedTools = toolIds
        .map((id) => updatableToolMap.get(id))
        .filter((tool): tool is NonNullable<typeof tool> => Boolean(tool));

      // 2. Batch install (update)
      let failures: ReturnType<typeof getBatchUpdateFailures> = [];
      if (mode === 'team') {
        try {
          const installResult = await installTeamPluginWithUrl({
            downloadUrls,
            plugins: selectedTools.map((tool) => ({
              pluginId: tool.id,
              version: tool.version || '',
              etag: tool.etag || '',
              marketplaceToolId: tool.id
            }))
          });
          failures = installResult?.failed
            ? getBatchUpdateFailures({
                toolIds,
                downloadUrls,
                installResult,
                language: i18n.language
              })
            : [];
        } catch (error) {
          if (error instanceof ToastHandledError) {
            throw error;
          }
          const failed = parseTeamInstallFailure(error);
          if (!failed) throw error;
          failures = getBatchUpdateFailures({
            toolIds,
            downloadUrls,
            installResult: { failed },
            language: i18n.language
          });
        }
      } else {
        const installResult = await intallPluginWithUrl({ downloadUrls });
        failures = getBatchUpdateFailures({
          toolIds,
          downloadUrls,
          installResult,
          language: i18n.language
        });
      }

      const summary = summarizeBatchUpdateResult({
        totalCount: toolIds.length,
        failures
      });

      // 3. Refresh installed plugins list when any item succeeded
      if (summary.status !== 'error') {
        await refreshInstalledPlugins();
      }

      // 4. Show toast and close drawer only on full success
      if (summary.status === 'success') {
        setShowBatchUpdateDrawer(false);
        toast({
          title: t('common:update_success'),
          status: 'success'
        });
      } else if (summary.status === 'partial') {
        toast({
          title: t('common:batch_partial_failed'),
          description: summary.firstReason,
          status: 'warning'
        });
      } else {
        toast({
          title: summary.firstReason || t('app:toolkit_update_failed'),
          status: 'error'
        });
      }

      return failures;
    },
    {
      manual: true
    }
  );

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
        isLoading={
          loadingTools &&
          (activeTab === 'model' ? displayModelPresets.length === 0 : displayTools.length === 0)
        }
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
            h={showCompactSearch ? '90px' : '0'}
            overflow={'hidden'}
            position={'absolute'}
            bg={'white'}
            right={0}
            left={0}
            roundedTop={'md'}
            px={8}
          >
            <Box
              opacity={showCompactSearch ? 1 : 0}
              transition={'opacity 0.15s ease-out'}
              pointerEvents={showCompactSearch ? 'auto' : 'none'}
            >
              <Flex mt={2} pt={4} alignItems={'center'}>
                {mode === 'admin' && (
                  <Flex
                    p={'2px'}
                    bg={'myGray.100'}
                    borderRadius={'6px'}
                    border={'1px solid'}
                    borderColor={'myGray.200'}
                    alignItems={'center'}
                    mr={3}
                    flexShrink={0}
                    userSelect={'none'}
                  >
                    <Button
                      size={'xs'}
                      h={'26px'}
                      px={3}
                      borderRadius={'4px'}
                      fontSize={'12px'}
                      fontWeight={activeTab === 'tool' ? 'semibold' : 'normal'}
                      bg={activeTab === 'tool' ? 'white' : 'transparent'}
                      color={activeTab === 'tool' ? 'myGray.900' : 'myGray.600'}
                      boxShadow={activeTab === 'tool' ? 'sm' : 'none'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => handleTabChange('tool')}
                    >
                      {t('marketplace:tab_system_tool')}
                    </Button>
                    <Button
                      size={'xs'}
                      h={'26px'}
                      px={3}
                      borderRadius={'4px'}
                      fontSize={'12px'}
                      fontWeight={activeTab === 'moderation' ? 'semibold' : 'normal'}
                      bg={activeTab === 'moderation' ? 'white' : 'transparent'}
                      color={activeTab === 'moderation' ? 'myGray.900' : 'myGray.600'}
                      boxShadow={activeTab === 'moderation' ? 'sm' : 'none'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => handleTabChange('moderation')}
                    >
                      {t('marketplace:tab_moderation')}
                    </Button>
                    <Button
                      size={'xs'}
                      h={'26px'}
                      px={3}
                      borderRadius={'4px'}
                      fontSize={'12px'}
                      fontWeight={activeTab === 'externalDataset' ? 'semibold' : 'normal'}
                      bg={activeTab === 'externalDataset' ? 'white' : 'transparent'}
                      color={activeTab === 'externalDataset' ? 'myGray.900' : 'myGray.600'}
                      boxShadow={activeTab === 'externalDataset' ? 'sm' : 'none'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => handleTabChange('externalDataset')}
                    >
                      {t('marketplace:tab_external_dataset')}
                    </Button>
                    <Button
                      size={'xs'}
                      h={'26px'}
                      px={3}
                      borderRadius={'4px'}
                      fontSize={'12px'}
                      fontWeight={activeTab === 'model' ? 'semibold' : 'normal'}
                      bg={activeTab === 'model' ? 'white' : 'transparent'}
                      color={activeTab === 'model' ? 'myGray.900' : 'myGray.600'}
                      boxShadow={activeTab === 'model' ? 'sm' : 'none'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => handleTabChange('model')}
                    >
                      {t('marketplace:tab_model_preset')}
                    </Button>
                  </Flex>
                )}
                <Flex
                  alignItems={'center'}
                  transition={'all 0.3s'}
                  w={isSearchExpanded ? '320px' : 'auto'}
                  mr={4}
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
                        placeholder={
                          activeTab === 'model'
                            ? t('marketplace:model_preset_search_placeholder')
                            : t('marketplace:toolkit_marketplace_search_placeholder')
                        }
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
                <Box flex={1} overflow={'auto'} mr={6} mb={-1}>
                  {activeTab === 'tool' ? (
                    <ToolTagFilterBox
                      tags={allTags}
                      selectedTagIds={tagIds}
                      onTagSelect={handleTagSelect}
                      selectedSource={sourceFilter}
                      onSourceSelect={(source) => updateParams({ newSource: source })}
                      variant="marketplace"
                    />
                  ) : activeTab === 'model' ? (
                    <Flex justifyContent={'flex-end'} py={0.5}>
                      <ModelPresetSyncAction
                        statusText={modelPresetSync.statusText}
                        isUnreachable={modelPresetSync.isUnreachable}
                        syncing={modelPresetSync.syncing}
                        onSync={modelPresetSync.handleSync}
                      />
                    </Flex>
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
              </Flex>
            </Box>
          </Box>
        </Box>

        <ScrollList {...scrollProps} flex={1} pb={3}>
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
                userSelect={'none'}
              >
                <Button
                  size={'sm'}
                  h={'28px'}
                  px={4}
                  borderRadius={'6px'}
                  fontSize={'13px'}
                  fontWeight={activeTab === 'tool' ? 'semibold' : 'normal'}
                  bg={activeTab === 'tool' ? 'white' : 'transparent'}
                  color={activeTab === 'tool' ? 'myGray.900' : 'myGray.600'}
                  boxShadow={activeTab === 'tool' ? 'sm' : 'none'}
                  _hover={{ color: 'myGray.900' }}
                  onClick={() => handleTabChange('tool')}
                >
                  {t('marketplace:tab_system_tool')}
                </Button>
                <Button
                  size={'sm'}
                  h={'28px'}
                  px={4}
                  borderRadius={'6px'}
                  fontSize={'13px'}
                  fontWeight={activeTab === 'moderation' ? 'semibold' : 'normal'}
                  bg={activeTab === 'moderation' ? 'white' : 'transparent'}
                  color={activeTab === 'moderation' ? 'myGray.900' : 'myGray.600'}
                  boxShadow={activeTab === 'moderation' ? 'sm' : 'none'}
                  _hover={{ color: 'myGray.900' }}
                  onClick={() => handleTabChange('moderation')}
                >
                  {t('marketplace:tab_moderation')}
                </Button>
                <Button
                  size={'sm'}
                  h={'28px'}
                  px={4}
                  borderRadius={'6px'}
                  fontSize={'13px'}
                  fontWeight={activeTab === 'externalDataset' ? 'semibold' : 'normal'}
                  bg={activeTab === 'externalDataset' ? 'white' : 'transparent'}
                  color={activeTab === 'externalDataset' ? 'myGray.900' : 'myGray.600'}
                  boxShadow={activeTab === 'externalDataset' ? 'sm' : 'none'}
                  _hover={{ color: 'myGray.900' }}
                  onClick={() => handleTabChange('externalDataset')}
                >
                  {t('marketplace:tab_external_dataset')}
                </Button>
                <Button
                  size={'sm'}
                  h={'28px'}
                  px={4}
                  borderRadius={'6px'}
                  fontSize={'13px'}
                  fontWeight={activeTab === 'model' ? 'semibold' : 'normal'}
                  bg={activeTab === 'model' ? 'white' : 'transparent'}
                  color={activeTab === 'model' ? 'myGray.900' : 'myGray.600'}
                  boxShadow={activeTab === 'model' ? 'sm' : 'none'}
                  _hover={{ color: 'myGray.900' }}
                  onClick={() => handleTabChange('model')}
                >
                  {t('marketplace:tab_model_preset')}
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
                  placeholder={
                    activeTab === 'model'
                      ? t('marketplace:model_preset_search_placeholder')
                      : t('marketplace:toolkit_marketplace_search_placeholder')
                  }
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
              opacity={showCompactSearch ? 0 : 1}
              transition={'opacity 0.15s ease-out'}
              pointerEvents={showCompactSearch ? 'none' : 'auto'}
              userSelect={'none'}
            >
              <Box flex={'1'} overflow={'auto'} mb={-1}>
                {activeTab === 'tool' ? (
                  <ToolTagFilterBox
                    tags={allTags}
                    selectedTagIds={tagIds}
                    onTagSelect={handleTagSelect}
                    selectedSource={sourceFilter}
                    onSourceSelect={(source) => updateParams({ newSource: source })}
                    variant="marketplace"
                  />
                ) : activeTab === 'model' ? (
                  <Flex alignItems={'center'} justifyContent={'space-between'} gap={4} py={0.5}>
                    <Text fontSize={'13px'} color={'myGray.500'}>
                      {t('marketplace:model_preset_provider_count', {
                        count: displayModelPresetTotal
                      })}
                    </Text>
                    <ModelPresetSyncAction
                      statusText={modelPresetSync.statusText}
                      isUnreachable={modelPresetSync.isUnreachable}
                      syncing={modelPresetSync.syncing}
                      onSync={modelPresetSync.handleSync}
                    />
                  </Flex>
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
              {activeTab !== 'model' && (
                <Checkbox
                  size={'sm'}
                  isChecked={installedFilter}
                  onChange={(event) => setInstalledFilter(event.target.checked)}
                  whiteSpace={'nowrap'}
                  fontSize={'12px'}
                  lineHeight={'16px'}
                  fontWeight={'medium'}
                  letterSpacing={'0.5px'}
                >
                  {t('marketplace:toolkit_uninstalled_only')}
                </Checkbox>
              )}
            </Flex>
            {activeTab === 'model' ? (
              displayModelPresets.length > 0 ? (
                <Grid
                  gridTemplateColumns={TOOL_GRID_TEMPLATE_COLUMNS}
                  gridGap={5}
                  alignItems={'stretch'}
                >
                  {displayModelPresets.map((preset) => (
                    <ModelPresetCard
                      key={preset.id}
                      item={preset}
                      onClick={() => setSelectedModelPresetId(preset.id)}
                    />
                  ))}
                </Grid>
              ) : (
                <EmptyTip />
              )
            ) : displayTools.length > 0 ? (
              <Grid
                gridTemplateColumns={TOOL_GRID_TEMPLATE_COLUMNS}
                gridGap={5}
                alignItems={'stretch'}
              >
                {displayTools.map((tool) => {
                  return (
                    <ToolCard
                      key={tool.id}
                      item={tool}
                      mode="admin"
                      variant="marketplace"
                      isInstallingOrDeleting={installingOrDeletingToolIds.has(tool.id)}
                      isUpdating={updatingToolIds.has(tool.id)}
                      onInstall={() => handleInstallTool(tool)}
                      onDelete={() => {
                        openMarketplaceUninstallConfirm(tool);
                        return Promise.resolve();
                      }}
                      onUpdate={() => handleSingleUpdateTool(tool)}
                      onClickCard={() => setSelectedTool(tool)}
                      showActionButton={!tool.installed}
                    />
                  );
                })}
              </Grid>
            ) : (
              <EmptyTip />
            )}
          </Box>
        </ScrollList>
      </MyBox>

      {activeTab !== 'model' && !!selectedTool && (
        <ToolDetailDrawer
          onClose={() => setSelectedTool(null)}
          selectedTool={selectedTool}
          showPoint={false}
          onToggleInstall={(_, version) => handleInstallTool(selectedTool, version)}
          onDelete={() => {
            openMarketplaceUninstallConfirm(selectedTool);
            return Promise.resolve();
          }}
          onUpdate={(version) => handleSingleUpdateTool(selectedTool, version)}
          isUpdating={updatingToolIds.has(selectedTool.id)}
          isLoading={installingOrDeletingToolIds.has(selectedTool.id)}
          mode="admin"
          showActionButton={!selectedTool.installed}
          onFetchDetail={async (toolId: string, version?: string) =>
            await getMarketplaceToolDetail({ toolId, version, type: selectedTool.type })
          }
          onFetchVersions={(toolId?: string) =>
            getMarketplaceToolVersions(toolId, selectedTool.type)
          }
        />
      )}

      {activeTab === 'model' && (
        <ModelPresetDrawer
          item={selectedModelPreset}
          onClose={() => setSelectedModelPresetId(null)}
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
          isBatchUpdating={isBatchUpdating}
          singleUpdatingToolIds={updatingToolIds}
          deletingToolIds={installingOrDeletingToolIds}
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
