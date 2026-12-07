'use client';
import React from 'react';
import {
  Box,
  Button,
  Drawer,
  DrawerBody,
  DrawerCloseButton,
  DrawerContent,
  DrawerOverlay,
  Flex,
  HStack,
  Skeleton,
  Text,
  VStack
} from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  AgentSandboxOpsActionType,
  AgentSandboxOpsInstanceItem
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getAgentSandboxOpsDetail } from '@/web/admin/ops/agentSandboxApi';
import { CopyIconButton, EllipsisText, ErrorBanner, UsageBar } from './components';
import {
  formatBytes,
  formatDateTime,
  formatRelativeTime,
  getElapsedMinutes,
  getRemoteStateColor,
  getSandboxStatusColor,
  SANDBOX_SOURCE_LABEL_KEY_MAP,
  SANDBOX_STATUS_LABEL_KEY_MAP,
  type SandboxOpsRowActionType,
  TABULAR_NUMS_SX
} from './utils';

type InstanceDetailDrawerProps = {
  sandboxId: string;
  fallbackItem?: AgentSandboxOpsInstanceItem;
  refreshSignal: number;
  pendingAction?: AgentSandboxOpsActionType;
  isArchiving?: boolean;
  nowMs?: number;
  onClose: () => void;
  onTriggerAction: (sandboxId: string, action: SandboxOpsRowActionType) => void;
};

const CARD_BOX_PROPS = {
  borderRadius: '8px',
  borderWidth: '1px',
  borderColor: 'myGray.200'
} as const;

const STATUS_TAG_PROPS = {
  type: 'fill',
  showDot: true,
  DotStyles: { flexShrink: 0 },
  py: 0.5,
  px: 2,
  fontSize: '11px'
} as const;

const formatNameWithId = (name?: string | null, id?: string) =>
  name ? (id ? `${name} (${id})` : name) : id || undefined;

const MetaSectionCard = ({
  title,
  py = 0.5,
  children
}: {
  title: string;
  py?: number;
  children: React.ReactNode;
}) => (
  <Box>
    <Text fontSize={'xs'} fontWeight={'600'} color={'myGray.700'} mb={1.5}>
      {title}
    </Text>
    <Box px={3.5} py={py} {...CARD_BOX_PROPS}>
      {children}
    </Box>
  </Box>
);

const MetaRow = ({
  label,
  value,
  content,
  copyValue,
  copyable,
  mono
}: {
  label: string;
  value?: string | null;
  content?: React.ReactNode;
  copyValue?: string;
  copyable?: boolean;
  mono?: boolean;
}) => {
  const normalizedValue = value?.trim();
  const resolvedCopy = copyValue ?? (copyable && normalizedValue ? normalizedValue : undefined);

  return (
    <Flex
      alignItems={'center'}
      justifyContent={'space-between'}
      gap={3}
      minH={'34px'}
      py={1.5}
      borderBottom={'1px solid'}
      borderColor={'myGray.100'}
      _last={{ borderBottom: 'none' }}
    >
      <Text fontSize={'xs'} color={'myGray.500'} flexShrink={0}>
        {label}
      </Text>
      <Flex
        alignItems={'center'}
        justifyContent={'flex-end'}
        gap={1.5}
        minW={0}
        maxW={'74%'}
        fontFamily={mono ? 'mono' : undefined}
        className={mono ? 'notranslate' : undefined}
        sx={TABULAR_NUMS_SX}
      >
        {content ?? (
          <EllipsisText
            fontSize={'xs'}
            color={normalizedValue ? 'myGray.800' : 'myGray.500'}
            tooltipDisabled={!normalizedValue}
            text={normalizedValue || '-'}
          />
        )}
        {resolvedCopy && <CopyIconButton value={resolvedCopy} />}
      </Flex>
    </Flex>
  );
};

const ResourceBar = ({
  label,
  ratio,
  valueText,
  subText
}: {
  label: string;
  ratio: number;
  valueText: string;
  subText?: string;
}) => (
  <Box>
    <Flex alignItems={'baseline'} justifyContent={'space-between'} gap={2} mb={1}>
      <Text fontSize={'xs'} color={'myGray.600'} fontWeight={'500'}>
        {label}
      </Text>
      <HStack spacing={2} sx={TABULAR_NUMS_SX}>
        <Text fontSize={'xs'} fontWeight={'600'} color={'myGray.900'}>
          {valueText}
        </Text>
        {subText && (
          <Text fontSize={'11px'} color={'myGray.500'}>
            {subText}
          </Text>
        )}
      </HStack>
    </Flex>
    <UsageBar ratio={ratio} />
  </Box>
);

const ProbeErrorRow = ({ label, error }: { label: string; error: string }) => (
  <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
    <Text fontSize={'xs'} color={'myGray.500'} flexShrink={0}>
      {label}
    </Text>
    <EllipsisText fontSize={'xs'} color={'red.600'} text={error} />
  </Flex>
);

/** 单实例按需详情抽屉（560px 全高）：故障诊断置顶 + 4 路实时探针 + 持久化元数据 + 吸底管控栏。 */
export default function InstanceDetailDrawer({
  sandboxId,
  fallbackItem,
  refreshSignal,
  pendingAction,
  isArchiving = false,
  nowMs,
  onClose,
  onTriggerAction
}: InstanceDetailDrawerProps) {
  const { t } = useSafeTranslation();
  const {
    data: detail,
    loading,
    error,
    run: refreshDetail
  } = useRequest(() => getAgentSandboxOpsDetail(sandboxId), {
    manual: false,
    errorToast: '',
    refreshDeps: [refreshSignal]
  });

  const loadError = error ? getErrText(error) : undefined;
  const isInitialLoadFailed = Boolean(loadError && !detail);
  const instance = isInitialLoadFailed ? undefined : (detail?.instance ?? fallbackItem);
  const probes = detail?.probes;
  const isBusy = Boolean(pendingAction) || isArchiving;

  const op = instance?.operation;
  const staleMinutes = op?.isStale
    ? getElapsedMinutes(op.heartbeatAt || op.startedAt, nowMs)
    : null;
  const remoteDrifted = probes?.remote.status === 'ok' && Boolean(probes.remote.data?.drifted);
  const volumeMissing = probes?.volume.status === 'ok' && probes.volume.data?.exists === false;
  const hasIncident = Boolean(
    loadError || op?.error || op?.isStale || remoteDrifted || volumeMissing
  );

  const incidentBadges = [
    loadError && t('admin:ops_sandbox_probe_error'),
    op?.error && t('admin:ops_sandbox_incident_op_failed'),
    op?.isStale &&
      (staleMinutes
        ? t('admin:ops_sandbox_incident_stale_minutes', { minutes: staleMinutes })
        : t('admin:ops_sandbox_operation_stale')),
    remoteDrifted && t('admin:ops_sandbox_remote_drifted_badge'),
    volumeMissing && t('admin:ops_sandbox_volume_missing')
  ].filter((badge): badge is string => Boolean(badge));

  const incidentErrors = Array.from(
    new Set([loadError, op?.error].filter((msg): msg is string => Boolean(msg)))
  );

  const hasActiveRemote = probes && probes.remote.status !== 'skipped';
  const hasActiveVolume = probes && probes.volume.status !== 'skipped';
  const hasActiveMetrics = probes && probes.metrics.status !== 'skipped';
  const hasActiveDisk = probes && probes.diskUsage.status !== 'skipped';
  const allProbesSkipped = Boolean(
    probes && !hasActiveRemote && !hasActiveVolume && !hasActiveMetrics && !hasActiveDisk
  );

  const fullImage = instance?.image?.trim() || '';
  const subtitle = instance
    ? [
        t(SANDBOX_SOURCE_LABEL_KEY_MAP[instance.sourceType]),
        `${instance.sourceName || instance.sourceId}${instance.sourceDeleted ? ` (${t('admin:ops_sandbox_source_deleted_short')})` : ''}`,
        instance.teamName || instance.teamId
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const lastActiveRelative = instance
    ? formatRelativeTime({ iso: instance.lastActiveAt, nowMs, t, emptyText: '' })
    : '';
  const limitSummary =
    instance?.limit?.cpuCount !== undefined || instance?.limit?.memoryMiB !== undefined
      ? `${instance.limit?.cpuCount ?? '-'} CPU / ${
          instance.limit?.memoryMiB !== undefined
            ? formatBytes(instance.limit.memoryMiB * MIB_BYTES)
            : '-'
        }`
      : undefined;

  const probeFallbackError = t('admin:ops_sandbox_probe_error');

  return (
    <Drawer isOpen placement={'right'} onClose={onClose}>
      <DrawerOverlay />
      <DrawerContent
        maxW={['95vw', '560px']}
        h={'100vh'}
        bg={'white'}
        display={'flex'}
        flexDirection={'column'}
        overflow={'hidden'}
      >
        <Box
          flexShrink={0}
          bg={'white'}
          minH={'64px'}
          px={6}
          py={3.5}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
        >
          <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
            <Flex alignItems={'center'} gap={2} minW={0} flex={1}>
              {instance && (
                <MyTag
                  {...STATUS_TAG_PROPS}
                  colorSchema={getSandboxStatusColor(instance.status)}
                  fontSize={'mini'}
                  flexShrink={0}
                >
                  {t(SANDBOX_STATUS_LABEL_KEY_MAP[instance.status])}
                </MyTag>
              )}
              <EllipsisText
                fontSize={'sm'}
                fontFamily={'mono'}
                fontWeight={'600'}
                color={'myGray.900'}
                className={'notranslate'}
                text={sandboxId}
              />
              <CopyIconButton
                value={sandboxId}
                label={t('admin:ops_sandbox_action_copy_id')}
                boxSize={'22px'}
                iconSize={'13px'}
              />
            </Flex>
            <HStack spacing={2} flexShrink={0}>
              <MyTooltip label={t('admin:ops_sandbox_refresh_probes')} shouldWrapChildren={false}>
                <Button
                  size={'xs'}
                  variant={'whiteBase'}
                  isLoading={loading}
                  leftIcon={<MyIcon name={'common/refresh'} w={'12px'} />}
                  onClick={refreshDetail}
                >
                  {t('common:refresh')}
                </Button>
              </MyTooltip>
              <DrawerCloseButton position={'static'} size={'sm'} />
            </HStack>
          </Flex>
          {subtitle && (
            <EllipsisText mt={1.5} fontSize={'mini'} color={'myGray.500'} text={subtitle} />
          )}
        </Box>

        <DrawerBody flex={'1 1 0'} overflowY={'auto'} overscrollBehavior={'contain'} px={6} py={5}>
          <VStack align={'stretch'} spacing={5}>
            {hasIncident &&
              (isInitialLoadFailed && loadError ? (
                <ErrorBanner message={loadError} onRetry={refreshDetail} />
              ) : (
                <Box
                  p={3.5}
                  borderRadius={'8px'}
                  bg={'red.25'}
                  borderWidth={'1px'}
                  borderColor={'red.200'}
                >
                  <VStack align={'stretch'} spacing={2}>
                    <HStack spacing={1.5} flexWrap={'wrap'}>
                      <MyIcon name={'common/warn'} w={'14px'} color={'red.600'} flexShrink={0} />
                      {incidentBadges.map((badge) => (
                        <MyTag
                          key={badge}
                          colorSchema={'red'}
                          type={'borderFill'}
                          py={0.5}
                          px={2}
                          fontSize={'11px'}
                        >
                          {badge}
                        </MyTag>
                      ))}
                    </HStack>
                    {incidentErrors.map((errMsg) => (
                      <Flex
                        key={errMsg}
                        alignItems={'flex-start'}
                        justifyContent={'space-between'}
                        gap={2}
                        p={2.5}
                        borderRadius={'6px'}
                        bg={'white'}
                        borderWidth={'1px'}
                        borderColor={'red.100'}
                      >
                        <Text
                          fontSize={'xs'}
                          fontFamily={'mono'}
                          color={'red.700'}
                          wordBreak={'break-word'}
                          className={'notranslate'}
                        >
                          {errMsg}
                        </Text>
                        <CopyIconButton
                          value={errMsg}
                          boxSize={'18px'}
                          iconSize={'12px'}
                          dangerHover
                        />
                      </Flex>
                    ))}
                    {remoteDrifted && (
                      <Text fontSize={'xs'} color={'red.700'} lineHeight={'1.5'}>
                        {t('admin:ops_sandbox_remote_drifted_tip')}
                      </Text>
                    )}
                    {volumeMissing && (
                      <Text fontSize={'xs'} color={'red.700'} lineHeight={'1.5'}>
                        {t('admin:ops_sandbox_volume_missing_tip')}
                      </Text>
                    )}
                    {op && (
                      <Text fontSize={'11px'} color={'myGray.600'} sx={TABULAR_NUMS_SX}>
                        {[
                          `${t('admin:ops_sandbox_operation_phase')}: ${op.type}/${op.phase}`,
                          op.previousStatus &&
                            `${t('admin:ops_sandbox_operation_prev_status')}: ${t(SANDBOX_STATUS_LABEL_KEY_MAP[op.previousStatus])}`,
                          `${t('admin:ops_sandbox_operation_heartbeat_at')}: ${formatDateTime(op.heartbeatAt)}`,
                          op.retryAfter &&
                            `${t('admin:ops_sandbox_operation_retry_after')}: ${formatDateTime(op.retryAfter)}`
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </Text>
                    )}
                  </VStack>
                </Box>
              ))}

            {!isInitialLoadFailed && (
              <Box>
                <Text fontSize={'xs'} fontWeight={'600'} color={'myGray.700'} mb={2}>
                  {t('admin:ops_sandbox_section_live_probes')}
                </Text>
                {loading && !probes ? (
                  <VStack align={'stretch'} spacing={2.5} p={3.5} {...CARD_BOX_PROPS}>
                    <Skeleton h={'16px'} w={'65%'} />
                    <Skeleton h={'16px'} w={'80%'} />
                    <Skeleton h={'16px'} w={'55%'} />
                  </VStack>
                ) : allProbesSkipped ? (
                  <Flex
                    px={3.5}
                    py={2.5}
                    bg={'myGray.50'}
                    {...CARD_BOX_PROPS}
                    alignItems={'center'}
                    justifyContent={'space-between'}
                    gap={2}
                  >
                    <Text fontSize={'xs'} color={'myGray.500'}>
                      {t('admin:ops_sandbox_probes_all_skipped')}
                    </Text>
                    {instance?.archive && (
                      <Text
                        fontSize={'xs'}
                        fontWeight={'500'}
                        color={'myGray.700'}
                        sx={TABULAR_NUMS_SX}
                      >
                        {t('admin:ops_sandbox_storage_archived', {
                          size: formatBytes(instance.archive.sizeBytes)
                        })}
                      </Text>
                    )}
                  </Flex>
                ) : probes ? (
                  <Box {...CARD_BOX_PROPS} bg={'white'} overflow={'hidden'}>
                    {hasActiveRemote && (
                      <Box
                        px={3.5}
                        py={2.5}
                        borderBottom={
                          hasActiveVolume || hasActiveMetrics || hasActiveDisk
                            ? '1px solid'
                            : 'none'
                        }
                        borderColor={'myGray.150'}
                      >
                        {probes.remote.status === 'error' ? (
                          <ProbeErrorRow
                            label={t('admin:ops_sandbox_probe_remote')}
                            error={probes.remote.error || probeFallbackError}
                          />
                        ) : (
                          <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
                            <Text fontSize={'xs'} color={'myGray.500'} flexShrink={0}>
                              {t('admin:ops_sandbox_probe_remote')}
                            </Text>
                            {probes.remote.data && (
                              <HStack spacing={1.5} minW={0}>
                                <MyTag
                                  {...STATUS_TAG_PROPS}
                                  colorSchema={getRemoteStateColor(probes.remote.data.state)}
                                >
                                  {probes.remote.data.state}
                                </MyTag>
                                {probes.remote.data.drifted && (
                                  <MyTooltip label={t('admin:ops_sandbox_remote_drifted_tip')}>
                                    <MyTag
                                      colorSchema={'red'}
                                      type={'borderFill'}
                                      py={0.5}
                                      px={1.5}
                                      fontSize={'11px'}
                                    >
                                      {t('admin:ops_sandbox_remote_drifted_badge')}
                                    </MyTag>
                                  </MyTooltip>
                                )}
                                {probes.remote.data.id && (
                                  <Flex alignItems={'center'} gap={1} minW={0}>
                                    <EllipsisText
                                      fontSize={'11px'}
                                      fontFamily={'mono'}
                                      color={'myGray.500'}
                                      className={'notranslate'}
                                      text={probes.remote.data.id}
                                    />
                                    <CopyIconButton
                                      value={probes.remote.data.id}
                                      boxSize={'18px'}
                                      iconSize={'11px'}
                                    />
                                  </Flex>
                                )}
                              </HStack>
                            )}
                          </Flex>
                        )}
                        {probes.remote.status === 'ok' &&
                          probes.remote.data &&
                          (!probes.remote.data.exists ||
                            probes.remote.data.reason ||
                            probes.remote.data.message) && (
                            <Text
                              mt={1}
                              fontSize={'11px'}
                              color={'myGray.500'}
                              wordBreak={'break-word'}
                            >
                              {!probes.remote.data.exists
                                ? t('admin:ops_sandbox_remote_not_exists')
                                : [probes.remote.data.reason, probes.remote.data.message]
                                    .filter(Boolean)
                                    .join(' · ')}
                            </Text>
                          )}
                      </Box>
                    )}

                    {hasActiveVolume && (
                      <Box
                        px={3.5}
                        py={2.5}
                        borderBottom={hasActiveMetrics || hasActiveDisk ? '1px solid' : 'none'}
                        borderColor={'myGray.150'}
                      >
                        {probes.volume.status === 'error' ? (
                          <ProbeErrorRow
                            label={t('admin:ops_sandbox_probe_volume')}
                            error={probes.volume.error || probeFallbackError}
                          />
                        ) : (
                          <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
                            <Text fontSize={'xs'} color={'myGray.500'} flexShrink={0}>
                              {t('admin:ops_sandbox_probe_volume')}
                            </Text>
                            {probes.volume.data && (
                              <MyTag
                                {...STATUS_TAG_PROPS}
                                colorSchema={probes.volume.data.exists ? 'green' : 'red'}
                              >
                                {probes.volume.data.exists
                                  ? t('admin:ops_sandbox_volume_exists')
                                  : t('admin:ops_sandbox_volume_missing')}
                              </MyTag>
                            )}
                          </Flex>
                        )}
                      </Box>
                    )}

                    {(hasActiveMetrics || hasActiveDisk) && (
                      <VStack align={'stretch'} spacing={3} px={3.5} py={3} bg={'myGray.25'}>
                        {hasActiveMetrics &&
                          (probes.metrics.status === 'error' ? (
                            <ProbeErrorRow
                              label={t('admin:ops_sandbox_probe_metrics')}
                              error={probes.metrics.error || probeFallbackError}
                            />
                          ) : probes.metrics.data ? (
                            <>
                              <ResourceBar
                                label={t('admin:ops_sandbox_metrics_cpu', {
                                  count: probes.metrics.data.cpuCount
                                })}
                                ratio={probes.metrics.data.cpuUsedPercentage / 100}
                                valueText={`${probes.metrics.data.cpuUsedPercentage.toFixed(1)}%`}
                                subText={
                                  instance?.limit?.cpuCount !== undefined
                                    ? t('admin:ops_sandbox_limit_cpu_sub', {
                                        count: instance.limit.cpuCount
                                      })
                                    : undefined
                                }
                              />
                              <ResourceBar
                                label={t('admin:ops_sandbox_metrics_memory')}
                                ratio={
                                  probes.metrics.data.memoryTotalMiB > 0
                                    ? probes.metrics.data.memoryUsedMiB /
                                      probes.metrics.data.memoryTotalMiB
                                    : 0
                                }
                                valueText={`${formatBytes(probes.metrics.data.memoryUsedMiB * MIB_BYTES)} / ${formatBytes(probes.metrics.data.memoryTotalMiB * MIB_BYTES)}`}
                                subText={
                                  instance?.limit?.memoryMiB !== undefined
                                    ? t('admin:ops_sandbox_limit_mem_sub', {
                                        size: formatBytes(instance.limit.memoryMiB * MIB_BYTES)
                                      })
                                    : undefined
                                }
                              />
                            </>
                          ) : null)}

                        {hasActiveDisk &&
                          (probes.diskUsage.status === 'error' ? (
                            <ProbeErrorRow
                              label={t('admin:ops_sandbox_probe_disk')}
                              error={probes.diskUsage.error || probeFallbackError}
                            />
                          ) : probes.diskUsage.data ? (
                            (() => {
                              const disk = probes.diskUsage.data;
                              const fs = disk.filesystem;
                              const totalCap = fs?.totalBytes ?? disk.limitBytes ?? 0;
                              const used = fs?.usedBytes ?? disk.usedBytes;
                              return (
                                <ResourceBar
                                  label={t('admin:ops_sandbox_probe_disk')}
                                  ratio={totalCap > 0 ? used / totalCap : 0}
                                  valueText={
                                    totalCap > 0
                                      ? `${formatBytes(used)} / ${formatBytes(totalCap)}`
                                      : formatBytes(used)
                                  }
                                  subText={
                                    fs
                                      ? `${t('admin:ops_sandbox_disk_available')} ${formatBytes(fs.availableBytes)}`
                                      : undefined
                                  }
                                />
                              );
                            })()
                          ) : null)}
                      </VStack>
                    )}
                  </Box>
                ) : null}
              </Box>
            )}

            {op && !op.error && !op.isStale && (
              <MetaSectionCard title={t('admin:ops_sandbox_section_operation')} py={1}>
                <MetaRow
                  label={t('admin:ops_sandbox_operation_phase')}
                  value={`${op.type} / ${op.phase}`}
                  mono
                />
                {op.previousStatus && (
                  <MetaRow
                    label={t('admin:ops_sandbox_operation_prev_status')}
                    value={t(SANDBOX_STATUS_LABEL_KEY_MAP[op.previousStatus])}
                  />
                )}
                <MetaRow label={t('admin:start_time')} value={formatDateTime(op.startedAt)} />
                <MetaRow
                  label={t('admin:ops_sandbox_operation_heartbeat_at')}
                  value={formatDateTime(op.heartbeatAt)}
                />
              </MetaSectionCard>
            )}

            {instance && (
              <VStack align={'stretch'} spacing={4}>
                <MetaSectionCard title={t('admin:ops_sandbox_meta_group_ownership')}>
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_source')}
                    copyValue={instance.sourceId}
                    content={
                      <Flex alignItems={'center'} gap={1.5} minW={0}>
                        <Box
                          px={1.5}
                          py={'1px'}
                          borderRadius={'xs'}
                          bg={'myGray.100'}
                          color={'myGray.600'}
                          fontSize={'11px'}
                          flexShrink={0}
                        >
                          {t(SANDBOX_SOURCE_LABEL_KEY_MAP[instance.sourceType])}
                        </Box>
                        <EllipsisText
                          fontSize={'xs'}
                          color={'myGray.800'}
                          text={
                            formatNameWithId(instance.sourceName, instance.sourceId) ||
                            instance.sourceId
                          }
                        />
                        {instance.sourceDeleted && (
                          <Text fontSize={'11px'} color={'red.600'} flexShrink={0}>
                            · {t('admin:ops_sandbox_source_deleted_short')}
                          </Text>
                        )}
                      </Flex>
                    }
                  />
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_team')}
                    value={formatNameWithId(instance.teamName, instance.teamId)}
                    copyValue={instance.teamId || undefined}
                  />
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_user')}
                    value={formatNameWithId(instance.userName, instance.userId)}
                    copyValue={instance.userId || undefined}
                  />
                </MetaSectionCard>

                <MetaSectionCard title={t('admin:ops_sandbox_meta_group_runtime')}>
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_instance_id')}
                    value={instance.instanceId}
                    copyable
                    mono
                  />
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_image')}
                    copyValue={fullImage || undefined}
                    mono
                    content={
                      <Flex alignItems={'center'} gap={1.5} minW={0}>
                        <EllipsisText
                          fontSize={'xs'}
                          color={fullImage ? 'myGray.800' : 'myGray.500'}
                          tooltipDisabled={!fullImage}
                          text={fullImage || '-'}
                        />
                        {instance.isOutdatedImage && (
                          <MyTag
                            colorSchema={'yellow'}
                            type={'fill'}
                            py={0.5}
                            px={1.5}
                            fontSize={'11px'}
                          >
                            {t('admin:ops_sandbox_outdated_image_tag')}
                          </MyTag>
                        )}
                      </Flex>
                    }
                  />
                  <MetaRow label={t('admin:ops_sandbox_meta_limit')} value={limitSummary} />
                </MetaSectionCard>

                <MetaSectionCard title={t('admin:ops_sandbox_meta_group_storage')}>
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_claim')}
                    value={instance.claimName}
                    copyable
                    mono
                  />
                  {instance.mountPath && (
                    <MetaRow
                      label={t('admin:ops_sandbox_meta_mount_path')}
                      value={instance.mountPath}
                      mono
                    />
                  )}
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_archive')}
                    value={
                      instance.archive
                        ? `${formatBytes(instance.archive.sizeBytes)} · ${formatDateTime(instance.archive.archivedAt)}`
                        : undefined
                    }
                  />
                  {instance.archive?.objectKey && (
                    <MetaRow
                      label={t('admin:ops_sandbox_meta_archive_key')}
                      value={instance.archive.objectKey}
                      copyable
                      mono
                    />
                  )}
                </MetaSectionCard>

                <MetaSectionCard title={t('admin:ops_sandbox_meta_group_timeline')}>
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_last_active')}
                    value={`${formatDateTime(instance.lastActiveAt)}${lastActiveRelative ? ` (${lastActiveRelative})` : ''}`}
                  />
                  <MetaRow
                    label={t('admin:created_at')}
                    value={formatDateTime(instance.createdAt)}
                  />
                </MetaSectionCard>
              </VStack>
            )}
          </VStack>
        </DrawerBody>

        {instance && (
          <Flex
            flexShrink={0}
            px={6}
            py={3.5}
            bg={'white'}
            borderTop={'1px solid'}
            borderColor={'myGray.200'}
            alignItems={'center'}
            justifyContent={'space-between'}
            gap={3}
          >
            <Button
              size={'sm'}
              variant={'whiteDanger'}
              isDisabled={isBusy}
              isLoading={pendingAction === 'delete'}
              onClick={() => onTriggerAction(sandboxId, 'delete')}
            >
              {t('admin:ops_sandbox_action_delete_instance')}
            </Button>
            <HStack spacing={2}>
              {(instance.status === 'running' || instance.status === 'stopped') && (
                <Button
                  size={'sm'}
                  variant={'whiteBase'}
                  isDisabled={isBusy}
                  isLoading={isArchiving}
                  onClick={() => onTriggerAction(sandboxId, 'archive')}
                >
                  {t('admin:ops_sandbox_action_archive')}
                </Button>
              )}
              {instance.status === 'running' && (
                <Button
                  size={'sm'}
                  variant={'whitePrimary'}
                  isDisabled={isBusy}
                  isLoading={pendingAction === 'stop'}
                  onClick={() => onTriggerAction(sandboxId, 'stop')}
                >
                  {t('admin:ops_sandbox_action_stop')}
                </Button>
              )}
            </HStack>
          </Flex>
        )}
      </DrawerContent>
    </Drawer>
  );
}
