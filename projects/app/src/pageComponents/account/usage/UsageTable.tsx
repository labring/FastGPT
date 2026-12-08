import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { Box, Button, Flex, Table, Tbody, Td, Th, Thead, Tr } from '@chakra-ui/react';
import { formatNumber } from '@fastgpt/global/common/math/tools';
import { UsageSourceMap } from '@fastgpt/global/support/wallet/usage/constants';
import { type UsageListItemType } from '@fastgpt/global/support/wallet/usage/type';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import dayjs from 'dayjs';
import React, { useRef, useState } from 'react';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import dynamic from 'next/dynamic';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { accountContentScrollStyles, accountPageRootStyles } from '@/pageComponents/account/styles';
import type { UsageFilterController } from './useUsageFilterController';
import UsageExportButton from './UsageExportButton';
import { UsageMember } from './UsageMember';

const UsageDetail = dynamic(() => import('./UsageDetail'));

const UsageTableList = ({
  controller,
  Tabs,
  Selectors,
  onClearFilters
}: {
  Tabs: React.ReactNode;
  Selectors: React.ReactNode;
  controller: UsageFilterController;
  onClearFilters: () => void;
}) => {
  const { t } = useSafeTranslation();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const hasSubjectFilter = controller.canManageMembers && controller.subjectFilter.ids.length > 0;
  const hasSourceFilter = Boolean(controller.requestParams.sources?.length);
  const hasActiveFilters = hasSubjectFilter || hasSourceFilter;

  const {
    data: usages,
    isLoading,
    Pagination,
    total
  } = usePagination(controller.fetchUsages, {
    defaultPageSize: 20,
    pageSizeOptions: [20, 50, 100, 200],
    pageSizeCacheKey: 'account-usage-detail',
    params: controller.requestParams,
    refreshDeps: [controller.queryKey],
    scrollContainerRef
  });

  const [usageDetail, setUsageDetail] = useState<UsageListItemType>();

  return (
    <MyBox
      {...accountPageRootStyles}
      display={'flex'}
      flexDirection={'column'}
      isLoading={isLoading}
    >
      <Flex
        px={[3, 6]}
        w={'100%'}
        flexDirection={['column', 'row']}
        flexWrap={['nowrap', 'wrap']}
        alignItems={['stretch', 'center']}
        justifyContent={'space-between'}
        gap={[4, 6]}
      >
        <Box flexShrink={0}>{Tabs}</Box>
        <Flex
          flex={['0 0 auto', '1 1 auto']}
          minW={['0', 'min-content']}
          flexWrap={'wrap'}
          alignItems={'flex-start'}
          justifyContent={'flex-end'}
          gap={3}
        >
          <Box flex={'0 0 auto'} minW={0} w={['100%', 'auto']}>
            {Selectors}
          </Box>
          <Box display={['none', 'block']} flexShrink={0}>
            <UsageExportButton controller={controller} total={total} />
          </Box>
        </Flex>
      </Flex>
      <Flex display={['flex', 'none']} mt={3} px={3} w={'100%'}>
        <UsageExportButton controller={controller} total={total} w={'100%'} />
      </Flex>
      <FixedTableContainer
        maxH="none"
        ref={scrollContainerRef}
        {...accountContentScrollStyles}
        mt={3}
        px={[3, 4]}
        footer={
          <Flex mt={3} justifyContent={'center'}>
            <Pagination />
          </Flex>
        }
        h={['60dvh', 0]}
      >
        <Table>
          <Thead>
            <Tr>
              <Th>{t('common:user.Time')}</Th>
              <Th>{t('account_usage:member')}</Th>
              <Th>{t('account_usage:user_type')}</Th>
              <Th>{t('account_usage:project_name')}</Th>
              <Th>{t('account_usage:total_points')}</Th>
              <Th></Th>
            </Tr>
          </Thead>
          <Tbody fontSize={'sm'}>
            {usages.map((item) => (
              <Tr key={item.id}>
                <Td>{dayjs(item.time).format('YYYY/MM/DD HH:mm:ss')}</Td>
                <Td>
                  <UsageMember member={item.sourceMember} />
                </Td>
                <Td>{t(UsageSourceMap[item.source]?.label) || '-'}</Td>
                <Td maxW={'400px'}>
                  <MyTooltip label={t(item.appName)} showOnlyWhenOverflow>
                    <Box className="textEllipsis">{t(item.appName) || '-'}</Box>
                  </MyTooltip>
                </Td>
                <Td>{formatNumber(item.totalPoints) || 0}</Td>
                <Td>
                  <Button size={'sm'} variant={'whitePrimary'} onClick={() => setUsageDetail(item)}>
                    {t('account_usage:details')}
                  </Button>
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
        {!isLoading && usages.length === 0 && (
          <EmptyTip
            text={
              hasActiveFilters ? (
                <Box color={'myGray.500'}>
                  {t('account_usage:no_matching_records')}
                  <Box
                    as={'button'}
                    type={'button'}
                    color={'primary.700'}
                    cursor={'pointer'}
                    onClick={onClearFilters}
                  >
                    {t('account_usage:clear_filters')}
                  </Box>
                </Box>
              ) : (
                t('account_usage:no_usage_records')
              )
            }
          />
        )}
      </FixedTableContainer>

      {!!usageDetail && usages.some((item) => item.id === usageDetail.id) && (
        <UsageDetail usage={usageDetail} onClose={() => setUsageDetail(undefined)} />
      )}
    </MyBox>
  );
};

export default React.memo(UsageTableList);
