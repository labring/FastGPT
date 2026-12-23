import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import React, { useMemo } from 'react';
import { Flex, Box, Table, Thead, Tbody, Tr, Th, Td } from '@chakra-ui/react';
import type { UsageListItemResponseType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import dayjs from 'dayjs';
import { formatUsageSource } from '@fastgpt/global/support/wallet/usage/constants';
import { usageTokens, getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { formatNumber } from '@fastgpt/global/common/math/tools';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { UsageMember } from './UsageMember';

const UsageDetail = ({
  usage,
  onClose
}: {
  usage: UsageListItemResponseType;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const filterBillList = useMemo(
    () => usage.list.filter((item) => item && item.moduleName),
    [usage.list]
  );

  const {
    hasModel,
    hasToken,
    hasInputToken,
    hasOutputToken,
    hasCacheReadToken,
    hasCacheCreationToken,
    hasCharsLen,
    hasDuration,
    hasPages,
    hasCount
  } = useMemo(() => {
    let hasModel = false;
    let hasToken = false;
    let hasInputToken = false;
    let hasOutputToken = false;
    let hasCacheReadToken = false;
    let hasCacheCreationToken = false;
    let hasCharsLen = false;
    let hasDuration = false;
    let hasPages = false;
    let hasCount = false;

    filterBillList.forEach((item) => {
      if (item.modelId !== undefined || item.model !== undefined) {
        hasModel = true;
      }

      if (usageTokens(item) !== undefined || typeof item.tokens === 'number') {
        hasToken = true;
      }
      if (typeof item.inputTokens === 'number') {
        hasInputToken = true;
      }
      if (typeof item.outputTokens === 'number') {
        hasOutputToken = true;
      }
      if (getUsedCacheTokens(item.cacheReadTokens) !== undefined) hasCacheReadToken = true;
      if (getUsedCacheTokens(item.cacheCreationTokens) !== undefined) hasCacheCreationToken = true;
      if (typeof item.charsLength === 'number') {
        hasCharsLen = true;
      }
      if (typeof item.duration === 'number') {
        hasDuration = true;
      }
      if (typeof item.pages === 'number') {
        hasPages = true;
      }
      if (typeof item.count === 'number') {
        hasCount = true;
      }
    });

    return {
      hasModel,
      hasToken,
      hasInputToken,
      hasOutputToken,
      hasCacheReadToken,
      hasCacheCreationToken,
      hasCharsLen,
      hasDuration,
      hasPages,
      hasCount
    };
  }, [filterBillList]);

  return (
    <MyModal isOpen={true} onClose={onClose} title={t('account_usage:usage_detail')} w={'1000px'}>
      <Flex alignItems={'center'} pb={4}>
        <FormLabel flex={'0 0 80px'}>{t('account_usage:order_number')}:</FormLabel>
        <Box>{usage.id}</Box>
      </Flex>
      <Flex alignItems={'center'} pb={4}>
        <FormLabel flex={'0 0 80px'}>{t('account_usage:generation_time')}:</FormLabel>
        <Box>{dayjs(usage.time).format('YYYY/MM/DD HH:mm:ss')}</Box>
      </Flex>
      <Flex alignItems={'center'} pb={4}>
        <FormLabel flex={'0 0 80px'}>{t('account_usage:member')}:</FormLabel>
        <UsageMember member={usage.sourceMember} />
      </Flex>
      <Flex alignItems={'center'} pb={4}>
        <FormLabel flex={'0 0 80px'}>{t('account_usage:app_name')}:</FormLabel>
        <Box>{t(usage.appName) || '-'}</Box>
      </Flex>
      <Flex alignItems={'center'} pb={4}>
        <FormLabel flex={'0 0 80px'}>{t('account_usage:source')}:</FormLabel>
        <Box>{formatUsageSource(usage, t)}</Box>
      </Flex>
      <Flex alignItems={'center'} pb={4}>
        <FormLabel flex={'0 0 80px'}>{t('account_usage:total_points_consumed')}:</FormLabel>
        <Box fontWeight={'bold'}>{formatNumber(usage.totalPoints)}</Box>
      </Flex>
      <Box pb={4}>
        <FormLabel flex={'0 0 80px'} mb={1}>
          {t('account_usage:billing_module')}
        </FormLabel>
        <FixedTableContainer fontSize={'sm'} maxH="none">
          <Table>
            <Thead>
              <Tr>
                <Th>{t('account_usage:module_name')}</Th>
                {hasModel && <Th>{t('account_usage:ai_model')}</Th>}
                {hasToken && <Th>{t('account_usage:token_length')}</Th>}
                {hasInputToken && <Th>{t('account_usage:input_token_length')}</Th>}
                {hasOutputToken && <Th>{t('account_usage:output_token_length')}</Th>}
                {hasCacheReadToken && (
                  <Th textTransform="none">{t('account_usage:cache_read_token_length')}</Th>
                )}
                {hasCacheCreationToken && (
                  <Th textTransform="none">{t('account_usage:cache_creation_token_length')}</Th>
                )}
                {hasCount && <Th>{t('account_usage:count')}</Th>}
                {hasCharsLen && <Th>{t('account_usage:text_length')}</Th>}
                {hasDuration && <Th>{t('account_usage:duration_seconds')}</Th>}
                {hasPages && <Th>{t('account_usage:pages')}</Th>}
                <Th>{t('account_usage:total_points_consumed')}</Th>
              </Tr>
            </Thead>
            <Tbody>
              {filterBillList.map((item, i) => (
                <Tr key={i}>
                  <Td>{t(item.moduleName)}</Td>
                  {hasModel && <Td>{item.model ?? '—'}</Td>}
                  {hasToken && (
                    <Td>
                      {(usage.usageCategory ? item.totalTokens : undefined) ??
                        usageTokens(item) ??
                        item.tokens ??
                        '—'}
                    </Td>
                  )}
                  {hasInputToken && <Td>{item.inputTokens ?? '—'}</Td>}
                  {hasOutputToken && <Td>{item.outputTokens ?? '—'}</Td>}
                  {hasCacheReadToken && <Td>{getUsedCacheTokens(item.cacheReadTokens) ?? '—'}</Td>}
                  {hasCacheCreationToken && (
                    <Td>{getUsedCacheTokens(item.cacheCreationTokens) ?? '—'}</Td>
                  )}
                  {hasCount && <Td>{item.count ?? '—'}</Td>}
                  {hasCharsLen && <Td>{item.charsLength ?? '—'}</Td>}
                  {hasDuration && <Td>{item.duration ?? '—'}</Td>}
                  {hasPages && <Td>{item.pages ?? '—'}</Td>}
                  <Td>{formatNumber(item.amount)}</Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
        </FixedTableContainer>
      </Box>
    </MyModal>
  );
};

export default UsageDetail;
