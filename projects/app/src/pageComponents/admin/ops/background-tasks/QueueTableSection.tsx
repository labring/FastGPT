'use client';
import React, { useMemo } from 'react';
import { Box, Button, Flex, Grid, HStack, Skeleton, Text, VStack } from '@chakra-ui/react';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { AdminOpsQueueSummaryItem } from '@fastgpt/global/openapi/admin/ops/queue';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { NeutralTag, QueueStatusDot, SURFACE_CARD_PROPS } from './components';
import {
  FAST_TRANSITION,
  filterQueueSummaries,
  formatCompactCount,
  formatDurationMs,
  formatQueueWaitMs,
  getQueueDomainLabelKey,
  getQueueLagLevel,
  getQueueNameLabelKey,
  getQueueRowSeverity,
  groupQueueSummariesByDomain,
  type QueueStatusFilter,
  TABULAR_NUMS_SX
} from './utils';

type QueueTableSectionProps = {
  queues: readonly AdminOpsQueueSummaryItem[];
  loading: boolean;
  statusFilter: QueueStatusFilter;
  keywordInput: string;
  selectedQueueName?: string;
  onResetFilters: () => void;
  onOpenQueueDetail: (item: AdminOpsQueueSummaryItem) => void;
};

/** 所有业务域白卡共享的固定像素右列模板，确保整页纵向列对齐无空洞断层。 */
const QUEUE_GRID_TEMPLATE = 'minmax(200px, 1fr) 76px 76px 76px 76px 96px 72px 24px';
const SKELETON_GROUPS = [
  { key: 'sk-g1', rows: 4 },
  { key: 'sk-g2', rows: 3 }
] as const;

/** 实时队列列表：浅灰画布上按 5 大业务域独立成卡，单行紧凑展示 + 6px 状态灯点。 */
export default function QueueTableSection({
  queues,
  loading,
  statusFilter,
  keywordInput,
  selectedQueueName,
  onResetFilters,
  onOpenQueueDetail
}: QueueTableSectionProps) {
  const { t } = useSafeTranslation();

  const filteredQueues = useMemo(
    () =>
      filterQueueSummaries({
        queues,
        statusFilter,
        domainFilter: 'all',
        keyword: keywordInput,
        getDisplayName: (queueName) => t(getQueueNameLabelKey(queueName))
      }),
    [keywordInput, queues, statusFilter, t]
  );

  const groupedQueues = useMemo(
    () => groupQueueSummariesByDomain(filteredQueues),
    [filteredQueues]
  );

  const hasActiveFilters = statusFilter !== 'all' || Boolean(keywordInput.trim());

  const renderCountCell = (
    value: number,
    tone: 'waiting' | 'active' | 'delayed' | 'error' | 'scheduler' = 'scheduler'
  ) => {
    if (value === 0) {
      return (
        <Text fontSize={'13px'} fontWeight={'400'} color={'myGray.500'} sx={TABULAR_NUMS_SX}>
          0
        </Text>
      );
    }

    const colorMap = {
      waiting: 'yellow.700',
      active: 'primary.600',
      delayed: 'myGray.800',
      error: 'red.600',
      scheduler: 'myGray.800'
    } as const;

    return (
      <Text fontSize={'13px'} fontWeight={'600'} color={colorMap[tone]} sx={TABULAR_NUMS_SX}>
        {formatCompactCount(value)}
      </Text>
    );
  };

  if (loading && queues.length === 0) {
    return (
      <VStack align={'stretch'} spacing={4}>
        {SKELETON_GROUPS.map((group) => (
          <Box key={group.key} {...SURFACE_CARD_PROPS} overflow={'hidden'}>
            <Flex
              h={'40px'}
              px={4}
              bg={'myGray.25'}
              borderBottom={'1px solid'}
              borderColor={'myGray.150'}
              alignItems={'center'}
            >
              <Skeleton h={'14px'} w={'84px'} borderRadius={'xs'} />
            </Flex>
            {Array.from({ length: group.rows }, (_, idx) => (
              <Grid
                key={idx}
                templateColumns={QUEUE_GRID_TEMPLATE}
                alignItems={'center'}
                h={'44px'}
                px={4}
                borderBottom={'1px solid'}
                borderColor={'myGray.100'}
                _last={{ borderBottom: 'none' }}
              >
                <HStack spacing={2.5}>
                  <Skeleton h={'6px'} w={'6px'} borderRadius={'full'} />
                  <Skeleton h={'14px'} w={'140px'} borderRadius={'xs'} />
                </HStack>
                {Array.from({ length: 6 }, (_, cIdx) => (
                  <Skeleton
                    key={cIdx}
                    h={'13px'}
                    w={cIdx === 4 ? '44px' : '24px'}
                    ml={'auto'}
                    borderRadius={'xs'}
                  />
                ))}
                <Box />
              </Grid>
            ))}
          </Box>
        ))}
      </VStack>
    );
  }

  if (!loading && filteredQueues.length === 0) {
    return (
      <Box {...SURFACE_CARD_PROPS}>
        <EmptyTip
          mt={0}
          py={16}
          iconSize={'44px'}
          text={
            <VStack spacing={2} whiteSpace={'normal'}>
              <Text fontSize={'sm'} color={'myGray.500'}>
                {hasActiveFilters
                  ? t('admin:ops_queue_empty_filtered')
                  : t('admin:ops_queue_empty')}
              </Text>
              {hasActiveFilters && (
                <Button size={'xs'} variant={'whiteBase'} mt={1} onClick={onResetFilters}>
                  {t('admin:ops_queue_reset_filters')}
                </Button>
              )}
            </VStack>
          }
        />
      </Box>
    );
  }

  return (
    <VStack
      align={'stretch'}
      spacing={4}
      opacity={loading && queues.length > 0 ? 0.65 : 1}
      transition={'opacity 150ms cubic-bezier(0.22, 1, 0.36, 1)'}
    >
      {groupedQueues.map((group) => (
        <Box
          key={group.domain}
          as={'section'}
          aria-label={t(getQueueDomainLabelKey(group.domain))}
          {...SURFACE_CARD_PROPS}
          overflow={'hidden'}
        >
          <Box overflowX={['auto', 'visible']}>
            <Box minW={['660px', '0']}>
              {/* 域卡片表头：域标题与固定列头合一，消除双层表头冲突 */}
              <Grid
                templateColumns={QUEUE_GRID_TEMPLATE}
                alignItems={'center'}
                h={'40px'}
                px={4}
                bg={'myGray.25'}
                borderBottom={'1px solid'}
                borderColor={'myGray.150'}
              >
                <HStack spacing={2} minW={0} sx={TABULAR_NUMS_SX}>
                  <Text
                    as={'h2'}
                    fontSize={'13px'}
                    fontWeight={'600'}
                    color={'myGray.900'}
                    whiteSpace={'nowrap'}
                  >
                    {t(getQueueDomainLabelKey(group.domain))}
                  </Text>
                  <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.500'}>
                    {group.items.length}
                  </Text>
                </HStack>
                <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'} textAlign={'right'}>
                  {t('admin:ops_queue_col_waiting')}
                </Text>
                <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'} textAlign={'right'}>
                  {t('admin:ops_queue_col_active')}
                </Text>
                <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'} textAlign={'right'}>
                  {t('admin:ops_queue_col_delayed')}
                </Text>
                <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'} textAlign={'right'}>
                  {t('admin:ops_queue_col_failed')}
                </Text>
                <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'} textAlign={'right'}>
                  {t('admin:ops_queue_col_longest_wait')}
                </Text>
                <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'} textAlign={'right'}>
                  {t('admin:ops_queue_col_schedulers')}
                </Text>
                <Box aria-hidden={'true'} />
              </Grid>

              {/* 域内单行紧凑队列列表 */}
              <Box as={'ul'} listStyleType={'none'} m={0} p={0}>
                {group.items.map((item) => {
                  const isInspectable = item.queueName !== UNKNOWN_ENUM_VALUE;
                  const isSelected = isInspectable && selectedQueueName === item.queueName;
                  const severity = getQueueRowSeverity(item);
                  const lagLevel = getQueueLagLevel(item);
                  const dotStatus: 'error' | 'waiting' | 'active' | 'idle' =
                    severity === 'error'
                      ? 'error'
                      : severity === 'warn' || item.counts.waiting > 0
                        ? 'waiting'
                        : item.counts.active > 0
                          ? 'active'
                          : 'idle';
                  const hasActivity =
                    item.counts.failed > 0 ||
                    item.counts.waiting > 0 ||
                    item.counts.active > 0 ||
                    item.counts.delayed > 0 ||
                    item.isPaused;
                  const waitText = formatQueueWaitMs(item.oldestWaitingMs);
                  const waitColor =
                    waitText === '-'
                      ? 'myGray.500'
                      : lagLevel === 'error'
                        ? 'red.600'
                        : lagLevel === 'warn'
                          ? 'yellow.700'
                          : 'myGray.800';
                  const waitTooltip =
                    waitText !== '-'
                      ? t('admin:ops_queue_lag_threshold_tip', {
                          warn: formatDurationMs(item.lagWarnMs),
                          error: formatDurationMs(item.lagErrorMs)
                        })
                      : '';
                  const queueLabel = t(getQueueNameLabelKey(item.queueName));
                  const defaultBg = isSelected
                    ? 'primary.50'
                    : severity === 'error'
                      ? 'rgba(217, 45, 32, 0.025)'
                      : 'white';
                  const hoverBg = isSelected
                    ? 'primary.50'
                    : severity === 'error'
                      ? 'rgba(217, 45, 32, 0.055)'
                      : 'myGray.50';

                  const rowCells = (
                    <>
                      {/* 队列名：6px 状态灯点 + 单行中文名（悬停显示英文队列 ID） */}
                      <Flex alignItems={'center'} gap={2.5} minW={0} pr={3}>
                        <QueueStatusDot status={dotStatus} />
                        <MyTooltip
                          label={item.queueName}
                          shouldWrapChildren={false}
                          isDisabled={item.queueName === UNKNOWN_ENUM_VALUE}
                        >
                          <Box
                            minW={0}
                            overflow={'hidden'}
                            textOverflow={'ellipsis'}
                            whiteSpace={'nowrap'}
                            fontSize={'13px'}
                            fontWeight={hasActivity || isSelected ? '600' : '500'}
                            color={
                              isSelected
                                ? 'primary.700'
                                : isInspectable
                                  ? 'myGray.900'
                                  : 'myGray.600'
                            }
                          >
                            {queueLabel}
                          </Box>
                        </MyTooltip>
                        {item.isPaused && (
                          <NeutralTag>{t('admin:ops_queue_badge_paused')}</NeutralTag>
                        )}
                        {item.deprecated && (
                          <NeutralTag>{t('admin:ops_queue_badge_residual')}</NeutralTag>
                        )}
                      </Flex>

                      <Box textAlign={'right'}>
                        {renderCountCell(item.counts.waiting, 'waiting')}
                      </Box>
                      <Box textAlign={'right'}>{renderCountCell(item.counts.active, 'active')}</Box>
                      <Box textAlign={'right'}>
                        {renderCountCell(item.counts.delayed, 'delayed')}
                      </Box>
                      <Box textAlign={'right'}>{renderCountCell(item.counts.failed, 'error')}</Box>

                      <Box textAlign={'right'} sx={TABULAR_NUMS_SX}>
                        <MyTooltip
                          label={waitTooltip}
                          shouldWrapChildren={false}
                          isDisabled={!waitTooltip}
                        >
                          <Text
                            as={'span'}
                            fontSize={'13px'}
                            fontWeight={
                              waitText === '-' ? '400' : lagLevel !== 'normal' ? '600' : '500'
                            }
                            color={waitColor}
                            whiteSpace={'nowrap'}
                          >
                            {waitText}
                          </Text>
                        </MyTooltip>
                      </Box>

                      <Box textAlign={'right'}>
                        {renderCountCell(item.schedulerCount, 'scheduler')}
                      </Box>

                      <Flex justifyContent={'flex-end'} alignItems={'center'}>
                        {isInspectable && (
                          <MyIcon
                            className={'ops-row-chevron'}
                            name={'core/chat/chevronRight'}
                            w={'14px'}
                            color={isSelected ? 'primary.600' : 'myGray.400'}
                            transition={
                              'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms ease'
                            }
                          />
                        )}
                      </Flex>
                    </>
                  );

                  return (
                    <Box
                      key={`${item.domain}:${item.queueName}`}
                      as={'li'}
                      borderBottom={'1px solid'}
                      borderColor={'myGray.100'}
                      _last={{ borderBottom: 'none' }}
                    >
                      {isInspectable ? (
                        <Grid
                          as={'button'}
                          type={'button'}
                          w={'100%'}
                          textAlign={'left'}
                          templateColumns={QUEUE_GRID_TEMPLATE}
                          alignItems={'center'}
                          h={'44px'}
                          px={4}
                          bg={defaultBg}
                          cursor={'pointer'}
                          transition={FAST_TRANSITION}
                          _hover={{ bg: hoverBg }}
                          _focusVisible={{
                            outline: 'none',
                            boxShadow: 'inset 0 0 0 2px var(--chakra-colors-primary-400)'
                          }}
                          sx={{
                            '&:hover .ops-row-chevron': {
                              color: isSelected ? 'primary.600' : 'myGray.600',
                              transform: 'translateX(2px)'
                            }
                          }}
                          onClick={() => onOpenQueueDetail(item)}
                        >
                          {rowCells}
                        </Grid>
                      ) : (
                        <Grid
                          w={'100%'}
                          textAlign={'left'}
                          templateColumns={QUEUE_GRID_TEMPLATE}
                          alignItems={'center'}
                          h={'44px'}
                          px={4}
                          bg={defaultBg}
                        >
                          {rowCells}
                        </Grid>
                      )}
                    </Box>
                  );
                })}
              </Box>
            </Box>
          </Box>
        </Box>
      ))}
    </VStack>
  );
}
