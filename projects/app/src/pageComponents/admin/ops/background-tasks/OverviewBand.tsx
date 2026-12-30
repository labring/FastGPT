'use client';
import React from 'react';
import { Box, Flex, Grid, HStack, Skeleton, Text } from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { OpsQueueName } from '@fastgpt/global/common/opsQueue/constants';
import type { GetAdminOpsQueueOverviewResponse } from '@fastgpt/global/openapi/admin/ops/queue';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { EllipsisText } from '../agent-sandbox/components';
import { ErrorBanner, SURFACE_CARD_PROPS } from './components';
import { formatCompactCount } from '../agent-sandbox/utils';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatQueueWaitMs,
  getDistributionSegments,
  getQueueLagLevel,
  getQueueNameLabelKey,
  type QueueStatusFilter,
  TABULAR_NUMS_SX
} from './utils';

type OverviewBandProps = {
  overview?: GetAdminOpsQueueOverviewResponse;
  loading: boolean;
  error?: unknown;
  activeView: 'queues' | 'events';
  statusFilter: QueueStatusFilter;
  onRetry: () => void;
  onSelectStatusFilter: (filter: Exclude<QueueStatusFilter, 'all'>) => void;
  onOpenLongestLagQueue: (queueName: OpsQueueName) => void;
  onOpenEventsView: () => void;
};

type DistributionMetricDef = {
  key: Exclude<QueueStatusFilter, 'all'>;
  labelKey: string;
  color: string;
  activeTextColor: string;
  count: number;
  pct: number;
};

/** 顶部一体化遥测概览条：单张细线白卡内左置实时分布与 4 项指标，右置需要关注焦点。 */
export default function OverviewBand({
  overview,
  loading,
  error,
  activeView,
  statusFilter,
  onRetry,
  onSelectStatusFilter,
  onOpenLongestLagQueue,
  onOpenEventsView
}: OverviewBandProps) {
  const { t } = useSafeTranslation();

  if (error && !overview) {
    return (
      <Box px={[4, 6]} flexShrink={0}>
        <ErrorBanner
          singleLine
          message={t('admin:ops_queue_overview_load_failed', { reason: getErrText(error) })}
          onRetry={onRetry}
        />
      </Box>
    );
  }

  const isSkeleton = loading && !overview;
  const totals = overview?.totals;
  const waiting = totals?.waiting ?? 0;
  const active = totals?.active ?? 0;
  const delayed = totals?.delayed ?? 0;
  const failed = totals?.failed ?? 0;
  const attentionQueuesCount = totals?.attentionQueuesCount ?? 0;

  const segments = getDistributionSegments({ waiting, active, delayed, failed });
  const metrics: DistributionMetricDef[] = [
    {
      key: 'waiting',
      labelKey: i18nT('admin:ops_queue_dist_waiting'),
      color: 'yellow.500',
      activeTextColor: 'myGray.900',
      count: waiting,
      pct: segments.waitingPct
    },
    {
      key: 'active',
      labelKey: i18nT('admin:ops_queue_dist_active'),
      color: 'primary.500',
      activeTextColor: 'myGray.900',
      count: active,
      pct: segments.activePct
    },
    {
      key: 'delayed',
      labelKey: i18nT('admin:ops_queue_dist_delayed'),
      color: 'myGray.400',
      activeTextColor: 'myGray.900',
      count: delayed,
      pct: segments.delayedPct
    },
    {
      key: 'failed',
      labelKey: i18nT('admin:ops_queue_dist_failed'),
      color: 'red.500',
      activeTextColor: 'red.600',
      count: failed,
      pct: segments.failedPct
    }
  ];

  const longestLag = overview?.attention.longestLagQueue ?? null;
  const longestLagQueueMeta =
    longestLag && longestLag.queueName !== UNKNOWN_ENUM_VALUE
      ? overview?.queues.find((q) => q.queueName === longestLag.queueName)
      : undefined;
  const longestLagLevel =
    longestLag && longestLagQueueMeta
      ? getQueueLagLevel({
          oldestWaitingMs: longestLag.oldestWaitingMs,
          lagWarnMs: longestLagQueueMeta.lagWarnMs,
          lagErrorMs: longestLagQueueMeta.lagErrorMs
        })
      : 'normal';
  const canOpenLongestLag = Boolean(longestLag && longestLag.queueName !== UNKNOWN_ENUM_VALUE);
  const recentEvents24hCount = overview?.attention.recentEvents24hCount ?? 0;
  const activeSegments = metrics.filter((metric) => metric.count > 0);

  return (
    <Box px={[4, 6]} flexShrink={0}>
      <Grid
        {...SURFACE_CARD_PROPS}
        overflow={'hidden'}
        templateColumns={['1fr', 'minmax(0, 1.65fr) 1px minmax(260px, 1fr)']}
      >
        {/* 左侧：实时任务分布 */}
        <Box px={5} py={4} minW={0}>
          <Flex alignItems={'center'} justifyContent={'space-between'} gap={3} mb={2.5}>
            <Text fontSize={'12px'} fontWeight={'600'} color={'myGray.700'} whiteSpace={'nowrap'}>
              {t('admin:ops_queue_overview_distribution')}
            </Text>
            {isSkeleton ? (
              <Skeleton h={'14px'} w={'96px'} borderRadius={'xs'} />
            ) : (
              <HStack spacing={2} fontSize={'12px'} sx={TABULAR_NUMS_SX}>
                {attentionQueuesCount > 0 && (
                  <>
                    <Text
                      color={failed > 0 ? 'red.600' : 'yellow.700'}
                      fontWeight={'500'}
                      whiteSpace={'nowrap'}
                    >
                      {t('admin:ops_queue_overview_attention_queues', {
                        count: attentionQueuesCount
                      })}
                    </Text>
                    <Text color={'myGray.300'} aria-hidden={'true'}>
                      ·
                    </Text>
                  </>
                )}
                <Text color={'myGray.600'} whiteSpace={'nowrap'}>
                  {t('admin:ops_queue_overview_total_queues', {
                    count: totals?.totalQueues ?? 0
                  })}
                </Text>
              </HStack>
            )}
          </Flex>

          {isSkeleton ? (
            <Skeleton h={'6px'} w={'100%'} borderRadius={'full'} mb={3} />
          ) : (
            <Flex
              w={'100%'}
              h={'6px'}
              borderRadius={'full'}
              bg={'myGray.100'}
              overflow={'visible'}
              mb={3}
              gap={segments.total > 0 ? '2px' : 0}
            >
              {activeSegments.map((metric, idx) => (
                <Box
                  key={metric.key}
                  as={'button'}
                  type={'button'}
                  aria-label={`${t(metric.labelKey)}: ${metric.count}`}
                  h={'100%'}
                  bg={metric.color}
                  borderLeftRadius={idx === 0 ? 'full' : '2px'}
                  borderRightRadius={idx === activeSegments.length - 1 ? 'full' : '2px'}
                  style={{ flexGrow: metric.pct, minWidth: '6px' }}
                  transition={FAST_TRANSITION}
                  _hover={{ opacity: 0.85 }}
                  _focusVisible={FOCUS_VISIBLE_SX}
                  onClick={() => onSelectStatusFilter(metric.key)}
                />
              ))}
            </Flex>
          )}

          <Grid
            templateColumns={['repeat(2, minmax(0, 1fr))', 'repeat(4, minmax(0, 1fr))']}
            gap={2}
          >
            {metrics.map((metric) => {
              const isSelected = activeView === 'queues' && statusFilter === metric.key;
              const valueColor = metric.count > 0 ? metric.activeTextColor : 'myGray.600';

              return (
                <Box
                  key={metric.key}
                  as={'button'}
                  type={'button'}
                  aria-pressed={isSelected}
                  textAlign={'left'}
                  px={2.5}
                  py={1.5}
                  borderRadius={'8px'}
                  bg={isSelected ? 'primary.50' : 'transparent'}
                  boxShadow={
                    isSelected ? 'inset 0 0 0 1px var(--chakra-colors-primary-200)' : 'none'
                  }
                  transition={FAST_TRANSITION}
                  _hover={{ bg: isSelected ? 'primary.50' : 'myGray.50' }}
                  _focusVisible={FOCUS_VISIBLE_SX}
                  onClick={() => onSelectStatusFilter(metric.key)}
                >
                  <HStack spacing={1.5} mb={1}>
                    <Box
                      as={'span'}
                      w={'6px'}
                      h={'6px'}
                      borderRadius={'full'}
                      bg={metric.count > 0 ? metric.color : 'myGray.300'}
                      flexShrink={0}
                    />
                    <EllipsisText
                      fontSize={'12px'}
                      fontWeight={'500'}
                      color={isSelected ? 'primary.700' : 'myGray.600'}
                      text={t(metric.labelKey)}
                    />
                  </HStack>
                  {isSkeleton ? (
                    <Skeleton h={'22px'} w={'40px'} borderRadius={'xs'} />
                  ) : (
                    <Text
                      fontSize={'20px'}
                      fontWeight={'600'}
                      lineHeight={'1.2'}
                      color={isSelected ? 'primary.700' : valueColor}
                      sx={TABULAR_NUMS_SX}
                    >
                      {formatCompactCount(metric.count)}
                    </Text>
                  )}
                </Box>
              );
            })}
          </Grid>
        </Box>

        {/* 分隔细线（桌面竖线 / 移动横线） */}
        <Box bg={'myGray.150'} h={['1px', 'auto']} w={['100%', '1px']} />

        {/* 右侧：当前需要关注 */}
        <Flex px={5} py={4} flexDirection={'column'} justifyContent={'space-between'} minW={0}>
          <Text
            fontSize={'12px'}
            fontWeight={'600'}
            color={'myGray.700'}
            mb={2}
            whiteSpace={'nowrap'}
          >
            {t('admin:ops_queue_overview_attention_title')}
          </Text>

          <Flex flexDirection={'column'} flex={1} justifyContent={'center'}>
            {/* 第 1 行：最长排队队列 */}
            {isSkeleton ? (
              <Flex alignItems={'center'} justifyContent={'space-between'} py={2}>
                <Skeleton h={'16px'} w={'42%'} borderRadius={'xs'} />
                <Skeleton h={'16px'} w={'30%'} borderRadius={'xs'} />
              </Flex>
            ) : longestLag ? (
              <Flex
                as={'button'}
                type={'button'}
                disabled={!canOpenLongestLag}
                w={'100%'}
                py={2}
                px={2.5}
                mx={-2.5}
                alignItems={'center'}
                justifyContent={'space-between'}
                gap={3}
                borderRadius={'8px'}
                textAlign={'left'}
                transition={FAST_TRANSITION}
                cursor={canOpenLongestLag ? 'pointer' : 'default'}
                _hover={canOpenLongestLag ? { bg: 'myGray.50' } : undefined}
                _focusVisible={FOCUS_VISIBLE_SX}
                sx={
                  canOpenLongestLag
                    ? {
                        '&:hover .ops-chevron': {
                          color: 'myGray.700',
                          transform: 'translateX(2px)'
                        }
                      }
                    : undefined
                }
                onClick={() => {
                  if (longestLag.queueName !== UNKNOWN_ENUM_VALUE) {
                    onOpenLongestLagQueue(longestLag.queueName);
                  }
                }}
              >
                <Box minW={0} flex={1}>
                  <Text fontSize={'12px'} color={'myGray.600'} mb={0.5} whiteSpace={'nowrap'}>
                    {t('admin:ops_queue_attention_longest_lag')}
                  </Text>
                  <EllipsisText
                    fontSize={'13px'}
                    fontWeight={'600'}
                    color={'myGray.900'}
                    text={t(getQueueNameLabelKey(longestLag.queueName))}
                  />
                </Box>
                <HStack spacing={1.5} flexShrink={0}>
                  <Text
                    fontSize={'13px'}
                    fontWeight={'600'}
                    color={
                      longestLagLevel === 'error'
                        ? 'red.600'
                        : longestLagLevel === 'warn'
                          ? 'yellow.700'
                          : 'myGray.800'
                    }
                    sx={TABULAR_NUMS_SX}
                  >
                    {formatQueueWaitMs(longestLag.oldestWaitingMs)}
                  </Text>
                  {canOpenLongestLag && (
                    <MyIcon
                      className={'ops-chevron'}
                      name={'core/chat/chevronRight'}
                      w={'14px'}
                      color={'myGray.400'}
                      transition={
                        'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms ease'
                      }
                    />
                  )}
                </HStack>
              </Flex>
            ) : (
              <Flex py={2} alignItems={'center'} justifyContent={'space-between'} gap={3}>
                <Text
                  fontSize={'12px'}
                  fontWeight={'500'}
                  color={'myGray.600'}
                  whiteSpace={'nowrap'}
                >
                  {t('admin:ops_queue_attention_longest_lag')}
                </Text>
                <Text fontSize={'12px'} color={'myGray.500'} whiteSpace={'nowrap'}>
                  {t('admin:ops_queue_attention_no_backlog')}
                </Text>
              </Flex>
            )}

            <Box h={'1px'} bg={'myGray.150'} my={1} />

            {/* 第 2 行：近 24h 异常事件 */}
            {isSkeleton ? (
              <Flex alignItems={'center'} justifyContent={'space-between'} py={2}>
                <Skeleton h={'16px'} w={'46%'} borderRadius={'xs'} />
                <Skeleton h={'16px'} w={'20%'} borderRadius={'xs'} />
              </Flex>
            ) : (
              <Flex
                as={'button'}
                type={'button'}
                w={'100%'}
                py={2}
                px={2.5}
                mx={-2.5}
                alignItems={'center'}
                justifyContent={'space-between'}
                gap={3}
                borderRadius={'8px'}
                textAlign={'left'}
                transition={FAST_TRANSITION}
                _hover={{ bg: 'myGray.50' }}
                _focusVisible={FOCUS_VISIBLE_SX}
                sx={{
                  '&:hover .ops-chevron': {
                    color: 'myGray.700',
                    transform: 'translateX(2px)'
                  }
                }}
                onClick={onOpenEventsView}
              >
                <Text
                  fontSize={'12px'}
                  fontWeight={'500'}
                  color={'myGray.700'}
                  whiteSpace={'nowrap'}
                >
                  {t('admin:ops_queue_attention_recent_events_24h')}
                </Text>
                <HStack spacing={1.5} flexShrink={0}>
                  <Text
                    fontSize={'14px'}
                    fontWeight={'600'}
                    color={recentEvents24hCount > 0 ? 'red.600' : 'myGray.900'}
                    sx={TABULAR_NUMS_SX}
                  >
                    {formatCompactCount(recentEvents24hCount)}
                  </Text>
                  <MyIcon
                    className={'ops-chevron'}
                    name={'core/chat/chevronRight'}
                    w={'14px'}
                    color={'myGray.400'}
                    transition={'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms ease'}
                  />
                </HStack>
              </Flex>
            )}
          </Flex>
        </Flex>
      </Grid>
    </Box>
  );
}
