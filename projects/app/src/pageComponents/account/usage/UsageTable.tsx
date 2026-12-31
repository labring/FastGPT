import Pagination from '@fastgpt/web/components/common/Pagination';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { Box, Button, Flex, Table, Tbody, Td, Th, Thead, Tr } from '@chakra-ui/react';
import { formatNumber } from '@fastgpt/global/common/math/tools';
import type { UsageListItemResponseType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import {
  formatUsageType,
  usageTimeFormat,
  usageLabels
} from '@fastgpt/global/support/wallet/usage/constants';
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
import UsageExportButton, { usageColumns } from './UsageExportButton';
import { formatUsageObject } from '@fastgpt/global/support/wallet/usage/display';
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

  const detailScope = `${controller.queryKey}:${paginationProps.pageNum}`;
  const [scopeTracker, setScopeTracker] = useState({ scope: detailScope, epoch: 0 });
  const detailEpoch =
    scopeTracker.scope === detailScope ? scopeTracker.epoch : scopeTracker.epoch + 1;
  if (scopeTracker.scope !== detailScope) {
    setScopeTracker({ scope: detailScope, epoch: detailEpoch });
  }
  const detailRequestSeqRef = useRef(0);
  const [loadingState, setLoadingState] = useState<{ epoch: number; seq: number; id: string }>();
  const [detailState, setDetailState] = useState<{
    epoch: number;
    usage: UsageListItemResponseType;
  }>();
  const loadingId = loadingState?.epoch === detailEpoch ? loadingState.id : undefined;
  const usageDetail = detailState?.epoch === detailEpoch ? detailState.usage : undefined;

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
        sx={{
          '& [data-fixed-table-body-content]': { w: '100%' },
          '& th': { textTransform: 'none', whiteSpace: 'normal', py: 1, h: '40px' },
          '& td': { whiteSpace: 'normal', overflowWrap: 'anywhere' }
        }}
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
        <Table layout="fixed" minW="1080px">
          <Thead>
            <Tr>
              {usageColumns.map((key, index) => (
                <Th key={key} w={index === 0 ? '240px' : undefined}>
                  {t(key)}
                </Th>
              ))}
              <Th>{t('account_usage:details')}</Th>
            </Tr>
          </Thead>
          <Tbody fontSize={'sm'}>
            {usages.map((item) => {
              const objectName = formatUsageObject(item, t);
              return (
                <Tr key={item.id}>
                  <Td>{dayjs(item.time).format(usageTimeFormat)}</Td>
                  <Td>
                    <UsageMember member={item.sourceMember} />
                  </Td>
                  <Td>{formatUsageType(item, (key) => t(usageLabels[key]))}</Td>
                  <Td>
                    <MyTooltip label={objectName} showOnlyWhenOverflow>
                      <Box className="textEllipsis">{objectName}</Box>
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
                        const epoch = detailEpoch;
                        const seq = ++detailRequestSeqRef.current;
                        setLoadingState({ epoch, seq, id: item.id });
                        try {
                          const usage = await controller.fetchDetail(item.id);
                          if (detailRequestSeqRef.current === seq && usage) {
                            setDetailState({ epoch, usage });
                          }
                        } finally {
                          setLoadingState((prev) => (prev?.seq === seq ? undefined : prev));
                        }
                      }}
                    >
                      {t('account_usage:details')}
                    </Button>
                  </Td>
                </Tr>
              );
            })}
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
        <UsageDetail
          usage={usageDetail}
          onClose={() => {
            detailRequestSeqRef.current += 1;
            setDetailState(undefined);
          }}
        />
      )}
    </MyBox>
  );
};

export default React.memo(UsageTableList);
