import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import React, { useMemo } from 'react';
import { Flex, Box, Table, Thead, Tbody, Tr, Th, Td } from '@chakra-ui/react';
import type { UsageListItemResponseType } from '@fastgpt/global/openapi/support/wallet/usage/api';

import {
  MULTIPLE_USAGE_MODELS,
  isUsageSummary,
  formatUsageType,
  channelLabels,
  chargeLabels,
  getUsageSourceLabel
} from '@fastgpt/global/support/wallet/usage/constants';
import { usageTokens, getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { formatNumber } from '@fastgpt/global/common/math/tools';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

// 新汇总行可能包含来自不同次调用的残缺方向，不能在展示时重新拼出总量。
const detailTokens = (item: UsageListItemResponseType['list'][number]) =>
  item.totalTokens ?? item.tokens ?? (item.chargeItem ? undefined : usageTokens(item));

const UsageDetail = ({
  usage,
  onClose
}: {
  usage: UsageListItemResponseType;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const filterBillList = usage.list;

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

      if (detailTokens(item) !== undefined) {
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

  const fields = [
    [t('account_usage:record_id'), usage.id],
    [t('account_usage:user_type'), formatUsageType(usage, t)],
    [
      t('account_usage:related_object'),
      usage.relatedObjectName || (usage.relatedObjectType ? '—' : t(usage.appName)) || '—'
    ],
    [
      t('account_usage:source'),
      usage.sourceChannel
        ? t(channelLabels[usage.sourceChannel])
        : t(getUsageSourceLabel(usage.source))
    ],
    [t('account_usage:token_length'), usage.totalTokens?.toLocaleString()],
    [
      t('account_usage:total_points'),
      usage.totalPoints === undefined ? undefined : formatNumber(usage.totalPoints)
    ]
  ];
  return (
    <MyModal isOpen={true} onClose={onClose} title={t('account_usage:usage_detail')} w={'1100px'}>
      <Flex direction="column" gap={3} pb={4}>
        {fields.map(
          ([label, value]) =>
            value !== undefined && (
              <Flex key={label} gap={3} align="baseline">
                <FormLabel minW="110px">{label}</FormLabel>
                <Box overflowWrap="anywhere">{value}</Box>
              </Flex>
            )
        )}
      </Flex>
      <Box pb={4}>
        <FixedTableContainer
          fontSize={'sm'}
          maxH="none"
          sx={{ '& th, & td': { px: 3 }, '& th': { textTransform: 'none' } }}
        >
          <Table>
            <Thead>
              <Tr>
                <Th>{t('account_usage:charge_item')}</Th>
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
                <Th>{t('account_usage:total_points')}</Th>
              </Tr>
            </Thead>
            <Tbody>
              {filterBillList.map((item, i) => (
                <Tr key={i}>
                  <Td>
                    {item.chargeItem && Object.hasOwn(chargeLabels, item.chargeItem)
                      ? t(chargeLabels[item.chargeItem as keyof typeof chargeLabels])
                      : t(item.moduleName) || '—'}
                  </Td>
                  {hasModel && (
                    <Td>
                      {item.modelId === MULTIPLE_USAGE_MODELS && isUsageSummary(item.itemType)
                        ? t('account_usage:multiple_models')
                        : (item.model ?? item.modelId ?? '—')}
                    </Td>
                  )}
                  {hasToken && <Td>{detailTokens(item)?.toLocaleString() ?? '—'}</Td>}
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
