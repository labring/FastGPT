'use client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  Flex,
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
import {
  MAX_OPS_EVENT_KEYWORD_LENGTH,
  OpsEventTimeRangeValues
} from '@fastgpt/global/common/opsEvent/constants';
import type { OpsEventTimeRange } from '@fastgpt/global/common/opsEvent/type';
import { SandboxEventOperationValues } from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxErrorCategory,
  SandboxEventOperation
} from '@fastgpt/global/core/ai/sandbox/type';
import type {
  AgentSandboxOpsEventCategoryCount,
  AgentSandboxOpsEventItem,
  GetAgentSandboxOpsEventsQueryInput
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import {
  SingleSelectFilter,
  type SingleSelectFilterOption
} from '@fastgpt/web/components/common/TagFilter';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getAgentSandboxOpsEvents } from '@/web/admin/ops/agentSandboxApi';
import {
  EllipsisText,
  ErrorBanner,
  EventLevelDot,
  FILTER_WRAP_PROPS,
  SelectedFilterChip,
  TH_PROPS
} from './components';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatCompactCount,
  formatDateTime,
  formatRelativeTime,
  formatShortDateTime,
  getSandboxErrorCategoryLabelKey,
  getSandboxEventOperationLabelKey,
  orderSandboxErrorCategoriesByCount,
  SANDBOX_EVENT_RANGE_LABEL_KEY_MAP,
  SANDBOX_SOURCE_LABEL_KEY_MAP,
  type SelectedSandboxTeam,
  TABULAR_NUMS_SX
} from './utils';

type OperationFilterValue = 'all' | SandboxEventOperation;
type CategoryFilterValue = 'all' | SandboxErrorCategory;

type EventsSectionProps = {
  range: OpsEventTimeRange;
  errorCategory: CategoryFilterValue;
  operation: OperationFilterValue;
  keywordInput: string;
  selectedTeam?: SelectedSandboxTeam;
  selectedSandboxIdFilter?: string;
  selectedEventId?: string;
  refreshSignal: number;
  nowMs?: number;
  onRangeChange: (range: OpsEventTimeRange) => void;
  onErrorCategoryChange: (category: CategoryFilterValue) => void;
  onOperationChange: (operation: OperationFilterValue) => void;
  onKeywordInputChange: (keyword: string) => void;
  onClearTeam: () => void;
  onClearSandboxIdFilter: () => void;
  onOpenEventDetail: (event: AgentSandboxOpsEventItem) => void;
  onUpdated: () => void;
  onLoadingChange?: (loading: boolean) => void;
};

const SKELETON_COL_WIDTHS = ['76%', '78%', '74%', '90%'] as const;

/** 沙盒运维看板「异常事件」极简日志流视图：单行筛选栏 + 4 列紧凑分页事件表（点行打开右侧抽屉）。 */
export default function EventsSection({
  range,
  errorCategory,
  operation,
  keywordInput,
  selectedTeam,
  selectedSandboxIdFilter,
  selectedEventId,
  refreshSignal,
  nowMs,
  onRangeChange,
  onErrorCategoryChange,
  onOperationChange,
  onKeywordInputChange,
  onClearTeam,
  onClearSandboxIdFilter,
  onOpenEventDetail,
  onUpdated,
  onLoadingChange
}: EventsSectionProps) {
  const { t } = useSafeTranslation();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pageNumRef = useRef(1);
  const summaryRequestSeqRef = useRef(0);
  const prevRefreshSignalRef = useRef(refreshSignal);

  const debouncedKeyword = useDebounce(keywordInput.trim(), { wait: 300 });
  const [summaryByCategory, setSummaryByCategory] = useState<AgentSandboxOpsEventCategoryCount[]>(
    []
  );

  useEffect(() => {
    return () => {
      summaryRequestSeqRef.current += 1;
      onLoadingChange?.(false);
    };
  }, [onLoadingChange]);

  const fetchEventsPage = useCallback(async (params: GetAgentSandboxOpsEventsQueryInput) => {
    const seq = ++summaryRequestSeqRef.current;
    const res = await getAgentSandboxOpsEvents(params);
    if (seq === summaryRequestSeqRef.current) {
      setSummaryByCategory(res.summaryByCategory);
    }
    return res;
  }, []);

  const eventsParams = useMemo(
    () => ({
      range,
      ...(operation !== 'all' ? { operation } : {}),
      ...(errorCategory !== 'all' ? { errorCategory } : {}),
      ...(selectedTeam ? { teamId: selectedTeam.teamId } : {}),
      ...(selectedSandboxIdFilter ? { sandboxId: selectedSandboxIdFilter } : {}),
      ...(debouncedKeyword ? { keyword: debouncedKeyword } : {})
    }),
    [range, operation, errorCategory, selectedTeam, selectedSandboxIdFilter, debouncedKeyword]
  );

  const {
    data: events,
    isLoading: eventsLoading,
    error: eventsError,
    Pagination,
    total,
    pageSize,
    pageNum,
    getData: refreshEvents
  } = usePagination(fetchEventsPage, {
    defaultPageSize: 20,
    pageSizeCacheKey: 'admin-ops-agent-sandbox-events',
    params: eventsParams,
    refreshDeps: [eventsParams],
    scrollContainerRef,
    onChange: onUpdated
  });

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

  useEffect(() => {
    if (eventsLoading || eventsError || events.length > 0 || pageNum <= 1 || total <= 0) return;
    void refreshEvents(Math.min(Math.max(1, Math.ceil(total / pageSize)), pageNum - 1));
  }, [events.length, eventsError, eventsLoading, pageNum, pageSize, refreshEvents, total]);

  const handleResetFilters = useCallback(() => {
    onRangeChange('24h');
    onOperationChange('all');
    onErrorCategoryChange('all');
    onKeywordInputChange('');
    onClearTeam();
    onClearSandboxIdFilter();
  }, [
    onClearSandboxIdFilter,
    onClearTeam,
    onErrorCategoryChange,
    onKeywordInputChange,
    onOperationChange,
    onRangeChange
  ]);

  const hasActiveFilters =
    range !== '24h' ||
    operation !== 'all' ||
    errorCategory !== 'all' ||
    Boolean(keywordInput.trim()) ||
    Boolean(selectedTeam) ||
    Boolean(selectedSandboxIdFilter);

  const rangeOptions = useMemo<Array<SingleSelectFilterOption<OpsEventTimeRange>>>(
    () =>
      OpsEventTimeRangeValues.map((value) => ({
        label: t(SANDBOX_EVENT_RANGE_LABEL_KEY_MAP[value]),
        value
      })),
    [t]
  );

  const categoryOptions = useMemo<Array<SingleSelectFilterOption<CategoryFilterValue>>>(() => {
    const ordered = orderSandboxErrorCategoriesByCount(summaryByCategory);
    return [
      { label: t('common:All'), value: 'all' },
      ...ordered.map(({ category, count }) => {
        const baseLabel = t(getSandboxErrorCategoryLabelKey(category));
        return {
          label: count > 0 ? `${baseLabel} (${formatCompactCount(count)})` : baseLabel,
          value: category
        };
      })
    ];
  }, [summaryByCategory, t]);

  const operationOptions = useMemo<Array<SingleSelectFilterOption<OperationFilterValue>>>(
    () => [
      { label: t('common:All'), value: 'all' },
      ...SandboxEventOperationValues.map((value) => ({
        label: t(getSandboxEventOperationLabelKey(value)),
        value
      }))
    ],
    [t]
  );

  return (
    <>
      <Flex flexShrink={0} px={[4, 6]} py={3} alignItems={'center'} gap={2} flexWrap={'wrap'}>
        <Box {...FILTER_WRAP_PROPS}>
          <SingleSelectFilter
            title={t('admin:ops_sandbox_events_col_time')}
            value={range}
            options={rangeOptions}
            maxW={'200px'}
            onChange={onRangeChange}
          />
        </Box>
        <Box {...FILTER_WRAP_PROPS}>
          <SingleSelectFilter
            title={t('admin:ops_sandbox_events_filter_category')}
            value={errorCategory}
            options={categoryOptions}
            maxW={'240px'}
            menuMaxW={'280px'}
            listSize={'md'}
            onChange={onErrorCategoryChange}
          />
        </Box>
        <Box {...FILTER_WRAP_PROPS}>
          <SingleSelectFilter
            title={t('admin:ops_sandbox_events_filter_operation')}
            value={operation}
            options={operationOptions}
            maxW={'200px'}
            onChange={onOperationChange}
          />
        </Box>
        {selectedTeam && (
          <SelectedFilterChip
            label={t('common:Team')}
            value={selectedTeam.teamName || selectedTeam.teamId}
            onClear={onClearTeam}
          />
        )}
        {selectedSandboxIdFilter && (
          <SelectedFilterChip
            label={t('admin:ops_sandbox_col_instance')}
            value={selectedSandboxIdFilter}
            mono
            maxW={['100%', '220px']}
            onClear={onClearSandboxIdFilter}
          />
        )}
        {hasActiveFilters && (
          <Button size={'xs'} variant={'grayGhost'} flexShrink={0} onClick={handleResetFilters}>
            {t('admin:ops_sandbox_reset_filters')}
          </Button>
        )}
        <InputGroup
          size={'sm'}
          flex={['1 1 100%', '1 1 160px']}
          minW={['100%', '160px']}
          maxW={['100%', '260px']}
          ml={['0', '0', 'auto']}
        >
          <InputLeftElement h={'36px'} pointerEvents={'none'}>
            <MyIcon name={'common/searchLight'} w={'14px'} color={'myGray.400'} />
          </InputLeftElement>
          <Input
            name={'sandbox-events-keyword'}
            aria-label={t('admin:ops_sandbox_events_search_placeholder')}
            autoComplete={'off'}
            spellCheck={false}
            maxLength={MAX_OPS_EVENT_KEYWORD_LENGTH}
            h={'36px'}
            bg={'white'}
            borderColor={'myGray.250'}
            borderRadius={'6px'}
            fontSize={'xs'}
            value={keywordInput}
            onChange={(e) => onKeywordInputChange(e.target.value)}
            placeholder={t('admin:ops_sandbox_events_search_placeholder')}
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
                onClick={() => onKeywordInputChange('')}
              />
            </InputRightElement>
          )}
        </InputGroup>
      </Flex>

      {eventsError && events.length === 0 && (
        <Box px={[4, 6]} pb={3} flexShrink={0}>
          <ErrorBanner
            singleLine
            message={t('admin:ops_sandbox_events_load_failed', { reason: getErrText(eventsError) })}
            onRetry={() => void refreshEvents(pageNumRef.current)}
          />
        </Box>
      )}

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
          <Table w={'100%'} minW={'760px'} sx={{ tableLayout: 'fixed' }}>
            <Thead>
              <Tr>
                <Th w={'136px'} {...TH_PROPS} pl={4}>
                  {t('admin:ops_sandbox_events_col_time')}
                </Th>
                <Th w={'17%'} {...TH_PROPS}>
                  {t('admin:ops_sandbox_events_col_type')}
                </Th>
                <Th w={'22%'} {...TH_PROPS}>
                  {t('admin:ops_sandbox_events_col_instance_team')}
                </Th>
                <Th {...TH_PROPS} pr={4}>
                  {t('admin:ops_sandbox_events_col_summary')}
                </Th>
              </Tr>
            </Thead>
            <Tbody
              fontSize={'sm'}
              opacity={eventsLoading && events.length > 0 ? 0.65 : 1}
              transition={'opacity 150ms ease'}
            >
              {eventsLoading && events.length === 0
                ? Array.from({ length: 10 }, (_, rowIdx) => (
                    <Tr key={`sk-${rowIdx}`}>
                      {SKELETON_COL_WIDTHS.map((width, colIdx) => (
                        <Td
                          key={colIdx}
                          pl={colIdx === 0 ? 4 : 3}
                          pr={colIdx === 3 ? 4 : 3}
                          py={2.5}
                        >
                          <Skeleton h={'14px'} w={width} borderRadius={'xs'} />
                        </Td>
                      ))}
                    </Tr>
                  ))
                : events.map((item) => {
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

                    const categoryLabel = t(getSandboxErrorCategoryLabelKey(item.errorCategory));

                    const sandboxId = item.sandboxId;
                    const teamLabel = item.teamName || item.teamId || '';
                    const sourceBase =
                      item.sourceName ||
                      item.sourceId ||
                      (item.sourceType ? t(SANDBOX_SOURCE_LABEL_KEY_MAP[item.sourceType]) : '');
                    const sourceLabel =
                      sourceBase && item.sourceDeleted
                        ? `${sourceBase} (${t('admin:ops_sandbox_source_deleted_short')})`
                        : sourceBase;
                    const targetTooltip = sandboxId
                      ? [sandboxId, teamLabel, sourceLabel].filter(Boolean).join(' · ')
                      : '';
                    const targetTooltipOnlyOnOverflow = Boolean(
                      sandboxId && targetTooltip === sandboxId
                    );

                    const upstreamFallback = [
                      item.upstreamStatus !== undefined ? String(item.upstreamStatus) : undefined,
                      item.upstreamCode
                    ]
                      .filter(Boolean)
                      .join(' ');
                    const summaryText = item.message || upstreamFallback || '-';

                    return (
                      <Tr
                        key={item.id}
                        cursor={'pointer'}
                        bg={isSelectedRow ? 'primary.50' : 'white'}
                        transition={FAST_TRANSITION}
                        _hover={{ bg: isSelectedRow ? 'primary.50' : 'myGray.50' }}
                        onClick={() => onOpenEventDetail(item)}
                      >
                        <Td pl={4} pr={3} py={2} sx={TABULAR_NUMS_SX}>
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
                        </Td>

                        <Td px={3} py={2}>
                          <Flex alignItems={'center'} gap={1.5} minW={0}>
                            <EventLevelDot level={item.level} />
                            <EllipsisText
                              as={'button'}
                              type={'button'}
                              display={'block'}
                              maxW={'100%'}
                              textAlign={'left'}
                              fontSize={'12px'}
                              color={'myGray.800'}
                              fontWeight={'500'}
                              borderRadius={'xs'}
                              _focusVisible={FOCUS_VISIBLE_SX}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenEventDetail(item);
                              }}
                              text={categoryLabel}
                            />
                          </Flex>
                        </Td>

                        <Td px={3} py={2}>
                          {sandboxId ? (
                            <EllipsisText
                              fontSize={'12px'}
                              fontFamily={'mono'}
                              color={'myGray.800'}
                              className={'notranslate'}
                              text={sandboxId}
                              tooltip={targetTooltip}
                              showOnlyWhenOverflow={targetTooltipOnlyOnOverflow}
                            />
                          ) : (
                            <Text fontSize={'12px'} color={'myGray.400'}>
                              -
                            </Text>
                          )}
                        </Td>

                        <Td pl={3} pr={4} py={2}>
                          <EllipsisText
                            fontSize={'12px'}
                            color={item.message || upstreamFallback ? 'myGray.700' : 'myGray.400'}
                            className={'notranslate'}
                            tooltipDisabled={!item.message && !upstreamFallback}
                            text={summaryText}
                          />
                        </Td>
                      </Tr>
                    );
                  })}
            </Tbody>
          </Table>

          {!eventsLoading && !eventsError && events.length === 0 && (
            <EmptyTip
              mt={0}
              py={16}
              iconSize={'44px'}
              text={
                <VStack spacing={2} whiteSpace={'normal'}>
                  <Text fontSize={'sm'} color={'myGray.500'}>
                    {hasActiveFilters
                      ? t('admin:ops_sandbox_events_empty_filtered')
                      : t('admin:ops_sandbox_events_empty')}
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
    </>
  );
}
