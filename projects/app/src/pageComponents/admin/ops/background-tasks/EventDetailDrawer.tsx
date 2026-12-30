'use client';
import React, { useRef } from 'react';
import {
  Box,
  Drawer,
  DrawerBody,
  DrawerCloseButton,
  DrawerContent,
  DrawerOverlay,
  Flex,
  Grid,
  HStack,
  Text,
  VStack
} from '@chakra-ui/react';
import type { AdminOpsQueueEventItem } from '@fastgpt/global/openapi/admin/ops/queue';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { EllipsisText } from '../agent-sandbox/components';
import { CopyIconButton, EventLevelDot, NeutralTag, SURFACE_CARD_PROPS } from './components';
import { formatDateTime } from '../agent-sandbox/utils';
import {
  formatDurationMs,
  formatRelativeTime,
  getQueueErrorCategoryLabelKey,
  getQueueEventOperationLabelKey,
  getQueueNameLabelKey,
  getQueueRefTypeLabelKey,
  TABULAR_NUMS_SX
} from './utils';

type EventDetailDrawerProps = {
  event: AdminOpsQueueEventItem;
  nowMs?: number;
  onClose: () => void;
};

const MetaRow = ({
  label,
  value,
  content,
  copyValue,
  copyLabel,
  mono = false
}: {
  label: string;
  value?: string | null;
  content?: React.ReactNode;
  copyValue?: string;
  copyLabel?: string;
  mono?: boolean;
}) => {
  const normalized = value?.trim();
  if (!content && !normalized) return null;
  return (
    <Grid
      templateColumns={'100px minmax(0, 1fr)'}
      columnGap={3}
      alignItems={'center'}
      minH={'38px'}
      px={4}
      py={1.5}
      borderBottom={'1px solid'}
      borderColor={'myGray.100'}
      _last={{ borderBottom: 'none' }}
    >
      <Text fontSize={'12px'} fontWeight={'500'} color={'myGray.600'} whiteSpace={'nowrap'}>
        {label}
      </Text>
      <Flex
        alignItems={'center'}
        justifyContent={'space-between'}
        gap={2}
        minW={0}
        fontFamily={mono ? 'mono' : undefined}
        className={mono ? 'notranslate' : undefined}
        sx={TABULAR_NUMS_SX}
      >
        <Box minW={0} flex={1}>
          {content ?? (
            <EllipsisText
              fontSize={'12px'}
              color={'myGray.900'}
              tooltipDisabled={!normalized}
              text={normalized ?? ''}
            />
          )}
        </Box>
        {copyValue && (
          <CopyIconButton value={copyValue} label={copyLabel} boxSize={'18px'} iconSize={'11px'} />
        )}
      </Flex>
    </Grid>
  );
};

/** 后台任务异常事件只读详情抽屉（与主页面和队列抽屉统一的浅灰底 + 纯白卡片层级）。 */
export default function EventDetailDrawer({ event, nowMs, onClose }: EventDetailDrawerProps) {
  const { t } = useSafeTranslation();
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const categoryLabel = t(getQueueErrorCategoryLabelKey(event.category));
  const operationLabel = t(getQueueEventOperationLabelKey(event.operation));
  const queueLabel = event.queueName ? t(getQueueNameLabelKey(event.queueName)) : '';
  const fullDateTime = formatDateTime(event.createdAt);
  const relativeTime = formatRelativeTime({ iso: event.createdAt, nowMs, t, emptyText: '' });

  const headerSubtitle = [
    operationLabel,
    queueLabel || undefined,
    event.durationMs !== undefined ? formatDurationMs(event.durationMs) : undefined,
    fullDateTime !== '-' ? fullDateTime : undefined
  ]
    .filter(Boolean)
    .join(' · ');

  const sourcePrimary = event.sourceName || event.sourceId || '';
  const sourceTypeLabel = event.sourceType ? t(getQueueRefTypeLabelKey(event.sourceType)) : '';
  const retriesText =
    event.attemptsMade !== undefined
      ? event.maxAttempts !== undefined
        ? `${event.attemptsMade} / ${event.maxAttempts}`
        : String(event.attemptsMade)
      : '';

  return (
    <Drawer isOpen placement={'right'} onClose={onClose} initialFocusRef={closeBtnRef}>
      <DrawerOverlay bg={'rgba(17, 24, 36, 0.24)'} />
      <DrawerContent
        maxW={['95vw', '560px']}
        h={'100vh'}
        bg={'white'}
        boxShadow={'-8px 0 28px rgba(17, 24, 36, 0.08)'}
        display={'flex'}
        flexDirection={'column'}
        overflow={'hidden'}
      >
        <Box
          flexShrink={0}
          bg={'white'}
          px={6}
          py={4}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
        >
          <Flex alignItems={'flex-start'} justifyContent={'space-between'} gap={3}>
            <Box minW={0} flex={1}>
              <Flex alignItems={'center'} gap={2} minW={0}>
                <EventLevelDot level={event.level} />
                <EllipsisText
                  fontSize={'16px'}
                  fontWeight={'600'}
                  color={'myGray.900'}
                  text={categoryLabel}
                />
              </Flex>
              {headerSubtitle && (
                <MyTooltip
                  label={relativeTime ? `${headerSubtitle} (${relativeTime})` : headerSubtitle}
                  showOnlyWhenOverflow={!relativeTime}
                >
                  <Text
                    mt={1}
                    pl={'14px'}
                    fontSize={'12px'}
                    color={'myGray.500'}
                    overflow={'hidden'}
                    textOverflow={'ellipsis'}
                    whiteSpace={'nowrap'}
                    sx={TABULAR_NUMS_SX}
                  >
                    {headerSubtitle}
                  </Text>
                </MyTooltip>
              )}
            </Box>
            <DrawerCloseButton
              ref={closeBtnRef}
              position={'static'}
              size={'sm'}
              borderRadius={'6px'}
              color={'myGray.500'}
              _hover={{ bg: 'myGray.100', color: 'myGray.900' }}
            />
          </Flex>
        </Box>

        <DrawerBody
          flex={'1 1 0'}
          overflowY={'auto'}
          overscrollBehavior={'contain'}
          bg={'myGray.50'}
          px={6}
          py={5}
        >
          <VStack align={'stretch'} spacing={4}>
            {/* 诊断摘要白卡 */}
            <Box {...SURFACE_CARD_PROPS} overflow={'hidden'}>
              <Flex
                px={4}
                h={'36px'}
                bg={'myGray.25'}
                borderBottom={'1px solid'}
                borderColor={'myGray.150'}
                alignItems={'center'}
                justifyContent={'space-between'}
              >
                <Text fontSize={'12px'} fontWeight={'600'} color={'myGray.700'}>
                  {t('admin:ops_queue_events_col_summary')}
                </Text>
                {event.message && (
                  <CopyIconButton
                    value={event.message}
                    boxSize={'20px'}
                    iconSize={'12px'}
                    dangerHover={event.level === 'error'}
                  />
                )}
              </Flex>
              <Box
                px={4}
                py={3.5}
                bg={event.level === 'error' ? 'rgba(220, 38, 38, 0.025)' : 'white'}
              >
                <Text
                  fontSize={'12px'}
                  lineHeight={'1.6'}
                  fontFamily={'mono'}
                  color={event.level === 'error' ? 'red.700' : 'myGray.800'}
                  wordBreak={'break-word'}
                  whiteSpace={'pre-wrap'}
                  className={'notranslate'}
                >
                  {event.message || '-'}
                </Text>
              </Box>
            </Box>

            {/* 结构化事件上下文字段白卡 */}
            <Box {...SURFACE_CARD_PROPS} overflow={'hidden'}>
              <Flex
                px={4}
                h={'36px'}
                bg={'myGray.25'}
                borderBottom={'1px solid'}
                borderColor={'myGray.150'}
                alignItems={'center'}
              >
                <Text fontSize={'12px'} fontWeight={'600'} color={'myGray.700'}>
                  {t('admin:ops_queue_event_detail_context')}
                </Text>
              </Flex>
              <Box>
                {event.queueName && (
                  <MetaRow
                    label={t('admin:ops_queue_col_queue')}
                    value={`${queueLabel} (${event.queueName})`}
                    copyValue={event.queueName}
                  />
                )}
                <MetaRow
                  label={t('admin:ops_queue_event_detail_operation')}
                  value={operationLabel}
                />
                <MetaRow
                  label={t('admin:ops_queue_event_detail_job_id')}
                  value={event.jobId}
                  copyValue={event.jobId}
                  mono
                />
                <MetaRow
                  label={t('admin:ops_queue_event_detail_job_name')}
                  value={event.jobName}
                  mono
                />
                <MetaRow
                  label={t('admin:ops_queue_event_detail_attempts')}
                  value={retriesText}
                  mono
                />
                {event.removeOnFail && (
                  <MetaRow
                    label={t('admin:ops_queue_event_detail_remove_on_fail')}
                    content={
                      <NeutralTag>{t('admin:ops_queue_event_detail_removed_on_fail')}</NeutralTag>
                    }
                  />
                )}
                {event.durationMs !== undefined && (
                  <MetaRow
                    label={t('admin:ops_queue_event_detail_duration')}
                    value={formatDurationMs(event.durationMs)}
                    mono
                  />
                )}
                <MetaRow
                  label={t('admin:ops_queue_event_detail_error_code')}
                  value={event.errorCode}
                  copyValue={event.errorCode}
                  mono
                />
                {(sourcePrimary || sourceTypeLabel) && (
                  <MetaRow
                    label={t('admin:ops_queue_event_detail_source')}
                    copyValue={event.sourceId}
                    content={
                      <HStack spacing={1.5} minW={0}>
                        {sourceTypeLabel && (
                          <Text fontSize={'11px'} color={'myGray.500'} flexShrink={0}>
                            {sourceTypeLabel}
                          </Text>
                        )}
                        <EllipsisText
                          fontSize={'12px'}
                          color={'myGray.800'}
                          text={sourcePrimary || '-'}
                        />
                        {event.sourceDeleted && (
                          <NeutralTag>{t('admin:ops_queue_badge_deleted')}</NeutralTag>
                        )}
                      </HStack>
                    }
                  />
                )}
                <MetaRow
                  label={t('admin:ops_queue_event_detail_team')}
                  value={event.teamName || event.teamId}
                  copyValue={event.teamId}
                />
                <MetaRow
                  label={t('admin:ops_queue_event_detail_user')}
                  value={event.userName || event.userId}
                  copyValue={event.userId}
                />
                <MetaRow
                  label={t('admin:ops_queue_event_detail_target_summary')}
                  value={event.targetSummary}
                  copyValue={event.targetSummary}
                  mono
                />
                <MetaRow
                  label={t('admin:ops_queue_event_detail_trace_id')}
                  value={event.traceId}
                  copyValue={event.traceId}
                  copyLabel={t('admin:ops_queue_copy_trace_id')}
                  mono
                />
              </Box>
            </Box>
          </VStack>
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}
