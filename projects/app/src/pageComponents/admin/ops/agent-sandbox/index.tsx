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
import { getErrText } from '@fastgpt/global/common/error/utils';
import { MAX_OPS_EVENT_KEYWORD_LENGTH } from '@fastgpt/global/common/opsEvent/constants';
import type { OpsEventTimeRange } from '@fastgpt/global/common/opsEvent/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  AgentSandboxOpsActionType,
  AgentSandboxOpsEventItem,
  AgentSandboxOpsInstanceItem,
  AgentSandboxOpsStatusFilter
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import type {
  SandboxArchiveRun,
  SandboxErrorCategory,
  SandboxEventOperation,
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
import EventsSection from './EventsSection';
import InstanceDetailDrawer from './InstanceDetailDrawer';
import BatchArchiveModal from './BatchArchiveModal';
import {
  CopyIconButton,
  EllipsisText,
  FILTER_WRAP_PROPS,
  SelectedFilterChip,
  TH_PROPS
} from './components';
import {
  type ArchiveRunWatch,
  buildArchiveRunTerminalToast,
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatBytes,
  formatCompactCount,
  formatDateTime,
  formatRelativeTime,
  formatShortImageTag,
  getElapsedMinutes,
  getOpenSandboxRuntimeLabel,
  getSandboxOpsAllowedActions,
  getSandboxSourceLabelKey,
  getSandboxStatusColor,
  getSandboxStatusLabelKey,
  isNotFoundError,
  resolveEventsRangeForTimestamp,
  SANDBOX_SOURCE_LABEL_KEY_MAP,
  SANDBOX_STATUS_LABEL_KEY_MAP,
  type SandboxOpsRowActionType,
  type SelectedSandboxTeam,
  TABULAR_NUMS_SX
} from './utils';

type ActiveOpsView = 'instances' | 'events';
type StatusTabValue = 'all' | SandboxStableStatusType | 'transitional';
type TransitionalSubStatus = 'all' | Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
type SourceSelectValue = SandboxSourceType | 'all';
type IssueFilterValue = 'all' | 'error' | 'outdated';
type DetailDrawerTarget = {
  sandboxId?: string;
  item?: AgentSandboxOpsInstanceItem;
  focusedEvent?: AgentSandboxOpsEventItem;
};

const SKELETON_COL_WIDTHS = [['72%', '56%'], ['68%', '48%'], ['64px'], ['64%'], ['56px']] as const;
const ARCHIVE_RUN_POLL_INTERVAL_MS = 3_000;
const ARCHIVE_RUN_POLL_MAX_ERRORS = 3;

/** 运维看板 → Agent 沙盒工作台（社区版与商业版统一开放）。 */
export default function AgentSandboxOpsPage(): JSX.Element {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const [activeView, setActiveView] = useState<ActiveOpsView>('instances');
  const [statusTab, setStatusTab] = useState<StatusTabValue>('all');
  const [transitionalSubStatus, setTransitionalSubStatus] = useState<TransitionalSubStatus>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceSelectValue>('all');
  const [issueFilter, setIssueFilter] = useState<IssueFilterValue>('all');
  const [keywordInput, setKeywordInput] = useState('');
  const debouncedKeyword = useDebounce(keywordInput.trim(), { wait: 300 });
  const [selectedTeam, setSelectedTeam] = useState<SelectedSandboxTeam | undefined>();
  const [eventsRange, setEventsRange] = useState<OpsEventTimeRange>('24h');
  const [eventsErrorCategory, setEventsErrorCategory] = useState<'all' | SandboxErrorCategory>(
    'all'
  );
  const [eventsOperation, setEventsOperation] = useState<'all' | SandboxEventOperation>('all');
  const [eventsKeywordInput, setEventsKeywordInput] = useState('');
  const [eventsSandboxIdFilter, setEventsSandboxIdFilter] = useState<string | undefined>();
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsRefreshSignal, setEventsRefreshSignal] = useState(0);
  const [nowMs, setNowMs] = useState<number | undefined>();

  const [detailTarget, setDetailTarget] = useState<DetailDrawerTarget | undefined>();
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
    onChange: () => setNowMs(Date.now())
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
    onSuccess: () => setNowMs(Date.now())
  });

  const refreshVisibleData = useCallback(
    (targetSandboxId?: string) => {
      triggerOverviewRefresh();
      void refreshList(pageNumRef.current);
      setEventsRefreshSignal((prev) => prev + 1);
      if (
        detailTargetRef.current?.sandboxId &&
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

  // 从顶部第 4 张概览卡点击异常过渡态/旧镜像时：在事件视图自动切回实例视图并激活对应筛选；已在实例视图则保持切换开关语义。
  const handleToggleOverviewIssue = useCallback(
    (target: 'error' | 'outdated') => {
      if (activeView !== 'instances') {
        setActiveView('instances');
        handleIssueFilterChange(target);
        return;
      }
      handleIssueFilterChange(issueFilter === target ? 'all' : target);
    },
    [activeView, handleIssueFilterChange, issueFilter]
  );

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
    if (activeView === 'events') {
      setEventsRefreshSignal((prev) => prev + 1);
    } else {
      void refreshList(pageNumRef.current);
    }
  }, [activeView, refreshList, triggerOverviewRefresh]);

  const handleEventsUpdated = useCallback(() => {
    setNowMs(Date.now());
  }, []);

  const handleClearSelectedTeam = useCallback(() => {
    setSelectedTeam(undefined);
  }, []);

  const handleClearEventsSandboxId = useCallback(() => {
    setEventsSandboxIdFilter(undefined);
  }, []);

  const handleOpenEventDetail = useCallback((event: AgentSandboxOpsEventItem) => {
    setDetailTarget({ sandboxId: event.sandboxId, focusedEvent: event });
  }, []);

  const handleViewAllEventsForSandbox = useCallback(
    (sandboxId: string, oldestEventCreatedAt?: string) => {
      setDetailTarget(undefined);
      setActiveView('events');
      setEventsSandboxIdFilter(sandboxId);
      setEventsErrorCategory('all');
      setEventsOperation('all');
      setEventsKeywordInput('');
      setSelectedTeam(undefined);
      if (oldestEventCreatedAt) {
        setEventsRange((prev) =>
          resolveEventsRangeForTimestamp({
            iso: oldestEventCreatedAt,
            currentRange: prev
          })
        );
      }
    },
    []
  );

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
        } else if (res.outcome === 'completed') {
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
        } else {
          // 跨版本未知 outcome 不误判为已完成或关闭详情抽屉，保留抽屉并刷新最新状态
          toast({
            status: 'warning',
            title: t('common:UnKnow')
          });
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

  const viewTabs = useMemo(() => {
    const recentTotal = overview?.recentEvents24hCount;
    return [
      {
        value: 'instances' as const,
        title: t('admin:ops_sandbox_view_instances'),
        badge:
          overview?.statusCounts.total !== undefined ? (
            <Text
              as={'span'}
              fontSize={'12px'}
              color={activeView === 'instances' ? 'primary.600' : 'myGray.500'}
              fontWeight={'500'}
            >
              {formatCompactCount(overview.statusCounts.total)}
            </Text>
          ) : null
      },
      {
        value: 'events' as const,
        title: t('admin:ops_sandbox_view_events'),
        badge:
          recentTotal !== undefined ? (
            <Text
              as={'span'}
              fontSize={'12px'}
              color={activeView === 'events' ? 'primary.600' : 'myGray.500'}
              fontWeight={'500'}
            >
              {formatCompactCount(recentTotal)}
            </Text>
          ) : null
      }
    ];
  }, [activeView, overview, t]);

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
        <HStack spacing={1} sx={TABULAR_NUMS_SX}>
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
    ? getOpenSandboxRuntimeLabel(overview.config.runtime, t)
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
          {activeBatchWatch && (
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
          )}
          {activeView === 'instances' && (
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
          )}
          <Button
            size={'sm'}
            variant={'whiteBase'}
            isLoading={
              !isArchiveWatching &&
              (overviewLoading || (activeView === 'events' ? eventsLoading : listLoading))
            }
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
        activeView={activeView}
        onlyError={onlyError}
        onlyOutdatedImage={onlyOutdatedImage}
        selectedTeamId={selectedTeam?.teamId}
        onRetry={triggerOverviewRefresh}
        onToggleOnlyError={() => handleToggleOverviewIssue('error')}
        onToggleOnlyOutdatedImage={() => handleToggleOverviewIssue('outdated')}
        onSelectTeam={(team) =>
          setSelectedTeam((prev) => (prev?.teamId === team.teamId ? undefined : team))
        }
      />

      <Flex
        flexShrink={0}
        mx={[4, 6]}
        pt={4}
        borderBottom={'1px solid'}
        borderColor={'myGray.200'}
        alignItems={'center'}
        justifyContent={'space-between'}
        gap={3}
        flexWrap={'wrap'}
      >
        <HStack role={'tablist'} spacing={6} alignItems={'stretch'} flexShrink={0}>
          {viewTabs.map((tab) => {
            const isActive = activeView === tab.value;
            return (
              <Box
                key={tab.value}
                as={'button'}
                type={'button'}
                role={'tab'}
                aria-selected={isActive}
                display={'inline-flex'}
                alignItems={'center'}
                gap={1.5}
                h={'38px'}
                pb={2}
                mb={'-1px'}
                borderBottom={'2px solid'}
                borderColor={isActive ? 'primary.600' : 'transparent'}
                color={isActive ? 'primary.600' : 'myGray.600'}
                fontSize={'14px'}
                fontWeight={isActive ? '600' : '500'}
                whiteSpace={'nowrap'}
                transition={FAST_TRANSITION}
                _hover={{ color: isActive ? 'primary.600' : 'myGray.900' }}
                _focusVisible={FOCUS_VISIBLE_SX}
                sx={TABULAR_NUMS_SX}
                onClick={() => setActiveView(tab.value)}
              >
                <span>{tab.title}</span>
                {tab.badge}
              </Box>
            );
          })}
        </HStack>
      </Flex>

      {activeView === 'events' ? (
        <EventsSection
          range={eventsRange}
          errorCategory={eventsErrorCategory}
          operation={eventsOperation}
          keywordInput={eventsKeywordInput}
          selectedTeam={selectedTeam}
          selectedSandboxIdFilter={eventsSandboxIdFilter}
          selectedEventId={detailTarget?.focusedEvent?.id}
          refreshSignal={eventsRefreshSignal}
          nowMs={nowMs}
          onRangeChange={setEventsRange}
          onErrorCategoryChange={setEventsErrorCategory}
          onOperationChange={setEventsOperation}
          onKeywordInputChange={setEventsKeywordInput}
          onClearTeam={handleClearSelectedTeam}
          onClearSandboxIdFilter={handleClearEventsSandboxId}
          onOpenEventDetail={handleOpenEventDetail}
          onUpdated={handleEventsUpdated}
          onLoadingChange={setEventsLoading}
        />
      ) : (
        <>
          <Flex flexShrink={0} px={[4, 6]} py={3} alignItems={'center'} gap={2} flexWrap={'wrap'}>
            <FillRowTabs<StatusTabValue>
              list={statusTabs}
              value={statusTab}
              onChange={handleStatusTabChange}
              outerHeight={'36px'}
              itemHeight={'30px'}
              px={2}
              labelSize={'xs'}
              flexShrink={0}
              sx={{ '& > button': { flex: '0 0 auto' } }}
            />
            {statusTab === 'transitional' && (
              <Box {...FILTER_WRAP_PROPS}>
                <SingleSelectFilter
                  title={t('admin:ops_sandbox_filter_phase')}
                  value={transitionalSubStatus}
                  options={transitionalSubOptions}
                  maxW={'200px'}
                  onChange={setTransitionalSubStatus}
                />
              </Box>
            )}
            <Box {...FILTER_WRAP_PROPS}>
              <SingleSelectFilter
                title={t('admin:ops_sandbox_filter_source')}
                value={sourceFilter}
                options={sourceOptions}
                maxW={'210px'}
                onChange={setSourceFilter}
              />
            </Box>
            <Box {...FILTER_WRAP_PROPS}>
              <SingleSelectFilter
                title={t('admin:ops_sandbox_filter_issue')}
                value={issueFilter}
                options={issueFilterOptions}
                maxW={'210px'}
                onChange={handleIssueFilterChange}
              />
            </Box>
            {selectedTeam && (
              <SelectedFilterChip
                label={t('common:Team')}
                value={selectedTeam.teamName || selectedTeam.teamId}
                onClear={handleClearSelectedTeam}
              />
            )}
            <InputGroup
              size={'sm'}
              flex={['1 1 100%', '1 1 150px']}
              minW={['100%', '150px']}
              maxW={['100%', '260px']}
            >
              <InputLeftElement h={'36px'} pointerEvents={'none'}>
                <MyIcon name={'common/searchLight'} w={'14px'} color={'myGray.400'} />
              </InputLeftElement>
              <Input
                name={'sandbox-keyword'}
                aria-label={t('admin:ops_sandbox_search_placeholder')}
                autoComplete={'off'}
                spellCheck={false}
                maxLength={MAX_OPS_EVENT_KEYWORD_LENGTH}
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
              <Button size={'xs'} variant={'grayGhost'} flexShrink={0} onClick={handleResetFilters}>
                {t('admin:ops_sandbox_reset_filters')}
              </Button>
            )}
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
              <Table w={'100%'} minW={'840px'} sx={{ tableLayout: 'fixed' }}>
                <Thead>
                  <Tr>
                    <Th w={'26%'} {...TH_PROPS} pl={4}>
                      {t('admin:ops_sandbox_col_instance')}
                    </Th>
                    <Th w={'15%'} {...TH_PROPS}>
                      {t('admin:ops_sandbox_meta_team')}
                    </Th>
                    <Th w={'16%'} {...TH_PROPS}>
                      {t('common:Status')}
                    </Th>
                    <Th w={'19%'} {...TH_PROPS}>
                      {t('admin:ops_sandbox_meta_image')}
                    </Th>
                    <Th w={'12%'} {...TH_PROPS}>
                      {t('admin:ops_sandbox_meta_last_active')}
                    </Th>
                    <Th w={'12%'} {...TH_PROPS} pl={1} pr={4} textAlign={'right'}>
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
                            <Td key={colIdx} pl={colIdx === 0 ? 4 : 3} pr={3} py={2.5}>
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
                          <Td pl={1} pr={4} py={2.5} textAlign={'right'}>
                            <HStack spacing={0.5} justifyContent={'flex-end'}>
                              <Skeleton h={'28px'} w={'28px'} borderRadius={'6px'} />
                              <Skeleton h={'28px'} w={'28px'} borderRadius={'6px'} />
                            </HStack>
                          </Td>
                        </Tr>
                      ))
                    : instances.map((item) => {
                        const imageFull = item.image?.trim();
                        const imageShort = formatShortImageTag(imageFull);
                        const isSelected =
                          !detailTarget?.focusedEvent && detailTarget?.sandboxId === item.sandboxId;
                        const hasOpError = Boolean(item.operation?.error);
                        const hasOpStale = Boolean(item.operation?.isStale);
                        const staleMinutes = hasOpStale
                          ? getElapsedMinutes(
                              item.operation?.heartbeatAt || item.operation?.startedAt,
                              nowMs
                            )
                          : null;
                        const staleTooltip = staleMinutes
                          ? t('admin:ops_sandbox_incident_stale_minutes', {
                              minutes: staleMinutes
                            })
                          : t('admin:ops_sandbox_operation_stale');
                        const pendingSyncAction = actionLoadingBySandbox[item.sandboxId];
                        const isArchiving = archivingSandboxIds.has(item.sandboxId);
                        const isRowBusy = Boolean(pendingSyncAction) || isArchiving;
                        const archivedSizeText =
                          item.status === 'archived' && item.archive
                            ? formatBytes(item.archive.sizeBytes)
                            : '';
                        const archivedTooltip =
                          item.status === 'archived' && item.archive
                            ? `${t('admin:ops_sandbox_meta_archive')}: ${formatBytes(item.archive.sizeBytes)} (${formatDateTime(item.archive.archivedAt)})`
                            : '';
                        const { canStop, canArchive, canDelete } =
                          getSandboxOpsAllowedActions(item);
                        const rowActions: Array<{
                          action: SandboxOpsRowActionType;
                          label: string;
                          icon: IconNameType;
                          danger?: boolean;
                        }> = [
                          ...(canStop
                            ? [
                                {
                                  action: 'stop' as const,
                                  label: t('admin:ops_sandbox_action_stop'),
                                  icon: 'common/pause' as const
                                }
                              ]
                            : []),
                          ...(canArchive
                            ? [
                                {
                                  action: 'archive' as const,
                                  label: t('admin:ops_sandbox_action_archive'),
                                  icon: 'common/archive' as const
                                }
                              ]
                            : []),
                          ...(canDelete
                            ? [
                                {
                                  action: 'delete' as const,
                                  label: t('common:Delete'),
                                  icon: 'common/trash' as const,
                                  danger: true
                                }
                              ]
                            : [])
                        ];
                        const openDetail = () =>
                          setDetailTarget({ sandboxId: item.sandboxId, item });

                        return (
                          <Tr
                            key={item.sandboxId}
                            cursor={'pointer'}
                            bg={isSelected ? 'primary.50' : 'white'}
                            transition={FAST_TRANSITION}
                            _hover={{
                              bg: isSelected ? 'primary.50' : 'myGray.50'
                            }}
                            sx={{
                              '&:hover .sandbox-copy-btn, &:focus-within .sandbox-copy-btn': {
                                opacity: 1
                              }
                            }}
                            onClick={openDetail}
                          >
                            <Td pl={4} pr={3} py={2.5}>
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
                                  {t(getSandboxSourceLabelKey(item.sourceType))}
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

                            <Td px={3} py={2.5}>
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

                            <Td px={3} py={2.5}>
                              <Flex alignItems={'center'} gap={1} minW={0}>
                                <MyTag
                                  colorSchema={getSandboxStatusColor(item.status)}
                                  type={'fill'}
                                  showDot
                                  DotStyles={{ flexShrink: 0 }}
                                  py={1}
                                  px={2}
                                  fontSize={'12px'}
                                  flexShrink={0}
                                >
                                  {t(getSandboxStatusLabelKey(item.status))}
                                </MyTag>
                                {hasOpError ? (
                                  <Text
                                    fontSize={'11px'}
                                    fontWeight={'500'}
                                    color={'red.600'}
                                    whiteSpace={'nowrap'}
                                    flexShrink={0}
                                  >
                                    · {t('admin:ops_sandbox_status_error_short')}
                                  </Text>
                                ) : hasOpStale ? (
                                  <MyTooltip label={staleTooltip} shouldWrapChildren={false}>
                                    <Text
                                      as={'span'}
                                      fontSize={'11px'}
                                      fontWeight={'500'}
                                      color={'red.600'}
                                      whiteSpace={'nowrap'}
                                      flexShrink={0}
                                    >
                                      · {t('admin:ops_sandbox_status_stale_short')}
                                    </Text>
                                  </MyTooltip>
                                ) : null}
                              </Flex>
                            </Td>

                            <Td px={3} py={2.5}>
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
                                {archivedSizeText && (
                                  <MyTooltip label={archivedTooltip} shouldWrapChildren={false}>
                                    <Text
                                      as={'span'}
                                      flexShrink={0}
                                      fontSize={'11px'}
                                      color={'myGray.500'}
                                      whiteSpace={'nowrap'}
                                      sx={TABULAR_NUMS_SX}
                                    >
                                      · {archivedSizeText}
                                    </Text>
                                  </MyTooltip>
                                )}
                              </Flex>
                            </Td>

                            <Td px={3} py={2.5} sx={TABULAR_NUMS_SX}>
                              <MyTooltip
                                label={`${t('admin:ops_sandbox_meta_last_active')}: ${formatDateTime(item.lastActiveAt)}\n${t('admin:created_at')}: ${formatDateTime(item.createdAt)}`}
                                shouldWrapChildren={false}
                              >
                                <Text
                                  as={'span'}
                                  display={'block'}
                                  fontSize={'13px'}
                                  color={'myGray.800'}
                                  whiteSpace={'nowrap'}
                                >
                                  {formatRelativeTime({
                                    iso: item.lastActiveAt,
                                    nowMs,
                                    t
                                  })}
                                </Text>
                              </MyTooltip>
                            </Td>

                            <Td
                              pl={1}
                              pr={4}
                              py={2.5}
                              textAlign={'right'}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <HStack spacing={0.5} justifyContent={'flex-end'}>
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
                        <Button
                          size={'xs'}
                          variant={'whiteBase'}
                          mt={1}
                          onClick={handleResetFilters}
                        >
                          {t('admin:ops_sandbox_reset_filters')}
                        </Button>
                      )}
                    </VStack>
                  }
                />
              )}
            </FixedTableContainer>
          </Box>
        </>
      )}

      {detailTarget && (
        <InstanceDetailDrawer
          key={
            detailTarget.focusedEvent
              ? `event:${detailTarget.focusedEvent.id}`
              : `instance:${detailTarget.sandboxId}`
          }
          sandboxId={detailTarget.sandboxId}
          fallbackItem={detailTarget.item}
          focusedEvent={detailTarget.focusedEvent}
          activeSandboxIdFilter={eventsSandboxIdFilter}
          refreshSignal={detailRefreshSignal}
          pendingAction={
            detailTarget.sandboxId ? actionLoadingBySandbox[detailTarget.sandboxId] : undefined
          }
          isArchiving={
            detailTarget.sandboxId ? archivingSandboxIds.has(detailTarget.sandboxId) : false
          }
          nowMs={nowMs}
          onClose={() => setDetailTarget(undefined)}
          onTriggerAction={handleTriggerAction}
          onViewAllEvents={handleViewAllEventsForSandbox}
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
