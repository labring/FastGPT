'use client';
import PaginationFooter from '@fastgpt/web/components/common/Pagination/Footer';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { Box, Button, Flex, Grid, HStack, Skeleton, Text, VStack } from '@chakra-ui/react';
import { useDebounce } from 'ahooks';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { OpsEventLevelValues } from '@fastgpt/global/common/opsEvent/constants';
import type { OpsEventLevel, OpsEventTimeRange } from '@fastgpt/global/common/opsEvent/type';
import {
  getInspectableOpsQueueNames,
  OPS_QUEUE_DEFAULT_PAGE_SIZE,
  OPS_QUEUE_MAX_PAGE_SIZE,
  type OpsQueueErrorCategory,
  type OpsQueueName
} from '@fastgpt/global/common/opsQueue/constants';
import type {
  AdminOpsQueueEventItem,
  AdminOpsQueueSummaryItem
} from '@fastgpt/global/openapi/admin/ops/queue';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import {
  SingleSelectFilter,
  type SingleSelectFilterOption
} from '@fastgpt/web/components/common/TagFilter';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getAdminOpsQueueEvents } from '@/web/admin/ops/queueOpsApi';
import { EllipsisText } from '../agent-sandbox/components';
import {
  ErrorBanner,
  EventLevelDot,
  FILTER_WRAP_PROPS,
  NeutralTag,
  SURFACE_CARD_PROPS
} from './components';
import { formatCompactCount, formatDateTime, formatShortDateTime } from '../agent-sandbox/utils';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatRelativeTime,
  getQueueErrorCategoryLabelKey,
  getQueueEventLevelLabelKey,
  getQueueNameLabelKey,
  getQueueRefTypeLabelKey,
  orderQueueErrorCategoriesByCount,
  TABULAR_NUMS_SX
} from './utils';

type QueueFilterValue = 'all' | OpsQueueName;
type CategoryFilterValue = 'all' | OpsQueueErrorCategory;
type LevelFilterValue = 'all' | OpsEventLevel;

type QueueEventsSectionProps = {
  isProService: boolean;
  queues: readonly AdminOpsQueueSummaryItem[];
  range: OpsEventTimeRange;
  queueName: QueueFilterValue;
  category: CategoryFilterValue;
  level: LevelFilterValue;
  keywordInput: string;
  selectedEventId?: string;
  refreshSignal: number;
  nowMs?: number;
  onRangeChange: (range: OpsEventTimeRange) => void;
  onQueueNameChange: (queueName: QueueFilterValue) => void;
  onCategoryChange: (category: CategoryFilterValue) => void;
  onLevelChange: (level: LevelFilterValue) => void;
  onKeywordInputChange: (keyword: string) => void;
  onOpenEventDetail: (event: AdminOpsQueueEventItem) => void;
  onUpdated: () => void;
  scrollAnchorRef?: React.RefObject<HTMLDivElement | null>;
  onLoadingChange?: (loading: boolean) => void;
};

const EVENT_GRID_TEMPLATE =
  '136px minmax(160px, 0.9fr) minmax(140px, 0.85fr) minmax(220px, 1.5fr) 24px';
const EVENT_PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

/** 后台任务历史异常事件流：轻量筛选条 + 单张圆角白卡列表（与实时队列卡片视觉同源）。 */
export default function QueueEventsSection({
  isProService,
  queues,
  range,
  queueName,
  category,
  level,
  keywordInput,
  selectedEventId,
  refreshSignal,
  nowMs,
  onRangeChange,
  onQueueNameChange,
  onCategoryChange,
  onLevelChange,
  onKeywordInputChange,
  onOpenEventDetail,
  onUpdated,
  scrollAnchorRef,
  onLoadingChange
}: QueueEventsSectionProps) {
  const { t } = useSafeTranslation();
  const pageNumRef = useRef(1);
  const prevRefreshSignalRef = useRef(refreshSignal);

  const debouncedKeyword = useDebounce(keywordInput.trim(), { wait: 300 });

  useEffect(() => {
    return () => {
      onLoadingChange?.(false);
    };
  }, [onLoadingChange]);

  const eventsParams = useMemo(
    () => ({
      range,
      ...(queueName !== 'all' ? { queueName } : {}),
      ...(category !== 'all' ? { category } : {}),
      ...(level !== 'all' ? { level } : {}),
      ...(debouncedKeyword ? { keyword: debouncedKeyword } : {})
    }),
    [range, queueName, category, level, debouncedKeyword]
  );

  const {
    data: events,
    response: eventsResponse,
    isLoading: eventsLoading,
    error: eventsError,
    paginationProps,
    pageNum,
    getData: refreshEvents
  } = usePagination(getAdminOpsQueueEvents, {
    defaultPageSize: OPS_QUEUE_DEFAULT_PAGE_SIZE,
    pageSizeOptions: [...EVENT_PAGE_SIZE_OPTIONS],
    maxPageSize: OPS_QUEUE_MAX_PAGE_SIZE,
    pageSizeCacheKey: 'admin-ops-queue-events',
    params: eventsParams,
    scrollContainerRef: scrollAnchorRef,
    onChange: onUpdated
  });
  const summaryByCategory = eventsResponse?.summaryByCategory;

  useEffect(() => {
    pageNumRef.current = pageNum;
  }, [pageNum]);

  useEffect(() => {
    onLoadingChange?.(eventsLoading);
  }, [eventsLoading, onLoadingChange]);

  useEffect(() => {
    if (refreshSignal === prevRefreshSignalRef.current) return;
    prevRefreshSignalRef.current = refreshSignal;
    void refreshEvents(pageNumRef.current);
  }, [refreshEvents, refreshSignal]);

  const handleResetFilters = useCallback(() => {
    onRangeChange('24h');
    onQueueNameChange('all');
    onCategoryChange('all');
    onLevelChange('all');
    onKeywordInputChange('');
  }, [onCategoryChange, onKeywordInputChange, onLevelChange, onQueueNameChange, onRangeChange]);

  const hasActiveFilters =
    range !== '24h' ||
    queueName !== 'all' ||
    category !== 'all' ||
    level !== 'all' ||
    Boolean(keywordInput.trim());

  const queueOptions = useMemo<Array<SingleSelectFilterOption<QueueFilterValue>>>(() => {
    const visibleNames = new Set<OpsQueueName>(getInspectableOpsQueueNames({ isProService }));
    for (const q of queues) {
      if (q.deprecated && q.queueName !== 'unknown') {
        visibleNames.add(q.queueName);
      }
    }
    if (queueName !== 'all') {
      visibleNames.add(queueName);
    }
    const ordered = getInspectableOpsQueueNames({ isProService, includeDeprecated: true }).filter(
      (name) => visibleNames.has(name)
    );
    return [
      { label: t('admin:ops_queue_filter_all_queues'), value: 'all' },
      ...ordered.map((name) => ({
        label: t(getQueueNameLabelKey(name)),
        value: name,
        searchText: `${t(getQueueNameLabelKey(name))} ${name}`
      }))
    ];
  }, [isProService, queueName, queues, t]);

  const categoryOptions = useMemo<Array<SingleSelectFilterOption<CategoryFilterValue>>>(() => {
    const ordered = orderQueueErrorCategoriesByCount(summaryByCategory ?? []);
    return [
      { label: t('common:All'), value: 'all' },
      ...ordered.map(({ category: cat, count }) => {
        const baseLabel = t(getQueueErrorCategoryLabelKey(cat));
        return {
          label: count > 0 ? `${baseLabel} (${formatCompactCount(count)})` : baseLabel,
          value: cat
        };
      })
    ];
  }, [summaryByCategory, t]);

  const levelOptions = useMemo<Array<SingleSelectFilterOption<LevelFilterValue>>>(
    () => [
      { label: t('common:All'), value: 'all' },
      ...OpsEventLevelValues.map((value) => ({
        label: t(getQueueEventLevelLabelKey(value)),
        value
      }))
    ],
    [t]
  );

  return (
    <VStack align={'stretch'} spacing={3}>
      {/* 次级维度筛选行（时间范围与搜索已收敛至吸顶工作栏） */}
      <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
        <Box {...FILTER_WRAP_PROPS}>
          <SingleSelectFilter
            title={t('admin:ops_queue_col_queue')}
            value={queueName}
            options={queueOptions}
            showSearch
            searchPlaceholder={t('admin:ops_queue_search_placeholder')}
            maxW={'220px'}
            menuMaxW={'280px'}
            listSize={'md'}
            onChange={onQueueNameChange}
          />
        </Box>
        <Box {...FILTER_WRAP_PROPS}>
          <SingleSelectFilter
            title={t('admin:ops_queue_events_filter_category')}
            value={category}
            options={categoryOptions}
            maxW={'230px'}
            menuMaxW={'280px'}
            listSize={'md'}
            onChange={onCategoryChange}
          />
        </Box>
        <Box {...FILTER_WRAP_PROPS}>
          <SingleSelectFilter
            title={t('admin:ops_queue_events_filter_level')}
            value={level}
            options={levelOptions}
            maxW={'160px'}
            onChange={onLevelChange}
          />
        </Box>
        {hasActiveFilters && (
          <Box
            as={'button'}
            type={'button'}
            fontSize={'12px'}
            color={'myGray.500'}
            px={1.5}
            h={'32px'}
            borderRadius={'6px'}
            transition={FAST_TRANSITION}
            _hover={{ color: 'myGray.900' }}
            _focusVisible={FOCUS_VISIBLE_SX}
            onClick={handleResetFilters}
          >
            {t('admin:ops_queue_reset_filters')}
          </Box>
        )}
      </Flex>

      {eventsError && events.length === 0 && (
        <ErrorBanner
          singleLine
          message={t('admin:ops_queue_events_load_failed', { reason: getErrText(eventsError) })}
          onRetry={() => void refreshEvents(pageNumRef.current)}
        />
      )}

      {/* 异常事件主白卡 */}
      <Box
        as={'section'}
        aria-label={t('admin:ops_queue_view_events')}
        {...SURFACE_CARD_PROPS}
        overflow={'hidden'}
      >
        <Box overflowX={['auto', 'visible']}>
          <Box minW={['720px', '0']}>
            <Grid
              templateColumns={EVENT_GRID_TEMPLATE}
              alignItems={'center'}
              h={'40px'}
              px={4}
              bg={'myGray.25'}
              borderBottom={'1px solid'}
              borderColor={'myGray.150'}
              columnGap={3}
            >
              <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'}>
                {t('admin:ops_queue_events_col_time')}
              </Text>
              <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'}>
                {t('admin:ops_queue_events_col_category_queue')}
              </Text>
              <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'}>
                {t('admin:ops_queue_events_col_target')}
              </Text>
              <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'}>
                {t('admin:ops_queue_events_col_summary')}
              </Text>
              <Box aria-hidden={'true'} />
            </Grid>

            <Box
              opacity={eventsLoading && events.length > 0 ? 0.65 : 1}
              transition={'opacity 150ms cubic-bezier(0.22, 1, 0.36, 1)'}
            >
              {eventsLoading && events.length === 0 ? (
                Array.from({ length: 8 }, (_, rowIdx) => (
                  <Grid
                    key={`sk-${rowIdx}`}
                    templateColumns={EVENT_GRID_TEMPLATE}
                    alignItems={'center'}
                    h={'52px'}
                    px={4}
                    columnGap={3}
                    borderBottom={'1px solid'}
                    borderColor={'myGray.100'}
                    _last={{ borderBottom: 'none' }}
                  >
                    <Skeleton h={'13px'} w={'96px'} borderRadius={'xs'} />
                    <Skeleton h={'13px'} w={'75%'} borderRadius={'xs'} />
                    <Skeleton h={'13px'} w={'65%'} borderRadius={'xs'} />
                    <Skeleton h={'13px'} w={'88%'} borderRadius={'xs'} />
                    <Box />
                  </Grid>
                ))
              ) : events.length > 0 ? (
                <Box as={'ul'} listStyleType={'none'} m={0} p={0}>
                  {events.map((item) => {
                    const isSelectedRow = selectedEventId === item.id;
                    const fullDateTime = formatDateTime(item.createdAt);
                    const shortDateTime = formatShortDateTime(item.createdAt);
                    const relativeTime = formatRelativeTime({
                      iso: item.createdAt,
                      nowMs,
                      t,
                      emptyText: ''
                    });
                    const timeTooltip = relativeTime
                      ? `${fullDateTime} (${relativeTime})`
                      : fullDateTime;
                    const categoryLabel = t(getQueueErrorCategoryLabelKey(item.category));
                    const queueLabel = item.queueName
                      ? t(getQueueNameLabelKey(item.queueName))
                      : '';
                    const targetPrimary =
                      item.sourceName ||
                      item.sourceId ||
                      item.targetSummary ||
                      item.jobId ||
                      (item.sourceType ? t(getQueueRefTypeLabelKey(item.sourceType)) : '');
                    const summaryText = item.message || item.errorCode || '-';

                    return (
                      <Box
                        key={item.id}
                        as={'li'}
                        borderBottom={'1px solid'}
                        borderColor={'myGray.100'}
                        _last={{ borderBottom: 'none' }}
                      >
                        <Grid
                          as={'button'}
                          type={'button'}
                          w={'100%'}
                          textAlign={'left'}
                          templateColumns={EVENT_GRID_TEMPLATE}
                          alignItems={'center'}
                          minH={'52px'}
                          px={4}
                          py={2}
                          columnGap={3}
                          bg={isSelectedRow ? 'primary.50' : 'white'}
                          cursor={'pointer'}
                          transition={FAST_TRANSITION}
                          _hover={{ bg: isSelectedRow ? 'primary.50' : 'myGray.25' }}
                          _focusVisible={{
                            outline: 'none',
                            boxShadow: 'inset 0 0 0 2px var(--chakra-colors-primary-400)'
                          }}
                          sx={{
                            '&:hover .ops-row-chevron': {
                              color: isSelectedRow ? 'primary.600' : 'myGray.600',
                              transform: 'translateX(2px)'
                            }
                          }}
                          onClick={() => onOpenEventDetail(item)}
                        >
                          <Box sx={TABULAR_NUMS_SX} minW={0}>
                            <MyTooltip
                              label={timeTooltip}
                              shouldWrapChildren={false}
                              isDisabled={fullDateTime === '-'}
                            >
                              <Text
                                as={'span'}
                                display={'block'}
                                fontSize={'12px'}
                                fontFamily={'mono'}
                                color={'myGray.600'}
                                whiteSpace={'nowrap'}
                                overflow={'hidden'}
                                textOverflow={'ellipsis'}
                              >
                                {shortDateTime}
                              </Text>
                            </MyTooltip>
                          </Box>

                          <Box minW={0}>
                            <Flex alignItems={'center'} gap={1.5} minW={0}>
                              <EventLevelDot level={item.level} />
                              <EllipsisText
                                fontSize={'13px'}
                                fontWeight={'500'}
                                color={'myGray.900'}
                                text={categoryLabel}
                              />
                            </Flex>
                            {queueLabel && (
                              <EllipsisText
                                mt={0.5}
                                pl={'12px'}
                                fontSize={'11px'}
                                color={'myGray.500'}
                                text={queueLabel}
                              />
                            )}
                          </Box>

                          <Box minW={0}>
                            {targetPrimary ? (
                              <HStack spacing={1.5} minW={0}>
                                <EllipsisText
                                  fontSize={'12px'}
                                  color={item.sourceDeleted ? 'myGray.500' : 'myGray.800'}
                                  className={'notranslate'}
                                  text={targetPrimary}
                                />
                                {item.sourceDeleted && (
                                  <NeutralTag>{t('admin:ops_queue_badge_deleted')}</NeutralTag>
                                )}
                              </HStack>
                            ) : (
                              <Text fontSize={'12px'} color={'myGray.500'}>
                                -
                              </Text>
                            )}
                          </Box>

                          <Box minW={0}>
                            <EllipsisText
                              fontSize={'12px'}
                              color={item.message || item.errorCode ? 'myGray.800' : 'myGray.500'}
                              className={'notranslate'}
                              tooltipDisabled={!item.message && !item.errorCode}
                              text={summaryText}
                            />
                          </Box>

                          <Flex justifyContent={'flex-end'} alignItems={'center'}>
                            <MyIcon
                              className={'ops-row-chevron'}
                              name={'core/chat/chevronRight'}
                              w={'14px'}
                              color={isSelectedRow ? 'primary.600' : 'myGray.400'}
                              transition={
                                'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms ease'
                              }
                            />
                          </Flex>
                        </Grid>
                      </Box>
                    );
                  })}
                </Box>
              ) : !eventsError ? (
                <EmptyTip
                  mt={0}
                  py={16}
                  iconSize={'44px'}
                  text={
                    <VStack spacing={2} whiteSpace={'normal'}>
                      <Text fontSize={'sm'} color={'myGray.500'}>
                        {hasActiveFilters
                          ? t('admin:ops_queue_events_empty_filtered')
                          : t('admin:ops_queue_events_empty')}
                      </Text>
                      {hasActiveFilters && (
                        <Button
                          size={'xs'}
                          variant={'whiteBase'}
                          mt={1}
                          onClick={handleResetFilters}
                        >
                          {t('admin:ops_queue_reset_filters')}
                        </Button>
                      )}
                    </VStack>
                  }
                />
              ) : null}
            </Box>
          </Box>
        </Box>

        <PaginationFooter
          paginationProps={paginationProps}
          mt={0}
          px={4}
          py={2.5}
          bg={'myGray.25'}
          borderTop={'1px solid'}
          borderColor={'myGray.150'}
        />
      </Box>
    </VStack>
  );
}
