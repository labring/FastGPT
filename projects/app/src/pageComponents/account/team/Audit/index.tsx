import { useExportDownload } from '@/web/common/system/useExportDownload';
import { exportPaths } from '@fastgpt/global/openapi/download';
import Pagination from '@fastgpt/web/components/common/Pagination';
import { getLocalDateRange } from '@fastgpt/global/common/time/dateRange';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { Box, Button, Flex, Table, Tbody, Td, Th, Thead, Tr } from '@chakra-ui/react';
import { useMemo, useRef, useState } from 'react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { getOperationLogs } from '@/web/support/user/team/operantionLog/api';
import { auditLogMap } from '@fastgpt/web/support/user/audit/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  TeamAuditEventList,
  type TeamAuditEvent
} from '@fastgpt/global/support/user/audit/constants';
import { formatTime2YMDHMS, formatToISOWithTimezone } from '@fastgpt/global/common/string/time';
import UserBox from '@fastgpt/web/components/common/UserBox';
import {
  MultiSelectFilter,
  createMultiSelectFilter,
  toMultiSelectFilterQuery,
  type MultiSelectFilterValue,
  useCommonFilterLabels
} from '@fastgpt/web/components/common/TagFilter';
import {
  formatAuditSummary,
  isLeaveTransferFallback,
  resolveAuditResources
} from '@fastgpt/web/support/user/audit/presenter';
import TeamMemberFilter from '@/components/support/user/TeamMemberFilter';
import DateRangePicker, {
  type DateRangeType
} from '@fastgpt/web/components/common/DateRangePicker';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';

import { parseLocale } from '@fastgpt/global/common/i18n/utils';

import AuditExportButton from '@/components/support/user/audit/AuditExportButton';
import AuditResourceLink from '@/components/support/user/audit/AuditResourceLink';

function AuditLog({ Tabs }: { Tabs: React.ReactNode }) {
  /** 最近七个本地自然日含今天，按日历日期计算并补齐首尾边界。 */
  const getDefaultAuditDateRange = (now = new Date()): DateRangeType => {
    const from = new Date(now);
    from.setDate(from.getDate() - 6);
    return getLocalDateRange(from, now);
  };

  const { t, i18n } = useSafeTranslation();
  const labels = useCommonFilterLabels();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [dateRange, setDateRange] = useState(getDefaultAuditDateRange);
  const [memberFilter, setMemberFilter] = useState(createMultiSelectFilter());
  const [eventFilter, setEventFilter] =
    useState<MultiSelectFilterValue<TeamAuditEvent>>(createMultiSelectFilter());

  // 筛选项包含成员事件与知识库事件；只列出 auditLogMap 中存在文案的事件，避免历史枚举缺文案时报错
  const eventOptions = useMemo(
    () =>
      TeamAuditEventList.filter((event) => auditLogMap[event]).map((event) => ({
        label: t(auditLogMap[event].typeLabel),
        value: event
      })),
    [t]
  );

  const searchParams = useMemo(
    () => ({
      dateStart: formatToISOWithTimezone(dateRange.from),
      dateEnd: formatToISOWithTimezone(dateRange.to),
      tmbIds: toMultiSelectFilterQuery(memberFilter),
      events: toMultiSelectFilterQuery(eventFilter)
    }),
    [dateRange, eventFilter, memberFilter]
  );

  const {
    data: auditLog = [],
    isLoading: loadingLogs,
    total,
    pageSize,
    paginationProps
  } = usePagination(getOperationLogs, {
    pageSizeOptions: [20, 50, 100, 200],
    pageSizeCacheKey: 'account-team-audit',
    params: searchParams,
    scrollContainerRef
  });

  const download = useExportDownload(exportPaths.audit);
  const exportLogs = async () => {
    await download({ ...searchParams, locale: parseLocale(i18n.language) ?? 'en' });
  };
  const isLoading = loadingLogs;

  return (
    <>
      <Flex
        px={6}
        justify={'flex-start'}
        align={['stretch', 'center']}
        flexDirection={['column', 'row']}
        pb={'1rem'}
      >
        <Box w={['100%', 'auto']}>{Tabs}</Box>
        <Flex
          mt={[3, 0]}
          ml={[0, 'auto']}
          w={['100%', 'auto']}
          flexDirection={['column', 'row']}
          alignItems={'center'}
          justifyContent={['flex-end', 'initial']}
          gap={2}
          wrap={'wrap'}
        >
          <DateRangePicker
            formLabel={t('account_team:log_time')}
            dateRange={dateRange}
            defaultDate={dateRange}
            historyLimitDays={null}
            onSuccess={setDateRange}
          />
          <TeamMemberFilter
            activeOnly={false}
            title={t('account_team:log_user')}
            value={memberFilter}
            onChange={setMemberFilter}
          />
          <MultiSelectFilter
            title={t('account_team:log_type')}
            value={eventFilter}
            onChange={setEventFilter}
            options={eventOptions}
            labels={labels}
            showSearch
          />
          <AuditExportButton total={total} isLoading={isLoading} onExport={exportLogs} />
        </Flex>
      </Flex>

      <MyBox
        isLoading={isLoading}
        flex={['0 0 auto', '1 0 0']}
        h={['auto', 0]}
        minH={0}
        display={'flex'}
        flexDirection={'column'}
      >
        <FixedTableContainer
          maxH="none"
          ref={scrollContainerRef}
          px={4}
          flex={['0 0 auto', '1 0 0']}
          h={['60dvh', 0]}
          minH={0}
          fontSize={'sm'}
          footer={
            <>
              {total > pageSize && (
                <Flex flexShrink={0} mt={3} px={6} justifyContent={'center'}>
                  <Pagination {...paginationProps} />
                </Flex>
              )}
            </>
          }
        >
          <Table w={'100%'} minW={['900px', '100%']} sx={{ tableLayout: 'fixed' }}>
            <Thead>
              <Tr bgColor={'white !important'}>
                <Th w={'16%'} borderLeftRadius="6px" bgColor="myGray.100">
                  {t('account_team:log_time')}
                </Th>
                <Th w={'14%'} bgColor="myGray.100">
                  {t('account_team:log_user')}
                </Th>
                <Th w={'15%'} bgColor="myGray.100">
                  {t('account_team:log_type')}
                </Th>
                <Th w={'25%'} bgColor="myGray.100">
                  {t('account_team:log_resource')}
                </Th>
                <Th w={'30%'} bgColor="myGray.100">
                  {t('account_team:log_details')}
                </Th>
              </Tr>
            </Thead>
            <Tbody>
              {auditLog.length === 0 && !isLoading && (
                <Tr>
                  <Td colSpan={5}>
                    <EmptyTip
                      text={
                        <Flex direction="column" alignItems="center">
                          <Box>{t('account_team:audit_empty')}</Box>
                          <Button
                            variant={'whiteBase'}
                            mt={3}
                            onClick={() => {
                              setDateRange(getDefaultAuditDateRange());
                              setMemberFilter(createMultiSelectFilter());
                              setEventFilter(createMultiSelectFilter());
                            }}
                          >
                            {t('account_team:audit_reset_filters')}
                          </Button>
                        </Flex>
                      }
                    />
                  </Td>
                </Tr>
              )}
              {auditLog.map((log) => {
                const i18nData =
                  log.event !== UNKNOWN_ENUM_VALUE && Object.hasOwn(auditLogMap, log.event)
                    ? auditLogMap[log.event]
                    : undefined;
                const resources = resolveAuditResources({
                  event: log.event,
                  resources: log.resources,
                  metadata: log.metadata
                });
                const fallback = isLeaveTransferFallback(log.event, log.metadata);
                const summary = formatAuditSummary({
                  event: log.event,
                  resources: log.resources,
                  metadata:
                    fallback && log.transferTargetMember?.name
                      ? { ...log.metadata, transferTargetName: log.transferTargetMember.name }
                      : log.metadata,
                  t
                });

                return (
                  <Tr key={log._id} overflow={'unset'}>
                    <Td>{formatTime2YMDHMS(log.timestamp)}</Td>
                    <Td>
                      <UserBox
                        sourceMember={log.sourceMember}
                        fontSize="sm"
                        avatarSize="1rem"
                        spacing={0.5}
                      />
                    </Td>
                    <Td>{i18nData ? t(i18nData.typeLabel) : t('common:UnKnow')}</Td>
                    <Td whiteSpace="normal" overflowWrap="anywhere">
                      {resources.length > 0 ? (
                        <Flex direction="column" align="flex-start" gap={1}>
                          {resources.map((resource) => (
                            <AuditResourceLink key={resource.key} resource={resource} />
                          ))}
                        </Flex>
                      ) : (
                        '-'
                      )}
                    </Td>
                    <Td
                      whiteSpace={['pre', 'pre-line']}
                      wordBreak={['normal', 'break-word']}
                      overflowWrap={['normal', 'anywhere']}
                    >
                      {log.transferTargetMember && !fallback ? (
                        <Flex align="center" gap={1} minW={0}>
                          <Box as="span" flexShrink={0}>
                            {t('account_team:audit_detail_transfer_recipient_label')}
                          </Box>
                          <UserBox
                            sourceMember={log.transferTargetMember}
                            fontSize="sm"
                            avatarSize="1rem"
                            spacing={0.5}
                            minW={0}
                          />
                        </Flex>
                      ) : (
                        summary
                      )}
                    </Td>
                  </Tr>
                );
              })}
            </Tbody>
          </Table>
        </FixedTableContainer>
      </MyBox>
    </>
  );
}

export default AuditLog;
