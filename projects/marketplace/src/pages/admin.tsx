import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GetServerSidePropsContext } from 'next';
import Head from 'next/head';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import {
  Box,
  Button,
  Code,
  Flex,
  Grid,
  Input,
  InputGroup,
  InputLeftElement,
  InputRightElement,
  Select,
  Skeleton,
  Table,
  TableContainer,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr,
  VStack
} from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { formatFileSize } from '@fastgpt/global/common/file/tools';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import {
  MarketplaceCommunitySource,
  MarketplaceOfficialSource
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type { SystemPluginToolTagType } from '@fastgpt/global/core/plugin/type';
import type {
  AdminPluginDetailResponse,
  AdminPluginListItem,
  AdminPluginsListResponse
} from '@/global/admin/type';
import {
  AdminApiError,
  buildAdminApiUrl,
  deleteAdminPluginVersion,
  fetchAdminPluginDetail,
  fetchAdminPlugins,
  fetchAdminToolTags,
  refreshAdminCache
} from '@/web/admin/api';
import DeleteVersionModal, { type DeleteVersionTarget } from '@/web/admin/DeleteVersionModal';
import DownloadChart from '@/web/admin/DownloadChart';
import PluginDetailDrawer from '@/web/admin/PluginDetailDrawer';
import {
  buildAdminLatestDeleteTarget,
  buildAdminPluginDetailTarget,
  extractLocalizedText,
  formatNumber,
  getSearchableText,
  isActionableAdminPluginType,
  isSortOption,
  readSessionStorage,
  reconcilePluginDetailAfterDelete,
  reconcilePluginsListAfterDelete,
  removeSessionStorage,
  writeSessionStorage,
  type SortOption
} from '@/web/admin/utils';
import I18nLngSelector from '@/web/common/Select/I18nLngSelector';
import { serviceSideProps } from '@/web/common/i18n/utils';

const ADMIN_TOKEN_STORAGE_KEY = 'fastgpt_marketplace_admin_token';

type TypeFilter = 'all' | MarketplacePluginType;
type SourceFilter = 'all' | string;

type SelectedPluginState = {
  pluginId: string;
  type: MarketplacePluginType;
  version?: string;
};

const KpiCard = ({
  label,
  value,
  subText,
  accent
}: {
  label: string;
  value: string;
  subText: string;
  accent?: string;
}) => (
  <Box
    bg={'white'}
    border={'1px solid'}
    borderColor={'myGray.200'}
    borderRadius={'lg'}
    px={4}
    py={3.5}
  >
    <Text fontSize={'xs'} color={'myGray.500'} fontWeight={'medium'}>
      {label}
    </Text>
    <Text
      mt={1.5}
      fontSize={'2xl'}
      fontWeight={'bold'}
      color={accent || 'myGray.900'}
      lineHeight={1.2}
      sx={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {value}
    </Text>
    <Text mt={1.5} fontSize={'xs'} color={'myGray.500'} sx={{ fontVariantNumeric: 'tabular-nums' }}>
      {subText}
    </Text>
  </Box>
);

const MarketplaceAdminPage = () => {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const basePath = router.basePath || '';
  const { toast } = useToast();

  // 鉴权状态
  const [token, setToken] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isCheckingSession, setIsCheckingSession] = useState(true);
  const [isAuthenticating, setIsAuthenticating] = useState(false);

  // 列表与标签数据
  const [pluginsData, setPluginsData] = useState<AdminPluginsListResponse | null>(null);
  const [isLoadingList, setIsLoadingList] = useState(false);
  const [isRefreshingCache, setIsRefreshingCache] = useState(false);
  const [toolTags, setToolTags] = useState<SystemPluginToolTagType[]>([]);

  // 筛选与排序
  const [searchText, setSearchText] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [sortBy, setSortBy] = useState<SortOption>('downloads');

  // 详情抽屉状态
  const [selectedPlugin, setSelectedPlugin] = useState<SelectedPluginState | null>(null);
  const [pluginDetail, setPluginDetail] = useState<AdminPluginDetailResponse | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // 删除弹窗状态
  const [deleteTarget, setDeleteTarget] = useState<DeleteVersionTarget | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const listAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const deleteAbortRef = useRef<AbortController | null>(null);
  const loginAbortRef = useRef<AbortController | null>(null);
  const selectedPluginRef = useRef<SelectedPluginState | null>(null);
  const pluginsDataRef = useRef<AdminPluginsListResponse | null>(null);
  const sessionEpochRef = useRef(0);
  const isAuthenticatingRef = useRef(false);

  const updateSelectedPlugin = useCallback((next: SelectedPluginState | null) => {
    selectedPluginRef.current = next;
    setSelectedPlugin(next);
  }, []);

  const updatePluginsData = useCallback(
    (
      next:
        | AdminPluginsListResponse
        | null
        | ((prev: AdminPluginsListResponse | null) => AdminPluginsListResponse | null)
    ) => {
      setPluginsData((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        pluginsDataRef.current = resolved;
        return resolved;
      });
    },
    []
  );

  const resolveApiErrorMessage = useCallback(
    (error: unknown, fallback: string) => {
      if (error instanceof AdminApiError) {
        if (error.code === 'NON_JSON_RESPONSE') {
          return t('marketplace:admin_err_non_json_response');
        }
        if (error.code === 'INVALID_RESPONSE_SCHEMA') {
          return t('marketplace:admin_err_invalid_response_schema');
        }
        return error.message || fallback;
      }
      return error instanceof Error ? error.message : fallback;
    },
    [t]
  );

  const clearSession = useCallback(
    (message?: string) => {
      // 递增会话代际并取消全部在途请求，防止登出后旧异步响应写回列表或弹出误导提示。
      sessionEpochRef.current += 1;
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
      refreshAbortRef.current?.abort();
      deleteAbortRef.current?.abort();
      removeSessionStorage(ADMIN_TOKEN_STORAGE_KEY);
      setToken('');
      updatePluginsData(null);
      setIsLoadingList(false);
      setIsRefreshingCache(false);
      setIsLoadingDetail(false);
      setIsDeleting(false);
      updateSelectedPlugin(null);
      setPluginDetail(null);
      setDetailError(null);
      setDeleteTarget(null);
      setAuthError(message ?? null);
    },
    [updatePluginsData, updateSelectedPlugin]
  );

  const handleUnauthorizedError = useCallback(
    (error: unknown, message?: string) => {
      if (error instanceof AdminApiError && error.status === 401) {
        clearSession(message ?? t('marketplace:admin_token_expired'));
        return true;
      }
      return false;
    },
    [clearSession, t]
  );

  const loadPlugins = useCallback(
    async (activeToken: string, options?: { silent?: boolean }) => {
      const epoch = sessionEpochRef.current;
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      setIsLoadingList(true);

      try {
        const result = await fetchAdminPlugins({
          token: activeToken,
          basePath,
          signal: controller.signal
        });
        if (controller.signal.aborted || sessionEpochRef.current !== epoch) return null;
        updatePluginsData(result);
        setAuthError(null);
        return result;
      } catch (error) {
        if (controller.signal.aborted || sessionEpochRef.current !== epoch) return null;
        if (handleUnauthorizedError(error, t('marketplace:admin_token_invalid'))) {
          return null;
        }
        if (!options?.silent) {
          toast({
            status: 'error',
            title: resolveApiErrorMessage(error, t('marketplace:admin_load_plugins_failed'))
          });
        }
        return null;
      } finally {
        if (listAbortRef.current === controller) {
          setIsLoadingList(false);
        }
      }
    },
    [basePath, handleUnauthorizedError, resolveApiErrorMessage, t, toast, updatePluginsData]
  );

  // 页面初始化：尝试从 sessionStorage 恢复 token，并拉取标签字典
  useEffect(() => {
    let active = true;
    const tagsController = new AbortController();

    fetchAdminToolTags({ basePath, signal: tagsController.signal })
      .then((tags) => {
        if (active) setToolTags(tags);
      })
      .catch(() => {});

    void (async () => {
      try {
        const storedToken = readSessionStorage(ADMIN_TOKEN_STORAGE_KEY);
        if (!storedToken) return;

        const result = await loadPlugins(storedToken);
        if (active && result) {
          setToken(storedToken);
        }
      } finally {
        if (active) setIsCheckingSession(false);
      }
    })().catch(() => {
      if (active) setIsCheckingSession(false);
    });

    return () => {
      active = false;
      sessionEpochRef.current += 1;
      tagsController.abort();
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
      refreshAbortRef.current?.abort();
      deleteAbortRef.current?.abort();
      loginAbortRef.current?.abort();
    };
  }, [basePath, loadPlugins]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isAuthenticatingRef.current) return;

    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setAuthError(t('marketplace:admin_auth_token_required'));
      return;
    }

    isAuthenticatingRef.current = true;
    setIsAuthenticating(true);
    setAuthError(null);

    loginAbortRef.current?.abort();
    const controller = new AbortController();
    loginAbortRef.current = controller;

    try {
      const result = await fetchAdminPlugins({
        token: trimmed,
        basePath,
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      sessionEpochRef.current += 1;
      writeSessionStorage(ADMIN_TOKEN_STORAGE_KEY, trimmed);
      setToken(trimmed);
      updatePluginsData(result);
      setTokenInput('');
      toast({
        status: 'success',
        title: t('marketplace:admin_auth_connected', { count: result.summary.totalPlugins })
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && error.status === 401) {
        setAuthError(t('marketplace:admin_auth_failed_401'));
      } else {
        setAuthError(resolveApiErrorMessage(error, t('marketplace:admin_auth_connect_failed')));
      }
    } finally {
      isAuthenticatingRef.current = false;
      if (loginAbortRef.current === controller) {
        setIsAuthenticating(false);
      }
    }
  };

  const loadPluginDetail = useCallback(
    async ({
      activeToken,
      pluginId,
      type,
      version
    }: {
      activeToken: string;
      pluginId: string;
      type: MarketplacePluginType;
      version?: string;
    }) => {
      const epoch = sessionEpochRef.current;
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;

      setIsLoadingDetail(true);
      setDetailError(null);

      try {
        const detail = await fetchAdminPluginDetail({
          token: activeToken,
          basePath,
          pluginId,
          type,
          version,
          signal: controller.signal
        });
        if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;
        setPluginDetail(detail);
      } catch (error) {
        if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;
        if (handleUnauthorizedError(error)) return;
        setDetailError(resolveApiErrorMessage(error, t('marketplace:admin_detail_load_failed')));
      } finally {
        if (detailAbortRef.current === controller) {
          setIsLoadingDetail(false);
        }
      }
    },
    [basePath, handleUnauthorizedError, resolveApiErrorMessage, t]
  );

  const handleOpenDetail = useCallback(
    (item: AdminPluginListItem, version?: string) => {
      const target = buildAdminPluginDetailTarget({ item, version });
      if (!target) return;
      updateSelectedPlugin(target);
      setPluginDetail(null);
      setDetailError(null);
      if (token) {
        void loadPluginDetail({
          activeToken: token,
          pluginId: target.pluginId,
          type: target.type,
          version: target.version
        });
      }
    },
    [loadPluginDetail, token, updateSelectedPlugin]
  );

  const handleSelectDetailVersion = useCallback(
    (version: string) => {
      const current = selectedPluginRef.current;
      if (!current || !token) return;
      updateSelectedPlugin({ ...current, version });
      // 切换版本时立即清空旧版本详情，防止请求进行中或失败时仍展示旧版本内容与删除按钮。
      setPluginDetail(null);
      setDetailError(null);
      void loadPluginDetail({
        activeToken: token,
        pluginId: current.pluginId,
        type: current.type,
        version
      });
    },
    [loadPluginDetail, token, updateSelectedPlugin]
  );

  const handleCloseDetail = useCallback(() => {
    detailAbortRef.current?.abort();
    updateSelectedPlugin(null);
    setPluginDetail(null);
    setDetailError(null);
  }, [updateSelectedPlugin]);

  const handleRefreshCache = async () => {
    if (!token || isRefreshingCache) return;
    const epoch = sessionEpochRef.current;
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    setIsRefreshingCache(true);

    try {
      await refreshAdminCache({ token, basePath, signal: controller.signal });
      if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;

      const refreshed = await loadPlugins(token);
      if (sessionEpochRef.current !== epoch) return;
      if (refreshed) {
        toast({
          status: 'success',
          title: t('marketplace:admin_cache_refreshed')
        });
      }
    } catch (error) {
      if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;
      if (handleUnauthorizedError(error)) return;
      toast({
        status: 'error',
        title: resolveApiErrorMessage(error, t('marketplace:admin_cache_refresh_failed'))
      });
    } finally {
      if (refreshAbortRef.current === controller) {
        setIsRefreshingCache(false);
      }
    }
  };

  const handleConfirmDelete = async (target: DeleteVersionTarget) => {
    if (!token || isDeleting) return;
    const epoch = sessionEpochRef.current;
    deleteAbortRef.current?.abort();
    const controller = new AbortController();
    deleteAbortRef.current = controller;
    setIsDeleting(true);

    try {
      await deleteAdminPluginVersion({
        token,
        basePath,
        pluginId: target.pluginId,
        version: target.version,
        source: target.source,
        type: target.type,
        etag: target.etag,
        signal: controller.signal
      });
      if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;

      setDeleteTarget(null);

      const refreshed = await loadPlugins(token, { silent: true });
      if (sessionEpochRef.current !== epoch) return;

      // 从 ref 读取最新选中的插件，避免异步刷新期间用户关闭或切换抽屉导致状态竞态。
      const currentSelected = selectedPluginRef.current;
      const isViewingDeletedPlugin =
        currentSelected &&
        currentSelected.pluginId === target.pluginId &&
        currentSelected.type === target.type;

      if (!refreshed) {
        // 列表刷新瞬时失败时，基于本地状态精确移除已删版本并重算概览统计，避免列表残留过期版本。
        const currentList = pluginsDataRef.current;
        const reconciledList = currentList
          ? reconcilePluginsListAfterDelete({ data: currentList, target })
          : null;
        if (reconciledList) {
          updatePluginsData(reconciledList);
        }

        if (isViewingDeletedPlugin) {
          const remaining = reconciledList?.list.find(
            (item) => item.pluginId === target.pluginId && item.type === target.type
          );
          if (!remaining || currentSelected.version === target.version) {
            handleCloseDetail();
          } else {
            setPluginDetail((prev) => reconcilePluginDetailAfterDelete({ detail: prev, target }));
          }
        }

        toast({
          status: 'warning',
          title: t('marketplace:admin_delete_sync_failed', {
            pluginId: target.pluginId,
            version: target.version
          })
        });
        return;
      }

      toast({
        status: 'success',
        title: t('marketplace:admin_delete_success', {
          pluginId: target.pluginId,
          version: target.version
        })
      });

      if (isViewingDeletedPlugin) {
        const remaining = refreshed.list.find(
          (item) => item.pluginId === target.pluginId && item.type === target.type
        );
        if (!remaining || !isActionableAdminPluginType(remaining.type)) {
          handleCloseDetail();
        } else {
          const hasCurrentVersion = remaining.versions.some(
            (ver) => ver.version === currentSelected.version
          );
          const nextVersion = hasCurrentVersion ? currentSelected.version : remaining.latestVersion;
          updateSelectedPlugin({
            pluginId: remaining.pluginId,
            type: remaining.type,
            version: nextVersion
          });
          setPluginDetail(null);
          void loadPluginDetail({
            activeToken: token,
            pluginId: remaining.pluginId,
            type: remaining.type,
            version: nextVersion
          });
        }
      }
    } catch (error) {
      if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;
      if (handleUnauthorizedError(error)) return;

      // 目标版本在确认删除前已被重新发布（ETag 不匹配）：关闭陈旧弹窗并同步最新列表与抽屉。
      if (error instanceof AdminApiError && error.status === 409) {
        setDeleteTarget(null);
        toast({
          status: 'warning',
          title: t('marketplace:admin_delete_etag_conflict', {
            pluginId: target.pluginId,
            version: target.version
          })
        });
        const currentSelected = selectedPluginRef.current;
        void loadPlugins(token);
        if (
          currentSelected &&
          currentSelected.pluginId === target.pluginId &&
          currentSelected.type === target.type
        ) {
          void loadPluginDetail({
            activeToken: token,
            pluginId: currentSelected.pluginId,
            type: currentSelected.type,
            version: currentSelected.version
          });
        }
        return;
      }

      toast({
        status: 'error',
        title: resolveApiErrorMessage(error, t('marketplace:admin_delete_failed'))
      });
    } finally {
      if (deleteAbortRef.current === controller) {
        setIsDeleting(false);
      }
    }
  };

  const handleCopy = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast({
          status: 'success',
          title: t('marketplace:admin_copied', { label })
        });
      } catch {
        toast({
          status: 'error',
          title: t('marketplace:admin_copy_failed')
        });
      }
    },
    [t, toast]
  );

  const sourceFilterOptions = useMemo(() => {
    const baseOptions: Array<{ value: SourceFilter; label: string }> = [
      { value: 'all', label: t('marketplace:admin_all_sources') },
      { value: MarketplaceOfficialSource, label: t('marketplace:admin_source_official') },
      { value: MarketplaceCommunitySource, label: t('marketplace:admin_source_community') }
    ];
    const known = new Set(baseOptions.map((opt) => opt.value));
    const extras = new Set<string>();

    for (const item of pluginsData?.list ?? []) {
      for (const source of item.sources) {
        if (!known.has(source)) {
          extras.add(source);
        }
      }
    }

    return [
      ...baseOptions,
      ...Array.from(extras)
        .sort()
        .map((source) => ({ value: source, label: source }))
    ];
  }, [pluginsData?.list, t]);

  const effectiveSourceFilter = useMemo(
    () =>
      sourceFilterOptions.some((option) => option.value === sourceFilter) ? sourceFilter : 'all',
    [sourceFilter, sourceFilterOptions]
  );

  const filteredPlugins = useMemo(() => {
    const rawList = pluginsData?.list ?? [];
    const normalizedSearch = searchText.trim().toLowerCase();

    const filtered = rawList.filter((item) => {
      if (typeFilter !== 'all' && item.type !== typeFilter) return false;
      if (effectiveSourceFilter !== 'all' && !item.sources.includes(effectiveSourceFilter)) {
        return false;
      }
      if (normalizedSearch) {
        const haystack = [
          item.pluginId.toLowerCase(),
          getSearchableText(item.name),
          getSearchableText(item.description),
          (item.author ?? '').toLowerCase(),
          item.tags.join(' ').toLowerCase(),
          item.versions.map((ver) => ver.version.toLowerCase()).join(' ')
        ].join(' ');
        if (!haystack.includes(normalizedSearch)) return false;
      }
      return true;
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      if (sortBy === 'downloads') {
        if (b.downloadCount !== a.downloadCount) return b.downloadCount - a.downloadCount;
        return b.updateTime.localeCompare(a.updateTime);
      }
      if (sortBy === 'downloads7d') {
        if (b.downloads7d !== a.downloads7d) return b.downloads7d - a.downloads7d;
        return b.downloadCount - a.downloadCount;
      }
      if (sortBy === 'updated') {
        return b.updateTime.localeCompare(a.updateTime);
      }
      if (sortBy === 'versions') {
        if (b.versionCount !== a.versionCount) return b.versionCount - a.versionCount;
        return b.downloadCount - a.downloadCount;
      }
      return a.pluginId.localeCompare(b.pluginId);
    });

    return sorted;
  }, [effectiveSourceFilter, pluginsData?.list, searchText, sortBy, typeFilter]);

  const selectedSummaryItem = useMemo(() => {
    if (!selectedPlugin || !pluginsData) return null;
    return (
      pluginsData.list.find(
        (item) => item.pluginId === selectedPlugin.pluginId && item.type === selectedPlugin.type
      ) ?? null
    );
  }, [pluginsData, selectedPlugin]);

  const homeUrl = buildAdminApiUrl({ basePath, path: '/' });

  // 初始检查 session 时展示简洁骨架
  if (isCheckingSession) {
    return (
      <>
        <Head>
          <title>{t('marketplace:admin_page_title')}</title>
        </Head>
        <Flex minH={'100vh'} alignItems={'center'} justifyContent={'center'} bg={'#F7F8FA'}>
          <VStack spacing={3}>
            <Skeleton w={'240px'} h={'24px'} borderRadius={'md'} />
            <Skeleton w={'160px'} h={'16px'} borderRadius={'md'} />
          </VStack>
        </Flex>
      </>
    );
  }

  // 未鉴权：展示 Token 登录门槛
  if (!token) {
    return (
      <>
        <Head>
          <title>{t('marketplace:admin_auth_page_title')}</title>
        </Head>
        <Flex
          h={'100vh'}
          overflowY={'auto'}
          direction={'column'}
          alignItems={'center'}
          bg={'#F7F8FA'}
          px={4}
          py={16}
          position={'relative'}
        >
          <Box position={'absolute'} top={5} right={6}>
            <I18nLngSelector />
          </Box>
          <Box
            my={'auto'}
            w={'full'}
            maxW={'440px'}
            bg={'white'}
            border={'1px solid'}
            borderColor={'myGray.200'}
            borderRadius={'xl'}
            boxShadow={'sm'}
            p={7}
          >
            <Flex alignItems={'center'} gap={3} mb={5}>
              <Flex
                w={'40px'}
                h={'40px'}
                borderRadius={'10px'}
                bg={'primary.50'}
                border={'1px solid'}
                borderColor={'primary.200'}
                alignItems={'center'}
                justifyContent={'center'}
              >
                <MyIcon name={'keyPrimary'} w={'20px'} />
              </Flex>
              <Box>
                <Text fontSize={'lg'} fontWeight={'bold'} color={'myGray.900'}>
                  {t('marketplace:admin_page_title')}
                </Text>
                <Text fontSize={'xs'} color={'myGray.500'}>
                  {t('marketplace:admin_auth_subtitle')}
                </Text>
              </Box>
            </Flex>

            <Box as={'form'} onSubmit={handleLoginSubmit}>
              <VStack align={'stretch'} spacing={4}>
                <Box>
                  <Text fontSize={'xs'} fontWeight={'medium'} color={'myGray.700'} mb={1.5}>
                    Official AUTH_TOKEN
                  </Text>
                  <InputGroup size={'md'}>
                    <Input
                      type={showToken ? 'text' : 'password'}
                      placeholder={t('marketplace:admin_auth_token_placeholder')}
                      value={tokenInput}
                      onChange={(e) => setTokenInput(e.target.value)}
                      isDisabled={isAuthenticating}
                      autoFocus
                      fontFamily={'mono'}
                      fontSize={'sm'}
                      pr={'64px'}
                    />
                    <InputRightElement w={'56px'}>
                      <Button
                        size={'xs'}
                        variant={'ghost'}
                        onClick={() => setShowToken((prev) => !prev)}
                      >
                        {showToken
                          ? t('marketplace:admin_auth_hide')
                          : t('marketplace:admin_auth_show')}
                      </Button>
                    </InputRightElement>
                  </InputGroup>
                </Box>

                {authError && (
                  <Box
                    px={3}
                    py={2.5}
                    borderRadius={'md'}
                    bg={'red.50'}
                    border={'1px solid'}
                    borderColor={'red.200'}
                    color={'red.700'}
                    fontSize={'xs'}
                  >
                    {authError}
                  </Box>
                )}

                <Button
                  type={'submit'}
                  variant={'primary'}
                  w={'full'}
                  h={'40px'}
                  isLoading={isAuthenticating}
                  loadingText={t('marketplace:admin_auth_submitting')}
                >
                  {t('marketplace:admin_auth_submit')}
                </Button>

                <Flex justifyContent={'space-between'} alignItems={'center'} pt={1}>
                  <Text fontSize={'11px'} color={'myGray.400'}>
                    {t('marketplace:admin_auth_session_note')}
                  </Text>
                  <Button as={'a'} href={homeUrl} size={'xs'} variant={'ghost'}>
                    {t('marketplace:admin_auth_back_to_marketplace')}
                  </Button>
                </Flex>
              </VStack>
            </Box>
          </Box>
        </Flex>
      </>
    );
  }

  const summary = pluginsData?.summary;
  const versionSourceSubText = summary
    ? [
        t('marketplace:admin_source_official_count', { count: summary.officialVersionCount }),
        t('marketplace:admin_source_community_count', { count: summary.communityVersionCount }),
        summary.otherVersionCount > 0
          ? t('marketplace:admin_source_other_count', { count: summary.otherVersionCount })
          : null
      ]
        .filter(Boolean)
        .join(' · ')
    : [
        t('marketplace:admin_source_official_count', { count: 0 }),
        t('marketplace:admin_source_community_count', { count: 0 })
      ].join(' · ');

  return (
    <>
      <Head>
        <title>{t('marketplace:admin_page_title')}</title>
      </Head>

      <Box h={'100vh'} overflowY={'auto'} bg={'#F7F8FA'}>
        {/* 顶部栏 */}
        <Box
          position={'sticky'}
          top={0}
          zIndex={20}
          bg={'white'}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
        >
          <Flex
            maxW={'1440px'}
            mx={'auto'}
            px={[4, 6]}
            py={3.5}
            alignItems={'center'}
            justifyContent={'space-between'}
            gap={3}
            flexWrap={'wrap'}
          >
            <Flex alignItems={'center'} gap={3}>
              <Flex
                w={'34px'}
                h={'34px'}
                borderRadius={'8px'}
                bg={'primary.600'}
                color={'white'}
                alignItems={'center'}
                justifyContent={'center'}
                fontWeight={'bold'}
                fontSize={'sm'}
              >
                M
              </Flex>
              <Box>
                <Flex alignItems={'center'} gap={2}>
                  <Text fontSize={'md'} fontWeight={'bold'} color={'myGray.900'}>
                    {t('marketplace:admin_console_title')}
                  </Text>
                  <MyTag colorSchema={'blue'} type={'borderFill'}>
                    {t('marketplace:admin_badge_admin')}
                  </MyTag>
                </Flex>
                <Text fontSize={'11px'} color={'myGray.500'}>
                  {pluginsData?.generatedAt
                    ? t('marketplace:admin_snapshot_time', {
                        time: formatTime2YMDHM(Date.parse(pluginsData.generatedAt)) || '-'
                      })
                    : t('marketplace:admin_console_subtitle')}
                </Text>
              </Box>
            </Flex>

            <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
              <I18nLngSelector />
              <Button
                size={'sm'}
                variant={'whiteBase'}
                isLoading={isLoadingList}
                leftIcon={<MyIcon name={'common/refreshLight'} w={'14px'} />}
                onClick={() => void loadPlugins(token)}
              >
                {t('marketplace:admin_reload_list')}
              </Button>
              <Button
                size={'sm'}
                variant={'whiteBase'}
                isLoading={isRefreshingCache}
                leftIcon={<MyIcon name={'common/retryLight'} w={'14px'} />}
                onClick={() => void handleRefreshCache()}
              >
                {t('marketplace:admin_refresh_cache')}
              </Button>
              <Button as={'a'} href={homeUrl} size={'sm'} variant={'whiteBase'}>
                {t('marketplace:admin_open_storefront')}
              </Button>
              <Button size={'sm'} variant={'whiteDanger'} onClick={() => clearSession()}>
                {t('marketplace:admin_logout')}
              </Button>
            </Flex>
          </Flex>
        </Box>

        {/* 主内容区 */}
        <VStack
          maxW={'1440px'}
          mx={'auto'}
          px={[4, 6]}
          pt={6}
          pb={12}
          align={'stretch'}
          spacing={5}
        >
          {/* KPI 与近 30 天全局下载趋势 */}
          <Grid templateColumns={['1fr', '1fr', '1.15fr 1fr']} gap={4} alignItems={'stretch'}>
            <Grid templateColumns={['repeat(2, 1fr)', 'repeat(2, 1fr)']} gap={3.5}>
              <KpiCard
                label={t('marketplace:admin_kpi_total_plugins')}
                value={formatNumber(summary?.totalPlugins ?? 0, i18n.language)}
                subText={t('marketplace:admin_kpi_total_plugins_sub', {
                  tools: summary?.toolCount ?? 0,
                  moderation: summary?.moderationCount ?? 0
                })}
              />
              <KpiCard
                label={t('marketplace:admin_kpi_total_versions')}
                value={formatNumber(summary?.totalVersions ?? 0, i18n.language)}
                subText={versionSourceSubText}
              />
              <KpiCard
                label={t('marketplace:admin_kpi_total_downloads')}
                value={formatNumber(summary?.totalDownloads ?? 0, i18n.language)}
                subText={t('marketplace:admin_kpi_total_downloads_sub', {
                  count: formatNumber(summary?.downloads30d ?? 0, i18n.language)
                })}
                accent={'primary.600'}
              />
              <KpiCard
                label={t('marketplace:admin_kpi_downloads_7d')}
                value={formatNumber(summary?.downloads7d ?? 0, i18n.language)}
                subText={t('marketplace:admin_kpi_downloads_7d_sub')}
              />
            </Grid>

            <Box
              bg={'white'}
              border={'1px solid'}
              borderColor={'myGray.200'}
              borderRadius={'lg'}
              p={4}
              display={'flex'}
              flexDirection={'column'}
              justifyContent={'space-between'}
            >
              <DownloadChart
                data={summary?.dailyDownloads ?? []}
                height={138}
                title={t('marketplace:admin_global_trend_title')}
                subtitle={t('marketplace:admin_global_trend_subtitle')}
              />
            </Box>
          </Grid>

          {/* 筛选工具栏与插件列表 */}
          <Box
            bg={'white'}
            border={'1px solid'}
            borderColor={'myGray.200'}
            borderRadius={'lg'}
            overflow={'hidden'}
          >
            <Flex
              px={4}
              py={3.5}
              borderBottom={'1px solid'}
              borderColor={'myGray.200'}
              alignItems={'center'}
              justifyContent={'space-between'}
              gap={3}
              flexWrap={'wrap'}
            >
              <Flex alignItems={'center'} gap={3} flexWrap={'wrap'} flex={1} minW={'260px'}>
                <InputGroup maxW={'320px'} size={'sm'}>
                  <InputLeftElement pointerEvents={'none'}>
                    <MyIcon name={'common/searchLight'} w={'15px'} color={'myGray.500'} />
                  </InputLeftElement>
                  <Input
                    bg={'myGray.50'}
                    borderRadius={'md'}
                    placeholder={t('marketplace:admin_search_placeholder')}
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                  />
                  {searchText && (
                    <InputRightElement>
                      <Button
                        size={'xs'}
                        variant={'ghost'}
                        minW={'auto'}
                        px={1}
                        aria-label={t('marketplace:admin_clear_search')}
                        onClick={() => setSearchText('')}
                      >
                        <MyIcon name={'common/closeLight'} w={'12px'} color={'myGray.500'} />
                      </Button>
                    </InputRightElement>
                  )}
                </InputGroup>

                {/* 类型筛选 */}
                <Flex
                  p={'2px'}
                  bg={'myGray.100'}
                  borderRadius={'md'}
                  border={'1px solid'}
                  borderColor={'myGray.200'}
                >
                  {(
                    [
                      { value: 'all', label: t('marketplace:admin_all_types') },
                      { value: 'tool', label: t('marketplace:tab_system_tool') },
                      { value: 'moderation', label: t('marketplace:tab_moderation') }
                    ] as const
                  ).map((option) => (
                    <Button
                      key={option.value}
                      size={'xs'}
                      h={'26px'}
                      px={2.5}
                      borderRadius={'4px'}
                      bg={typeFilter === option.value ? 'white' : 'transparent'}
                      color={typeFilter === option.value ? 'myGray.900' : 'myGray.600'}
                      boxShadow={typeFilter === option.value ? 'xs' : 'none'}
                      fontWeight={typeFilter === option.value ? 'semibold' : 'normal'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => setTypeFilter(option.value)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </Flex>

                {/* 来源筛选 */}
                <Flex
                  p={'2px'}
                  bg={'myGray.100'}
                  borderRadius={'md'}
                  border={'1px solid'}
                  borderColor={'myGray.200'}
                  flexWrap={'wrap'}
                >
                  {sourceFilterOptions.map((option) => (
                    <Button
                      key={option.value}
                      size={'xs'}
                      h={'26px'}
                      px={2.5}
                      borderRadius={'4px'}
                      bg={effectiveSourceFilter === option.value ? 'white' : 'transparent'}
                      color={effectiveSourceFilter === option.value ? 'myGray.900' : 'myGray.600'}
                      boxShadow={effectiveSourceFilter === option.value ? 'xs' : 'none'}
                      fontWeight={effectiveSourceFilter === option.value ? 'semibold' : 'normal'}
                      _hover={{ color: 'myGray.900' }}
                      onClick={() => setSourceFilter(option.value)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </Flex>
              </Flex>

              <Flex alignItems={'center'} gap={3} flexShrink={0}>
                <Text
                  fontSize={'xs'}
                  color={'myGray.500'}
                  sx={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {t('marketplace:admin_list_count', {
                    filtered: filteredPlugins.length,
                    total: pluginsData?.list.length ?? 0
                  })}
                </Text>
                <Select
                  size={'sm'}
                  w={'175px'}
                  bg={'white'}
                  fontSize={'xs'}
                  aria-label={t('marketplace:admin_sort_aria')}
                  value={sortBy}
                  onChange={(e) => {
                    if (isSortOption(e.target.value)) {
                      setSortBy(e.target.value);
                    }
                  }}
                >
                  <option value={'downloads'}>{t('marketplace:admin_sort_downloads')}</option>
                  <option value={'downloads7d'}>{t('marketplace:admin_sort_downloads7d')}</option>
                  <option value={'updated'}>{t('marketplace:admin_sort_updated')}</option>
                  <option value={'versions'}>{t('marketplace:admin_sort_versions')}</option>
                  <option value={'pluginId'}>{t('marketplace:admin_sort_plugin_id')}</option>
                </Select>
              </Flex>
            </Flex>

            {isLoadingList && !pluginsData ? (
              <VStack align={'stretch'} p={5} spacing={3}>
                <Skeleton h={'44px'} borderRadius={'md'} />
                <Skeleton h={'44px'} borderRadius={'md'} />
                <Skeleton h={'44px'} borderRadius={'md'} />
                <Skeleton h={'44px'} borderRadius={'md'} />
              </VStack>
            ) : filteredPlugins.length === 0 ? (
              <Box py={12}>
                <EmptyTip text={t('marketplace:admin_empty_plugins')} />
              </Box>
            ) : (
              <TableContainer>
                <Table size={'sm'} variant={'simple'}>
                  <Thead bg={'myGray.50'}>
                    <Tr>
                      <Th textTransform={'none'} py={3}>
                        {t('marketplace:admin_plugin_info_col')}
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        {t('marketplace:admin_type_col')}
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        {t('marketplace:admin_source_col')}
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        {t('marketplace:admin_version_col')}
                      </Th>
                      <Th textTransform={'none'} py={3} isNumeric>
                        {t('marketplace:admin_downloads_col')}
                      </Th>
                      <Th textTransform={'none'} py={3} isNumeric>
                        {t('marketplace:admin_pkg_size_col')}
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        {t('marketplace:admin_updated_col')}
                      </Th>
                      <Th textTransform={'none'} py={3} isNumeric>
                        {t('marketplace:admin_action_col')}
                      </Th>
                    </Tr>
                  </Thead>
                  <Tbody>
                    {filteredPlugins.map((item) => {
                      const pluginName =
                        extractLocalizedText({
                          value: item.name,
                          preferredLocale: i18n.language
                        }) || item.pluginId;
                      const pluginDesc = extractLocalizedText({
                        value: item.description,
                        preferredLocale: i18n.language
                      });
                      const detailTarget = buildAdminPluginDetailTarget({ item });
                      const latestDeleteTarget = buildAdminLatestDeleteTarget({ item, pluginName });

                      return (
                        <Tr
                          key={`${item.type}:${item.pluginId}`}
                          _hover={{ bg: '#F8FAFC' }}
                          transition={'background 0.12s ease'}
                        >
                          <Td py={3} maxW={'360px'}>
                            <Flex alignItems={'center'} gap={3} minW={0}>
                              <Avatar
                                src={item.icon}
                                w={'34px'}
                                h={'34px'}
                                borderRadius={'8px'}
                                flexShrink={0}
                              />
                              <Box minW={0} flex={1}>
                                <Flex alignItems={'center'} gap={1.5} minW={0}>
                                  <MyTooltip label={pluginName} showOnlyWhenOverflow>
                                    <Text
                                      fontSize={'sm'}
                                      fontWeight={'semibold'}
                                      color={'myGray.900'}
                                      isTruncated
                                    >
                                      {pluginName}
                                    </Text>
                                  </MyTooltip>
                                  {item.isToolset && (
                                    <MyTag colorSchema={'cyan'} type={'borderFill'} flexShrink={0}>
                                      {t('marketplace:admin_child_tools_count', {
                                        count: item.childCount
                                      })}
                                    </MyTag>
                                  )}
                                  {item.hasSecret && (
                                    <MyTag
                                      colorSchema={'yellow'}
                                      type={'borderFill'}
                                      flexShrink={0}
                                    >
                                      {t('marketplace:admin_needs_secret')}
                                    </MyTag>
                                  )}
                                  {item.manifestLoadError && (
                                    <MyTooltip label={item.manifestLoadError}>
                                      <Box flexShrink={0}>
                                        <MyTag colorSchema={'red'} type={'borderFill'}>
                                          {t('marketplace:admin_manifest_error_tag')}
                                        </MyTag>
                                      </Box>
                                    </MyTooltip>
                                  )}
                                </Flex>

                                <Flex alignItems={'center'} gap={2} mt={0.5} minW={0}>
                                  <Code
                                    fontSize={'11px'}
                                    px={1}
                                    py={0}
                                    color={'myGray.600'}
                                    flexShrink={0}
                                  >
                                    {item.pluginId}
                                  </Code>
                                  {item.author && (
                                    <MyTooltip label={`by ${item.author}`} showOnlyWhenOverflow>
                                      <Text fontSize={'11px'} color={'myGray.500'} isTruncated>
                                        by {item.author}
                                      </Text>
                                    </MyTooltip>
                                  )}
                                </Flex>

                                {pluginDesc && (
                                  <MyTooltip label={pluginDesc} showOnlyWhenOverflow>
                                    <Text
                                      fontSize={'11px'}
                                      color={'myGray.500'}
                                      isTruncated
                                      mt={0.5}
                                    >
                                      {pluginDesc}
                                    </Text>
                                  </MyTooltip>
                                )}
                              </Box>
                            </Flex>
                          </Td>

                          <Td py={3} whiteSpace={'nowrap'}>
                            <MyTag
                              colorSchema={
                                item.type === 'moderation'
                                  ? 'purple'
                                  : item.type === 'tool'
                                    ? 'blue'
                                    : 'gray'
                              }
                              type={'borderFill'}
                            >
                              {item.type === 'moderation'
                                ? t('marketplace:tab_moderation')
                                : item.type === 'tool'
                                  ? t('marketplace:tab_system_tool')
                                  : t('common:UnKnow')}
                            </MyTag>
                          </Td>

                          <Td py={3} whiteSpace={'nowrap'}>
                            <Flex direction={'column'} alignItems={'flex-start'} gap={1}>
                              <MyTag
                                colorSchema={
                                  item.source === MarketplaceCommunitySource ? 'green' : 'gray'
                                }
                                type={'borderFill'}
                              >
                                {item.source}
                              </MyTag>
                              {item.sources.length > 1 && (
                                <Text fontSize={'10px'} color={'myGray.500'}>
                                  {t('marketplace:admin_includes_sources', {
                                    sources: item.sources.join('/')
                                  })}
                                </Text>
                              )}
                            </Flex>
                          </Td>

                          <Td py={3} whiteSpace={'nowrap'}>
                            <Flex alignItems={'center'} gap={1.5}>
                              <Code fontSize={'xs'} fontWeight={'semibold'}>
                                v{item.latestVersion}
                              </Code>
                              <MyTag colorSchema={'gray'} type={'borderFill'}>
                                {t('marketplace:admin_version_count_tag', {
                                  count: item.versionCount
                                })}
                              </MyTag>
                            </Flex>
                          </Td>

                          <Td py={3} isNumeric whiteSpace={'nowrap'}>
                            <Text
                              fontSize={'sm'}
                              fontWeight={'semibold'}
                              color={'myGray.900'}
                              sx={{ fontVariantNumeric: 'tabular-nums' }}
                            >
                              {formatNumber(item.downloadCount, i18n.language)}
                            </Text>
                            <Text
                              fontSize={'11px'}
                              color={item.downloads7d > 0 ? 'primary.600' : 'myGray.400'}
                              sx={{ fontVariantNumeric: 'tabular-nums' }}
                            >
                              7d +{formatNumber(item.downloads7d, i18n.language)}
                            </Text>
                          </Td>

                          <Td
                            py={3}
                            isNumeric
                            whiteSpace={'nowrap'}
                            fontSize={'xs'}
                            fontFamily={'mono'}
                            color={'myGray.600'}
                          >
                            {item.size > 0 ? formatFileSize(item.size) : '-'}
                          </Td>

                          <Td py={3} whiteSpace={'nowrap'} fontSize={'xs'} color={'myGray.600'}>
                            <Text sx={{ fontVariantNumeric: 'tabular-nums' }}>
                              {formatTime2YMDHM(Date.parse(item.updateTime)) || '-'}
                            </Text>
                          </Td>

                          <Td py={3} isNumeric whiteSpace={'nowrap'}>
                            <Flex justifyContent={'flex-end'} gap={1.5}>
                              <Button
                                size={'xs'}
                                variant={'whitePrimary'}
                                isDisabled={!detailTarget}
                                onClick={() => handleOpenDetail(item)}
                              >
                                {t('marketplace:admin_details_and_versions')}
                              </Button>
                              <Button
                                size={'xs'}
                                variant={'whiteDanger'}
                                isDisabled={!latestDeleteTarget}
                                onClick={() => {
                                  if (latestDeleteTarget) {
                                    setDeleteTarget(latestDeleteTarget);
                                  }
                                }}
                              >
                                {t('marketplace:admin_delete_latest')}
                              </Button>
                            </Flex>
                          </Td>
                        </Tr>
                      );
                    })}
                  </Tbody>
                </Table>
              </TableContainer>
            )}
          </Box>
        </VStack>
      </Box>

      {/* 插件详情与版本管理抽屉 */}
      <PluginDetailDrawer
        isOpen={Boolean(selectedPlugin)}
        selectedVersion={selectedPlugin?.version}
        summaryItem={selectedSummaryItem}
        detail={pluginDetail}
        isLoading={isLoadingDetail}
        errorMessage={detailError}
        toolTags={toolTags}
        onClose={handleCloseDetail}
        onSelectVersion={handleSelectDetailVersion}
        onRequestDeleteVersion={(target) => setDeleteTarget(target)}
        onCopy={handleCopy}
      />

      {/* 删除插件版本确认弹窗 */}
      <DeleteVersionModal
        target={deleteTarget}
        isDeleting={isDeleting}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
      />
    </>
  );
};

export async function getServerSideProps(content: GetServerSidePropsContext) {
  return {
    props: {
      ...(await serviceSideProps(content, ['marketplace']))
    }
  };
}

export default MarketplaceAdminPage;
