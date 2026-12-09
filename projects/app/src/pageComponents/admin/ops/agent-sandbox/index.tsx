'use client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  Flex,
  HStack,
  IconButton,
  Input,
  InputGroup,
  InputLeftElement,
  InputRightElement,
  Skeleton,
  Table,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr,
  VStack
} from '@chakra-ui/react';
import { useDebounce } from 'ahooks';
import dayjs from 'dayjs';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  AgentSandboxOpsActionType,
  AgentSandboxOpsInstanceItem,
  AgentSandboxOpsStatusFilter
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import type {
  SandboxArchiveRun,
  SandboxInstanceStatusType,
  SandboxSourceType,
  SandboxStableStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import FillRowTabs from '@fastgpt/web/components/common/Tabs/FillRowTabs';
import {
  SingleSelectFilter,
  type SingleSelectFilterOption
} from '@fastgpt/web/components/common/TagFilter';
import MyIcon from '@fastgpt/web/components/common/Icon';
import type { IconNameType } from '@fastgpt/web/components/common/Icon/type';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import BoxPageRoot from '@/components/admin/BoxContainer/PageRoot';
import { accountTitleTextStyles } from '@/pageComponents/account/styles';
import {
  dispatchAgentSandboxOpsArchive,
  executeAgentSandboxOpsAction,
  getAgentSandboxOpsArchiveRun,
  getAgentSandboxOpsList,
  getAgentSandboxOpsOverview
} from '@/web/admin/ops/agentSandboxApi';
import OverviewSection from './OverviewSection';
import InstanceDetailDrawer from './InstanceDetailDrawer';
import BatchArchiveModal from './BatchArchiveModal';
import { CopyIconButton, EllipsisText } from './components';
import {
  type ArchiveRunWatch,
  buildArchiveRunTerminalToast,
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatBytes,
  formatCompactCount,
  formatDateTime,
  formatRelativeTime,
  formatShortDate,
  formatShortImageTag,
  getElapsedMinutes,
  getSandboxStatusColor,
  isNotFoundError,
  SANDBOX_SOURCE_LABEL_KEY_MAP,
  SANDBOX_STATUS_LABEL_KEY_MAP,
  type SandboxOpsRowActionType,
  type SelectedSandboxTeam,
  TABULAR_NUMS_SX
} from './utils';

type StatusTabValue = 'all' | SandboxStableStatusType | 'transitional';
type TransitionalSubStatus = 'all' | Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
type SourceSelectValue = SandboxSourceType | 'all';
type IssueFilterValue = 'all' | 'error' | 'outdated';

const TH_PROPS = {
  px: 4,
  textTransform: 'none',
  letterSpacing: 'normal',
  fontSize: 'xs',
  fontWeight: '500',
  color: 'myGray.600',
  whiteSpace: 'nowrap'
} as const;

const FILTER_WRAP_PROPS = { flex: ['1 1 160px', '0 0 auto'], minW: 0 };
const SKELETON_COL_WIDTHS = [
  ['72%', '56%'],
  ['68%', '48%'],
  ['64px'],
  ['64%', '44%'],
  ['52px', '64px']
] as const;
const ARCHIVE_RUN_POLL_INTERVAL_MS = 3_000;
const ARCHIVE_RUN_POLL_MAX_ERRORS = 3;

/** 运维看板 → Agent 沙盒工作台（社区版与商业版统一开放）。 */
export default function AgentSandboxOpsPage(): JSX.Element {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const [statusTab, setStatusTab] = useState<StatusTabValue>('all');
  const [transitionalSubStatus, setTransitionalSubStatus] = useState<TransitionalSubStatus>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceSelectValue>('all');
  const [issueFilter, setIssueFilter] = useState<IssueFilterValue>('all');
  const [keywordInput, setKeywordInput] = useState('');
  const debouncedKeyword = useDebounce(keywordInput.trim(), { wait: 300 });
  const [selectedTeam, setSelectedTeam] = useState<SelectedSandboxTeam | undefined>();
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | undefined>();

  const [detailTarget, setDetailTarget] = useState<
    { sandboxId: string; item?: AgentSandboxOpsInstanceItem } | undefined
  >();
  const [detailRefreshSignal, setDetailRefreshSignal] = useState(0);
  const [actionLoadingBySandbox, setActionLoadingBySandbox] = useState<
    Record<string, AgentSandboxOpsActionType>
  >({});
  const [batchArchiveModalOpen, setBatchArchiveModalOpen] = useState(false);
  const [archiveWatches, setArchiveWatches] = useState<ArchiveRunWatch[]>([]);

  const archiveWatchesRef = useRef<ArchiveRunWatch[]>([]);
  const archivePollErrorCountRef = useRef(0);
  const mountedRef = useRef(true);
  const detailTargetRef = useRef(detailTarget);
  const pageNumRef = useRef(1);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { openConfirm, ConfirmModal } = useConfirm({ type: 'common' });

  const onlyError = issueFilter === 'error';
  const onlyOutdatedImage = issueFilter === 'outdated';
  const isArchiveWatching = archiveWatches.length > 0;
  const activeBatchWatch = useMemo(
    () => archiveWatches.find((w) => w.scope === 'batch'),
    [archiveWatches]
  );
  const archivingSandboxIds = useMemo(
    () =>
      new Set(
        archiveWatches
          .filter(
            (w): w is ArchiveRunWatch & { sandboxId: string } =>
              w.scope === 'instance' && Boolean(w.sandboxId)
          )
          .map((w) => w.sandboxId)
      ),
    [archiveWatches]
  );

  const effectiveStatusFilter: AgentSandboxOpsStatusFilter | undefined =
    statusTab === 'all'
      ? undefined
      : statusTab === 'transitional'
        ? transitionalSubStatus === 'all'
          ? 'transitional'
          : transitionalSubStatus
        : statusTab;

  const listParams = useMemo(
    () => ({
      ...(effectiveStatusFilter ? { status: effectiveStatusFilter } : {}),
      ...(sourceFilter !== 'all' ? { sourceType: sourceFilter } : {}),
      ...(selectedTeam ? { teamId: selectedTeam.teamId } : {}),
      ...(debouncedKeyword ? { keyword: debouncedKeyword } : {}),
      ...(onlyError ? { onlyError: true } : {}),
      ...(onlyOutdatedImage ? { onlyOutdatedImage: true } : {})
    }),
    [
      effectiveStatusFilter,
      sourceFilter,
      selectedTeam,
      debouncedKeyword,
      onlyError,
      onlyOutdatedImage
    ]
  );

  const {
    data: instances,
    isLoading: listLoading,
    error: listError,
    Pagination,
    total,
    pageSize,
    pageNum,
    getData: refreshList
  } = usePagination(getAgentSandboxOpsList, {
    defaultPageSize: 20,
    pageSizeCacheKey: 'admin-ops-agent-sandbox-list',
    params: listParams,
    refreshDeps: [listParams],
    scrollContainerRef,
    onChange: () => setLastUpdatedAt(Date.now())
  });

  useEffect(() => {
    pageNumRef.current = pageNum;
    detailTargetRef.current = detailTarget;
  }, [detailTarget, pageNum]);

  useEffect(() => {
    if (listLoading || listError || instances.length > 0 || pageNum <= 1 || total <= 0) return;
    void refreshList(Math.min(Math.max(1, Math.ceil(total / pageSize)), pageNum - 1));
  }, [instances.length, listError, listLoading, pageNum, pageSize, refreshList, total]);

  const updateArchiveWatches = useCallback(
    (updater: (prev: ArchiveRunWatch[]) => ArchiveRunWatch[]) => {
      const next = updater(archiveWatchesRef.current);
      archiveWatchesRef.current = next;
      setArchiveWatches(next);
    },
    []
  );

  const pushArchiveWatch = useCallback(
    (watch: ArchiveRunWatch) => {
      updateArchiveWatches((prev) => [
        ...prev.filter(
          (item) =>
            item.runId !== watch.runId &&
            !(watch.scope === 'batch' && item.scope === 'batch') &&
            !(
              watch.scope === 'instance' &&
              item.scope === 'instance' &&
              item.sandboxId === watch.sandboxId
            )
        ),
        watch
      ]);
    },
    [updateArchiveWatches]
  );

  const {
    data: overview,
    loading: overviewLoading,
    error: overviewError,
    run: triggerOverviewRefresh
  } = useRequest(getAgentSandboxOpsOverview, {
    manual: false,
    errorToast: '',
    onSuccess: () => setLastUpdatedAt(Date.now())
  });

  const refreshVisibleData = useCallback(
    (targetSandboxId?: string) => {
      triggerOverviewRefresh();
      void refreshList(pageNumRef.current);
      if (
        detailTargetRef.current &&
        (!targetSandboxId || detailTargetRef.current.sandboxId === targetSandboxId)
      ) {
        setDetailRefreshSignal((prev) => prev + 1);
      }
    },
    [refreshList, triggerOverviewRefresh]
  );

  const pollArchiveRuns = useCallback(async () => {
    const snapshot = archiveWatchesRef.current;
    if (snapshot.length === 0) return;

    const runs = await Promise.all(
      snapshot.map((watch) =>
        getAgentSandboxOpsArchiveRun(watch.runId).catch((error) => {
          if (isNotFoundError(error)) return null;
          throw error;
        })
      )
    );
    if (!mountedRef.current) return;

    const resultByRunId = new Map<string, SandboxArchiveRun | null>(
      snapshot.map((watch, i) => [watch.runId, runs[i]])
    );
    const emittedToasts: Array<{
      status: 'success' | 'warning' | 'error' | 'info';
      title: string;
      description?: string;
    }> = [];

    updateArchiveWatches((prev) =>
      prev.flatMap((watch) => {
        if (!resultByRunId.has(watch.runId)) return [watch];
        const run = resultByRunId.get(watch.runId);
        if (!run) {
          emittedToasts.push({ status: 'info', title: t('admin:ops_sandbox_archive_run_expired') });
          return [];
        }
        if (run.finished) {
          emittedToasts.push(buildArchiveRunTerminalToast({ scope: watch.scope, run, t }));
          return [];
        }
        return [{ ...watch, run }];
      })
    );

    emittedToasts.forEach((item) => toast(item));
    refreshVisibleData();
  }, [refreshVisibleData, t, toast, updateArchiveWatches]);

  useRequest(pollArchiveRuns, {
    manual: false,
    ready: isArchiveWatching,
    pollingInterval: isArchiveWatching ? ARCHIVE_RUN_POLL_INTERVAL_MS : undefined,
    pollingWhenHidden: false,
    errorToast: '',
    onSuccess: () => {
      archivePollErrorCountRef.current = 0;
    },
    onError: () => {
      archivePollErrorCountRef.current += 1;
      if (archivePollErrorCountRef.current >= ARCHIVE_RUN_POLL_MAX_ERRORS) {
        archivePollErrorCountRef.current = 0;
        updateArchiveWatches(() => []);
        toast({ status: 'info', title: t('admin:ops_sandbox_archive_poll_stopped') });
      }
    }
  });

  const handleStatusTabChange = useCallback((nextTab: StatusTabValue) => {
    setStatusTab(nextTab);
    if (nextTab !== 'transitional') setTransitionalSubStatus('all');
    setIssueFilter((prev) => {
      if (
        prev === 'error' &&
        (nextTab === 'running' || nextTab === 'stopped' || nextTab === 'archived')
      ) {
        return 'all';
      }
      if (prev === 'outdated' && (nextTab === 'archived' || nextTab === 'transitional')) {
        return 'all';
      }
      return prev;
    });
  }, []);

  const handleIssueFilterChange = useCallback((next: IssueFilterValue) => {
    setIssueFilter(next);
    if (next === 'error') {
      setStatusTab((cur) => (cur === 'all' || cur === 'transitional' ? cur : 'transitional'));
    } else if (next === 'outdated') {
      setTransitionalSubStatus('all');
      setStatusTab((cur) => (cur === 'archived' || cur === 'transitional' ? 'all' : cur));
    }
  }, []);

  const handleResetFilters = useCallback(() => {
    setStatusTab('all');
    setTransitionalSubStatus('all');
    setSourceFilter('all');
    setIssueFilter('all');
    setKeywordInput('');
    setSelectedTeam(undefined);
  }, []);

  const handleRefreshAll = useCallback(() => {
    triggerOverviewRefresh();
    void refreshList(pageNumRef.current);
  }, [refreshList, triggerOverviewRefresh]);

  const hasActiveFilters =
    statusTab !== 'all' ||
    transitionalSubStatus !== 'all' ||
    sourceFilter !== 'all' ||
    issueFilter !== 'all' ||
    Boolean(keywordInput.trim()) ||
    Boolean(selectedTeam);

  const runAction = useCallback(
    async (sandboxId: string, action: AgentSandboxOpsActionType) => {
      setActionLoadingBySandbox((prev) => ({ ...prev, [sandboxId]: action }));
      let deleted = false;
      try {
        const res = await executeAgentSandboxOpsAction({ sandboxId, action });
        if (res.outcome === 'skipped') {
          toast({
            status: 'warning',
            title: t('admin:ops_sandbox_action_skipped', { reason: res.reason || '-' })
          });
        } else {
          toast({
            status: 'success',
            title:
              action === 'stop'
                ? t('admin:ops_sandbox_action_stop_success')
                : t('admin:ops_sandbox_action_delete_success')
          });
          if (action === 'delete') {
            deleted = true;
            if (detailTargetRef.current?.sandboxId === sandboxId) setDetailTarget(undefined);
          }
        }
      } catch (error) {
        toast({ status: 'error', title: getErrText(error) });
        throw error;
      } finally {
        setActionLoadingBySandbox((prev) => {
          if (prev[sandboxId] !== action) return prev;
          const next = { ...prev };
          delete next[sandboxId];
          return next;
        });
        triggerOverviewRefresh();
        void refreshList(pageNumRef.current);
        if (!deleted && detailTargetRef.current?.sandboxId === sandboxId) {
          setDetailRefreshSignal((prev) => prev + 1);
        }
      }
    },
    [refreshList, t, toast, triggerOverviewRefresh]
  );

  const runInstanceArchive = useCallback(
    async (sandboxId: string) => {
      try {
        const res = await dispatchAgentSandboxOpsArchive({ scope: 'instance', sandboxId });
        if (res.outcome === 'dispatched') {
          pushArchiveWatch({ runId: res.run.runId, scope: 'instance', sandboxId, run: res.run });
          toast({ status: 'info', title: t('admin:ops_sandbox_archive_instance_dispatched') });
        } else if (res.outcome === 'busy') {
          toast({ status: 'warning', title: t('admin:ops_sandbox_archive_busy') });
        }
      } catch (error) {
        toast({ status: 'error', title: getErrText(error) });
        throw error;
      } finally {
        refreshVisibleData(sandboxId);
      }
    },
    [pushArchiveWatch, refreshVisibleData, t, toast]
  );

  const handleTriggerAction = useCallback(
    (sandboxId: string, action: SandboxOpsRowActionType) => {
      const confirmConfig =
        action === 'stop'
          ? {
              title: t('admin:ops_sandbox_confirm_stop_title'),
              customContent: t('admin:ops_sandbox_confirm_stop_desc', { sandboxId })
            }
          : action === 'archive'
            ? {
                title: t('admin:ops_sandbox_confirm_archive_title'),
                customContent: t('admin:ops_sandbox_confirm_archive_desc', { sandboxId })
              }
            : {
                title: t('admin:ops_sandbox_confirm_delete_title'),
                customContent: t('admin:ops_sandbox_confirm_delete_desc', { sandboxId }),
                confirmButtonVariant: 'dangerFill',
                inputConfirmText: sandboxId
              };

      openConfirm({
        ...confirmConfig,
        onConfirm: () =>
          action === 'archive' ? runInstanceArchive(sandboxId) : runAction(sandboxId, action)
      })();
    },
    [openConfirm, runAction, runInstanceArchive, t]
  );

  const statusTabs = useMemo(() => {
    const counts = overview?.statusCounts;
    const items: Array<{ value: StatusTabValue; label: string; count?: number }> = [
      { value: 'all', label: t('common:All'), count: counts?.total },
      { value: 'running', label: t(SANDBOX_STATUS_LABEL_KEY_MAP.running), count: counts?.running },
      { value: 'stopped', label: t(SANDBOX_STATUS_LABEL_KEY_MAP.stopped), count: counts?.stopped },
      {
        value: 'archived',
        label: t(SANDBOX_STATUS_LABEL_KEY_MAP.archived),
        count: counts?.archived
      },
      {
        value: 'transitional',
        label: t('admin:ops_sandbox_status_transitional'),
        count: counts?.transitional
      }
    ];
    return items.map((tab) => ({
      value: tab.value,
      label: (
        <HStack spacing={1.5} sx={TABULAR_NUMS_SX}>
          <span>{tab.label}</span>
          {tab.count !== undefined && (
            <Text
              as={'span'}
              fontSize={'12px'}
              color={statusTab === tab.value ? 'primary.600' : 'myGray.500'}
              opacity={statusTab === tab.value ? 0.8 : 1}
              fontWeight={'500'}
            >
              {formatCompactCount(tab.count)}
            </Text>
          )}
        </HStack>
      )
    }));
  }, [overview?.statusCounts, statusTab, t]);

  const transitionalSubOptions = useMemo<Array<SingleSelectFilterOption<TransitionalSubStatus>>>(
    () => [
      { label: t('common:All'), value: 'all' },
      ...(['provisioning', 'stopping', 'archiving', 'restoring', 'deleting'] as const).map((v) => ({
        label: t(SANDBOX_STATUS_LABEL_KEY_MAP[v]),
        value: v
      }))
    ],
    [t]
  );

  const sourceOptions = useMemo<Array<SingleSelectFilterOption<SourceSelectValue>>>(
    () => [
      { label: t('common:All'), value: 'all' },
      { label: t(SANDBOX_SOURCE_LABEL_KEY_MAP.app), value: ChatSourceTypeEnum.app },
      {
        label: t(SANDBOX_SOURCE_LABEL_KEY_MAP.workflowBuilder),
        value: ChatSourceTypeEnum.workflowBuilder
      },
      { label: t(SANDBOX_SOURCE_LABEL_KEY_MAP.skillEdit), value: ChatSourceTypeEnum.skillEdit }
    ],
    [t]
  );

  const issueFilterOptions = useMemo<Array<SingleSelectFilterOption<IssueFilterValue>>>(
    () => [
      { label: t('common:All'), value: 'all' },
      { label: t('admin:ops_sandbox_only_error'), value: 'error' },
      { label: t('admin:ops_sandbox_only_outdated_image'), value: 'outdated' }
    ],
    [t]
  );

  const runtimeLabel = overview
    ? overview.config.runtime === 'kubernetes'
      ? 'Kubernetes'
      : 'Docker'
    : undefined;
  const currentImageFull = overview?.config.currentImage ?? '';
  const currentImageShort = currentImageFull ? formatShortImageTag(currentImageFull) : '';
  const stoppedCount = overview?.statusCounts.stopped ?? 0;
  const runningCount = overview?.statusCounts.running ?? 0;
  const totalArchivableCount = stoppedCount + runningCount;
  const batchArchiveRemainingCount = activeBatchWatch
    ? Math.max(
        0,
        activeBatchWatch.run.matchedCount -
          (activeBatchWatch.run.succeeded +
            activeBatchWatch.run.skipped +
            activeBatchWatch.run.failed)
      )
    : 0;
  const batchArchiveButtonTip = activeBatchWatch
    ? t('admin:ops_sandbox_batch_archive_running_tip')
    : overview && totalArchivableCount === 0
      ? t('admin:ops_sandbox_batch_archive_disabled_tip')
      : '';

  return (
    <BoxPageRoot
      display={'flex'}
      flexDirection={'column'}
      h={['auto', '100%']}
      minH={'100%'}
      overflow={['visible', 'auto']}
      p={0}
      bg={'white'}
    >
      <Flex
        h={'64px'}
        flexShrink={0}
        px={[4, 6]}
        alignItems={'center'}
        justifyContent={'space-between'}
        borderBottom={'1px solid'}
        borderColor={'myGray.200'}
        gap={3}
      >
        <HStack spacing={3} flex={1} minW={0}>
          <Box as={'h1'} {...accountTitleTextStyles} flexShrink={0} whiteSpace={'nowrap'}>
            {t('admin:menu_ops_agent_sandbox')}
          </Box>
          {overview && runtimeLabel && (
            <HStack
              spacing={1.5}
              fontSize={'12px'}
              color={'myGray.500'}
              display={['none', 'flex']}
              cursor={'default'}
              className={'notranslate'}
              minW={0}
              flex={'0 1 auto'}
              overflow={'hidden'}
            >
              <Text color={'myGray.300'} flexShrink={0}>
                /
              </Text>
              <Text flexShrink={0} whiteSpace={'nowrap'}>
                {runtimeLabel}
              </Text>
              {currentImageShort && (
                <>
                  <Text color={'myGray.300'} flexShrink={0}>
                    ·
                  </Text>
                  <EllipsisText
                    flex={'0 1 auto'}
                    fontFamily={'mono'}
                    text={currentImageShort}
                    tooltip={currentImageFull}
                    showOnlyWhenOverflow={currentImageFull === currentImageShort}
                    tooltipDisabled={!currentImageFull}
                  />
                </>
              )}
            </HStack>
          )}
          {overview && !overview.config.enabled && (
            <MyTag
              colorSchema={'gray'}
              type={'fill'}
              py={0.5}
              px={2}
              fontSize={'12px'}
              flexShrink={0}
              whiteSpace={'nowrap'}
            >
              {t('admin:ops_sandbox_service_disabled')}
            </MyTag>
          )}
        </HStack>

        <HStack spacing={2.5} flexShrink={0}>
          {activeBatchWatch ? (
            <HStack spacing={1.5} display={['none', 'flex']} sx={TABULAR_NUMS_SX}>
              <Box w={'6px'} h={'6px'} borderRadius={'full'} bg={'primary.500'} flexShrink={0} />
              <Text
                fontSize={'12px'}
                color={'primary.600'}
                fontWeight={'500'}
                whiteSpace={'nowrap'}
              >
                {batchArchiveRemainingCount > 0
                  ? t('admin:ops_sandbox_batch_archive_progress', {
                      count: batchArchiveRemainingCount
                    })
                  : t('admin:ops_sandbox_batch_archive_syncing')}
              </Text>
            </HStack>
          ) : (
            lastUpdatedAt && (
              <Text
                fontSize={'12px'}
                color={'myGray.500'}
                display={['none', 'block']}
                whiteSpace={'nowrap'}
                sx={TABULAR_NUMS_SX}
              >
                {t('admin:ops_sandbox_updated_at', {
                  time: dayjs(lastUpdatedAt).format('HH:mm:ss')
                })}
              </Text>
            )
          )}
          <MyTooltip
            label={batchArchiveButtonTip}
            isDisabled={!batchArchiveButtonTip}
            placement={'bottom'}
            offset={[0, 8]}
          >
            <Button
              size={'sm'}
              variant={'whiteBase'}
              isDisabled={!overview || totalArchivableCount === 0 || Boolean(activeBatchWatch)}
              leftIcon={<MyIcon name={'common/archive'} w={'14px'} h={'14px'} />}
              onClick={() => setBatchArchiveModalOpen(true)}
            >
              {t('admin:ops_sandbox_batch_archive')}
            </Button>
          </MyTooltip>
          <Button
            size={'sm'}
            variant={'whiteBase'}
            isLoading={!isArchiveWatching && (overviewLoading || listLoading)}
            leftIcon={<MyIcon name={'common/refresh'} w={'14px'} />}
            onClick={handleRefreshAll}
          >
            {t('common:refresh')}
          </Button>
        </HStack>
      </Flex>

      <OverviewSection
        overview={overview}
        loading={overviewLoading}
        error={overviewError}
        onlyError={onlyError}
        onlyOutdatedImage={onlyOutdatedImage}
        selectedTeamId={selectedTeam?.teamId}
        onRetry={triggerOverviewRefresh}
        onToggleOnlyError={() => handleIssueFilterChange(onlyError ? 'all' : 'error')}
        onToggleOnlyOutdatedImage={() =>
          handleIssueFilterChange(onlyOutdatedImage ? 'all' : 'outdated')
        }
        onSelectTeam={(team) =>
          setSelectedTeam((prev) => (prev?.teamId === team.teamId ? undefined : team))
        }
      />

      <Flex
        flexShrink={0}
        px={[4, 6]}
        pt={5}
        pb={3}
        alignItems={'center'}
        justifyContent={'space-between'}
        gap={3}
        flexWrap={'wrap'}
      >
        <Flex alignItems={'center'} gap={2} flexWrap={'wrap'} w={['100%', 'auto']} minW={0}>
          <FillRowTabs<StatusTabValue>
            list={statusTabs}
            value={statusTab}
            onChange={handleStatusTabChange}
            outerHeight={'36px'}
            itemHeight={'30px'}
            px={3}
            labelSize={'xs'}
            sx={{ '& > button': { flex: '0 0 auto' } }}
          />
          {statusTab === 'transitional' && (
            <Box {...FILTER_WRAP_PROPS}>
              <SingleSelectFilter
                title={t('admin:ops_sandbox_filter_phase')}
                value={transitionalSubStatus}
                options={transitionalSubOptions}
                onChange={setTransitionalSubStatus}
              />
            </Box>
          )}
        </Flex>

        <Flex
          alignItems={'center'}
          gap={2}
          flexWrap={'wrap'}
          w={['100%', 'auto']}
          ml={[0, 'auto']}
          minW={0}
        >
          <Box {...FILTER_WRAP_PROPS}>
            <SingleSelectFilter
              title={t('admin:ops_sandbox_filter_source')}
              value={sourceFilter}
              options={sourceOptions}
              onChange={setSourceFilter}
            />
          </Box>
          <Box {...FILTER_WRAP_PROPS}>
            <SingleSelectFilter
              title={t('admin:ops_sandbox_filter_issue')}
              value={issueFilter}
              options={issueFilterOptions}
              onChange={handleIssueFilterChange}
            />
          </Box>
          {selectedTeam && (
            <Flex
              alignItems={'center'}
              gap={1.5}
              h={'36px'}
              px={2.5}
              borderRadius={'6px'}
              bg={'primary.50'}
              border={'1px solid'}
              borderColor={'primary.200'}
              maxW={['100%', '220px']}
              minW={0}
            >
              <Text fontSize={'xs'} color={'primary.600'} flexShrink={0} whiteSpace={'nowrap'}>
                {t('common:Team')}:
              </Text>
              <EllipsisText
                fontSize={'xs'}
                fontWeight={'500'}
                color={'primary.700'}
                text={selectedTeam.teamName || selectedTeam.teamId}
              />
              <IconButton
                aria-label={t('common:Clear')}
                size={'xs'}
                variant={'ghost'}
                minW={'18px'}
                h={'18px'}
                color={'primary.500'}
                _hover={{ bg: 'primary.100', color: 'primary.700' }}
                icon={<MyIcon name={'close'} w={'10px'} />}
                onClick={() => setSelectedTeam(undefined)}
              />
            </Flex>
          )}
          <InputGroup size={'sm'} w={['100%', '220px', '240px']}>
            <InputLeftElement h={'36px'} pointerEvents={'none'}>
              <MyIcon name={'common/searchLight'} w={'14px'} color={'myGray.400'} />
            </InputLeftElement>
            <Input
              name={'sandbox-keyword'}
              aria-label={t('admin:ops_sandbox_search_placeholder')}
              autoComplete={'off'}
              spellCheck={false}
              maxLength={200}
              h={'36px'}
              bg={'white'}
              borderColor={'myGray.250'}
              borderRadius={'6px'}
              fontSize={'xs'}
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
              placeholder={t('admin:ops_sandbox_search_placeholder')}
            />
            {keywordInput && (
              <InputRightElement h={'36px'}>
                <IconButton
                  aria-label={t('common:Clear')}
                  size={'xs'}
                  variant={'ghost'}
                  minW={'20px'}
                  h={'20px'}
                  icon={<MyIcon name={'close'} w={'11px'} color={'myGray.400'} />}
                  onClick={() => setKeywordInput('')}
                />
              </InputRightElement>
            )}
          </InputGroup>
          {hasActiveFilters && (
            <HStack spacing={1.5} pl={[0, 1]}>
              <Text
                fontSize={'12px'}
                color={'myGray.500'}
                whiteSpace={'nowrap'}
                sx={TABULAR_NUMS_SX}
              >
                {t('admin:ops_sandbox_matched_count', { count: total })}
              </Text>
              <Button size={'xs'} variant={'grayGhost'} onClick={handleResetFilters}>
                {t('admin:ops_sandbox_reset_filters')}
              </Button>
            </HStack>
          )}
        </Flex>
      </Flex>

      <Box flex={['0 0 auto', '1 1 0']} h={['auto', 0]} minH={['auto', '420px']}>
        <FixedTableContainer
          ref={scrollContainerRef}
          h={['auto', '100%']}
          maxH={'none'}
          px={[4, 6]}
          pt={0}
          pb={4}
          footer={
            total > pageSize || pageNum > 1 ? (
              <Flex mt={3} justifyContent={'center'}>
                <Pagination />
              </Flex>
            ) : undefined
          }
        >
          <Table w={'100%'} minW={'1100px'} sx={{ tableLayout: 'fixed' }}>
            <Thead>
              <Tr>
                <Th w={'28%'} {...TH_PROPS}>
                  {t('admin:ops_sandbox_col_instance')}
                </Th>
                <Th w={'13%'} {...TH_PROPS}>
                  {t('admin:ops_sandbox_meta_team')}
                </Th>
                <Th w={'14%'} {...TH_PROPS}>
                  {t('common:Status')}
                </Th>
                <Th w={'22%'} {...TH_PROPS}>
                  {t('admin:ops_sandbox_col_image_storage')}
                </Th>
                <Th w={'12%'} {...TH_PROPS}>
                  {t('admin:ops_sandbox_meta_last_active')}
                </Th>
                <Th w={'11%'} {...TH_PROPS} pl={2} pr={4} textAlign={'right'}>
                  {t('admin:actions')}
                </Th>
              </Tr>
            </Thead>
            <Tbody
              fontSize={'sm'}
              opacity={!isArchiveWatching && listLoading && instances.length > 0 ? 0.65 : 1}
              transition={'opacity 150ms ease'}
            >
              {listLoading && instances.length === 0
                ? Array.from({ length: 6 }, (_, rowIdx) => (
                    <Tr key={`sk-${rowIdx}`}>
                      {SKELETON_COL_WIDTHS.map((widths, colIdx) => (
                        <Td key={colIdx} px={4} py={2.5}>
                          <Skeleton
                            h={widths.length === 1 ? '22px' : '15px'}
                            w={widths[0]}
                            borderRadius={'xs'}
                          />
                          {widths[1] && (
                            <Skeleton h={'13px'} w={widths[1]} mt={1.5} borderRadius={'xs'} />
                          )}
                        </Td>
                      ))}
                      <Td pl={2} pr={4} py={2.5} textAlign={'right'}>
                        <HStack spacing={1} justifyContent={'flex-end'}>
                          <Skeleton h={'28px'} w={'28px'} borderRadius={'6px'} />
                          <Skeleton h={'28px'} w={'28px'} borderRadius={'6px'} />
                        </HStack>
                      </Td>
                    </Tr>
                  ))
                : instances.map((item) => {
                    const imageFull = item.image?.trim();
                    const imageShort = formatShortImageTag(imageFull);
                    const isSelected = detailTarget?.sandboxId === item.sandboxId;
                    const isErrorRow = Boolean(item.operation?.error || item.operation?.isStale);
                    const staleMinutes = item.operation?.isStale
                      ? getElapsedMinutes(
                          item.operation.heartbeatAt || item.operation.startedAt,
                          lastUpdatedAt
                        )
                      : null;
                    const pendingSyncAction = actionLoadingBySandbox[item.sandboxId];
                    const isArchiving = archivingSandboxIds.has(item.sandboxId);
                    const isRowBusy = Boolean(pendingSyncAction) || isArchiving;
                    const storageSummary =
                      [
                        item.claimName && t('admin:ops_sandbox_storage_warm'),
                        item.archive &&
                          t('admin:ops_sandbox_storage_archived', {
                            size: formatBytes(item.archive.sizeBytes)
                          })
                      ]
                        .filter(Boolean)
                        .join(' · ') || '-';
                    const storageTooltip = [
                      item.claimName && `${t('admin:ops_sandbox_meta_claim')}: ${item.claimName}`,
                      item.archive &&
                        `${t('admin:ops_sandbox_meta_archive')}: ${formatBytes(item.archive.sizeBytes)} (${formatDateTime(item.archive.archivedAt)})`
                    ]
                      .filter(Boolean)
                      .join('\n');
                    const opSublineText = item.operation
                      ? item.operation.error ||
                        (item.operation.isStale && staleMinutes
                          ? t('admin:ops_sandbox_op_stale_phase', {
                              minutes: staleMinutes,
                              phase: item.operation.phase
                            })
                          : item.operation.phase)
                      : '';
                    const rowActions: Array<{
                      action: SandboxOpsRowActionType;
                      label: string;
                      icon: IconNameType;
                      danger?: boolean;
                    }> = [
                      ...(item.status === 'running'
                        ? [
                            {
                              action: 'stop' as const,
                              label: t('admin:ops_sandbox_action_stop'),
                              icon: 'common/pause' as const
                            }
                          ]
                        : []),
                      ...(item.status === 'running' || item.status === 'stopped'
                        ? [
                            {
                              action: 'archive' as const,
                              label: t('admin:ops_sandbox_action_archive'),
                              icon: 'common/archive' as const
                            }
                          ]
                        : []),
                      {
                        action: 'delete',
                        label: t('common:Delete'),
                        icon: 'common/trash',
                        danger: true
                      }
                    ];
                    const openDetail = () => setDetailTarget({ sandboxId: item.sandboxId, item });

                    return (
                      <Tr
                        key={item.sandboxId}
                        cursor={'pointer'}
                        bg={isSelected ? 'primary.50' : isErrorRow ? 'red.25' : 'white'}
                        transition={FAST_TRANSITION}
                        _hover={{
                          bg: isSelected ? 'primary.50' : isErrorRow ? 'red.50' : 'myGray.50'
                        }}
                        sx={{
                          '&:hover .sandbox-copy-btn, &:focus-within .sandbox-copy-btn': {
                            opacity: 1
                          }
                        }}
                        onClick={openDetail}
                      >
                        <Td px={4} py={2.5}>
                          <Flex alignItems={'center'} gap={1.5} minW={0}>
                            <EllipsisText
                              as={'button'}
                              type={'button'}
                              display={'block'}
                              maxW={'100%'}
                              textAlign={'left'}
                              fontSize={'13px'}
                              fontWeight={'500'}
                              color={item.sourceDeleted ? 'myGray.500' : 'myGray.900'}
                              borderRadius={'xs'}
                              _focusVisible={FOCUS_VISIBLE_SX}
                              onClick={(e) => {
                                e.stopPropagation();
                                openDetail();
                              }}
                              text={item.sourceName || item.sourceId}
                            />
                            {item.sourceDeleted && (
                              <Text
                                fontSize={'11px'}
                                color={'red.600'}
                                flexShrink={0}
                                whiteSpace={'nowrap'}
                              >
                                · {t('admin:ops_sandbox_source_deleted_short')}
                              </Text>
                            )}
                          </Flex>
                          <Flex alignItems={'center'} gap={1} mt={0.5} minW={0}>
                            <Text
                              fontSize={'12px'}
                              color={'myGray.500'}
                              flexShrink={0}
                              whiteSpace={'nowrap'}
                            >
                              {t(SANDBOX_SOURCE_LABEL_KEY_MAP[item.sourceType])}
                            </Text>
                            <Text fontSize={'12px'} color={'myGray.300'} flexShrink={0}>
                              ·
                            </Text>
                            <EllipsisText
                              fontSize={'12px'}
                              fontFamily={'mono'}
                              color={'myGray.500'}
                              className={'notranslate'}
                              text={item.sandboxId}
                            />
                            <CopyIconButton
                              className={'sandbox-copy-btn'}
                              value={item.sandboxId}
                              label={t('admin:ops_sandbox_action_copy_id')}
                              boxSize={'18px'}
                              iconSize={'12px'}
                              opacity={0}
                              _focusVisible={{ opacity: 1, ...FOCUS_VISIBLE_SX }}
                              stopPropagation
                            />
                          </Flex>
                        </Td>

                        <Td px={4} py={2.5}>
                          <EllipsisText
                            fontSize={'13px'}
                            color={'myGray.800'}
                            tooltipDisabled={!item.teamName && !item.teamId}
                            text={item.teamName || item.teamId || '-'}
                          />
                          <EllipsisText
                            mt={0.5}
                            fontSize={'12px'}
                            color={'myGray.500'}
                            tooltipDisabled={!item.userName && !item.userId}
                            text={item.userName || item.userId || '-'}
                          />
                        </Td>

                        <Td px={4} py={2.5}>
                          <MyTag
                            colorSchema={getSandboxStatusColor(item.status)}
                            type={'fill'}
                            showDot
                            DotStyles={{ flexShrink: 0 }}
                            py={1}
                            px={2}
                            fontSize={'12px'}
                          >
                            {t(SANDBOX_STATUS_LABEL_KEY_MAP[item.status])}
                          </MyTag>
                          {item.operation && (
                            <EllipsisText
                              mt={0.5}
                              fontSize={'11px'}
                              fontFamily={item.operation.error ? undefined : 'mono'}
                              color={isErrorRow ? 'red.600' : 'myGray.500'}
                              className={
                                item.operation.error || (item.operation.isStale && staleMinutes)
                                  ? undefined
                                  : 'notranslate'
                              }
                              sx={TABULAR_NUMS_SX}
                              text={opSublineText}
                            />
                          )}
                        </Td>

                        <Td px={4} py={2.5}>
                          <Flex alignItems={'center'} gap={1.5} minW={0}>
                            <EllipsisText
                              fontSize={'12px'}
                              fontFamily={'mono'}
                              color={'myGray.800'}
                              className={'notranslate'}
                              text={imageShort}
                              tooltip={imageFull}
                              showOnlyWhenOverflow={!imageFull || imageFull === imageShort}
                              tooltipDisabled={!imageFull}
                            />
                            {item.isOutdatedImage && (
                              <Text
                                flexShrink={0}
                                fontSize={'11px'}
                                fontWeight={'500'}
                                color={'yellow.700'}
                                whiteSpace={'nowrap'}
                              >
                                · {t('admin:ops_sandbox_outdated_image_tag')}
                              </Text>
                            )}
                          </Flex>
                          <EllipsisText
                            mt={0.5}
                            fontSize={'12px'}
                            color={'myGray.500'}
                            sx={TABULAR_NUMS_SX}
                            text={storageSummary}
                            tooltip={storageTooltip || undefined}
                            showOnlyWhenOverflow={!storageTooltip}
                            tooltipDisabled={!storageTooltip}
                          />
                        </Td>

                        <Td px={4} py={2.5} sx={TABULAR_NUMS_SX}>
                          <MyTooltip
                            label={`${t('admin:ops_sandbox_meta_last_active')}: ${formatDateTime(item.lastActiveAt)}\n${t('admin:created_at')}: ${formatDateTime(item.createdAt)}`}
                          >
                            <Box>
                              <Text fontSize={'13px'} color={'myGray.800'} whiteSpace={'nowrap'}>
                                {formatRelativeTime({
                                  iso: item.lastActiveAt,
                                  nowMs: lastUpdatedAt,
                                  t
                                })}
                              </Text>
                              <Text
                                mt={0.5}
                                fontSize={'12px'}
                                color={'myGray.500'}
                                whiteSpace={'nowrap'}
                              >
                                {t('admin:ops_sandbox_created_short', {
                                  date: formatShortDate(item.createdAt, lastUpdatedAt)
                                })}
                              </Text>
                            </Box>
                          </MyTooltip>
                        </Td>

                        <Td
                          pl={2}
                          pr={4}
                          py={2.5}
                          textAlign={'right'}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <HStack spacing={1} justifyContent={'flex-end'}>
                            {rowActions.map(({ action, label, icon, danger }) => (
                              <MyTooltip
                                key={action}
                                label={label}
                                shouldWrapChildren={false}
                                placement={'bottom'}
                                offset={[0, 8]}
                              >
                                <IconButton
                                  aria-label={label}
                                  size={'xs'}
                                  w={'28px'}
                                  h={'28px'}
                                  minW={'28px'}
                                  variant={'ghost'}
                                  borderRadius={'6px'}
                                  color={'myGray.500'}
                                  transition={FAST_TRANSITION}
                                  _hover={
                                    danger
                                      ? { bg: 'red.50', color: 'red.600' }
                                      : { bg: 'primary.50', color: 'primary.600' }
                                  }
                                  _focusVisible={FOCUS_VISIBLE_SX}
                                  isDisabled={isRowBusy}
                                  isLoading={
                                    action === 'archive'
                                      ? isArchiving
                                      : pendingSyncAction === action
                                  }
                                  icon={<MyIcon name={icon} w={'15px'} h={'15px'} />}
                                  onClick={() => handleTriggerAction(item.sandboxId, action)}
                                />
                              </MyTooltip>
                            ))}
                          </HStack>
                        </Td>
                      </Tr>
                    );
                  })}
            </Tbody>
          </Table>

          {!listLoading && instances.length === 0 && (
            <EmptyTip
              mt={0}
              py={16}
              iconSize={'44px'}
              text={
                <VStack spacing={2} whiteSpace={'normal'}>
                  <Text fontSize={'sm'} color={'myGray.500'}>
                    {hasActiveFilters
                      ? t('admin:ops_sandbox_empty_filtered')
                      : t('admin:ops_sandbox_empty')}
                  </Text>
                  {hasActiveFilters && (
                    <Button size={'xs'} variant={'whiteBase'} mt={1} onClick={handleResetFilters}>
                      {t('admin:ops_sandbox_reset_filters')}
                    </Button>
                  )}
                </VStack>
              }
            />
          )}
        </FixedTableContainer>
      </Box>

      {detailTarget && (
        <InstanceDetailDrawer
          key={detailTarget.sandboxId}
          sandboxId={detailTarget.sandboxId}
          fallbackItem={detailTarget.item}
          refreshSignal={detailRefreshSignal}
          pendingAction={actionLoadingBySandbox[detailTarget.sandboxId]}
          isArchiving={archivingSandboxIds.has(detailTarget.sandboxId)}
          nowMs={lastUpdatedAt}
          onClose={() => setDetailTarget(undefined)}
          onTriggerAction={handleTriggerAction}
        />
      )}

      <ConfirmModal />

      {batchArchiveModalOpen && (
        <BatchArchiveModal
          stoppedCount={stoppedCount}
          runningCount={runningCount}
          onClose={() => setBatchArchiveModalOpen(false)}
          onRefresh={handleRefreshAll}
          onDispatched={(run) => {
            pushArchiveWatch({ runId: run.runId, scope: 'batch', run });
            refreshVisibleData();
          }}
        />
      )}
    </BoxPageRoot>
  );
}
