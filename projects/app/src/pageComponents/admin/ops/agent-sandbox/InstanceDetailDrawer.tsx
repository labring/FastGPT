'use client';
import React, { useRef, useState } from 'react';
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
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  AgentSandboxOpsActionType,
  AgentSandboxOpsEventItem,
  AgentSandboxOpsInstanceItem
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getAgentSandboxOpsDetail } from '@/web/admin/ops/agentSandboxApi';
import {
  CopyIconButton,
  EllipsisText,
  ErrorBanner,
  EventDetailField,
  EventLevelDot,
  UsageBar
} from './components';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  formatBytes,
  formatDateTime,
  formatDurationMs,
  formatRelativeTime,
  getElapsedMinutes,
  getRemoteStateColor,
  getRemoteStateLabel,
  getSandboxErrorCategoryLabelKey,
  getSandboxEventOperationLabelKey,
  getSandboxOperationTypeLabel,
  getSandboxOpsAllowedActions,
  getSandboxSourceLabelKey,
  getSandboxStatusColor,
  getSandboxStatusLabelKey,
  isOperationErrorCoveredByEvent,
  type SandboxOpsRowActionType,
  shouldShowEventUpstream,
  TABULAR_NUMS_SX
} from './utils';

type InstanceDetailDrawerProps = {
  sandboxId?: string;
  fallbackItem?: AgentSandboxOpsInstanceItem;
  focusedEvent?: AgentSandboxOpsEventItem;
  activeSandboxIdFilter?: string;
  refreshSignal: number;
  pendingAction?: AgentSandboxOpsActionType;
  isArchiving?: boolean;
  nowMs?: number;
  onClose: () => void;
  onTriggerAction: (sandboxId: string, action: SandboxOpsRowActionType) => void;
  onViewAllEvents: (sandboxId: string, oldestEventCreatedAt?: string) => void;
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

const MetaGroup = ({
  divided = false,
  children
}: {
  divided?: boolean;
  children: React.ReactNode;
}) => (
  <Box borderTop={divided ? '1px solid' : 'none'} borderColor={'myGray.200'} pt={divided ? 0.5 : 0}>
    {children}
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
  if (!content && !normalizedValue) return null;
  const resolvedCopy = copyValue ?? (copyable && normalizedValue ? normalizedValue : undefined);

  return (
    <Flex
      alignItems={'center'}
      justifyContent={'space-between'}
      gap={3}
      minH={'32px'}
      py={1}
      borderBottom={'1px solid'}
      borderColor={'myGray.100'}
      _last={{ borderBottom: 'none' }}
      sx={{
        '&:hover .sandbox-meta-copy-btn, &:focus-within .sandbox-meta-copy-btn': {
          opacity: 1
        }
      }}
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
        {resolvedCopy && (
          <CopyIconButton
            className={'sandbox-meta-copy-btn'}
            value={resolvedCopy}
            opacity={0}
            _focusVisible={{ opacity: 1, ...FOCUS_VISIBLE_SX }}
          />
        )}
        {content ?? (
          <EllipsisText
            fontSize={'xs'}
            color={'myGray.800'}
            tooltipDisabled={!normalizedValue}
            text={normalizedValue ?? ''}
          />
        )}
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

const ProbeUnknownRow = ({ label, unknownText }: { label: string; unknownText: string }) => (
  <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
    <Text fontSize={'xs'} color={'myGray.500'} flexShrink={0}>
      {label}
    </Text>
    <MyTag {...STATUS_TAG_PROPS} colorSchema={'gray'}>
      {unknownText}
    </MyTag>
  </Flex>
);

/** 平铺展示单条异常事件完整详情（无手风琴折叠、无「诊断消息」冗余标题，并与关联实例字段智能去重）。 */
const EventDetailBlock = ({
  event,
  instance,
  nowMs,
  hideHeader = false,
  framed = false,
  onClosePreview
}: {
  event: AgentSandboxOpsEventItem;
  instance?: AgentSandboxOpsInstanceItem;
  nowMs?: number;
  hideHeader?: boolean;
  framed?: boolean;
  onClosePreview?: () => void;
}) => {
  const { t } = useSafeTranslation();
  const categoryLabel = t(getSandboxErrorCategoryLabelKey(event.errorCategory));
  const operationLabel = t(getSandboxEventOperationLabelKey(event.operation));
  const fullDateTime = formatDateTime(event.createdAt);
  const relativeTime = formatRelativeTime({ iso: event.createdAt, nowMs, t, emptyText: '' });
  const stageEntries = event.stages ? Object.entries(event.stages) : [];

  const showUpstream = shouldShowEventUpstream(event);
  const upstreamValue = showUpstream
    ? [
        event.upstreamStatus !== undefined ? String(event.upstreamStatus) : undefined,
        event.upstreamCode
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  const showUserField = Boolean(
    (event.userName || event.userId) &&
    (!instance || !event.userId || event.userId !== instance.userId)
  );
  const showClaimField = Boolean(
    event.claimName && (!instance || event.claimName !== instance.claimName)
  );
  const showInstanceIdField = Boolean(
    event.instanceId && (!instance || event.instanceId !== instance.instanceId)
  );
  const hasMetaFields = Boolean(
    upstreamValue ||
    event.phase ||
    event.previousStatus ||
    showUserField ||
    showClaimField ||
    showInstanceIdField
  );

  const body = (
    <VStack align={'stretch'} spacing={2.5}>
      {!hideHeader && (
        <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
          <Flex alignItems={'center'} gap={1.5} minW={0} flex={1}>
            <EventLevelDot level={event.level} />
            <EllipsisText
              fontSize={'xs'}
              fontWeight={'600'}
              color={'myGray.900'}
              text={categoryLabel}
            />
            <Text fontSize={'xs'} color={'myGray.400'} flexShrink={0}>
              ·
            </Text>
            <Text fontSize={'xs'} color={'myGray.500'} whiteSpace={'nowrap'} flexShrink={0}>
              {operationLabel}
            </Text>
            {event.durationMs !== undefined && (
              <>
                <Text fontSize={'xs'} color={'myGray.400'} flexShrink={0}>
                  ·
                </Text>
                <Text
                  fontSize={'xs'}
                  color={'myGray.500'}
                  whiteSpace={'nowrap'}
                  flexShrink={0}
                  sx={TABULAR_NUMS_SX}
                >
                  {formatDurationMs(event.durationMs)}
                </Text>
              </>
            )}
          </Flex>
          <HStack spacing={2} flexShrink={0}>
            <MyTooltip
              label={relativeTime ? `${fullDateTime} (${relativeTime})` : fullDateTime}
              shouldWrapChildren={false}
              isDisabled={fullDateTime === '-'}
            >
              <Text
                as={'span'}
                fontSize={'11px'}
                color={'myGray.500'}
                whiteSpace={'nowrap'}
                sx={TABULAR_NUMS_SX}
              >
                {fullDateTime}
              </Text>
            </MyTooltip>
            {onClosePreview && (
              <Box
                as={'button'}
                type={'button'}
                fontSize={'12px'}
                color={'primary.600'}
                fontWeight={'500'}
                borderRadius={'xs'}
                transition={FAST_TRANSITION}
                _hover={{ color: 'primary.700', textDecoration: 'underline' }}
                _focusVisible={FOCUS_VISIBLE_SX}
                onClick={onClosePreview}
              >
                {t('admin:ops_sandbox_event_preview_close')}
              </Box>
            )}
          </HStack>
        </Flex>
      )}

      <Flex
        alignItems={'flex-start'}
        justifyContent={'space-between'}
        gap={2}
        p={2.5}
        borderRadius={'6px'}
        bg={event.level === 'error' ? 'red.25' : 'myGray.50'}
        borderWidth={'1px'}
        borderColor={event.level === 'error' ? 'red.100' : 'myGray.150'}
      >
        <Text
          fontSize={'xs'}
          fontFamily={'mono'}
          color={event.level === 'error' ? 'red.700' : 'myGray.800'}
          wordBreak={'break-word'}
          whiteSpace={'pre-wrap'}
          className={'notranslate'}
        >
          {event.message || '-'}
        </Text>
        {event.message && (
          <CopyIconButton
            value={event.message}
            boxSize={'18px'}
            iconSize={'12px'}
            dangerHover={event.level === 'error'}
          />
        )}
      </Flex>

      {hasMetaFields && (
        <Flex flexWrap={'wrap'} columnGap={5} rowGap={1.5} sx={TABULAR_NUMS_SX}>
          {upstreamValue && (
            <EventDetailField
              label={t('admin:ops_sandbox_events_detail_upstream')}
              value={upstreamValue}
              mono
            />
          )}
          {event.phase && (
            <EventDetailField
              label={t('admin:ops_sandbox_operation_phase')}
              value={event.phase}
              mono
            />
          )}
          {event.previousStatus && (
            <EventDetailField
              label={t('admin:ops_sandbox_operation_prev_status')}
              value={event.previousStatus}
              mono
            />
          )}
          {showUserField && (
            <EventDetailField
              label={t('admin:ops_sandbox_meta_user')}
              value={event.userName || event.userId || ''}
              copyValue={event.userId}
              copyLabel={event.userId ? t('common:Copy') : undefined}
            />
          )}
          {showClaimField && event.claimName && (
            <EventDetailField
              label={t('admin:ops_sandbox_meta_claim')}
              value={event.claimName}
              copyLabel={t('common:Copy')}
              mono
            />
          )}
          {showInstanceIdField && event.instanceId && (
            <EventDetailField
              label={t('admin:ops_sandbox_meta_instance_id')}
              value={event.instanceId}
              copyLabel={t('common:Copy')}
              mono
            />
          )}
        </Flex>
      )}

      {stageEntries.length >= 2 && (
        <Flex alignItems={'center'} gap={1.5} flexWrap={'wrap'} sx={TABULAR_NUMS_SX}>
          <Text fontSize={'11px'} color={'myGray.500'} flexShrink={0}>
            {t('admin:ops_sandbox_events_detail_stages')}:
          </Text>
          {stageEntries.map(([stage, ms]) => (
            <Box
              key={stage}
              px={2}
              py={0.5}
              borderRadius={'xs'}
              bg={'myGray.100'}
              fontSize={'11px'}
              fontFamily={'mono'}
              color={'myGray.700'}
              className={'notranslate'}
            >
              {stage}: {formatDurationMs(ms)}
            </Box>
          ))}
        </Flex>
      )}

      {event.traceId && (
        <Flex flexWrap={'wrap'} columnGap={5} rowGap={1.5} sx={TABULAR_NUMS_SX}>
          <EventDetailField
            label={t('admin:ops_sandbox_events_detail_trace_id')}
            value={event.traceId}
            copyLabel={t('admin:ops_sandbox_events_copy_trace_id')}
            mono
          />
        </Flex>
      )}
    </VStack>
  );

  if (!framed) return body;
  return (
    <Box
      p={3.5}
      borderRadius={'8px'}
      bg={'myGray.25'}
      borderWidth={'1px'}
      borderColor={'myGray.200'}
    >
      {body}
    </Box>
  );
};

/** 近期异常记录紧凑 2 行只读可点项（无嵌套手风琴），点击后在抽屉顶部切换完整详情预览。 */
const RecentEventCompactItem = ({
  event,
  nowMs,
  active,
  onSelect
}: {
  event: AgentSandboxOpsEventItem;
  nowMs?: number;
  active: boolean;
  onSelect: () => void;
}) => {
  const { t } = useSafeTranslation();
  const categoryLabel = t(getSandboxErrorCategoryLabelKey(event.errorCategory));
  const fullDateTime = formatDateTime(event.createdAt);
  const relativeTime = formatRelativeTime({ iso: event.createdAt, nowMs, t, emptyText: '' });
  const upstreamFallback = [
    event.upstreamStatus !== undefined ? String(event.upstreamStatus) : undefined,
    event.upstreamCode
  ]
    .filter(Boolean)
    .join(' ');
  const previewText = event.message || upstreamFallback || '-';

  return (
    <Box
      as={'button'}
      type={'button'}
      display={'block'}
      w={'100%'}
      textAlign={'left'}
      px={3.5}
      py={2.5}
      bg={active ? 'primary.50' : 'transparent'}
      borderBottom={'1px solid'}
      borderColor={'myGray.150'}
      _last={{ borderBottom: 'none' }}
      transition={FAST_TRANSITION}
      _hover={{ bg: active ? 'primary.50' : 'myGray.50' }}
      _focusVisible={FOCUS_VISIBLE_SX}
      onClick={onSelect}
    >
      <Flex alignItems={'center'} gap={1.5} minW={0}>
        <EventLevelDot level={event.level} />
        <EllipsisText
          fontSize={'12px'}
          fontWeight={'500'}
          color={'myGray.800'}
          text={categoryLabel}
        />
        <Text fontSize={'11px'} color={'myGray.400'} flexShrink={0}>
          ·
        </Text>
        <MyTooltip
          label={fullDateTime}
          shouldWrapChildren={false}
          isDisabled={fullDateTime === '-'}
        >
          <Text
            as={'span'}
            fontSize={'11px'}
            color={'myGray.500'}
            whiteSpace={'nowrap'}
            flexShrink={0}
            sx={TABULAR_NUMS_SX}
          >
            {relativeTime || fullDateTime}
          </Text>
        </MyTooltip>
      </Flex>
      <EllipsisText
        mt={1}
        fontSize={'12px'}
        color={event.message || upstreamFallback ? 'myGray.600' : 'myGray.400'}
        className={'notranslate'}
        tooltipDisabled={!event.message && !upstreamFallback}
        text={previewText}
      />
    </Box>
  );
};

/** 统一详情抽屉（560px 全高）：支持孤儿/系统事件（入口 A）、事件联查实例（入口 B）、实例详情与事件预览（入口 C）。 */
export default function InstanceDetailDrawer({
  sandboxId,
  fallbackItem,
  focusedEvent,
  activeSandboxIdFilter,
  refreshSignal,
  pendingAction,
  isArchiving = false,
  nowMs,
  onClose,
  onTriggerAction,
  onViewAllEvents
}: InstanceDetailDrawerProps) {
  const { t } = useSafeTranslation();
  const drawerBodyRef = useRef<HTMLDivElement>(null);
  const [previewEventId, setPreviewEventId] = useState<string | undefined>();

  const isOrphanEventEntry = Boolean(!sandboxId && focusedEvent);

  const {
    data: detail,
    loading,
    error,
    run: refreshDetail
  } = useRequest(
    () => (sandboxId ? getAgentSandboxOpsDetail(sandboxId) : Promise.resolve(undefined)),
    {
      manual: false,
      ready: Boolean(sandboxId),
      errorToast: '',
      refreshDeps: [sandboxId, refreshSignal]
    }
  );

  const loadError = sandboxId && error ? getErrText(error) : undefined;
  const isInitialLoadFailed = Boolean(loadError && !detail);
  const isRecycledInstance = Boolean(sandboxId && detail && detail.instance === null);
  // 服务端已明确返回 `instance: null` 时不再回退旧的 `fallbackItem`，避免误展示已回收实例快照。
  const instance =
    !sandboxId || isInitialLoadFailed
      ? undefined
      : detail
        ? (detail.instance ?? undefined)
        : fallbackItem;
  const probes = detail?.probes ?? undefined;
  const recentEvents = detail?.recentEvents ?? [];
  const isBusy = Boolean(pendingAction) || isArchiving;

  const previewEvent =
    !focusedEvent && previewEventId
      ? recentEvents.find((ev) => ev.id === previewEventId)
      : undefined;

  const op = instance?.operation;
  const staleMinutes = op?.isStale
    ? getElapsedMinutes(op.heartbeatAt || op.startedAt, nowMs)
    : null;
  const remoteDrifted = probes?.remote.status === 'ok' && Boolean(probes.remote.data?.drifted);
  const volumeMissing = probes?.volume.status === 'ok' && probes.volume.data?.exists === false;

  // 入口 C 顶部警示去重：仅存在实时状态异常，或 op.error 未被最新事件覆盖时才展示顶部红框。
  const isOpErrorCovered = Boolean(
    detail && isOperationErrorCoveredByEvent(op?.error, recentEvents[0]?.message)
  );
  const showUncoveredOpError = Boolean(op?.error && detail && !isOpErrorCovered);
  const hasLiveIncident = Boolean(op?.isStale || remoteDrifted || volumeMissing);
  const showTopIncident =
    !focusedEvent && (Boolean(loadError) || hasLiveIncident || showUncoveredOpError);

  const incidentBadges = [
    loadError && t('admin:ops_sandbox_probe_error'),
    showUncoveredOpError && t('admin:ops_sandbox_incident_op_failed'),
    op?.isStale &&
      (staleMinutes
        ? t('admin:ops_sandbox_incident_stale_minutes', { minutes: staleMinutes })
        : t('admin:ops_sandbox_operation_stale')),
    remoteDrifted && t('admin:ops_sandbox_remote_drifted_badge'),
    volumeMissing && t('admin:ops_sandbox_volume_missing')
  ].filter((badge): badge is string => Boolean(badge));

  const incidentErrors = Array.from(
    new Set(
      [loadError, showUncoveredOpError ? op?.error : undefined].filter((msg): msg is string =>
        Boolean(msg)
      )
    )
  );

  const hasActiveRemote = probes && probes.remote.status !== 'skipped';
  const hasActiveVolume = probes && probes.volume.status !== 'skipped';
  const hasActiveMetrics = probes && probes.metrics.status !== 'skipped';
  const hasActiveDisk = probes && probes.diskUsage.status !== 'skipped';
  const allProbesSkipped = Boolean(
    probes && !hasActiveRemote && !hasActiveVolume && !hasActiveMetrics && !hasActiveDisk
  );
  // 已归档且无容器与持久卷的实例必然跳过全部探针，加载阶段也不闪烁探针骨架屏。
  const isLikelyArchivedWithoutProbes = Boolean(
    !probes &&
    fallbackItem?.status === 'archived' &&
    !fallbackItem.instanceId &&
    !fallbackItem.claimName
  );
  const showLiveProbesSection =
    Boolean(sandboxId) &&
    !isInitialLoadFailed &&
    !isRecycledInstance &&
    !allProbesSkipped &&
    !isLikelyArchivedWithoutProbes &&
    Boolean((loading && !probes) || probes);

  const fullImage = instance?.image?.trim() || '';
  const fallbackEventForSubtitle = focusedEvent ?? recentEvents[0];
  const headerSubtitle =
    isOrphanEventEntry && focusedEvent
      ? [
          t(getSandboxEventOperationLabelKey(focusedEvent.operation)),
          focusedEvent.durationMs !== undefined ? formatDurationMs(focusedEvent.durationMs) : '',
          formatDateTime(focusedEvent.createdAt),
          focusedEvent.teamName || focusedEvent.teamId,
          focusedEvent.sourceName || focusedEvent.sourceId
        ]
          .filter(Boolean)
          .join(' · ')
      : instance
        ? [
            t(getSandboxSourceLabelKey(instance.sourceType)),
            `${instance.sourceName || instance.sourceId}${instance.sourceDeleted ? ` (${t('admin:ops_sandbox_source_deleted_short')})` : ''}`,
            instance.teamName || instance.teamId
          ]
            .filter(Boolean)
            .join(' · ')
        : fallbackEventForSubtitle
          ? [
              fallbackEventForSubtitle.sourceType
                ? t(getSandboxSourceLabelKey(fallbackEventForSubtitle.sourceType))
                : '',
              fallbackEventForSubtitle.sourceId
                ? `${fallbackEventForSubtitle.sourceName || fallbackEventForSubtitle.sourceId}${fallbackEventForSubtitle.sourceDeleted ? ` (${t('admin:ops_sandbox_source_deleted_short')})` : ''}`
                : '',
              fallbackEventForSubtitle.teamName || fallbackEventForSubtitle.teamId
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
  const userDisplay = instance ? instance.userName?.trim() || instance.userId?.trim() || '' : '';
  const hasRuntimeMeta = Boolean(instance?.instanceId?.trim() || fullImage || limitSummary);
  const hasStorageMeta = Boolean(instance?.claimName?.trim() || instance?.archive);

  const oldestRecentEventCreatedAt = recentEvents[recentEvents.length - 1]?.createdAt;
  const hasOtherEventsForFocused = Boolean(
    focusedEvent && recentEvents.some((ev) => ev.id !== focusedEvent.id)
  );
  const showEntryBViewAllLink = Boolean(
    sandboxId && focusedEvent && hasOtherEventsForFocused && activeSandboxIdFilter !== sandboxId
  );
  const showRecentEventsSection = Boolean(
    sandboxId && !focusedEvent && !isInitialLoadFailed && recentEvents.length > 0
  );

  const handleSelectPreviewEvent = (eventId: string) => {
    setPreviewEventId((prev) => {
      const next = prev === eventId ? undefined : eventId;
      if (next) {
        drawerBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      }
      return next;
    });
  };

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
            {isOrphanEventEntry && focusedEvent ? (
              <Flex alignItems={'center'} gap={2} minW={0} flex={1}>
                <EventLevelDot level={focusedEvent.level} />
                <EllipsisText
                  fontSize={'sm'}
                  fontWeight={'600'}
                  color={'myGray.900'}
                  text={t(getSandboxErrorCategoryLabelKey(focusedEvent.errorCategory))}
                />
              </Flex>
            ) : (
              <Flex alignItems={'center'} gap={2} minW={0} flex={1}>
                {instance ? (
                  <MyTag
                    {...STATUS_TAG_PROPS}
                    colorSchema={getSandboxStatusColor(instance.status)}
                    fontSize={'mini'}
                    flexShrink={0}
                  >
                    {t(getSandboxStatusLabelKey(instance.status))}
                  </MyTag>
                ) : isRecycledInstance ? (
                  <MyTag
                    {...STATUS_TAG_PROPS}
                    colorSchema={'gray'}
                    fontSize={'mini'}
                    flexShrink={0}
                  >
                    {t('admin:ops_sandbox_status_recycled')}
                  </MyTag>
                ) : null}
                {sandboxId && (
                  <>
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
                  </>
                )}
              </Flex>
            )}
            <HStack spacing={2} flexShrink={0}>
              {sandboxId && (
                <MyTooltip
                  label={
                    isRecycledInstance || allProbesSkipped
                      ? t('common:refresh')
                      : t('admin:ops_sandbox_refresh_probes')
                  }
                  shouldWrapChildren={false}
                >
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
              )}
              <DrawerCloseButton position={'static'} size={'sm'} />
            </HStack>
          </Flex>
          {headerSubtitle && (
            <EllipsisText
              mt={1.5}
              fontSize={'mini'}
              color={'myGray.500'}
              sx={TABULAR_NUMS_SX}
              text={headerSubtitle}
            />
          )}
        </Box>

        <DrawerBody
          ref={drawerBodyRef}
          flex={'1 1 0'}
          overflowY={'auto'}
          overscrollBehavior={'contain'}
          px={6}
          py={5}
        >
          <VStack align={'stretch'} spacing={5}>
            {focusedEvent && (
              <EventDetailBlock
                event={focusedEvent}
                instance={instance}
                nowMs={nowMs}
                hideHeader={isOrphanEventEntry}
              />
            )}

            {previewEvent && (
              <EventDetailBlock
                event={previewEvent}
                instance={instance}
                nowMs={nowMs}
                framed
                onClosePreview={() => setPreviewEventId(undefined)}
              />
            )}

            {focusedEvent && loadError && (
              <ErrorBanner message={loadError} onRetry={refreshDetail} />
            )}

            {showTopIncident &&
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
                    {op && (op.isStale || showUncoveredOpError) && (
                      <Text fontSize={'11px'} color={'myGray.600'} sx={TABULAR_NUMS_SX}>
                        {[
                          `${t('admin:ops_sandbox_operation_phase')}: ${getSandboxOperationTypeLabel(op.type, t)}/${op.phase}`,
                          op.previousStatus &&
                            `${t('admin:ops_sandbox_operation_prev_status')}: ${t(getSandboxStatusLabelKey(op.previousStatus))}`,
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

            {showLiveProbesSection && (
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
                        sx={{
                          '&:hover .sandbox-probe-copy-btn, &:focus-within .sandbox-probe-copy-btn':
                            {
                              opacity: 1
                            }
                        }}
                      >
                        {probes.remote.status === 'error' ? (
                          <ProbeErrorRow
                            label={t('admin:ops_sandbox_probe_remote')}
                            error={probes.remote.error || probeFallbackError}
                          />
                        ) : probes.remote.status === UNKNOWN_ENUM_VALUE ? (
                          <ProbeUnknownRow
                            label={t('admin:ops_sandbox_probe_remote')}
                            unknownText={t('common:UnKnow')}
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
                                  {getRemoteStateLabel(probes.remote.data.state, t)}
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
                                    <CopyIconButton
                                      className={'sandbox-probe-copy-btn'}
                                      value={probes.remote.data.id}
                                      boxSize={'18px'}
                                      iconSize={'11px'}
                                      opacity={0}
                                      _focusVisible={{ opacity: 1, ...FOCUS_VISIBLE_SX }}
                                    />
                                    <EllipsisText
                                      fontSize={'11px'}
                                      fontFamily={'mono'}
                                      color={'myGray.500'}
                                      className={'notranslate'}
                                      text={probes.remote.data.id}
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
                        ) : probes.volume.status === UNKNOWN_ENUM_VALUE ? (
                          <ProbeUnknownRow
                            label={t('admin:ops_sandbox_probe_volume')}
                            unknownText={t('common:UnKnow')}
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
                          ) : probes.metrics.status === UNKNOWN_ENUM_VALUE ? (
                            <ProbeUnknownRow
                              label={t('admin:ops_sandbox_probe_metrics')}
                              unknownText={t('common:UnKnow')}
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
                          ) : probes.diskUsage.status === UNKNOWN_ENUM_VALUE ? (
                            <ProbeUnknownRow
                              label={t('admin:ops_sandbox_probe_disk')}
                              unknownText={t('common:UnKnow')}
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
                  value={`${getSandboxOperationTypeLabel(op.type, t)} / ${op.phase}`}
                  mono
                />
                {op.previousStatus && (
                  <MetaRow
                    label={t('admin:ops_sandbox_operation_prev_status')}
                    value={t(getSandboxStatusLabelKey(op.previousStatus))}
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
              <MetaSectionCard title={t('admin:ops_sandbox_section_instance_info')}>
                {userDisplay && (
                  <MetaGroup>
                    <MetaRow
                      label={t('admin:ops_sandbox_meta_user')}
                      value={userDisplay}
                      copyValue={instance.userId || undefined}
                    />
                  </MetaGroup>
                )}

                {hasRuntimeMeta && (
                  <MetaGroup divided={Boolean(userDisplay)}>
                    {instance.instanceId?.trim() && (
                      <MetaRow
                        label={t('admin:ops_sandbox_meta_instance_id')}
                        value={instance.instanceId}
                        copyable
                        mono
                      />
                    )}
                    {fullImage && (
                      <MetaRow
                        label={t('admin:ops_sandbox_meta_image')}
                        copyValue={fullImage}
                        mono
                        content={
                          <Flex alignItems={'center'} gap={1.5} minW={0}>
                            <EllipsisText fontSize={'xs'} color={'myGray.800'} text={fullImage} />
                            {instance.isOutdatedImage && (
                              <MyTag
                                colorSchema={'yellow'}
                                type={'fill'}
                                py={0.5}
                                px={1.5}
                                fontSize={'11px'}
                                flexShrink={0}
                              >
                                {t('admin:ops_sandbox_outdated_image_tag')}
                              </MyTag>
                            )}
                          </Flex>
                        }
                      />
                    )}
                    {limitSummary && (
                      <MetaRow label={t('admin:ops_sandbox_meta_limit')} value={limitSummary} />
                    )}
                  </MetaGroup>
                )}

                {hasStorageMeta && (
                  <MetaGroup divided={Boolean(userDisplay || hasRuntimeMeta)}>
                    {instance.claimName?.trim() && (
                      <MetaRow
                        label={t('admin:ops_sandbox_meta_claim')}
                        value={instance.claimName}
                        copyable
                        mono
                      />
                    )}
                    {instance.archive && (
                      <MetaRow
                        label={t('admin:ops_sandbox_meta_archive')}
                        value={`${formatBytes(instance.archive.sizeBytes)} · ${formatDateTime(instance.archive.archivedAt)}`}
                      />
                    )}
                    {instance.archive?.objectKey?.trim() && (
                      <MetaRow
                        label={t('admin:ops_sandbox_meta_archive_key')}
                        value={instance.archive.objectKey}
                        copyable
                        mono
                      />
                    )}
                  </MetaGroup>
                )}

                <MetaGroup divided={Boolean(userDisplay || hasRuntimeMeta || hasStorageMeta)}>
                  <MetaRow
                    label={t('admin:ops_sandbox_meta_last_active')}
                    value={`${formatDateTime(instance.lastActiveAt)}${lastActiveRelative ? ` (${lastActiveRelative})` : ''}`}
                  />
                  <MetaRow
                    label={t('admin:created_at')}
                    value={formatDateTime(instance.createdAt)}
                  />
                </MetaGroup>
              </MetaSectionCard>
            )}

            {showEntryBViewAllLink && sandboxId && (
              <Flex justifyContent={'flex-end'}>
                <Box
                  as={'button'}
                  type={'button'}
                  fontSize={'xs'}
                  color={'primary.600'}
                  fontWeight={'500'}
                  borderRadius={'xs'}
                  transition={FAST_TRANSITION}
                  _hover={{ color: 'primary.700', textDecoration: 'underline' }}
                  _focusVisible={FOCUS_VISIBLE_SX}
                  onClick={() => onViewAllEvents(sandboxId, oldestRecentEventCreatedAt)}
                >
                  {t('admin:ops_sandbox_view_instance_all_events')} →
                </Box>
              </Flex>
            )}

            {showRecentEventsSection && (
              <Box>
                <Flex alignItems={'center'} justifyContent={'space-between'} gap={2} mb={1.5}>
                  <HStack spacing={1.5}>
                    <Text fontSize={'xs'} fontWeight={'600'} color={'myGray.700'}>
                      {t('admin:ops_sandbox_section_recent_events')}
                    </Text>
                    <Text fontSize={'11px'} color={'myGray.500'} sx={TABULAR_NUMS_SX}>
                      ({recentEvents.length})
                    </Text>
                  </HStack>
                  {sandboxId && (
                    <Box
                      as={'button'}
                      type={'button'}
                      fontSize={'12px'}
                      color={'primary.600'}
                      fontWeight={'500'}
                      borderRadius={'xs'}
                      transition={FAST_TRANSITION}
                      _hover={{ color: 'primary.700', textDecoration: 'underline' }}
                      _focusVisible={FOCUS_VISIBLE_SX}
                      onClick={() => onViewAllEvents(sandboxId, oldestRecentEventCreatedAt)}
                    >
                      {t('admin:ops_sandbox_view_all_events')}
                    </Box>
                  )}
                </Flex>
                <Box bg={'white'} overflow={'hidden'} {...CARD_BOX_PROPS}>
                  {recentEvents.map((ev) => (
                    <RecentEventCompactItem
                      key={ev.id}
                      event={ev}
                      nowMs={nowMs}
                      active={previewEventId === ev.id}
                      onSelect={() => handleSelectPreviewEvent(ev.id)}
                    />
                  ))}
                </Box>
              </Box>
            )}
          </VStack>
        </DrawerBody>

        {instance &&
          sandboxId &&
          (() => {
            const { canStop, canArchive, canDelete } = getSandboxOpsAllowedActions(instance);
            if (!canStop && !canArchive && !canDelete) return null;
            return (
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
                {canDelete && (
                  <Button
                    size={'sm'}
                    variant={'whiteDanger'}
                    isDisabled={isBusy}
                    isLoading={pendingAction === 'delete'}
                    onClick={() => onTriggerAction(sandboxId, 'delete')}
                  >
                    {t('admin:ops_sandbox_action_delete_instance')}
                  </Button>
                )}
                <HStack spacing={2}>
                  {canArchive && (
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
                  {canStop && (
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
            );
          })()}
      </DrawerContent>
    </Drawer>
  );
}
