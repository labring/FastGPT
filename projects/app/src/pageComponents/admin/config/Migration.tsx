'use client';
import { useMemo, useState } from 'react';
import { useRouter } from 'next/router';
import {
  Badge,
  Box,
  Button,
  Flex,
  Progress,
  SimpleGrid,
  Skeleton,
  Spinner
} from '@chakra-ui/react';
import { useQuery } from '@tanstack/react-query';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type {
  SystemMigrationListItem,
  SystemMigrationPluginAvailabilityResponse,
  SystemMigrationPluginCategorySummary,
  SystemMigrationProgressListItem
} from '@fastgpt/global/migration/schema';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyModalV2 from '@fastgpt/web/components/v2/common/MyModal';
import JsonEditor from '@fastgpt/web/components/common/Textarea/JsonEditor';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { DATASET_STORAGE_MIGRATION_ID } from '@/migration/tasks/4190/20261213_reconcile_dataset_storage/constants';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { ToastHandledError } from '@fastgpt/global/common/error/utils';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import {
  getSystemMigrationFailedRecords,
  getSystemMigrationList,
  getSystemMigrationPluginAvailability,
  retrySystemMigration,
  startSystemMigration
} from '@/web/common/system/migrations/api';
import {
  getSystemMigrationErrorText,
  getSystemMigrationDisplayStatus,
  getSystemMigrationProgressPercent,
  sortSystemMigrationsForDisplay,
  type SystemMigrationDisplayStatus
} from '@/web/common/system/migrations/utils';

const statusVisual: Record<
  SystemMigrationDisplayStatus,
  { labelKey: string; color: string; background: string; border: string }
> = {
  [SystemMigrationStatusEnum.waiting]: {
    labelKey: i18nT('system_migration:status_waiting'),
    color: 'yellow.700',
    background: 'yellow.50',
    border: 'yellow.200'
  },
  [SystemMigrationStatusEnum.pending]: {
    labelKey: i18nT('system_migration:status_pending'),
    color: 'myGray.600',
    background: 'myGray.100',
    border: 'myGray.250'
  },
  [SystemMigrationStatusEnum.running]: {
    labelKey: i18nT('system_migration:status_running'),
    color: 'primary.700',
    background: 'primary.50',
    border: 'primary.200'
  },
  reclaiming: {
    labelKey: i18nT('system_migration:status_reclaiming'),
    color: 'yellow.700',
    background: 'yellow.50',
    border: 'yellow.200'
  },
  [SystemMigrationStatusEnum.failed]: {
    labelKey: i18nT('system_migration:status_failed'),
    color: 'red.600',
    background: 'red.50',
    border: 'red.200'
  },
  [SystemMigrationStatusEnum.succeeded]: {
    labelKey: i18nT('system_migration:status_succeeded'),
    color: 'green.700',
    background: 'green.50',
    border: 'green.200'
  },
  [UNKNOWN_ENUM_VALUE]: {
    labelKey: i18nT('common:UnKnow'),
    color: 'myGray.600',
    background: 'myGray.100',
    border: 'myGray.250'
  }
};

const formatDate = (value?: Date) => (value ? formatTime2YMDHMS(new Date(value)) : '-');

/** 单个阶段独立展示生命周期、确定性进度和归属于该阶段的错误。 */
const MigrationProgressStage = ({
  progress,
  onViewFailedRecords
}: {
  progress: SystemMigrationProgressListItem;
  onViewFailedRecords: (progress: SystemMigrationProgressListItem) => void;
}) => {
  const { t } = useSafeTranslation();
  // lease 是否过期属于任务执行权状态；阶段仍保持其真实的 running 状态。
  const displayStatus = progress.status;
  const visual = statusVisual[displayStatus];
  const percent = getSystemMigrationProgressPercent(progress);
  const errorText = progress.error?.message;

  return (
    <Box
      px={3}
      py={2.5}
      border={'1px solid'}
      borderColor={displayStatus === SystemMigrationStatusEnum.failed ? 'red.200' : 'myGray.150'}
      borderRadius={'md'}
      bg={displayStatus === SystemMigrationStatusEnum.failed ? 'red.50' : 'myGray.25'}
    >
      <Flex alignItems={'center'} justifyContent={'space-between'} gap={3}>
        <Box minW={0} fontSize={'sm'} color={'myGray.700'}>
          {t(progress.labelKey, progress.params)}
        </Box>
        <Flex flexShrink={0} alignItems={'center'} gap={2}>
          {progress.current !== undefined && (
            <Box fontSize={'xs'} color={'myGray.500'}>
              {progress.total === undefined
                ? t('system_migration:progress_processed', { current: progress.current })
                : t('system_migration:progress_count', {
                    current: progress.current,
                    total: progress.total
                  })}
            </Box>
          )}
          <Badge
            px={2}
            py={0.5}
            borderRadius={'md'}
            color={visual.color}
            bg={visual.background}
            border={'1px solid'}
            borderColor={visual.border}
            textTransform={'none'}
          >
            {t(visual.labelKey)}
          </Badge>
        </Flex>
      </Flex>
      {percent !== undefined && (
        <Progress
          mt={2}
          value={percent}
          h={'5px'}
          borderRadius={'full'}
          colorScheme={displayStatus === SystemMigrationStatusEnum.failed ? 'red' : 'blue'}
          bg={'myGray.200'}
        />
      )}
      {displayStatus === SystemMigrationStatusEnum.failed && (
        <Box mt={2} fontSize={'xs'} color={'red.600'}>
          {errorText && <Box wordBreak={'break-word'}>{errorText}</Box>}
          {(progress.failedRecordCount ?? 0) > 0 && (
            <Button
              mt={errorText ? 2 : 0}
              size={'xs'}
              variant={'whiteBase'}
              onClick={() => onViewFailedRecords(progress)}
            >
              {t('system_migration:view_failed_records', {
                count: progress.failedRecordCount
              })}
            </Button>
          )}
        </Box>
      )}
    </Box>
  );
};

/**
 * 单个升级任务卡片只消费列表摘要。
 * 失败正文不在这里预加载，用户点击后交给顶层弹窗按 migrationId 查询。
 */
const MigrationCard = ({
  migration,
  serverTime,
  onViewFailedRecords,
  onRetry,
  retrying,
  onStart,
  starting
}: {
  migration: SystemMigrationListItem;
  serverTime: Date;
  onViewFailedRecords: (
    migration: SystemMigrationListItem,
    progress: SystemMigrationProgressListItem
  ) => void;
  onRetry: () => void;
  retrying: boolean;
  onStart: () => void;
  starting: boolean;
}) => {
  const { t } = useSafeTranslation();
  const displayStatus = getSystemMigrationDisplayStatus({ migration, serverTime });
  const visual = statusVisual[displayStatus];
  const resultText = migration.result
    ? t(migration.result.key, {
        // 旧版本已成功的迁移结果没有该参数，避免页面直接显示未替换的占位符
        skippedConfigCount: 0,
        ...(migration.result.params as any)
      })
    : undefined;
  const skippedConfigCount = migration.result?.params?.skippedConfigCount;
  const skippedPaths = migration.result?.params?.skippedPaths;
  const showSkippedConfigs =
    typeof skippedConfigCount === 'number' &&
    skippedConfigCount > 0 &&
    typeof skippedPaths === 'string' &&
    skippedPaths.length > 0;
  const unscopedError = migration.lastError?.stageKey ? undefined : migration.lastError;
  const errorText = unscopedError?.message;

  return (
    <Box
      mb={4}
      border={'1px solid'}
      borderColor={displayStatus === SystemMigrationStatusEnum.failed ? 'red.200' : 'myGray.200'}
      borderRadius={'xl'}
      bg={'white'}
      boxShadow={'1'}
      overflow={'hidden'}
    >
      <Flex px={[4, 5]} py={4} gap={3} alignItems={'flex-start'} justifyContent={'space-between'}>
        <Box minW={0}>
          <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
            <Box fontWeight={'semibold'} color={'myGray.900'}>
              {t(migration.nameKey)}
            </Box>
            <Badge
              px={2}
              py={0.5}
              borderRadius={'md'}
              color={visual.color}
              bg={visual.background}
              border={'1px solid'}
              borderColor={visual.border}
              textTransform={'none'}
            >
              {t(visual.labelKey)}
            </Badge>
            {migration.independent && (
              <Badge
                px={2}
                py={0.5}
                borderRadius={'md'}
                color={'purple.700'}
                bg={'purple.50'}
                border={'1px solid'}
                borderColor={'purple.200'}
                textTransform={'none'}
              >
                {t('system_migration:mode_independent')}
              </Badge>
            )}
            {migration.blockStartup && (
              <Badge colorScheme={'orange'}>{t('system_migration:mode_startup')}</Badge>
            )}
          </Flex>
          <Box mt={2} fontSize={'sm'} color={'myGray.500'} lineHeight={1.7}>
            {t(migration.descriptionKey)}
          </Box>
        </Box>
        {migration.status === SystemMigrationStatusEnum.waiting && (
          <Button
            flexShrink={0}
            size={'sm'}
            variant={'primary'}
            isLoading={starting}
            onClick={onStart}
          >
            {t('system_migration:start_migration')}
          </Button>
        )}
        {!migration.blockStartup && migration.status === SystemMigrationStatusEnum.failed && (
          <Button
            flexShrink={0}
            size={'sm'}
            variant={'primary'}
            isLoading={retrying}
            onClick={onRetry}
          >
            {t('system_migration:retry_migration')}
          </Button>
        )}
      </Flex>

      {migration.status === SystemMigrationStatusEnum.failed && (
        <Box
          mx={[4, 5]}
          mb={4}
          p={3}
          bg={'yellow.50'}
          borderRadius={'lg'}
          fontSize={'sm'}
          color={'yellow.700'}
        >
          {migration.blockStartup
            ? t('system_migration:failure_blocks_startup')
            : t('system_migration:failure_allows_following')}
        </Box>
      )}

      {migration.result && migration.status === SystemMigrationStatusEnum.succeeded && (
        <Box
          mx={[4, 5]}
          mb={4}
          p={3}
          bg={'green.50'}
          borderRadius={'sm'}
          fontSize={'sm'}
          color={'green.700'}
        >
          {resultText}
        </Box>
      )}

      {migration.result &&
        migration.status === SystemMigrationStatusEnum.succeeded &&
        showSkippedConfigs && (
          <Box
            mx={[4, 5]}
            mb={4}
            p={3}
            bg={'yellow.50'}
            borderRadius={'sm'}
            fontSize={'sm'}
            color={'yellow.700'}
          >
            {t('system_migration:skipped_configs', { paths: skippedPaths })}
          </Box>
        )}

      <Box mx={[4, 5]} mb={4}>
        <Box mb={2} fontSize={'xs'} fontWeight={'medium'} color={'myGray.500'}>
          {t('system_migration:stages')}
        </Box>
        <Flex flexDirection={'column'} gap={2}>
          {migration.progress.map((progress) => (
            <MigrationProgressStage
              key={progress.key}
              progress={progress}
              onViewFailedRecords={(selectedProgress) =>
                onViewFailedRecords(migration, selectedProgress)
              }
            />
          ))}
        </Flex>
      </Box>

      {unscopedError && (
        <Box
          mx={[4, 5]}
          mb={4}
          p={3}
          bg={'red.50'}
          borderRadius={'lg'}
          borderLeft={'3px solid'}
          borderLeftColor={'red.400'}
        >
          <Box fontSize={'xs'} fontWeight={'semibold'} color={'red.700'}>
            {t('system_migration:last_error')}
          </Box>
          <Box
            mt={1}
            fontSize={'sm'}
            color={'red.700'}
            whiteSpace={'pre-wrap'}
            wordBreak={'break-word'}
          >
            {errorText}
          </Box>
          <Box mt={1} fontSize={'xs'} color={'red.500'}>
            {t('system_migration:error_run', { runId: unscopedError.runId })}
          </Box>
        </Box>
      )}

      <SimpleGrid
        columns={[1, 2, 3]}
        spacingX={5}
        spacingY={2}
        px={[4, 5]}
        py={3}
        bg={'myGray.25'}
        borderTop={'1px solid'}
        borderColor={'myGray.150'}
        fontSize={'xs'}
      >
        <Box>
          <Box color={'myGray.400'}>{t('system_migration:version')}</Box>
          <Box mt={0.5} color={'myGray.700'}>
            {migration.version}
          </Box>
        </Box>
        <Box>
          <Box color={'myGray.400'}>{t('system_migration:last_started')}</Box>
          <Box mt={0.5} color={'myGray.700'}>
            {formatDate(migration.lastStartedAt)}
          </Box>
        </Box>
        <Box minW={0}>
          <Box color={'myGray.400'}>{t('system_migration:completed_at')}</Box>
          <Box mt={0.5} color={'myGray.700'} noOfLines={1}>
            {formatDate(migration.completedAt)}
          </Box>
        </Box>
      </SimpleGrid>
    </Box>
  );
};

/**
 * 按需读取并展示最近一次失败记录。
 * 使用只读 JSON Editor 是为了完整保留数据结构，同时避免页面为不同迁移定义专用表格列。
 */
const FailedRecordsModal = ({
  migration,
  progress,
  onClose
}: {
  migration: SystemMigrationListItem;
  progress: SystemMigrationProgressListItem;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const { data, isLoading, isError, refetch } = useQuery(
    // migrationId 进入 query key，切换任务时不会复用上一任务的错误正文。
    ['systemMigrationFailedRecords', migration.id, progress.key],
    () => getSystemMigrationFailedRecords({ migrationId: migration.id, stageKey: progress.key })
  );
  const stageLabel = t(progress.labelKey, progress.params);

  return (
    <MyModalV2
      isOpen
      onClose={onClose}
      title={t('system_migration:stage_failed_records_title', {
        stage: stageLabel,
        count: progress.failedRecordCount ?? 0
      })}
      size={'xl'}
      bodyStyles={{
        minH: '520px',
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto'
      }}
    >
      {isLoading ? (
        <Flex flex={1} alignItems={'center'} justifyContent={'center'}>
          <Spinner />
        </Flex>
      ) : isError ? (
        <Flex flex={1} flexDirection={'column'} alignItems={'center'} justifyContent={'center'}>
          <Box fontSize={'sm'} color={'red.600'}>
            {t('system_migration:failed_records_load_failed')}
          </Box>
          <Button mt={3} size={'sm'} variant={'whiteBase'} onClick={() => void refetch()}>
            {t('system_migration:refresh')}
          </Button>
        </Flex>
      ) : (
        <JsonEditor
          value={JSON.stringify(data?.failedRecords ?? [], null, 2)}
          readOnly
          defaultHeight={480}
        />
      )}
    </MyModalV2>
  );
};

/**
 * 版本升级页插件可用性检查区块：
 * 按系统工具、团队工具、内容审查分别展示可用/不可用/可更新数量；
 * 联网连接 Marketplace 时直达更新入口，离线时提示前往对应管理页处理。
 */
const PluginAvailabilitySection = ({
  availability,
  isLoading,
  isError,
  isFetching,
  onRetry
}: {
  availability?: SystemMigrationPluginAvailabilityResponse;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
}) => {
  const { t } = useSafeTranslation();
  const router = useRouter();

  if (isLoading && !availability) {
    return (
      <Box
        mb={6}
        p={4}
        bg={'white'}
        border={'1px solid'}
        borderColor={'myGray.200'}
        borderRadius={'xl'}
      >
        <Skeleton h={'18px'} w={'180px'} mb={3} />
        <SimpleGrid columns={[1, 3]} spacing={3}>
          {[0, 1, 2].map((idx) => (
            <Skeleton key={idx} h={'116px'} borderRadius={'lg'} />
          ))}
        </SimpleGrid>
      </Box>
    );
  }

  if (isError) {
    return (
      <Box
        mb={6}
        p={[4, 5]}
        bg={'white'}
        border={'1px solid'}
        borderColor={'orange.200'}
        borderRadius={'xl'}
        boxShadow={'1'}
      >
        <Flex alignItems={'center'} justifyContent={'space-between'} gap={3} flexWrap={'wrap'}>
          <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
            <Box fontWeight={'semibold'} fontSize={'md'} color={'myGray.900'}>
              {t('system_migration:plugin_availability_title')}
            </Box>
            <MyTag colorSchema={'yellow'} type={'borderFill'}>
              {t('system_migration:plugin_status_unknown')}
            </MyTag>
          </Flex>
          <Button size={'xs'} variant={'whiteBase'} isLoading={isFetching} onClick={onRetry}>
            {t('system_migration:plugin_retry_check')}
          </Button>
        </Flex>
        <Box mt={2} fontSize={'xs'} color={'orange.700'}>
          {t('system_migration:plugin_availability_load_failed')}
        </Box>
      </Box>
    );
  }

  if (!availability) return null;

  const categories: Array<{
    key: 'systemTools' | 'teamTools' | 'moderation';
    title: string;
    summary: SystemMigrationPluginCategorySummary;
    onlineHref: string;
    offlineHref: string;
  }> = [
    {
      key: 'systemTools',
      title: t('system_migration:plugin_category_system_tools'),
      summary: availability.systemTools,
      onlineHref: '/config/tool/marketplace',
      offlineHref: '/admin/resources/tool'
    },
    {
      key: 'teamTools',
      title: t('system_migration:plugin_category_team_tools'),
      summary: availability.teamTools,
      onlineHref: '/dashboard/tool/marketplace',
      offlineHref: '/dashboard/systemTool'
    },
    {
      key: 'moderation',
      title: t('system_migration:plugin_category_moderation'),
      summary: availability.moderation,
      onlineHref: '/config/tool/marketplace?type=moderation',
      offlineHref: '/admin/moderation/policy'
    }
  ];

  const hasAnyIncompatible = categories.some((item) => item.summary.incompatible > 0);
  const hasAnyFailureOrUnknown = categories.some(
    (item) =>
      item.summary.status === 'error' ||
      item.summary.status === 'partial' ||
      item.summary.status === 'unknown' ||
      (item.summary.unknown ?? 0) > 0
  );

  return (
    <Box
      mb={6}
      p={[4, 5]}
      bg={'white'}
      border={'1px solid'}
      borderColor={hasAnyIncompatible || hasAnyFailureOrUnknown ? 'orange.200' : 'myGray.200'}
      borderRadius={'xl'}
      boxShadow={'1'}
    >
      <Flex
        alignItems={['flex-start', 'center']}
        justifyContent={'space-between'}
        flexDirection={['column', 'row']}
        gap={2}
        mb={3}
      >
        <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
          <Box fontWeight={'semibold'} fontSize={'md'} color={'myGray.900'}>
            {t('system_migration:plugin_availability_title')}
          </Box>
          {availability.serverVersion && (
            <MyTag colorSchema={'gray'} type={'borderFill'} fontFamily={'mono'}>
              fastgpt-plugin v{availability.serverVersion}
            </MyTag>
          )}
          <MyTag
            colorSchema={availability.marketplaceConnected ? 'green' : 'yellow'}
            type={'borderFill'}
          >
            {availability.marketplaceConnected
              ? t('system_migration:plugin_marketplace_online')
              : t('system_migration:plugin_marketplace_offline')}
          </MyTag>
        </Flex>
        {hasAnyFailureOrUnknown && (
          <Button size={'xs'} variant={'whiteBase'} isLoading={isFetching} onClick={onRetry}>
            {t('system_migration:plugin_retry_check')}
          </Button>
        )}
      </Flex>

      {!availability.marketplaceConnected && hasAnyIncompatible && (
        <Box
          mb={3}
          px={3}
          py={2.5}
          bg={'orange.50'}
          border={'1px solid'}
          borderColor={'orange.200'}
          borderRadius={'md'}
          fontSize={'xs'}
          color={'orange.700'}
        >
          {t('system_migration:plugin_offline_handle_tip')}
        </Box>
      )}

      <SimpleGrid columns={[1, 3]} spacing={3}>
        {categories.map(({ key, title, summary, onlineHref, offlineHref }) => {
          const unknownCount = summary.unknown ?? 0;
          const isCategoryError = summary.status === 'error' || summary.status === 'unknown';
          const isCategoryPartial = summary.status === 'partial' || (!isCategoryError && unknownCount > 0);
          const categoryMarketplaceConnected =
            summary.marketplaceConnected ?? availability.marketplaceConnected;
          const hasIncompatible = summary.incompatible > 0;
          const hasUpdatable = categoryMarketplaceConnected && summary.updatable > 0;
          const showOnlineUpdate =
            !isCategoryError && categoryMarketplaceConnected && (hasIncompatible || hasUpdatable);
          const needsAttention = hasIncompatible || isCategoryError || isCategoryPartial;

          return (
            <Flex
              key={key}
              direction={'column'}
              p={3.5}
              borderRadius={'lg'}
              border={'1px solid'}
              borderColor={needsAttention ? 'orange.200' : 'myGray.200'}
              bg={needsAttention ? 'orange.50' : 'myGray.25'}
              gap={2.5}
            >
              <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
                <Box fontWeight={'semibold'} fontSize={'sm'} color={'myGray.900'}>
                  {title}
                </Box>
                {isCategoryError ? (
                  <MyTag colorSchema={'yellow'} type={'borderFill'}>
                    {t('system_migration:plugin_status_unknown')}
                  </MyTag>
                ) : hasIncompatible ? (
                  <MyTag colorSchema={'yellow'} type={'borderFill'}>
                    {t('system_migration:plugin_incompatible_count', {
                      count: summary.incompatible
                    })}
                  </MyTag>
                ) : isCategoryPartial ? (
                  <MyTag colorSchema={'yellow'} type={'borderFill'}>
                    {t('system_migration:plugin_partial_unknown_count', {
                      count: unknownCount
                    })}
                  </MyTag>
                ) : (
                  <MyTag colorSchema={'green'} type={'borderFill'}>
                    {t('system_migration:plugin_all_available', {
                      available: summary.available,
                      total: summary.total
                    })}
                  </MyTag>
                )}
              </Flex>

              {isCategoryError ? (
                <Box
                  bg={'white'}
                  p={2.5}
                  borderRadius={'md'}
                  border={'1px solid'}
                  borderColor={'myGray.150'}
                  fontSize={'xs'}
                  color={'orange.700'}
                >
                  {t('system_migration:plugin_category_load_failed_tip')}
                </Box>
              ) : (
                <SimpleGrid minChildWidth={'108px'} spacing={2}>
                  <Box
                    bg={'white'}
                    p={2}
                    borderRadius={'md'}
                    border={'1px solid'}
                    borderColor={'myGray.150'}
                  >
                    <Box fontSize={'xs'} color={'myGray.500'}>
                      {t('system_migration:plugin_metric_available')}
                    </Box>
                    <Box fontSize={'md'} fontWeight={'semibold'} color={'green.700'}>
                      {summary.available} / {summary.total}
                    </Box>
                  </Box>
                  <Box
                    bg={'white'}
                    p={2}
                    borderRadius={'md'}
                    border={'1px solid'}
                    borderColor={'myGray.150'}
                  >
                    <Box fontSize={'xs'} color={'myGray.500'}>
                      {t('system_migration:plugin_metric_incompatible')}
                    </Box>
                    <Box
                      fontSize={'md'}
                      fontWeight={'semibold'}
                      color={hasIncompatible ? 'orange.700' : 'myGray.700'}
                    >
                      {summary.incompatible}
                    </Box>
                  </Box>
                  {unknownCount > 0 && (
                    <Box
                      bg={'white'}
                      p={2}
                      borderRadius={'md'}
                      border={'1px solid'}
                      borderColor={'myGray.150'}
                    >
                      <Box fontSize={'xs'} color={'myGray.500'}>
                        {t('system_migration:plugin_metric_unknown')}
                      </Box>
                      <Box fontSize={'md'} fontWeight={'semibold'} color={'orange.700'}>
                        {unknownCount}
                      </Box>
                    </Box>
                  )}
                  {categoryMarketplaceConnected && (
                    <Box
                      bg={'white'}
                      p={2}
                      borderRadius={'md'}
                      border={'1px solid'}
                      borderColor={'myGray.150'}
                    >
                      <Box fontSize={'xs'} color={'myGray.500'}>
                        {t('system_migration:plugin_metric_updatable')}
                      </Box>
                      <Box
                        fontSize={'md'}
                        fontWeight={'semibold'}
                        color={hasUpdatable ? 'primary.600' : 'myGray.700'}
                      >
                        {summary.updatable}
                      </Box>
                    </Box>
                  )}
                </SimpleGrid>
              )}

              <Flex justifyContent={'flex-end'} gap={2} mt={'auto'}>
                {isCategoryError ? (
                  <Button
                    size={'xs'}
                    variant={'whiteBase'}
                    isLoading={isFetching}
                    onClick={onRetry}
                  >
                    {t('system_migration:plugin_retry_check')}
                  </Button>
                ) : showOnlineUpdate ? (
                  <Button
                    size={'xs'}
                    variant={'primary'}
                    onClick={() => void router.push(onlineHref)}
                  >
                    {t('system_migration:plugin_go_update')}
                  </Button>
                ) : (
                  <Button
                    size={'xs'}
                    variant={'whiteBase'}
                    onClick={() => void router.push(offlineHref)}
                  >
                    {categoryMarketplaceConnected
                      ? t('system_migration:plugin_manage_entry')
                      : t('system_migration:plugin_go_handle_offline')}
                  </Button>
                )}
              </Flex>
            </Flex>
          );
        })}
      </SimpleGrid>
    </Box>
  );
};

/** Root 管理员的升级状态页：轮询轻量摘要，所有执行动作仍通过服务端 lease runner 完成。 */
const SystemMigrationsPage = () => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();

  /** 依赖错误按当前语言翻译名称和正文，其他错误沿用通用提示。 */
  const showMigrationError = (error: unknown) => {
    if (error instanceof ToastHandledError) return;
    toast({ title: getSystemMigrationErrorText(error, t), status: 'error' });
  };
  const { data, isFetching, isError, refetch } = useQuery(
    ['systemMigrationList'],
    getSystemMigrationList,
    {
      refetchInterval: (latestData) =>
        latestData?.migrations.every(
          (migration) => migration.status === SystemMigrationStatusEnum.succeeded
        )
          ? false
          : 10_000
    }
  );
  const {
    data: pluginAvailability,
    isLoading: isLoadingPluginAvailability,
    isError: isPluginAvailabilityError,
    isFetching: isFetchingPluginAvailability,
    refetch: refetchPluginAvailability
  } = useQuery(['systemMigrationPluginAvailability'], getSystemMigrationPluginAvailability);
  const { runAsync: retryMigration, loading: isRetrying } = useRequest(
    (migrationId: string) => retrySystemMigration({ migrationId }),
    {
      successToast: t('system_migration:migration_retry_requested'),
      errorToast: '',
      onError: showMigrationError,
      // 重置成功后立即刷新，否则需要等待下一次定时轮询才能看到 pending/running。
      onSuccess: () => void refetch()
    }
  );
  const { runAsync: startMigration, loading: isStarting } = useRequest(
    (migrationId: string) => startSystemMigration({ migrationId }),
    {
      successToast: t('system_migration:migration_start_requested'),
      errorToast: '',
      onError: showMigrationError,
      onSuccess: () => void refetch()
    }
  );
  const { openConfirm, ConfirmModal } = useConfirm({ type: 'delete' });
  // 文件补删不可自动回滚，首次启动和从断点重试都要提醒管理员确认存储归属及备份。
  const runMigration = (migration: SystemMigrationListItem, action: 'start' | 'retry') => {
    const run = () =>
      action === 'start' ? startMigration(migration.id) : retryMigration(migration.id);
    if (migration.id !== DATASET_STORAGE_MIGRATION_ID) return void run();
    openConfirm({
      customContent: t(migration.descriptionKey),
      confirmText:
        action === 'start'
          ? t('system_migration:start_migration')
          : t('system_migration:retry_migration'),
      onConfirm: run
    })();
  };
  const [failedRecordsTarget, setFailedRecordsTarget] = useState<{
    migration: SystemMigrationListItem;
    progress: SystemMigrationProgressListItem;
  }>();
  const [pending, running, failed] = useMemo(() => {
    const migrations = data?.migrations ?? [];
    return [
      migrations.filter(
        (item) =>
          item.status === SystemMigrationStatusEnum.pending ||
          item.status === SystemMigrationStatusEnum.waiting
      ).length,
      migrations.filter((item) => item.status === SystemMigrationStatusEnum.running).length,
      migrations.filter((item) => item.status === SystemMigrationStatusEnum.failed).length
    ];
  }, [data?.migrations]);
  // 按「异常 → 待执行 → 执行中 → 等待中 → 已完成」排序，同状态保留注册表默认顺序。
  const displayMigrations = useMemo(
    () =>
      data
        ? sortSystemMigrationsForDisplay({
            migrations: data.migrations,
            serverTime: data.serverTime
          })
        : [],
    [data]
  );

  return (
    <>
      {' '}
      <Flex h={['auto', '100%']} minH={0} flexDirection={'column'} bg={'myGray.25'}>
        <Flex
          px={[4, 7]}
          py={5}
          pt={[4, 5]}
          flexShrink={0}
          flexDirection={['column', 'row']}
          bg={'white'}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
          alignItems={['flex-start', 'center']}
          justifyContent={'space-between'}
          gap={4}
        >
          <Box>
            <Box as={'h1'} fontSize={'lg'} fontWeight={'semibold'} color={'myGray.900'}>
              {t('system_migration:migration_page_title')}
            </Box>
            <Box mt={1} maxW={'760px'} fontSize={'sm'} color={'myGray.500'}>
              {t('system_migration:migration_page_description')}
            </Box>
          </Box>
          <Flex flexShrink={0} flexDirection={'column'} alignItems={'flex-end'} gap={1.5}>
            <Button
              display={['none', 'inline-flex']}
              size={'sm'}
              variant={'whiteBase'}
              leftIcon={<MyIcon name={'common/refresh'} w={4} />}
              isLoading={isFetching}
              loadingText={t('system_migration:refresh')}
              onClick={() => {
                void refetch();
                void refetchPluginAvailability();
              }}
            >
              {t('system_migration:refresh')}
            </Button>
            {data?.serverTime && (
              <Box fontSize={'xs'} color={'myGray.500'} whiteSpace={'nowrap'}>
                {t('system_migration:last_refreshed_at', {
                  time: formatDate(data.serverTime)
                })}
              </Box>
            )}
          </Flex>
        </Flex>

        <Box
          flex={['0 0 auto', '1 1 0%']}
          minH={0}
          overflowY={['visible', 'auto']}
          px={[4, 7]}
          py={5}
          pt={[4, 5]}
        >
          {data ? (
            <Box maxW={'1040px'} mx={'auto'}>
              <PluginAvailabilitySection
                availability={pluginAvailability}
                isLoading={isLoadingPluginAvailability}
                isError={isPluginAvailabilityError}
                isFetching={isFetchingPluginAvailability}
                onRetry={() => void refetchPluginAvailability()}
              />
              <SimpleGrid columns={[2, 4]} spacing={3} mb={6}>
                {[
                  [t('system_migration:total_tasks'), data.migrations.length, 'myGray.900'],
                  [t('system_migration:pending_tasks'), pending, 'myGray.600'],
                  [t('system_migration:running_tasks'), running, 'primary.700'],
                  [t('system_migration:failed_tasks'), failed, 'red.600']
                ].map(([label, value, color]) => (
                  <Box
                    key={String(label)}
                    px={4}
                    py={3}
                    bg={'white'}
                    border={'1px solid'}
                    borderColor={'myGray.200'}
                    borderRadius={'lg'}
                  >
                    <Box fontSize={'xs'} color={'myGray.500'}>
                      {label}
                    </Box>
                    <Box mt={1} fontSize={'xl'} fontWeight={'semibold'} color={String(color)}>
                      {value}
                    </Box>
                  </Box>
                ))}
              </SimpleGrid>

              {data.migrations.length === 0 ? (
                <Flex
                  minH={'300px'}
                  flexDirection={'column'}
                  alignItems={'center'}
                  justifyContent={'center'}
                  bg={'white'}
                  border={'1px dashed'}
                  borderColor={'myGray.250'}
                  borderRadius={'xl'}
                  textAlign={'center'}
                  px={6}
                >
                  <Flex
                    w={12}
                    h={12}
                    alignItems={'center'}
                    justifyContent={'center'}
                    borderRadius={'full'}
                    bg={'primary.50'}
                  >
                    <MyIcon name={'common/rocket'} w={6} color={'primary.600'} />
                  </Flex>
                  <Box mt={4} fontWeight={'semibold'} color={'myGray.800'}>
                    {t('system_migration:no_migrations_title')}
                  </Box>
                  <Box mt={2} maxW={'520px'} fontSize={'sm'} color={'myGray.500'}>
                    {t('system_migration:no_migrations_description')}
                  </Box>
                </Flex>
              ) : (
                displayMigrations.map((migration) => (
                  <MigrationCard
                    key={migration.id}
                    migration={migration}
                    serverTime={data.serverTime}
                    onViewFailedRecords={(migration, progress) =>
                      setFailedRecordsTarget({ migration, progress })
                    }
                    onRetry={() => runMigration(migration, 'retry')}
                    retrying={isRetrying}
                    onStart={() => runMigration(migration, 'start')}
                    starting={isStarting}
                  />
                ))
              )}
            </Box>
          ) : isError ? (
            <Flex
              maxW={'1040px'}
              minH={'300px'}
              mx={'auto'}
              flexDirection={'column'}
              alignItems={'center'}
              justifyContent={'center'}
              bg={'white'}
              border={'1px solid'}
              borderColor={'red.200'}
              borderRadius={'xl'}
              textAlign={'center'}
              px={6}
            >
              <MyIcon name={'common/error'} w={8} color={'red.500'} />
              <Box mt={4} fontWeight={'semibold'} color={'myGray.800'}>
                {t('system_migration:migration_list_load_failed')}
              </Box>
              <Button mt={4} size={'sm'} variant={'whiteBase'} onClick={() => void refetch()}>
                {t('system_migration:refresh')}
              </Button>
            </Flex>
          ) : (
            <Box maxW={'1040px'} mx={'auto'}>
              <Skeleton h={'92px'} borderRadius={'xl'} mb={5} />
              <Skeleton h={'180px'} borderRadius={'xl'} />
            </Box>
          )}
        </Box>
      </Flex>
      <ConfirmModal />
      {failedRecordsTarget && (
        <FailedRecordsModal
          migration={failedRecordsTarget.migration}
          progress={failedRecordsTarget.progress}
          onClose={() => setFailedRecordsTarget(undefined)}
        />
      )}
    </>
  );
};

export default SystemMigrationsPage;
