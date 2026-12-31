'use client';
import React, { useCallback, useMemo, useRef, useState } from 'react';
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
  Text
} from '@chakra-ui/react';
import {
  MAX_OPS_EVENT_KEYWORD_LENGTH,
  OpsEventTimeRangeValues
} from '@fastgpt/global/common/opsEvent/constants';
import type { OpsEventLevel, OpsEventTimeRange } from '@fastgpt/global/common/opsEvent/type';
import type {
  OpsQueueErrorCategory,
  OpsQueueName
} from '@fastgpt/global/common/opsQueue/constants';
import type {
  AdminOpsQueueEventItem,
  AdminOpsQueueSummaryItem
} from '@fastgpt/global/openapi/admin/ops/queue';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import MyIcon from '@fastgpt/web/components/common/Icon';
import {
  SingleSelectFilter,
  type SingleSelectFilterOption
} from '@fastgpt/web/components/common/TagFilter';
import BoxPageRoot from '@/components/admin/BoxContainer/PageRoot';
import { accountTitleTextStyles } from '@/pageComponents/account/styles';
import { getAdminOpsQueueOverview } from '@/web/admin/ops/queueOpsApi';
import OverviewBand from './OverviewBand';
import QueueTableSection from './QueueTableSection';
import QueueDetailDrawer from './QueueDetailDrawer';
import QueueEventsSection from './QueueEventsSection';
import EventDetailDrawer from './EventDetailDrawer';
import { FILTER_WRAP_PROPS } from './components';
import { formatCompactCount } from '../agent-sandbox/utils';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatClockTime,
  getQueueLagLevel,
  OPS_QUEUE_EVENT_RANGE_LABEL_KEY_MAP,
  resolveDefaultQueueDrawerTab,
  type QueueDrawerTab,
  type QueueStatusFilter,
  TABULAR_NUMS_SX
} from './utils';

type ActiveOpsView = 'queues' | 'events';
type DrawerTarget = {
  queueName: OpsQueueName;
  tab: QueueDrawerTab;
};

/** 运维看板 → 后台任务（与全局管理后台对齐的固定 64px 页头 + 浅冷灰单滚画布 + 无割裂线吸顶工作栏）。 */
export default function BackgroundTasksOpsPage(): JSX.Element {
  const { t } = useSafeTranslation();

  const [activeView, setActiveView] = useState<ActiveOpsView>('queues');
  const [statusFilter, setStatusFilter] = useState<QueueStatusFilter>('all');
  const [queueKeywordInput, setQueueKeywordInput] = useState('');

  const [eventsRange, setEventsRange] = useState<OpsEventTimeRange>('24h');
  const [eventsQueueFilter, setEventsQueueFilter] = useState<'all' | OpsQueueName>('all');
  const [eventsCategory, setEventsCategory] = useState<'all' | OpsQueueErrorCategory>('all');
  const [eventsLevel, setEventsLevel] = useState<'all' | OpsEventLevel>('all');
  const [eventsKeywordInput, setEventsKeywordInput] = useState('');
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsRefreshSignal, setEventsRefreshSignal] = useState(0);

  const pageScrollRef = useRef<HTMLDivElement>(null);
  const tabAnchorRef = useRef<HTMLDivElement>(null);

  const [nowMs, setNowMs] = useState<number | undefined>();
  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget | undefined>();
  const [selectedEvent, setSelectedEvent] = useState<AdminOpsQueueEventItem | undefined>();

  const scrollToTabTopIfPast = useCallback(() => {
    const scrollEl = pageScrollRef.current;
    const anchorEl = tabAnchorRef.current;
    if (scrollEl && anchorEl && scrollEl.scrollTop > anchorEl.offsetTop) {
      scrollEl.scrollTop = anchorEl.offsetTop;
    }
  }, []);

  const handleViewChange = useCallback(
    (nextView: ActiveOpsView) => {
      setActiveView(nextView);
      scrollToTabTopIfPast();
    },
    [scrollToTabTopIfPast]
  );

  const {
    data: overview,
    loading: overviewLoading,
    error: overviewError,
    run: triggerOverviewRefresh
  } = useRequest(getAdminOpsQueueOverview, {
    manual: false,
    errorToast: '',
    onSuccess: () => setNowMs(Date.now())
  });

  const queues = useMemo(() => overview?.queues ?? [], [overview?.queues]);
  const selectedQueueSummary = useMemo(
    () =>
      drawerTarget ? queues.find((item) => item.queueName === drawerTarget.queueName) : undefined,
    [drawerTarget, queues]
  );

  const statusCounts = useMemo(() => {
    let failed = 0;
    let waiting = 0;
    let active = 0;
    let delayed = 0;
    for (const q of queues) {
      if (q.counts.failed > 0) failed += 1;
      if (q.counts.waiting > 0 || getQueueLagLevel(q) !== 'normal') waiting += 1;
      if (q.counts.active > 0) active += 1;
      if (q.counts.delayed > 0) delayed += 1;
    }
    return { all: queues.length, failed, waiting, active, delayed };
  }, [queues]);

  const statusFilterOptions = useMemo<Array<SingleSelectFilterOption<QueueStatusFilter>>>(() => {
    const withCount = (label: string, count: number) =>
      count > 0 ? `${label} (${formatCompactCount(count)})` : label;

    return [
      { label: t('common:All'), value: 'all' },
      {
        label: withCount(t('admin:ops_queue_filter_has_failed'), statusCounts.failed),
        value: 'failed'
      },
      {
        label: withCount(t('admin:ops_queue_filter_has_backlog'), statusCounts.waiting),
        value: 'waiting'
      },
      {
        label: withCount(t('admin:ops_queue_filter_running'), statusCounts.active),
        value: 'active'
      },
      {
        label: withCount(t('admin:ops_queue_dist_delayed'), statusCounts.delayed),
        value: 'delayed'
      }
    ];
  }, [statusCounts, t]);

  const handleRefreshAll = useCallback(() => {
    triggerOverviewRefresh();
    if (activeView === 'events') {
      setEventsRefreshSignal((prev) => prev + 1);
    }
  }, [activeView, triggerOverviewRefresh]);

  const handleSelectOverviewStatus = useCallback(
    (target: Exclude<QueueStatusFilter, 'all'>) => {
      if (activeView !== 'queues') {
        setActiveView('queues');
        setStatusFilter(target);
        return;
      }
      setStatusFilter((prev) => (prev === target ? 'all' : target));
    },
    [activeView]
  );

  const handleOpenLongestLagQueue = useCallback((queueName: OpsQueueName) => {
    setDrawerTarget({ queueName, tab: 'waiting' });
  }, []);

  const handleOpenQueueDetail = useCallback((item: AdminOpsQueueSummaryItem) => {
    if (item.queueName === 'unknown') return;
    setDrawerTarget({
      queueName: item.queueName,
      tab: resolveDefaultQueueDrawerTab(item)
    });
  }, []);

  const handleResetQueueFilters = useCallback(() => {
    setStatusFilter('all');
    setQueueKeywordInput('');
  }, []);

  const handleEventsUpdated = useCallback(() => {
    setNowMs(Date.now());
  }, []);

  const snapshotClock = overview?.generatedAt ? formatClockTime(overview.generatedAt) : '';
  const totalQueues = overview?.totals.totalQueues;
  const recentEvents24hCount = overview?.attention.recentEvents24hCount;
  const hasActiveQueueFilters = statusFilter !== 'all' || Boolean(queueKeywordInput.trim());

  const viewTabs = useMemo(
    () => [
      {
        value: 'queues' as const,
        title: t('admin:ops_queue_view_queues'),
        badge: totalQueues !== undefined ? formatCompactCount(totalQueues) : undefined
      },
      {
        value: 'events' as const,
        title: t('admin:ops_queue_view_events'),
        badge:
          recentEvents24hCount !== undefined ? formatCompactCount(recentEvents24hCount) : undefined
      }
    ],
    [recentEvents24hCount, t, totalQueues]
  );

  return (
    <BoxPageRoot
      display={'flex'}
      flexDirection={'column'}
      h={['auto', '100%']}
      minH={'100%'}
      overflow={['visible', 'hidden']}
      p={0}
      bg={'myGray.50'}
    >
      {/* 全局一致的固定 64px 白底顶栏，切换管理后台页面无高度/底色抖动 */}
      <Flex
        h={'64px'}
        flexShrink={0}
        px={[4, 6]}
        bg={'white'}
        alignItems={'center'}
        justifyContent={'space-between'}
        borderBottom={'1px solid'}
        borderColor={'myGray.200'}
        gap={3}
      >
        <HStack spacing={3} flex={1} minW={0}>
          <Box as={'h1'} {...accountTitleTextStyles} flexShrink={0} whiteSpace={'nowrap'}>
            {t('admin:menu_ops_background_tasks')}
          </Box>
          {snapshotClock && snapshotClock !== '-' && (
            <Text
              display={['none', 'inline']}
              fontSize={'12px'}
              color={'myGray.500'}
              whiteSpace={'nowrap'}
              sx={TABULAR_NUMS_SX}
            >
              {t('admin:ops_queue_snapshot_at', { time: snapshotClock })}
            </Text>
          )}
        </HStack>

        <Button
          size={'sm'}
          variant={'whiteBase'}
          isLoading={overviewLoading || (activeView === 'events' && eventsLoading)}
          leftIcon={<MyIcon name={'common/refresh'} w={'14px'} />}
          onClick={handleRefreshAll}
        >
          {t('common:refresh')}
        </Button>
      </Flex>

      {/* 单滚浅冷灰内容画布：概览条自然滚走，分段视图切换与筛选工具栏无分割线吸顶 */}
      <Box
        ref={pageScrollRef}
        flex={1}
        minH={0}
        overflowY={['visible', 'auto']}
        overflowX={'hidden'}
        scrollPaddingTop={'68px'}
        position={'relative'}
      >
        <Box pt={4}>
          <OverviewBand
            overview={overview}
            loading={overviewLoading}
            error={overviewError}
            activeView={activeView}
            statusFilter={statusFilter}
            onRetry={triggerOverviewRefresh}
            onSelectStatusFilter={handleSelectOverviewStatus}
            onOpenLongestLagQueue={handleOpenLongestLagQueue}
            onOpenEventsView={() => handleViewChange('events')}
          />
        </Box>

        {/* 吸顶浮动工作栏：分段切换取代下划线 Tab，常态无多余横线，仅吸顶时渐现极浅底边 */}
        <Box ref={tabAnchorRef} h={0} mt={2} aria-hidden={'true'} />
        <Box
          position={'sticky'}
          top={0}
          zIndex={10}
          sx={{
            containerType: 'scroll-state',
            containerName: 'ops-workspace-bar'
          }}
        >
          <Flex
            px={[4, 6]}
            py={3}
            bg={'rgba(247, 248, 250, 0.92)'}
            backdropFilter={'blur(8px)'}
            borderBottom={'1px solid'}
            borderBottomColor={'transparent'}
            alignItems={'center'}
            justifyContent={'space-between'}
            columnGap={3}
            rowGap={2}
            flexWrap={'wrap'}
            transition={FAST_TRANSITION}
            sx={{
              '@container ops-workspace-bar scroll-state(stuck: top)': {
                bg: 'rgba(255, 255, 255, 0.96)',
                borderBottomColor: 'myGray.200',
                boxShadow: '0 1px 4px rgba(17, 24, 36, 0.05)'
              }
            }}
          >
            {/* 左侧：分段视图切换器（无下划线、无通栏横线） */}
            <HStack
              role={'tablist'}
              spacing={1}
              p={'3px'}
              h={'36px'}
              borderRadius={'8px'}
              bg={'myGray.150'}
              flexShrink={0}
            >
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
                    h={'30px'}
                    px={3}
                    borderRadius={'6px'}
                    bg={isActive ? 'white' : 'transparent'}
                    boxShadow={isActive ? '0 1px 2px rgba(17, 24, 36, 0.08)' : 'none'}
                    color={isActive ? 'myGray.900' : 'myGray.600'}
                    fontSize={'13px'}
                    fontWeight={isActive ? '600' : '500'}
                    whiteSpace={'nowrap'}
                    transition={FAST_TRANSITION}
                    _hover={{ color: 'myGray.900' }}
                    _focusVisible={FOCUS_VISIBLE_SX}
                    sx={TABULAR_NUMS_SX}
                    onClick={() => handleViewChange(tab.value)}
                  >
                    <span>{tab.title}</span>
                    {tab.badge !== undefined && (
                      <Text
                        as={'span'}
                        fontSize={'12px'}
                        color={
                          tab.value === 'events' && (recentEvents24hCount ?? 0) > 0
                            ? 'red.600'
                            : isActive
                              ? 'primary.600'
                              : 'myGray.500'
                        }
                        fontWeight={'500'}
                      >
                        {tab.badge}
                      </Text>
                    )}
                  </Box>
                );
              })}
            </HStack>

            {/* 右侧：统一 36px 高度的纯白细线控件，无割裂风格混排 */}
            {activeView === 'queues' ? (
              <Flex
                alignItems={'center'}
                gap={2}
                flexWrap={'wrap'}
                justifyContent={['flex-start', 'flex-end']}
                flex={['1 1 100%', '0 1 auto']}
              >
                {statusCounts.failed > 0 && (
                  <Box
                    as={'button'}
                    type={'button'}
                    aria-pressed={statusFilter === 'failed'}
                    display={'inline-flex'}
                    alignItems={'center'}
                    gap={1.5}
                    h={'36px'}
                    px={3}
                    borderRadius={'6px'}
                    border={'1px solid'}
                    borderColor={statusFilter === 'failed' ? 'red.300' : 'myGray.200'}
                    bg={statusFilter === 'failed' ? 'red.50' : 'white'}
                    color={statusFilter === 'failed' ? 'red.700' : 'myGray.700'}
                    fontSize={'13px'}
                    fontWeight={'500'}
                    whiteSpace={'nowrap'}
                    transition={FAST_TRANSITION}
                    _hover={{
                      borderColor: statusFilter === 'failed' ? 'red.400' : 'red.200',
                      bg: 'red.25'
                    }}
                    _focusVisible={FOCUS_VISIBLE_SX}
                    sx={TABULAR_NUMS_SX}
                    onClick={() =>
                      setStatusFilter((prev) => (prev === 'failed' ? 'all' : 'failed'))
                    }
                  >
                    <Box
                      as={'span'}
                      w={'6px'}
                      h={'6px'}
                      borderRadius={'full'}
                      bg={'red.500'}
                      flexShrink={0}
                    />
                    <span>{t('admin:ops_queue_filter_has_failed')}</span>
                    <Text as={'span'} color={'red.600'} fontWeight={'600'}>
                      {formatCompactCount(statusCounts.failed)}
                    </Text>
                  </Box>
                )}

                <Box {...FILTER_WRAP_PROPS}>
                  <SingleSelectFilter
                    title={t('common:Status')}
                    value={statusFilter}
                    options={statusFilterOptions}
                    maxW={'200px'}
                    onChange={setStatusFilter}
                  />
                </Box>

                <InputGroup size={'sm'} w={['100%', '220px']} flexShrink={0}>
                  <InputLeftElement h={'36px'} pointerEvents={'none'}>
                    <MyIcon name={'common/searchLight'} w={'14px'} color={'myGray.400'} />
                  </InputLeftElement>
                  <Input
                    name={'ops-queue-keyword'}
                    aria-label={t('admin:ops_queue_search_placeholder')}
                    autoComplete={'off'}
                    spellCheck={false}
                    h={'36px'}
                    bg={'white'}
                    borderColor={'myGray.200'}
                    borderRadius={'6px'}
                    fontSize={'13px'}
                    value={queueKeywordInput}
                    onChange={(e) => setQueueKeywordInput(e.target.value)}
                    placeholder={t('admin:ops_queue_search_placeholder')}
                  />
                  {queueKeywordInput && (
                    <InputRightElement h={'36px'}>
                      <IconButton
                        aria-label={t('common:Clear')}
                        size={'xs'}
                        variant={'ghost'}
                        minW={'20px'}
                        h={'20px'}
                        icon={<MyIcon name={'close'} w={'11px'} color={'myGray.400'} />}
                        onClick={() => setQueueKeywordInput('')}
                      />
                    </InputRightElement>
                  )}
                </InputGroup>

                {hasActiveQueueFilters && (
                  <Box
                    as={'button'}
                    type={'button'}
                    fontSize={'12px'}
                    color={'myGray.500'}
                    whiteSpace={'nowrap'}
                    px={1.5}
                    h={'32px'}
                    borderRadius={'6px'}
                    transition={FAST_TRANSITION}
                    _hover={{ color: 'myGray.900' }}
                    _focusVisible={FOCUS_VISIBLE_SX}
                    onClick={handleResetQueueFilters}
                  >
                    {t('admin:ops_queue_reset_filters')}
                  </Box>
                )}
              </Flex>
            ) : (
              <Flex
                alignItems={'center'}
                gap={2}
                flexWrap={'wrap'}
                justifyContent={['flex-start', 'flex-end']}
                flex={['1 1 100%', '0 1 auto']}
              >
                <HStack
                  spacing={1}
                  p={'3px'}
                  h={'36px'}
                  borderRadius={'8px'}
                  bg={'myGray.150'}
                  flexShrink={0}
                >
                  {OpsEventTimeRangeValues.map((rangeVal) => {
                    const isActive = eventsRange === rangeVal;
                    return (
                      <Box
                        key={rangeVal}
                        as={'button'}
                        type={'button'}
                        aria-pressed={isActive}
                        h={'30px'}
                        px={2.5}
                        borderRadius={'6px'}
                        fontSize={'12px'}
                        fontWeight={isActive ? '600' : '500'}
                        color={isActive ? 'myGray.900' : 'myGray.600'}
                        bg={isActive ? 'white' : 'transparent'}
                        boxShadow={isActive ? '0 1px 2px rgba(17, 24, 36, 0.08)' : 'none'}
                        whiteSpace={'nowrap'}
                        transition={FAST_TRANSITION}
                        _hover={{ color: 'myGray.900' }}
                        _focusVisible={FOCUS_VISIBLE_SX}
                        onClick={() => setEventsRange(rangeVal)}
                      >
                        {t(OPS_QUEUE_EVENT_RANGE_LABEL_KEY_MAP[rangeVal])}
                      </Box>
                    );
                  })}
                </HStack>

                <InputGroup size={'sm'} w={['100%', '220px']} flexShrink={0}>
                  <InputLeftElement h={'36px'} pointerEvents={'none'}>
                    <MyIcon name={'common/searchLight'} w={'14px'} color={'myGray.400'} />
                  </InputLeftElement>
                  <Input
                    name={'ops-queue-events-keyword'}
                    aria-label={t('admin:ops_queue_events_search_placeholder')}
                    autoComplete={'off'}
                    spellCheck={false}
                    maxLength={MAX_OPS_EVENT_KEYWORD_LENGTH}
                    h={'36px'}
                    bg={'white'}
                    borderColor={'myGray.200'}
                    borderRadius={'6px'}
                    fontSize={'13px'}
                    value={eventsKeywordInput}
                    onChange={(e) => setEventsKeywordInput(e.target.value)}
                    placeholder={t('admin:ops_queue_events_search_placeholder')}
                  />
                  {eventsKeywordInput && (
                    <InputRightElement h={'36px'}>
                      <IconButton
                        aria-label={t('common:Clear')}
                        size={'xs'}
                        variant={'ghost'}
                        minW={'20px'}
                        h={'20px'}
                        icon={<MyIcon name={'close'} w={'11px'} color={'myGray.400'} />}
                        onClick={() => setEventsKeywordInput('')}
                      />
                    </InputRightElement>
                  )}
                </InputGroup>
              </Flex>
            )}
          </Flex>
        </Box>

        {/* 主内容区：按业务域独立白卡 / 异常事件单卡 */}
        <Box px={[4, 6]} pt={1} pb={8}>
          {activeView === 'events' ? (
            <QueueEventsSection
              isProService={Boolean(overview?.isProService)}
              queues={queues}
              range={eventsRange}
              queueName={eventsQueueFilter}
              category={eventsCategory}
              level={eventsLevel}
              keywordInput={eventsKeywordInput}
              selectedEventId={selectedEvent?.id}
              refreshSignal={eventsRefreshSignal}
              nowMs={nowMs}
              onRangeChange={setEventsRange}
              onQueueNameChange={setEventsQueueFilter}
              onCategoryChange={setEventsCategory}
              onLevelChange={setEventsLevel}
              onKeywordInputChange={setEventsKeywordInput}
              onOpenEventDetail={setSelectedEvent}
              onUpdated={handleEventsUpdated}
              scrollAnchorRef={tabAnchorRef}
              onLoadingChange={setEventsLoading}
            />
          ) : (
            <QueueTableSection
              queues={queues}
              loading={overviewLoading}
              statusFilter={statusFilter}
              keywordInput={queueKeywordInput}
              selectedQueueName={drawerTarget?.queueName}
              onResetFilters={handleResetQueueFilters}
              onOpenQueueDetail={handleOpenQueueDetail}
            />
          )}
        </Box>
      </Box>

      {drawerTarget && (
        <QueueDetailDrawer
          key={drawerTarget.queueName}
          queueName={drawerTarget.queueName}
          queueSummary={selectedQueueSummary}
          activeTab={drawerTarget.tab}
          nowMs={nowMs}
          onTabChange={(tab) => setDrawerTarget((prev) => (prev ? { ...prev, tab } : undefined))}
          onClose={() => setDrawerTarget(undefined)}
          onRefreshOverview={triggerOverviewRefresh}
          onOpenEventDetail={setSelectedEvent}
        />
      )}

      {selectedEvent && (
        <EventDetailDrawer
          event={selectedEvent}
          nowMs={nowMs}
          onClose={() => setSelectedEvent(undefined)}
        />
      )}
    </BoxPageRoot>
  );
}
