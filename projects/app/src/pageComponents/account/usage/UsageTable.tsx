import Pagination from '@fastgpt/web/components/common/Pagination';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { Box, Button, Flex, Table, Tbody, Td, Th, Thead, Tr } from '@chakra-ui/react';
import { formatNumber } from '@fastgpt/global/common/math/tools';
import type { UsageListItemResponseType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import { formatUsageType } from '@fastgpt/global/support/wallet/usage/constants';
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
  onClearFilters?: () => void;
}) => {
  const { t } = useSafeTranslation();
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const {
    data: usages,
    isLoading,
    paginationProps,
    total
  } = usePagination(controller.fetchUsages, {
    pageSizeOptions: [20, 50, 100, 200],
    pageSizeCacheKey: 'account-usage-detail',
    params: controller.requestParams,
    refreshDeps: [controller.queryKey],
    scrollContainerRef
  });

  const [loadingId, setLoadingId] = useState<string>();
  const [detail, setUsageDetail] = useState<{ query: string; usage: UsageListItemResponseType }>();
  const usageDetail = detail?.query === controller.queryKey ? detail?.usage : undefined;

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
        sx={{ '& th, & td': { px: 3 }, '& th': { textTransform: 'none' } }}
        ref={scrollContainerRef}
        {...accountContentScrollStyles}
        mt={3}
        px={[3, 4]}
        footer={
          <Flex mt={3} justifyContent={'center'}>
            <Pagination {...paginationProps} />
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
              <Th>{t('account_usage:related_object')}</Th>
              <Th>{t('account_usage:token_length')}</Th>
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
                <Td>{formatUsageType(item, t)}</Td>
                <Td maxW={'400px'}>
                  <MyTooltip
                    label={
                      item.relatedObjectName || (item.relatedObjectType ? '—' : t(item.appName))
                    }
                    showOnlyWhenOverflow
                  >
                    <Box className="textEllipsis">
                      {item.relatedObjectName ||
                        (item.relatedObjectType ? '—' : t(item.appName)) ||
                        '—'}
                    </Box>
                  </MyTooltip>
                </Td>
                <Td>{item.totalTokens?.toLocaleString() ?? '—'}</Td>
                <Td>{formatNumber(item.totalPoints) || 0}</Td>
                <Td>
                  <Button
                    size={'sm'}
                    variant={'whitePrimary'}
                    isLoading={loadingId === item.id}
                    isDisabled={!!loadingId}
                    onClick={async () => {
                      setLoadingId(item.id);
                      try {
                        const usage = await controller.fetchDetail(item.id);
                        if (usage) setUsageDetail({ query: controller.queryKey, usage });
                      } finally {
                        setLoadingId(undefined);
                      }
                    }}
                  >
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
              onClearFilters ? (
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
