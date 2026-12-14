'use client';
import React from 'react';
import { Box, Flex, Grid, HStack, Skeleton, Text } from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import type { GetAgentSandboxOpsOverviewResponse } from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import { EllipsisText, ErrorBanner, UsageBar } from './components';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatBytes,
  getUsageColorScheme,
  type SelectedSandboxTeam,
  TABULAR_NUMS_SX
} from './utils';

type OverviewSectionProps = {
  overview?: GetAgentSandboxOpsOverviewResponse;
  loading: boolean;
  error?: unknown;
  activeView: 'instances' | 'events';
  onlyError: boolean;
  onlyOutdatedImage: boolean;
  selectedTeamId?: string;
  onRetry: () => void;
  onToggleOnlyError: () => void;
  onToggleOnlyOutdatedImage: () => void;
  onSelectTeam: (team: SelectedSandboxTeam) => void;
};

const usageTextColorMap = { blue: 'myGray.900', orange: 'yellow.600', red: 'red.600' } as const;

const MetricCard = ({
  title,
  loading,
  skeletonW = '68px',
  value,
  valueColor = 'myGray.900',
  footer,
  footerText
}: {
  title: string;
  loading: boolean;
  skeletonW?: string;
  value: React.ReactNode;
  valueColor?: string;
  footer?: React.ReactNode;
  footerText?: string;
}) => (
  <Box
    display={'flex'}
    flexDirection={'column'}
    bg={'white'}
    border={'1px solid'}
    borderColor={'myGray.200'}
    borderRadius={'8px'}
    px={5}
    py={4}
    h={'100%'}
    minW={0}
  >
    <HStack spacing={1} mb={2} minH={'20px'}>
      <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.500'} whiteSpace={'nowrap'}>
        {title}
      </Text>
    </HStack>
    {loading ? (
      <Skeleton h={'30px'} w={skeletonW} borderRadius={'sm'} mb={2} />
    ) : typeof value === 'string' || typeof value === 'number' ? (
      <Text
        fontSize={'24px'}
        fontWeight={'600'}
        lineHeight={'1.2'}
        color={valueColor}
        mb={2}
        sx={TABULAR_NUMS_SX}
      >
        {value}
      </Text>
    ) : (
      value
    )}
    {footer ??
      (footerText !== undefined ? (
        <EllipsisText
          fontSize={'12px'}
          lineHeight={'1.5'}
          color={'myGray.500'}
          sx={TABULAR_NUMS_SX}
          text={footerText}
        />
      ) : null)}
  </Box>
);

/** 顶部 4 张独立白底细线概览卡（活跃实例 / 持久卷 / 归档存储 / 异常实例）。 */
export default function OverviewSection({
  overview,
  loading,
  error,
  activeView,
  onlyError,
  onlyOutdatedImage,
  selectedTeamId,
  onRetry,
  onToggleOnlyError,
  onToggleOnlyOutdatedImage,
  onSelectTeam
}: OverviewSectionProps) {
  const { t } = useSafeTranslation();

  if (error && !overview) {
    return (
      <Box px={[4, 6]} pt={6} flexShrink={0}>
        <ErrorBanner
          singleLine
          message={t('admin:ops_sandbox_overview_load_failed', { reason: getErrText(error) })}
          onRetry={onRetry}
        />
      </Box>
    );
  }

  const isSkeleton = loading && !overview;
  const quota = overview?.quota;
  const statusCounts = overview?.statusCounts;
  const storage = overview?.storage;
  const topTeams = overview?.topTeams ?? [];
  const enabled = overview?.config.enabled ?? true;
  const currentImage = overview?.config.currentImage ?? '';

  // maxEditDebug 为 0 但仍有活跃实例时按超限告警展示
  const globalQuotaRatio = quota
    ? quota.maxEditDebug > 0
      ? quota.activeCount / quota.maxEditDebug
      : quota.activeCount > 0
        ? 1
        : 0
    : 0;
  const maxPerTeam = quota?.maxPerTeam ?? null;
  const teamsAtLimitCount = quota?.teamsAtLimitCount ?? 0;
  const teamLimitText = t('admin:ops_sandbox_kpi_team_limit', {
    limit: maxPerTeam ?? t('admin:license_unlimited')
  });

  const errorCount = statusCounts?.errorCount ?? 0;
  const outdatedImageCount = overview?.outdatedImageCount ?? 0;
  const errorValueColor = errorCount > 0 ? 'red.600' : 'myGray.900';

  const attentionSummaryItems: React.ReactNode[] = [];
  const pushFilterLink = ({
    key,
    active,
    label,
    color,
    onClick,
    fontWeight = '400',
    hoverColor
  }: {
    key: string;
    active: boolean;
    label: string;
    color: string;
    onClick: () => void;
    fontWeight?: string;
    hoverColor?: string;
  }) => {
    attentionSummaryItems.push(
      <Box
        key={key}
        as={'button'}
        type={'button'}
        aria-pressed={active}
        fontSize={'12px'}
        fontWeight={active ? '600' : fontWeight}
        color={active ? 'primary.600' : color}
        textDecoration={active ? 'underline' : 'none'}
        whiteSpace={'nowrap'}
        flexShrink={0}
        borderRadius={'xs'}
        transition={FAST_TRANSITION}
        _hover={{ color: hoverColor, textDecoration: 'underline' }}
        _focusVisible={FOCUS_VISIBLE_SX}
        onClick={onClick}
        sx={TABULAR_NUMS_SX}
      >
        {label}
      </Box>
    );
  };

  if (errorCount > 0) {
    pushFilterLink({
      key: 'error',
      active: activeView === 'instances' && onlyError,
      label: t('admin:ops_sandbox_alert_error_instances'),
      color: 'red.600',
      onClick: onToggleOnlyError,
      fontWeight: '500'
    });
  }
  if (outdatedImageCount > 0) {
    pushFilterLink({
      key: 'outdated',
      active: activeView === 'instances' && onlyOutdatedImage,
      label: t('admin:ops_sandbox_alert_outdated_images', { count: outdatedImageCount }),
      color: 'myGray.600',
      onClick: onToggleOnlyOutdatedImage,
      hoverColor: 'primary.600'
    });
  }

  const disabledActiveCount = quota?.activeCount ?? 0;

  return (
    <Box px={[4, 6]} pt={6} flexShrink={0}>
      {overview && !enabled && (
        <Flex
          mb={4}
          px={4}
          py={2.5}
          borderRadius={'8px'}
          border={'1px solid'}
          borderColor={disabledActiveCount > 0 ? 'red.200' : 'myGray.200'}
          bg={disabledActiveCount > 0 ? 'red.25' : 'myGray.50'}
          alignItems={'center'}
          gap={2}
        >
          <MyIcon
            name={disabledActiveCount > 0 ? 'common/warn' : 'common/info'}
            w={'14px'}
            color={disabledActiveCount > 0 ? 'red.600' : 'myGray.500'}
            flexShrink={0}
          />
          <Text
            fontSize={'xs'}
            color={disabledActiveCount > 0 ? 'red.700' : 'myGray.600'}
            sx={TABULAR_NUMS_SX}
          >
            {disabledActiveCount > 0
              ? t('admin:ops_sandbox_notice_disabled_active', { count: disabledActiveCount })
              : t('admin:ops_sandbox_notice_disabled')}
          </Text>
        </Flex>
      )}

      <Grid templateColumns={['repeat(2, 1fr)', 'repeat(4, 1fr)']} gap={4}>
        <MetricCard
          title={t('admin:ops_sandbox_kpi_quota')}
          loading={isSkeleton}
          skeletonW={'92px'}
          value={
            <Flex alignItems={'baseline'} gap={1} mb={2} sx={TABULAR_NUMS_SX}>
              <Text
                fontSize={'24px'}
                fontWeight={'600'}
                lineHeight={'1.2'}
                color={usageTextColorMap[getUsageColorScheme(globalQuotaRatio)]}
              >
                {quota?.activeCount ?? 0}
              </Text>
              <Text fontSize={'14px'} color={'myGray.500'} fontWeight={'500'}>
                / {quota?.maxEditDebug ?? 0}
              </Text>
            </Flex>
          }
          footer={
            <Flex
              alignItems={'center'}
              gap={1.5}
              flexWrap={'nowrap'}
              minW={0}
              overflow={'hidden'}
              lineHeight={'1.5'}
              fontSize={'12px'}
              color={'myGray.500'}
              sx={TABULAR_NUMS_SX}
            >
              <EllipsisText flex={'0 1 auto'} fontSize={'12px'} text={teamLimitText} />
              {topTeams.length > 0 && (
                <>
                  <Text as={'span'} color={'myGray.300'} flexShrink={0}>
                    ·
                  </Text>
                  <MyPopover
                    trigger={'click'}
                    placement={'bottom-start'}
                    closeOnBlur
                    hasArrow={false}
                    w={'320px'}
                    maxW={'92vw'}
                    p={0}
                    borderRadius={'8px'}
                    borderWidth={'1px'}
                    borderColor={'myGray.200'}
                    boxShadow={'4'}
                    Trigger={
                      <Box
                        as={'button'}
                        type={'button'}
                        fontSize={'12px'}
                        fontWeight={teamsAtLimitCount > 0 || selectedTeamId ? '500' : '400'}
                        color={
                          teamsAtLimitCount > 0
                            ? 'red.600'
                            : selectedTeamId
                              ? 'primary.600'
                              : 'myGray.600'
                        }
                        textDecoration={selectedTeamId ? 'underline' : 'none'}
                        whiteSpace={'nowrap'}
                        flexShrink={0}
                        borderRadius={'xs'}
                        transition={FAST_TRANSITION}
                        _hover={{
                          color: teamsAtLimitCount > 0 ? 'red.600' : 'primary.600',
                          textDecoration: 'underline'
                        }}
                        _focusVisible={FOCUS_VISIBLE_SX}
                        sx={TABULAR_NUMS_SX}
                      >
                        {teamsAtLimitCount > 0
                          ? t('admin:ops_sandbox_teams_at_limit', { count: teamsAtLimitCount })
                          : t('admin:ops_sandbox_team_ranking_trigger', { count: topTeams.length })}
                      </Box>
                    }
                  >
                    {({ onClose }) => (
                      <Box>
                        <Flex
                          px={4}
                          py={2.5}
                          borderBottom={'1px solid'}
                          borderColor={'myGray.150'}
                          alignItems={'center'}
                          justifyContent={'space-between'}
                          gap={2}
                        >
                          <Text fontSize={'xs'} fontWeight={'600'} color={'myGray.900'}>
                            {t('admin:ops_sandbox_top_teams_title')}
                          </Text>
                          <Text fontSize={'11px'} color={'myGray.500'} sx={TABULAR_NUMS_SX}>
                            {teamLimitText}
                          </Text>
                        </Flex>
                        <Box
                          maxH={'320px'}
                          overflowY={'auto'}
                          overscrollBehavior={'contain'}
                          p={1.5}
                        >
                          {topTeams.map((team) => {
                            const ratio = maxPerTeam ? team.activeCount / maxPerTeam : 0;
                            const isAtLimit = maxPerTeam !== null && team.activeCount >= maxPerTeam;
                            const isSelected = selectedTeamId === team.teamId;
                            return (
                              <Box
                                key={team.teamId}
                                as={'button'}
                                type={'button'}
                                w={'100%'}
                                textAlign={'left'}
                                px={2.5}
                                py={2}
                                borderRadius={'6px'}
                                bg={
                                  isSelected ? 'primary.50' : isAtLimit ? 'red.25' : 'transparent'
                                }
                                transition={FAST_TRANSITION}
                                _hover={{
                                  bg: isSelected ? 'primary.50' : isAtLimit ? 'red.50' : 'myGray.50'
                                }}
                                _focusVisible={FOCUS_VISIBLE_SX}
                                onClick={() => {
                                  onSelectTeam({ teamId: team.teamId, teamName: team.teamName });
                                  onClose();
                                }}
                              >
                                <Flex
                                  alignItems={'center'}
                                  justifyContent={'space-between'}
                                  gap={3}
                                >
                                  <Flex alignItems={'center'} gap={1.5} minW={0} flex={1}>
                                    <EllipsisText
                                      fontSize={'xs'}
                                      fontWeight={'500'}
                                      color={isSelected ? 'primary.700' : 'myGray.900'}
                                      text={team.teamName || team.teamId}
                                    />
                                    <Text
                                      fontSize={'11px'}
                                      color={'myGray.500'}
                                      flexShrink={0}
                                      whiteSpace={'nowrap'}
                                      sx={TABULAR_NUMS_SX}
                                    >
                                      {t('admin:ops_sandbox_team_total_count', {
                                        count: team.totalCount
                                      })}
                                    </Text>
                                  </Flex>
                                  <HStack spacing={1.5} flexShrink={0}>
                                    <Text
                                      fontSize={'xs'}
                                      fontWeight={'600'}
                                      color={
                                        usageTextColorMap[
                                          maxPerTeam ? getUsageColorScheme(ratio) : 'blue'
                                        ]
                                      }
                                      sx={TABULAR_NUMS_SX}
                                    >
                                      {team.activeCount}
                                      {maxPerTeam !== null ? ` / ${maxPerTeam}` : ''}
                                    </Text>
                                    {isSelected && (
                                      <MyIcon
                                        name={'common/check'}
                                        w={'12px'}
                                        color={'primary.600'}
                                        flexShrink={0}
                                      />
                                    )}
                                  </HStack>
                                </Flex>
                                {maxPerTeam !== null && (
                                  <UsageBar ratio={ratio} h={'4px'} mt={2} animated />
                                )}
                              </Box>
                            );
                          })}
                        </Box>
                      </Box>
                    )}
                  </MyPopover>
                </>
              )}
            </Flex>
          }
        />

        <MetricCard
          title={t('admin:ops_sandbox_kpi_warm_volumes')}
          loading={isSkeleton}
          value={storage?.warmVolumeCount ?? 0}
          footerText={t('admin:ops_sandbox_kpi_warm_summary', {
            total: statusCounts?.total ?? 0,
            running: statusCounts?.running ?? 0,
            stopped: statusCounts?.stopped ?? 0
          })}
        />

        <MetricCard
          title={t('admin:ops_sandbox_kpi_archive_storage')}
          loading={isSkeleton}
          skeletonW={'96px'}
          value={formatBytes(storage?.totalArchiveSizeBytes ?? 0)}
          footerText={t('admin:ops_sandbox_kpi_archived_count', {
            count: statusCounts?.archived ?? 0
          })}
        />

        <MetricCard
          title={t('admin:ops_sandbox_kpi_attention')}
          loading={isSkeleton}
          value={errorCount}
          valueColor={errorValueColor}
          footerText={
            attentionSummaryItems.length === 0
              ? currentImage
                ? t('admin:ops_sandbox_kpi_attention_clear')
                : t('admin:ops_sandbox_no_default_image')
              : undefined
          }
          footer={
            attentionSummaryItems.length > 0 ? (
              <Flex
                alignItems={'center'}
                gap={1.5}
                flexWrap={'nowrap'}
                minW={0}
                overflow={'hidden'}
                lineHeight={'1.5'}
              >
                {attentionSummaryItems.map((node, index) => (
                  <React.Fragment key={index}>
                    {index > 0 && (
                      <Text as={'span'} fontSize={'12px'} color={'myGray.300'} flexShrink={0}>
                        ·
                      </Text>
                    )}
                    {node}
                  </React.Fragment>
                ))}
              </Flex>
            ) : undefined
          }
        />
      </Grid>
    </Box>
  );
}
