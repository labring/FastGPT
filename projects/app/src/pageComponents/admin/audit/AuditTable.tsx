'use client';
import { getLocalDateRange } from '@fastgpt/global/common/time/dateRange';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import BoxPageRoot from '@/components/admin/BoxContainer/PageRoot';
import { Box, Button, Flex, Table, Tbody, Td, Th, Thead, Tr } from '@chakra-ui/react';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { useMemo, useRef, useState } from 'react';
import { getOperationLogs } from '@/web/admin/system/audit/api';
import { adminAuditLogMap } from '@fastgpt/web/support/user/audit/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ActiveAdminAuditEventList,
  type AdminAuditEventEnum
} from '@fastgpt/global/support/user/audit/constants';
import { formatTime2YMDHMS, formatToISOWithTimezone } from '@fastgpt/global/common/string/time';
import UserBox from '@fastgpt/web/components/common/UserBox';
import {
  MultiSelectFilter,
  createMultiSelectFilter,
  toMultiSelectFilterQuery,
  useCommonFilterLabels,
  type MultiSelectFilterValue
} from '@fastgpt/web/components/common/TagFilter';
import TeamMemberFilter from '@/components/support/user/TeamMemberFilter';
import DateRangePicker, {
  type DateRangeType
} from '@fastgpt/web/components/common/DateRangePicker';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { downloadFetch } from '@/web/common/system/utils';
import { parseLocale } from '@fastgpt/global/common/i18n/utils';
import {
  formatAdminAuditSummary,
  resolveAdminAuditResources
} from '@fastgpt/web/support/user/audit/adminPresenter';
import AuditExportButton from '@/components/support/user/audit/AuditExportButton';
import AuditResourceLink from '@/components/support/user/audit/AuditResourceLink';
import { accountTitleTextStyles } from '@/pageComponents/account/styles';
import dayjs from 'dayjs';

/** 最近七个本地自然日含今天，与团队审计日志保持一致。 */
const getDefaultAuditDateRange = (now = new Date()): DateRangeType => {
  const from = new Date(now);
  from.setDate(from.getDate() - 6);
  return getLocalDateRange(from, now);
};

const AuditTable = () => {
  const { t, i18n } = useSafeTranslation();
  const labels = useCommonFilterLabels();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [dateRange, setDateRange] = useState(getDefaultAuditDateRange);
  const [memberFilter, setMemberFilter] = useState(createMultiSelectFilter<string>());
  const [eventFilter, setEventFilter] =
    useState<MultiSelectFilterValue<AdminAuditEventEnum>>(createMultiSelectFilter());

  // 仅列出当前活跃的管理员事件；历史已退场事件不在下拉筛选中展示，但历史记录仍可通过 adminAuditLogMap 正常渲染。
  const eventOptions = useMemo(
    () =>
      ActiveAdminAuditEventList.map((event) => ({
        label: t(adminAuditLogMap[event].typeLabel),
        value: event
      })),
    [t]
  );

  const apiParams = useMemo(
    () => ({
      dateStart: formatToISOWithTimezone(dateRange.from),
      dateEnd: formatToISOWithTimezone(dateRange.to),
      tmbIds: toMultiSelectFilterQuery(memberFilter),
      events: toMultiSelectFilterQuery(eventFilter)
    }),
    [dateRange, eventFilter, memberFilter]
  );

  const {
    data: auditLogs = [],
    isLoading,
    Pagination,
    total,
    pageSize
  } = usePagination(getOperationLogs, {
    defaultPageSize: 20,
    pageSizeOptions: [20, 50, 100, 200],
    pageSizeCacheKey: 'audit-operation-logs',
    params: apiParams,
    refreshDeps: [apiParams],
    scrollContainerRef
  });

  const exportLogs = async () => {
    await downloadFetch({
      url: '/api/proApi/admin/system/audit/export',
      filename: `${t('account_team:audit_export_filename')}_${dayjs(dateRange.from).format('YYYY-MM-DD')}_${dayjs(dateRange.to).format('YYYY-MM-DD')}_${dayjs().format('YYYY-MM-DD_HH-mm-ss')}.xlsx`,
      body: { ...apiParams, locale: parseLocale(i18n.language) ?? 'en' }
    });
  };

  return (
    <BoxPageRoot display={'flex'} flexDirection={'column'} h={'100%'} p={0}>
      <Flex
        minH={'64px'}
        flexShrink={0}
        px={6}
        py={3}
        alignItems={'center'}
        borderBottom={'1px solid'}
        borderColor={'myGray.200'}
        gap={3}
        wrap="wrap"
      >
        <Box as={'h1'} {...accountTitleTextStyles}>
          {t('admin:audit_log')}
        </Box>
        <Flex ml={'auto'} alignItems={'center'} gap={2} wrap="wrap">
          <DateRangePicker
            formLabel={t('account_team:log_time')}
            dateRange={dateRange}
            defaultDate={dateRange}
            historyLimitDays={null}
            onSuccess={setDateRange}
          />
          <TeamMemberFilter
            title={t('admin:operator')}
            value={memberFilter}
            onChange={setMemberFilter}
            activeOnly={false}
          />
          <MultiSelectFilter
            title={t('admin:operation_type')}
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
        flex={'1 0 0'}
        h={0}
        minH={0}
        display={'flex'}
        flexDirection={'column'}
      >
        <FixedTableContainer
          ref={scrollContainerRef}
          position={'relative'}
          flex={'1 0 0'}
          h={0}
          minH={0}
          maxH={'none'}
          px={[4, 6]}
          py={6}
          fontSize={'sm'}
          footer={
            total > pageSize ? (
              <Flex mt={3} justifyContent={'center'}>
                <Pagination />
              </Flex>
            ) : undefined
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
            <Tbody fontSize={'sm'}>
              {auditLogs.length === 0 && !isLoading && (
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
              {auditLogs.map((log) => {
                const i18nData =
                  log.event !== UNKNOWN_ENUM_VALUE && Object.hasOwn(adminAuditLogMap, log.event)
                    ? adminAuditLogMap[log.event]
                    : undefined;
                const resources = resolveAdminAuditResources({
                  event: log.event,
                  resources: log.resources,
                  metadata: log.metadata
                });
                const summary = formatAdminAuditSummary({
                  event: log.event,
                  resources: log.resources,
                  metadata: log.metadata,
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
                      {summary}
                    </Td>
                  </Tr>
                );
              })}
            </Tbody>
          </Table>
        </FixedTableContainer>
      </MyBox>
    </BoxPageRoot>
  );
};

export default AuditTable;
