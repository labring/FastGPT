'use client';
import PaginationFooter from '@fastgpt/web/components/common/Pagination/Footer';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  Drawer,
  DrawerBody,
  DrawerCloseButton,
  DrawerContent,
  DrawerOverlay,
  Flex,
  Grid,
  HStack,
  Skeleton,
  Text,
  VStack
} from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  OPS_QUEUE_DEFAULT_PAGE_SIZE,
  OPS_QUEUE_MAX_PAGE_SIZE,
  type OpsQueueJobState,
  type OpsQueueName
} from '@fastgpt/global/common/opsQueue/constants';
import type {
  OpsQueueJobMetaField,
  OpsQueueJobTargetRef
} from '@fastgpt/global/common/opsQueue/type';
import type {
  AdminOpsQueueEventItem,
  AdminOpsQueueJobItem,
  AdminOpsQueueSchedulerItem,
  AdminOpsQueueSummaryItem
} from '@fastgpt/global/openapi/admin/ops/queue';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import {
  getAdminOpsQueueEvents,
  getAdminOpsQueueJobs,
  getAdminOpsQueueSchedulers
} from '@/web/admin/ops/queueOpsApi';
import {
  CopyIconButton,
  EllipsisText,
  ErrorBanner,
  EventLevelDot,
  NeutralTag,
  QueueStatusDot,
  SURFACE_CARD_PROPS
} from './components';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatCompactCount,
  formatDateTime,
  formatDurationMs,
  formatQueueWaitMs,
  formatRelativeTime,
  getQueueErrorCategoryLabelKey,
  getQueueEventOperationLabelKey,
  getQueueLagLevel,
  getQueueNameLabelKey,
  getQueueRefTypeLabelKey,
  getQueueRowSeverity,
  type QueueDrawerTab,
  TABULAR_NUMS_SX
} from './utils';

type QueueDetailDrawerProps = {
  queueName: OpsQueueName;
  queueSummary?: AdminOpsQueueSummaryItem;
  activeTab: QueueDrawerTab;
  nowMs?: number;
  onTabChange: (tab: QueueDrawerTab) => void;
  onClose: () => void;
  onRefreshOverview: () => void;
  onOpenEventDetail: (event: AdminOpsQueueEventItem) => void;
};

const DRAWER_PAGE_OPTIONS = [10, 20, 50] as const;

const DRAWER_TABS: Array<{
  value: QueueDrawerTab;
  labelKey:
    | 'admin:ops_queue_tab_failed'
    | 'admin:ops_queue_tab_waiting'
    | 'admin:ops_queue_tab_active'
    | 'admin:ops_queue_tab_delayed'
    | 'admin:ops_queue_tab_schedulers'
    | 'admin:ops_queue_tab_events';
}> = [
  { value: 'failed', labelKey: 'admin:ops_queue_tab_failed' },
  { value: 'waiting', labelKey: 'admin:ops_queue_tab_waiting' },
  { value: 'active', labelKey: 'admin:ops_queue_tab_active' },
  { value: 'delayed', labelKey: 'admin:ops_queue_tab_delayed' },
  { value: 'schedulers', labelKey: 'admin:ops_queue_tab_schedulers' },
  { value: 'events', labelKey: 'admin:ops_queue_tab_events' }
];

/** 卡片底部结构化键值行（左固定 88px 柔和标签，右清晰内容与可选复制）。 */
const CardMetaRow = ({
  label,
  value,
  subValue,
  deleted,
  copyValue,
  copyLabel,
  mono = false
}: {
  label: string;
  value: string;
  subValue?: string;
  deleted?: boolean;
  copyValue?: string;
  copyLabel?: string;
  mono?: boolean;
}) => {
  const { t } = useSafeTranslation();
  return (
    <Grid
      templateColumns={'88px minmax(0, 1fr)'}
      columnGap={3}
      alignItems={'center'}
      minH={'22px'}
      sx={TABULAR_NUMS_SX}
    >
      <EllipsisText fontSize={'12px'} color={'myGray.600'} text={label} />
      <Flex alignItems={'center'} justifyContent={'space-between'} gap={2} minW={0}>
        <HStack spacing={1.5} minW={0} flex={1}>
          <EllipsisText
            fontSize={'12px'}
            fontWeight={mono ? '400' : '500'}
            fontFamily={mono ? 'mono' : undefined}
            color={deleted ? 'myGray.500' : 'myGray.900'}
            className={mono ? 'notranslate' : undefined}
            text={value}
          />
          {deleted && <NeutralTag>{t('admin:ops_queue_badge_deleted')}</NeutralTag>}
        </HStack>
        {(subValue || copyValue) && (
          <HStack spacing={1} flexShrink={0}>
            {subValue && (
              <EllipsisText
                maxW={'150px'}
                fontSize={'11px'}
                fontFamily={'mono'}
                color={'myGray.500'}
                className={'notranslate'}
                text={subValue}
              />
            )}
            {copyValue && (
              <CopyIconButton
                value={copyValue}
                label={copyLabel}
                boxSize={'18px'}
                iconSize={'11px'}
              />
            )}
          </HStack>
        )}
      </Flex>
    </Grid>
  );
};

const CardContextFooter = ({
  refs,
  meta,
  extraRows
}: {
  refs: readonly OpsQueueJobTargetRef[];
  meta: readonly OpsQueueJobMetaField[];
  extraRows?: Array<{
    key: string;
    label: string;
    value: string;
    copyValue?: string;
    copyLabel?: string;
    mono?: boolean;
  }>;
}) => {
  const { t } = useSafeTranslation();
  const hasRows = refs.length > 0 || meta.length > 0 || (extraRows?.length ?? 0) > 0;
  if (!hasRows) return null;

  return (
    <VStack
      align={'stretch'}
      spacing={2}
      px={4}
      py={3}
      bg={'myGray.25'}
      borderTop={'1px solid'}
      borderColor={'myGray.150'}
    >
      {refs.map((refItem, idx) => (
        <CardMetaRow
          key={`ref:${refItem.type}:${refItem.id}:${idx}`}
          label={t(getQueueRefTypeLabelKey(refItem.type))}
          value={refItem.name || refItem.id}
          subValue={refItem.name ? refItem.id : undefined}
          deleted={refItem.deleted}
          copyValue={refItem.id}
          copyLabel={t('common:Copy')}
          mono={!refItem.name}
        />
      ))}
      {meta.map((entry, idx) => (
        <CardMetaRow key={`meta:${entry.key}:${idx}`} label={entry.key} value={entry.value} mono />
      ))}
      {extraRows?.map((row) => (
        <CardMetaRow
          key={row.key}
          label={row.label}
          value={row.value}
          copyValue={row.copyValue}
          copyLabel={row.copyLabel}
          mono={row.mono}
        />
      ))}
    </VStack>
  );
};

const JobCard = ({ job, state }: { job: AdminOpsQueueJobItem; state: OpsQueueJobState }) => {
  const { t } = useSafeTranslation();
  const [stackOpen, setStackOpen] = useState(false);

  const primaryTime = (() => {
    if (state === 'failed' && job.finishedOn) {
      return { label: t('admin:ops_queue_job_finished_at'), value: formatDateTime(job.finishedOn) };
    }
    if (state === 'delayed' && job.delayUntil) {
      return { label: t('admin:ops_queue_job_delay_until'), value: formatDateTime(job.delayUntil) };
    }
    if (state === 'active' && job.processedOn) {
      return {
        label: t('admin:ops_queue_job_processed_at'),
        value: formatDateTime(job.processedOn)
      };
    }
    if (job.timestamp) {
      return { label: t('admin:ops_queue_job_created_at'), value: formatDateTime(job.timestamp) };
    }
    return null;
  })();

  const extraRows: Array<{
    key: string;
    label: string;
    value: string;
    copyValue?: string;
    copyLabel?: string;
    mono?: boolean;
  }> = [];

  if (job.delayMs > 0 && state !== 'delayed') {
    extraRows.push({
      key: 'delay',
      label: t('admin:ops_queue_job_delay_ms'),
      value: formatDurationMs(job.delayMs),
      mono: true
    });
  }
  if (job.repeatJobKey) {
    extraRows.push({
      key: 'scheduler',
      label: t('admin:ops_queue_job_scheduler_key'),
      value: job.repeatJobKey,
      copyValue: job.repeatJobKey,
      copyLabel: t('common:Copy'),
      mono: true
    });
  }
  if (job.traceId) {
    extraRows.push({
      key: 'trace',
      label: t('admin:ops_queue_event_detail_trace_id'),
      value: job.traceId,
      copyValue: job.traceId,
      copyLabel: t('admin:ops_queue_copy_trace_id'),
      mono: true
    });
  }

  return (
    <Box {...SURFACE_CARD_PROPS} overflow={'hidden'}>
      {/* 区段 1：任务身份 + 时间 + 重试状态 */}
      <Box px={4} pt={3.5} pb={3}>
        <Flex alignItems={'flex-start'} justifyContent={'space-between'} gap={3}>
          <Box minW={0} flex={1}>
            <EllipsisText
              fontSize={'13px'}
              fontWeight={'600'}
              color={'myGray.900'}
              text={job.name}
            />
            <Flex alignItems={'center'} gap={1} mt={0.5} minW={0}>
              <EllipsisText
                fontSize={'12px'}
                fontFamily={'mono'}
                color={'myGray.500'}
                className={'notranslate'}
                text={job.id}
              />
              <CopyIconButton
                value={job.id}
                label={t('admin:ops_queue_copy_job_id')}
                boxSize={'18px'}
                iconSize={'11px'}
              />
            </Flex>
          </Box>

          <VStack align={'flex-end'} spacing={1} flexShrink={0} sx={TABULAR_NUMS_SX}>
            <HStack spacing={1.5}>
              <NeutralTag>
                {t('admin:ops_queue_job_attempts', {
                  made: job.attemptsMade,
                  max: job.maxAttempts
                })}
              </NeutralTag>
              {job.stalledCount > 0 && (
                <NeutralTag>
                  {t('admin:ops_queue_job_stalled_count', { count: job.stalledCount })}
                </NeutralTag>
              )}
            </HStack>
            {primaryTime && primaryTime.value !== '-' && (
              <MyTooltip label={`${primaryTime.label}: ${primaryTime.value}`}>
                <Text
                  as={'span'}
                  fontSize={'11px'}
                  fontFamily={'mono'}
                  color={'myGray.500'}
                  whiteSpace={'nowrap'}
                >
                  {primaryTime.value}
                </Text>
              </MyTooltip>
            )}
          </VStack>
        </Flex>

        {/* 区段 2：脱敏失败原因与可展开堆栈 */}
        {(job.failedReason || job.stacktrace.length > 0) && (
          <Box mt={3}>
            {job.failedReason && (
              <Flex
                alignItems={'flex-start'}
                justifyContent={'space-between'}
                gap={2}
                px={3}
                py={2.5}
                borderRadius={'8px'}
                bg={'red.25'}
                border={'1px solid'}
                borderColor={'red.100'}
              >
                <Text
                  fontSize={'12px'}
                  lineHeight={'1.55'}
                  fontFamily={'mono'}
                  color={'red.700'}
                  wordBreak={'break-word'}
                  whiteSpace={'pre-wrap'}
                  className={'notranslate'}
                >
                  {job.failedReason}
                </Text>
                <CopyIconButton
                  value={job.failedReason}
                  label={t('admin:ops_queue_copy_failed_reason')}
                  boxSize={'20px'}
                  iconSize={'11px'}
                  dangerHover
                />
              </Flex>
            )}

            {job.stacktrace.length > 0 && (
              <Box mt={job.failedReason ? 2 : 0}>
                <HStack
                  as={'button'}
                  type={'button'}
                  aria-expanded={stackOpen}
                  spacing={1}
                  fontSize={'12px'}
                  fontWeight={'500'}
                  color={'myGray.500'}
                  borderRadius={'4px'}
                  px={1}
                  py={0.5}
                  ml={-1}
                  transition={FAST_TRANSITION}
                  _hover={{ color: 'myGray.900', bg: 'myGray.50' }}
                  _focusVisible={FOCUS_VISIBLE_SX}
                  onClick={() => setStackOpen((prev) => !prev)}
                >
                  <MyIcon
                    name={stackOpen ? 'core/chat/chevronDown' : 'core/chat/chevronRight'}
                    w={'13px'}
                    color={'myGray.400'}
                  />
                  <span>
                    {stackOpen
                      ? t('admin:ops_queue_hide_stacktrace')
                      : t('admin:ops_queue_show_stacktrace', { count: job.stacktrace.length })}
                  </span>
                </HStack>
                {stackOpen && (
                  <Box
                    mt={1.5}
                    p={3}
                    maxH={'240px'}
                    overflow={'auto'}
                    borderRadius={'8px'}
                    bg={'myGray.50'}
                    border={'1px solid'}
                    borderColor={'myGray.200'}
                  >
                    <Text
                      as={'pre'}
                      m={0}
                      fontSize={'11px'}
                      lineHeight={'1.6'}
                      fontFamily={'mono'}
                      color={'myGray.700'}
                      whiteSpace={'pre-wrap'}
                      wordBreak={'break-word'}
                      className={'notranslate'}
                    >
                      {job.stacktrace.join('\n\n')}
                    </Text>
                  </Box>
                )}
              </Box>
            )}
          </Box>
        )}
      </Box>

      {/* 区段 3：结构化关联资源与上下文 */}
      <CardContextFooter refs={job.refs} meta={job.meta} extraRows={extraRows} />
    </Box>
  );
};

const SchedulerCard = ({ item }: { item: AdminOpsQueueSchedulerItem }) => {
  const { t } = useSafeTranslation();
  const ruleText = item.pattern
    ? item.tz
      ? `${item.pattern} (${item.tz})`
      : item.pattern
    : item.everyMs !== undefined
      ? t('admin:ops_queue_scheduler_every', { interval: formatDurationMs(item.everyMs) })
      : '-';

  const extraRows: Array<{
    key: string;
    label: string;
    value: string;
    mono?: boolean;
  }> = [];

  if (item.nextRunAt) {
    extraRows.push({
      key: 'nextRun',
      label: t('admin:ops_queue_scheduler_next_run'),
      value: formatDateTime(item.nextRunAt),
      mono: true
    });
  }
  if (item.iterationCount !== undefined) {
    extraRows.push({
      key: 'iterations',
      label: t('admin:ops_queue_scheduler_iterations'),
      value:
        item.limit !== undefined
          ? `${item.iterationCount} / ${item.limit}`
          : String(item.iterationCount),
      mono: true
    });
  }
  if (item.endDate) {
    extraRows.push({
      key: 'endDate',
      label: t('admin:ops_queue_scheduler_end_date'),
      value: formatDateTime(item.endDate),
      mono: true
    });
  }

  return (
    <Box {...SURFACE_CARD_PROPS} overflow={'hidden'}>
      <Flex
        px={4}
        pt={3.5}
        pb={3}
        alignItems={'flex-start'}
        justifyContent={'space-between'}
        gap={3}
      >
        <Box minW={0} flex={1}>
          <EllipsisText
            fontSize={'13px'}
            fontWeight={'600'}
            color={'myGray.900'}
            text={item.name}
          />
          <Flex alignItems={'center'} gap={1} mt={0.5} minW={0}>
            <EllipsisText
              fontSize={'12px'}
              fontFamily={'mono'}
              color={'myGray.500'}
              className={'notranslate'}
              text={item.key}
            />
            <CopyIconButton
              value={item.key}
              label={t('common:Copy')}
              boxSize={'18px'}
              iconSize={'11px'}
            />
          </Flex>
        </Box>
        <Box
          as={'span'}
          px={2}
          py={'2px'}
          borderRadius={'6px'}
          bg={'myGray.50'}
          border={'1px solid'}
          borderColor={'myGray.200'}
          fontSize={'11px'}
          fontFamily={'mono'}
          color={'myGray.700'}
          whiteSpace={'nowrap'}
          flexShrink={0}
          className={'notranslate'}
        >
          {ruleText}
        </Box>
      </Flex>

      <CardContextFooter refs={item.refs} meta={item.meta} extraRows={extraRows} />
    </Box>
  );
};

const QueueJobsTab = ({
  queueName,
  state,
  removesFailedJob,
  refreshSignal,
  onJumpToEvents,
  onLoadingChange
}: {
  queueName: OpsQueueName;
  state: OpsQueueJobState;
  removesFailedJob: boolean;
  refreshSignal: number;
  onJumpToEvents: () => void;
  onLoadingChange: (loading: boolean) => void;
}) => {
  const { t } = useSafeTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageNumRef = useRef(1);
  const prevSignalRef = useRef(refreshSignal);

  const { data, isLoading, error, paginationProps, pageNum, getData } = usePagination(
    getAdminOpsQueueJobs,
    {
      defaultPageSize: OPS_QUEUE_DEFAULT_PAGE_SIZE,
      pageSizeOptions: [...DRAWER_PAGE_OPTIONS],
      maxPageSize: OPS_QUEUE_MAX_PAGE_SIZE,
      pageSizeCacheKey: 'admin-ops-queue-jobs',
      params: { queueName, state },
      scrollContainerRef: scrollRef
    }
  );

  useEffect(() => {
    pageNumRef.current = pageNum;
  }, [pageNum]);

  useEffect(() => {
    onLoadingChange(isLoading);
    return () => {
      onLoadingChange(false);
    };
  }, [isLoading, onLoadingChange]);

  useEffect(() => {
    if (refreshSignal === prevSignalRef.current) return;
    prevSignalRef.current = refreshSignal;
    void getData(pageNumRef.current);
  }, [getData, refreshSignal]);

  return (
    <Flex direction={'column'} h={'100%'} minH={0}>
      <Box
        ref={scrollRef}
        flex={'1 1 0'}
        minH={0}
        overflowY={'auto'}
        overscrollBehavior={'contain'}
        px={6}
        py={4}
      >
        {error && data.length === 0 ? (
          <ErrorBanner
            message={t('admin:ops_queue_jobs_load_failed', { reason: getErrText(error) })}
            onRetry={() => void getData(pageNumRef.current)}
          />
        ) : isLoading && data.length === 0 ? (
          <VStack align={'stretch'} spacing={3}>
            {Array.from({ length: 4 }, (_, idx) => (
              <Box key={idx} {...SURFACE_CARD_PROPS} p={4}>
                <Skeleton h={'15px'} w={'55%'} mb={2} borderRadius={'xs'} />
                <Skeleton h={'12px'} w={'75%'} borderRadius={'xs'} />
              </Box>
            ))}
          </VStack>
        ) : data.length === 0 ? (
          <Box {...SURFACE_CARD_PROPS}>
            <EmptyTip
              mt={0}
              py={14}
              iconSize={'40px'}
              text={
                <VStack spacing={2} whiteSpace={'normal'} maxW={'380px'}>
                  <Text fontSize={'sm'} color={'myGray.500'}>
                    {state === 'failed' && removesFailedJob
                      ? t('admin:ops_queue_failed_empty_removed_on_fail')
                      : t('admin:ops_queue_jobs_empty')}
                  </Text>
                  {state === 'failed' && removesFailedJob && (
                    <Box
                      as={'button'}
                      type={'button'}
                      fontSize={'xs'}
                      fontWeight={'500'}
                      color={'primary.600'}
                      borderRadius={'xs'}
                      _hover={{ color: 'primary.700', textDecoration: 'underline' }}
                      _focusVisible={FOCUS_VISIBLE_SX}
                      onClick={onJumpToEvents}
                    >
                      {t('admin:ops_queue_jump_to_recent_events')} →
                    </Box>
                  )}
                </VStack>
              }
            />
          </Box>
        ) : (
          <VStack
            align={'stretch'}
            spacing={3}
            opacity={isLoading ? 0.65 : 1}
            transition={'opacity 150ms cubic-bezier(0.22, 1, 0.36, 1)'}
          >
            {data.map((job) => (
              <JobCard key={`${job.id}:${job.name}`} job={job} state={state} />
            ))}
          </VStack>
        )}
      </Box>
      <PaginationFooter
        paginationProps={paginationProps}
        mt={0}
        flexShrink={0}
        px={6}
        py={2.5}
        bg={'white'}
        borderTop={'1px solid'}
        borderColor={'myGray.200'}
      />
    </Flex>
  );
};

const QueueSchedulersTab = ({
  queueName,
  refreshSignal,
  onLoadingChange
}: {
  queueName: OpsQueueName;
  refreshSignal: number;
  onLoadingChange: (loading: boolean) => void;
}) => {
  const { t } = useSafeTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageNumRef = useRef(1);
  const prevSignalRef = useRef(refreshSignal);

  const { data, isLoading, error, paginationProps, pageNum, getData } = usePagination(
    getAdminOpsQueueSchedulers,
    {
      defaultPageSize: OPS_QUEUE_DEFAULT_PAGE_SIZE,
      pageSizeOptions: [...DRAWER_PAGE_OPTIONS],
      maxPageSize: OPS_QUEUE_MAX_PAGE_SIZE,
      pageSizeCacheKey: 'admin-ops-queue-schedulers',
      params: { queueName },
      scrollContainerRef: scrollRef
    }
  );

  useEffect(() => {
    pageNumRef.current = pageNum;
  }, [pageNum]);

  useEffect(() => {
    onLoadingChange(isLoading);
    return () => {
      onLoadingChange(false);
    };
  }, [isLoading, onLoadingChange]);

  useEffect(() => {
    if (refreshSignal === prevSignalRef.current) return;
    prevSignalRef.current = refreshSignal;
    void getData(pageNumRef.current);
  }, [getData, refreshSignal]);

  return (
    <Flex direction={'column'} h={'100%'} minH={0}>
      <Box
        ref={scrollRef}
        flex={'1 1 0'}
        minH={0}
        overflowY={'auto'}
        overscrollBehavior={'contain'}
        px={6}
        py={4}
      >
        {error && data.length === 0 ? (
          <ErrorBanner
            message={t('admin:ops_queue_schedulers_load_failed', { reason: getErrText(error) })}
            onRetry={() => void getData(pageNumRef.current)}
          />
        ) : isLoading && data.length === 0 ? (
          <VStack align={'stretch'} spacing={3}>
            {Array.from({ length: 3 }, (_, idx) => (
              <Box key={idx} {...SURFACE_CARD_PROPS} p={4}>
                <Skeleton h={'15px'} w={'50%'} mb={2} borderRadius={'xs'} />
                <Skeleton h={'12px'} w={'65%'} borderRadius={'xs'} />
              </Box>
            ))}
          </VStack>
        ) : data.length === 0 ? (
          <Box {...SURFACE_CARD_PROPS}>
            <EmptyTip
              mt={0}
              py={14}
              iconSize={'40px'}
              text={t('admin:ops_queue_schedulers_empty')}
            />
          </Box>
        ) : (
          <VStack
            align={'stretch'}
            spacing={3}
            opacity={isLoading ? 0.65 : 1}
            transition={'opacity 150ms cubic-bezier(0.22, 1, 0.36, 1)'}
          >
            {data.map((item) => (
              <SchedulerCard key={item.key} item={item} />
            ))}
          </VStack>
        )}
      </Box>
      <PaginationFooter
        paginationProps={paginationProps}
        mt={0}
        flexShrink={0}
        px={6}
        py={2.5}
        bg={'white'}
        borderTop={'1px solid'}
        borderColor={'myGray.200'}
      />
    </Flex>
  );
};

const QueueRecentEventsTab = ({
  queueName,
  nowMs,
  refreshSignal,
  onOpenEventDetail,
  onLoadingChange
}: {
  queueName: OpsQueueName;
  nowMs?: number;
  refreshSignal: number;
  onOpenEventDetail: (event: AdminOpsQueueEventItem) => void;
  onLoadingChange: (loading: boolean) => void;
}) => {
  const { t } = useSafeTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageNumRef = useRef(1);
  const prevSignalRef = useRef(refreshSignal);

  const { data, isLoading, error, paginationProps, pageNum, getData } = usePagination(
    getAdminOpsQueueEvents,
    {
      defaultPageSize: OPS_QUEUE_DEFAULT_PAGE_SIZE,
      pageSizeOptions: [...DRAWER_PAGE_OPTIONS],
      maxPageSize: OPS_QUEUE_MAX_PAGE_SIZE,
      pageSizeCacheKey: 'admin-ops-queue-drawer-events',
      params: { queueName, range: '7d' as const },
      scrollContainerRef: scrollRef
    }
  );

  useEffect(() => {
    pageNumRef.current = pageNum;
  }, [pageNum]);

  useEffect(() => {
    onLoadingChange(isLoading);
    return () => {
      onLoadingChange(false);
    };
  }, [isLoading, onLoadingChange]);

  useEffect(() => {
    if (refreshSignal === prevSignalRef.current) return;
    prevSignalRef.current = refreshSignal;
    void getData(pageNumRef.current);
  }, [getData, refreshSignal]);

  return (
    <Flex direction={'column'} h={'100%'} minH={0}>
      <Box
        ref={scrollRef}
        flex={'1 1 0'}
        minH={0}
        overflowY={'auto'}
        overscrollBehavior={'contain'}
        px={6}
        py={4}
      >
        {error && data.length === 0 ? (
          <ErrorBanner
            message={t('admin:ops_queue_events_load_failed', { reason: getErrText(error) })}
            onRetry={() => void getData(pageNumRef.current)}
          />
        ) : isLoading && data.length === 0 ? (
          <VStack align={'stretch'} spacing={2}>
            {Array.from({ length: 4 }, (_, idx) => (
              <Box key={idx} {...SURFACE_CARD_PROPS} p={3.5}>
                <Skeleton h={'14px'} w={'45%'} mb={2} borderRadius={'xs'} />
                <Skeleton h={'12px'} w={'85%'} borderRadius={'xs'} />
              </Box>
            ))}
          </VStack>
        ) : data.length === 0 ? (
          <Box {...SURFACE_CARD_PROPS}>
            <EmptyTip
              mt={0}
              py={14}
              iconSize={'40px'}
              text={t('admin:ops_queue_recent_events_empty')}
            />
          </Box>
        ) : (
          <Box
            {...SURFACE_CARD_PROPS}
            overflow={'hidden'}
            opacity={isLoading ? 0.65 : 1}
            transition={'opacity 150ms cubic-bezier(0.22, 1, 0.36, 1)'}
          >
            {data.map((ev) => {
              const fullTime = formatDateTime(ev.createdAt);
              const relative = formatRelativeTime({ iso: ev.createdAt, nowMs, t, emptyText: '' });
              return (
                <Box
                  key={ev.id}
                  as={'button'}
                  type={'button'}
                  display={'block'}
                  w={'100%'}
                  textAlign={'left'}
                  px={4}
                  py={3}
                  borderBottom={'1px solid'}
                  borderColor={'myGray.100'}
                  _last={{ borderBottom: 'none' }}
                  transition={FAST_TRANSITION}
                  _hover={{ bg: 'myGray.25' }}
                  _focusVisible={{
                    outline: 'none',
                    boxShadow: 'inset 0 0 0 2px var(--chakra-colors-primary-400)'
                  }}
                  onClick={() => onOpenEventDetail(ev)}
                >
                  <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
                    <Flex alignItems={'center'} gap={1.5} minW={0} flex={1}>
                      <EventLevelDot level={ev.level} />
                      <EllipsisText
                        fontSize={'13px'}
                        fontWeight={'500'}
                        color={'myGray.900'}
                        text={t(getQueueErrorCategoryLabelKey(ev.category))}
                      />
                      <Text fontSize={'11px'} color={'myGray.300'} flexShrink={0}>
                        ·
                      </Text>
                      <Text
                        fontSize={'12px'}
                        color={'myGray.500'}
                        flexShrink={0}
                        whiteSpace={'nowrap'}
                      >
                        {t(getQueueEventOperationLabelKey(ev.operation))}
                      </Text>
                    </Flex>
                    <MyTooltip label={fullTime} isDisabled={fullTime === '-'}>
                      <Text
                        as={'span'}
                        fontSize={'11px'}
                        fontFamily={'mono'}
                        color={'myGray.400'}
                        whiteSpace={'nowrap'}
                        flexShrink={0}
                        sx={TABULAR_NUMS_SX}
                      >
                        {relative || fullTime}
                      </Text>
                    </MyTooltip>
                  </Flex>
                  <EllipsisText
                    mt={1}
                    pl={'12px'}
                    fontSize={'12px'}
                    color={ev.message ? 'myGray.600' : 'myGray.400'}
                    className={'notranslate'}
                    text={ev.message || ev.errorCode || '-'}
                  />
                </Box>
              );
            })}
          </Box>
        )}
      </Box>
      <PaginationFooter
        paginationProps={paginationProps}
        mt={0}
        flexShrink={0}
        px={6}
        py={2.5}
        bg={'white'}
        borderTop={'1px solid'}
        borderColor={'myGray.200'}
      />
    </Flex>
  );
};

/** 后台任务纯只读队列详情抽屉（640px，去冗余计数条 + 结构化任务卡 + 初始焦点落关闭按钮防误弹 Tooltip）。 */
export default function QueueDetailDrawer({
  queueName,
  queueSummary,
  activeTab,
  nowMs,
  onTabChange,
  onClose,
  onRefreshOverview,
  onOpenEventDetail
}: QueueDetailDrawerProps) {
  const { t } = useSafeTranslation();
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [tabLoading, setTabLoading] = useState(false);

  const handleRefresh = useCallback(() => {
    onRefreshOverview();
    setRefreshSignal((prev) => prev + 1);
  }, [onRefreshOverview]);

  const lagLevel = queueSummary ? getQueueLagLevel(queueSummary) : 'normal';
  const waitText = queueSummary ? formatQueueWaitMs(queueSummary.oldestWaitingMs) : '-';
  const severity = queueSummary ? getQueueRowSeverity(queueSummary) : 'normal';
  const dotStatus: 'error' | 'waiting' | 'active' | 'idle' =
    severity === 'error'
      ? 'error'
      : severity === 'warn' || (queueSummary?.counts.waiting ?? 0) > 0
        ? 'waiting'
        : (queueSummary?.counts.active ?? 0) > 0
          ? 'active'
          : 'idle';

  const getTabCount = (tab: QueueDrawerTab): number | undefined => {
    if (!queueSummary) return undefined;
    if (tab === 'failed') return queueSummary.counts.failed;
    if (tab === 'waiting') return queueSummary.counts.waiting;
    if (tab === 'active') return queueSummary.counts.active;
    if (tab === 'delayed') return queueSummary.counts.delayed;
    if (tab === 'schedulers') return queueSummary.schedulerCount;
    return undefined;
  };

  return (
    <Drawer isOpen placement={'right'} onClose={onClose} initialFocusRef={closeBtnRef}>
      <DrawerOverlay bg={'rgba(17, 24, 36, 0.24)'} />
      <DrawerContent
        maxW={['95vw', '640px']}
        h={'100vh'}
        bg={'white'}
        boxShadow={'-8px 0 28px rgba(17, 24, 36, 0.08)'}
        display={'flex'}
        flexDirection={'column'}
        overflow={'hidden'}
      >
        {/* 抽屉头：状态灯 + 名称 + 等宽队列 ID（按需展示最长等待，不再重复平铺 6 个 Tab 计数） */}
        <Box flexShrink={0} bg={'white'} px={6} pt={5} pb={3}>
          <Flex alignItems={'flex-start'} justifyContent={'space-between'} gap={3}>
            <Box minW={0} flex={1}>
              <Flex alignItems={'center'} gap={2} minW={0}>
                <QueueStatusDot status={dotStatus} />
                <EllipsisText
                  fontSize={'16px'}
                  fontWeight={'600'}
                  color={'myGray.900'}
                  text={t(getQueueNameLabelKey(queueName))}
                />
                {queueSummary?.isPaused && (
                  <NeutralTag>{t('admin:ops_queue_badge_paused')}</NeutralTag>
                )}
                {queueSummary?.deprecated && (
                  <NeutralTag>{t('admin:ops_queue_badge_residual')}</NeutralTag>
                )}
              </Flex>

              <Flex
                alignItems={'center'}
                gap={1.5}
                mt={1}
                pl={'14px'}
                minW={0}
                flexWrap={'wrap'}
                sx={TABULAR_NUMS_SX}
              >
                <EllipsisText
                  fontSize={'12px'}
                  fontFamily={'mono'}
                  color={'myGray.500'}
                  className={'notranslate'}
                  text={queueName}
                />
                <CopyIconButton
                  value={queueName}
                  label={t('common:Copy')}
                  boxSize={'18px'}
                  iconSize={'11px'}
                />
                {waitText !== '-' && (
                  <>
                    <Text as={'span'} fontSize={'12px'} color={'myGray.300'}>
                      ·
                    </Text>
                    <Text
                      as={'span'}
                      fontSize={'12px'}
                      color={
                        lagLevel === 'error'
                          ? 'red.600'
                          : lagLevel === 'warn'
                            ? 'yellow.700'
                            : 'myGray.500'
                      }
                      fontWeight={lagLevel !== 'normal' ? '500' : '400'}
                      whiteSpace={'nowrap'}
                    >
                      {t('admin:ops_queue_col_longest_wait')} {waitText}
                    </Text>
                  </>
                )}
              </Flex>
            </Box>

            <HStack spacing={1.5} flexShrink={0}>
              <Button
                size={'xs'}
                h={'28px'}
                px={2.5}
                borderRadius={'6px'}
                variant={'whiteBase'}
                borderColor={'myGray.200'}
                isLoading={tabLoading}
                leftIcon={<MyIcon name={'common/refresh'} w={'12px'} />}
                onClick={handleRefresh}
              >
                {t('common:refresh')}
              </Button>
              <DrawerCloseButton
                ref={closeBtnRef}
                position={'static'}
                size={'sm'}
                borderRadius={'6px'}
                color={'myGray.500'}
                _hover={{ bg: 'myGray.100', color: 'myGray.900' }}
              />
            </HStack>
          </Flex>
        </Box>

        {/* 主体 Tabs：仅在计数 > 0 时显示数字，突出异常与活跃视图 */}
        <Flex
          flexShrink={0}
          px={6}
          bg={'white'}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
          overflowX={'auto'}
          overscrollBehaviorX={'contain'}
          sx={{
            scrollbarWidth: 'none',
            '&::-webkit-scrollbar': { display: 'none' }
          }}
        >
          <HStack role={'tablist'} spacing={5} alignItems={'stretch'} flexShrink={0}>
            {DRAWER_TABS.map((tab) => {
              const isActive = activeTab === tab.value;
              const count = getTabCount(tab.value);
              const showCount = count !== undefined && count > 0;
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
                  h={'40px'}
                  mb={'-1px'}
                  borderBottom={'2px solid'}
                  borderColor={isActive ? 'primary.600' : 'transparent'}
                  color={isActive ? 'myGray.900' : 'myGray.600'}
                  fontSize={'13px'}
                  fontWeight={isActive ? '600' : '500'}
                  whiteSpace={'nowrap'}
                  transition={FAST_TRANSITION}
                  _hover={{ color: 'myGray.900' }}
                  _focusVisible={FOCUS_VISIBLE_SX}
                  sx={TABULAR_NUMS_SX}
                  onClick={() => onTabChange(tab.value)}
                >
                  <span>{t(tab.labelKey)}</span>
                  {showCount && (
                    <Box
                      as={'span'}
                      px={1.5}
                      py={'1px'}
                      borderRadius={'4px'}
                      bg={
                        tab.value === 'failed' ? 'red.50' : isActive ? 'primary.50' : 'myGray.100'
                      }
                      fontSize={'11px'}
                      lineHeight={'1.3'}
                      color={
                        tab.value === 'failed' ? 'red.600' : isActive ? 'primary.600' : 'myGray.700'
                      }
                      fontWeight={'600'}
                    >
                      {formatCompactCount(count)}
                    </Box>
                  )}
                </Box>
              );
            })}
          </HStack>
        </Flex>

        {/* Tab 内容区：浅冷灰画布承托纯白卡片，与主页面视觉语言完全统一 */}
        <DrawerBody
          flex={'1 1 0'}
          minH={0}
          p={0}
          bg={'myGray.50'}
          display={'flex'}
          flexDirection={'column'}
        >
          {activeTab === 'schedulers' ? (
            <QueueSchedulersTab
              key={`schedulers:${queueName}`}
              queueName={queueName}
              refreshSignal={refreshSignal}
              onLoadingChange={setTabLoading}
            />
          ) : activeTab === 'events' ? (
            <QueueRecentEventsTab
              key={`events:${queueName}`}
              queueName={queueName}
              nowMs={nowMs}
              refreshSignal={refreshSignal}
              onOpenEventDetail={onOpenEventDetail}
              onLoadingChange={setTabLoading}
            />
          ) : (
            <QueueJobsTab
              key={`jobs:${queueName}:${activeTab}`}
              queueName={queueName}
              state={activeTab}
              removesFailedJob={Boolean(queueSummary?.removesFailedJob)}
              refreshSignal={refreshSignal}
              onJumpToEvents={() => onTabChange('events')}
              onLoadingChange={setTabLoading}
            />
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}
