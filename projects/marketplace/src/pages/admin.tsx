import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/router';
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
import {
  MarketplaceCommunitySource,
  MarketplaceOfficialSource
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type { SystemPluginToolTagType } from '@fastgpt/global/core/plugin/type';
import type {
  AdminPluginDetailResponse,
  AdminPluginListItem,
  AdminPluginType,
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
  extractLocalizedText,
  formatBytes,
  formatDateTime,
  formatNumber,
  getSearchableText,
  isSortOption,
  readSessionStorage,
  removeSessionStorage,
  writeSessionStorage,
  type SortOption
} from '@/web/admin/utils';

const ADMIN_TOKEN_STORAGE_KEY = 'fastgpt_marketplace_admin_token';

type TypeFilter = 'all' | AdminPluginType;
type SourceFilter = 'all' | string;

type SelectedPluginState = {
  pluginId: string;
  type: AdminPluginType;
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
  const sessionEpochRef = useRef(0);
  const isAuthenticatingRef = useRef(false);

  const updateSelectedPlugin = useCallback((next: SelectedPluginState | null) => {
    selectedPluginRef.current = next;
    setSelectedPlugin(next);
  }, []);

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
      setPluginsData(null);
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
    [updateSelectedPlugin]
  );

  const handleUnauthorizedError = useCallback(
    (error: unknown, message = 'Token 已失效，请重新登录。') => {
      if (error instanceof AdminApiError && error.status === 401) {
        clearSession(message);
        return true;
      }
      return false;
    },
    [clearSession]
  );

  const loadPlugins = useCallback(
    async (activeToken: string) => {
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
        setPluginsData(result);
        setAuthError(null);
        return result;
      } catch (error) {
        if (controller.signal.aborted || sessionEpochRef.current !== epoch) return null;
        if (handleUnauthorizedError(error, 'Token 无效或已失效，请重新输入服务端 AUTH_TOKEN。')) {
          return null;
        }
        toast({
          status: 'error',
          title: error instanceof Error ? error.message : '加载插件列表失败'
        });
        return null;
      } finally {
        if (listAbortRef.current === controller) {
          setIsLoadingList(false);
        }
      }
    },
    [basePath, handleUnauthorizedError, toast]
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
      setAuthError('请输入 AUTH_TOKEN');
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
      setPluginsData(result);
      setTokenInput('');
      toast({
        status: 'success',
        title: `已连接管理后台，共 ${result.summary.totalPlugins} 个插件`
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && error.status === 401) {
        setAuthError('AUTH_TOKEN 校验失败（401 Unauthorized），请核对服务端配置。');
      } else {
        setAuthError(error instanceof Error ? error.message : '连接管理后台失败');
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
      type: AdminPluginType;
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
        setDetailError(error instanceof Error ? error.message : '加载插件详情失败');
      } finally {
        if (detailAbortRef.current === controller) {
          setIsLoadingDetail(false);
        }
      }
    },
    [basePath, handleUnauthorizedError]
  );

  const handleOpenDetail = useCallback(
    (item: AdminPluginListItem, version?: string) => {
      const targetVersion = version ?? item.latestVersion;
      updateSelectedPlugin({
        pluginId: item.pluginId,
        type: item.type,
        version: targetVersion
      });
      setPluginDetail(null);
      setDetailError(null);
      if (token) {
        void loadPluginDetail({
          activeToken: token,
          pluginId: item.pluginId,
          type: item.type,
          version: targetVersion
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
          title: '已刷新市场缓存并同步最新数据'
        });
      }
    } catch (error) {
      if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;
      if (handleUnauthorizedError(error)) return;
      toast({
        status: 'error',
        title: error instanceof Error ? error.message : '刷新缓存失败'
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
        signal: controller.signal
      });
      if (controller.signal.aborted || sessionEpochRef.current !== epoch) return;

      toast({
        status: 'success',
        title: `已删除 ${target.pluginId}@${target.version}`
      });
      setDeleteTarget(null);

      const refreshed = await loadPlugins(token);
      if (sessionEpochRef.current !== epoch) return;

      // 从 ref 读取最新选中的插件，避免异步刷新期间用户关闭或切换抽屉导致状态竞态。
      const currentSelected = selectedPluginRef.current;
      const isViewingDeletedPlugin =
        currentSelected &&
        currentSelected.pluginId === target.pluginId &&
        currentSelected.type === target.type;

      if (!refreshed) {
        // 列表刷新被中止或瞬时失败时，若抽屉仍停留在被删插件上则安全关闭，避免用户对已删版本重复发起删除。
        if (isViewingDeletedPlugin) {
          handleCloseDetail();
        }
        return;
      }

      if (isViewingDeletedPlugin) {
        const remaining = refreshed.list.find(
          (item) => item.pluginId === target.pluginId && item.type === target.type
        );
        if (!remaining) {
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
      toast({
        status: 'error',
        title: error instanceof Error ? error.message : '删除插件版本失败'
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
          title: `已复制 ${label}`
        });
      } catch {
        toast({
          status: 'error',
          title: '复制失败，请手动选中复制'
        });
      }
    },
    [toast]
  );

  const sourceFilterOptions = useMemo(() => {
    const baseOptions: Array<{ value: SourceFilter; label: string }> = [
      { value: 'all', label: '全部来源' },
      { value: MarketplaceOfficialSource, label: '官方' },
      { value: MarketplaceCommunitySource, label: '社区' }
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
  }, [pluginsData?.list]);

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
          <title>Marketplace 管理台</title>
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
          <title>Marketplace 管理台 · 身份验证</title>
        </Head>
        <Flex minH={'100vh'} alignItems={'center'} justifyContent={'center'} bg={'#F7F8FA'} px={4}>
          <Box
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
                  Marketplace 管理台
                </Text>
                <Text fontSize={'xs'} color={'myGray.500'}>
                  输入官方管理令牌（AUTH_TOKEN）以查看与管理插件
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
                      placeholder={'请输入环境变量 AUTH_TOKEN'}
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
                        {showToken ? '隐藏' : '显示'}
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
                  loadingText={'验证中...'}
                >
                  验证并进入管理台
                </Button>

                <Flex justifyContent={'space-between'} alignItems={'center'} pt={1}>
                  <Text fontSize={'11px'} color={'myGray.400'}>
                    令牌仅保存在当前标签页 sessionStorage
                  </Text>
                  <Button as={'a'} href={homeUrl} size={'xs'} variant={'ghost'}>
                    返回市场前台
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
        `官方 ${summary.officialVersionCount}`,
        `社区 ${summary.communityVersionCount}`,
        summary.otherVersionCount > 0 ? `其他 ${summary.otherVersionCount}` : null
      ]
        .filter(Boolean)
        .join(' · ')
    : '官方 0 · 社区 0';

  return (
    <>
      <Head>
        <title>Marketplace 管理台</title>
      </Head>

      <Box minH={'100vh'} bg={'#F7F8FA'} pb={12}>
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
                    Marketplace 管理控制台
                  </Text>
                  <MyTag colorSchema={'blue'} type={'borderFill'}>
                    Admin
                  </MyTag>
                </Flex>
                <Text fontSize={'11px'} color={'myGray.500'}>
                  {pluginsData?.generatedAt
                    ? `数据快照：${formatDateTime(pluginsData.generatedAt)}`
                    : '实时读取数据库全量版本索引与下载统计'}
                </Text>
              </Box>
            </Flex>

            <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
              <Button
                size={'sm'}
                variant={'whiteBase'}
                isLoading={isLoadingList}
                leftIcon={<MyIcon name={'common/refreshLight'} w={'14px'} />}
                onClick={() => void loadPlugins(token)}
              >
                重新拉取
              </Button>
              <Button
                size={'sm'}
                variant={'whiteBase'}
                isLoading={isRefreshingCache}
                leftIcon={<MyIcon name={'common/retryLight'} w={'14px'} />}
                onClick={() => void handleRefreshCache()}
              >
                刷新前台缓存
              </Button>
              <Button as={'a'} href={homeUrl} size={'sm'} variant={'whiteBase'}>
                打开前台市场
              </Button>
              <Button size={'sm'} variant={'whiteDanger'} onClick={() => clearSession()}>
                退出登录
              </Button>
            </Flex>
          </Flex>
        </Box>

        {/* 主内容区 */}
        <VStack maxW={'1440px'} mx={'auto'} px={[4, 6]} pt={6} align={'stretch'} spacing={5}>
          {/* KPI 与近 30 天全局下载趋势 */}
          <Grid templateColumns={['1fr', '1fr', '1.15fr 1fr']} gap={4} alignItems={'stretch'}>
            <Grid templateColumns={['repeat(2, 1fr)', 'repeat(2, 1fr)']} gap={3.5}>
              <KpiCard
                label={'插件总数'}
                value={formatNumber(summary?.totalPlugins ?? 0)}
                subText={`系统工具 ${summary?.toolCount ?? 0} · 内容审核 ${summary?.moderationCount ?? 0}`}
              />
              <KpiCard
                label={'已发布版本数'}
                value={formatNumber(summary?.totalVersions ?? 0)}
                subText={versionSourceSubText}
              />
              <KpiCard
                label={'累计总下载量'}
                value={formatNumber(summary?.totalDownloads ?? 0)}
                subText={`近 30 天 ${formatNumber(summary?.downloads30d ?? 0)} 次（含已下架插件历史）`}
                accent={'primary.600'}
              />
              <KpiCard
                label={'近 7 天下载量'}
                value={formatNumber(summary?.downloads7d ?? 0)}
                subText={'包含工具与内容审核全部下载'}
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
                title={'全站近 30 天下载趋势'}
                subtitle={'按 UTC 自然日汇总，悬停柱条查看单日下载量'}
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
                    placeholder={'搜索插件 ID、名称、作者、版本号...'}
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
                        aria-label={'清空搜索'}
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
                      { value: 'all', label: '全部类型' },
                      { value: 'tool', label: '系统工具' },
                      { value: 'moderation', label: '内容审核' }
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
                  显示 {filteredPlugins.length} / {pluginsData?.list.length ?? 0} 个插件
                </Text>
                <Select
                  size={'sm'}
                  w={'155px'}
                  bg={'white'}
                  fontSize={'xs'}
                  aria-label={'排序方式'}
                  value={sortBy}
                  onChange={(e) => {
                    if (isSortOption(e.target.value)) {
                      setSortBy(e.target.value);
                    }
                  }}
                >
                  <option value={'downloads'}>按总下载量排序</option>
                  <option value={'downloads7d'}>按近 7 天热度排序</option>
                  <option value={'updated'}>按最近更新排序</option>
                  <option value={'versions'}>按版本数排序</option>
                  <option value={'pluginId'}>按插件 ID 排序</option>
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
                <EmptyTip text={'没有找到匹配的插件'} />
              </Box>
            ) : (
              <TableContainer>
                <Table size={'sm'} variant={'simple'}>
                  <Thead bg={'myGray.50'}>
                    <Tr>
                      <Th textTransform={'none'} py={3}>
                        插件信息
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        类型
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        来源
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        版本
                      </Th>
                      <Th textTransform={'none'} py={3} isNumeric>
                        下载量
                      </Th>
                      <Th textTransform={'none'} py={3} isNumeric>
                        包大小
                      </Th>
                      <Th textTransform={'none'} py={3}>
                        最近更新
                      </Th>
                      <Th textTransform={'none'} py={3} isNumeric>
                        操作
                      </Th>
                    </Tr>
                  </Thead>
                  <Tbody>
                    {filteredPlugins.map((item) => {
                      const pluginName =
                        extractLocalizedText({ value: item.name }) || item.pluginId;
                      const pluginDesc = extractLocalizedText({ value: item.description });
                      const latestVersionMeta = item.versions[0];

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
                                      {item.childCount} 子工具
                                    </MyTag>
                                  )}
                                  {item.hasSecret && (
                                    <MyTag
                                      colorSchema={'yellow'}
                                      type={'borderFill'}
                                      flexShrink={0}
                                    >
                                      需密钥
                                    </MyTag>
                                  )}
                                  {item.manifestLoadError && (
                                    <MyTooltip label={item.manifestLoadError}>
                                      <Box flexShrink={0}>
                                        <MyTag colorSchema={'red'} type={'borderFill'}>
                                          Manifest 异常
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
                              colorSchema={item.type === 'moderation' ? 'purple' : 'blue'}
                              type={'borderFill'}
                            >
                              {item.type === 'moderation' ? '内容审核' : '系统工具'}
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
                                  含 {item.sources.join('/')}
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
                                {item.versionCount} 版本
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
                              {formatNumber(item.downloadCount)}
                            </Text>
                            <Text
                              fontSize={'11px'}
                              color={item.downloads7d > 0 ? 'primary.600' : 'myGray.400'}
                              sx={{ fontVariantNumeric: 'tabular-nums' }}
                            >
                              7d +{formatNumber(item.downloads7d)}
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
                            {item.size > 0 ? formatBytes(item.size) : '-'}
                          </Td>

                          <Td py={3} whiteSpace={'nowrap'} fontSize={'xs'} color={'myGray.600'}>
                            <Text sx={{ fontVariantNumeric: 'tabular-nums' }}>
                              {formatDateTime(item.updateTime)}
                            </Text>
                          </Td>

                          <Td py={3} isNumeric whiteSpace={'nowrap'}>
                            <Flex justifyContent={'flex-end'} gap={1.5}>
                              <Button
                                size={'xs'}
                                variant={'whitePrimary'}
                                onClick={() => handleOpenDetail(item)}
                              >
                                详情与版本
                              </Button>
                              <Button
                                size={'xs'}
                                variant={'whiteDanger'}
                                onClick={() =>
                                  setDeleteTarget({
                                    pluginId: item.pluginId,
                                    pluginName,
                                    version: latestVersionMeta?.version ?? item.latestVersion,
                                    source: latestVersionMeta?.source ?? item.source,
                                    type: item.type,
                                    etag: latestVersionMeta?.etag ?? item.etag,
                                    totalVersions: item.versionCount,
                                    isLatest: true
                                  })
                                }
                              >
                                删除最新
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

export default MarketplaceAdminPage;
