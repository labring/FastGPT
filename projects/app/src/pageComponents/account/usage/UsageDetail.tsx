import React from 'react';
import { Box, Grid, Table, Thead, Tbody, Tr, Th, Td } from '@chakra-ui/react';
import { formatNumber } from '@fastgpt/global/common/math/tools';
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
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { formatUsageObject } from './usageObject';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

type Charge = UsageListItemResponseType['list'][number];
type Column = {
  label: string;
  width?: number;
  value: (item: Charge) => string | number | undefined;
};

const isChargeKey = (key: string): key is keyof typeof chargeLabels =>
  Object.hasOwn(chargeLabels, key);

// 新汇总行可能包含来自不同次调用的残缺方向，不能在展示时重新拼出总量。
const detailTokens = (item: Charge) =>
  item.totalTokens ?? item.tokens ?? (item.chargeItem ? undefined : usageTokens(item));

const UsageDetail = ({
  usage,
  onClose
}: {
  usage: UsageListItemResponseType;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const fields = [
    [t('account_usage:record_id'), usage.id],
    [t('account_usage:user_type'), formatUsageType(usage, t)],
    [t('account_usage:related_object'), formatUsageObject(usage, t)],
    [
      t('account_usage:source'),
      usage.sourceChannel
        ? t(channelLabels[usage.sourceChannel])
        : t(getUsageSourceLabel(usage.source))
    ],
    [t('account_usage:token_length'), usage.totalTokens?.toLocaleString() ?? '—'],
    [t('account_usage:points_value'), formatNumber(usage.totalPoints)]
  ];

  // 显隐和单元格共用同一个取值规则，任一行有值（含 0）即保留该列。
  const columns: Column[] = [
    {
      label: t('common:Name'),
      width: 140,
      value: ({ chargeItem, moduleName }) =>
        chargeItem && isChargeKey(chargeItem) ? t(chargeLabels[chargeItem]) : t(moduleName) || '—'
    },
    {
      label: t('account_usage:ai_model'),
      width: 240,
      value: ({ modelId, model, itemType }) => {
        if (modelId === MULTIPLE_USAGE_MODELS && isUsageSummary(itemType))
          return t('account_usage:multiple_models');
        if (model === 'account_usage:model_unavailable')
          return t('account_usage:model_unavailable');
        return model || modelId || undefined;
      }
    },
    { label: t('account_usage:input_token_length'), value: (item) => item.inputTokens },
    { label: t('account_usage:output_token_length'), value: (item) => item.outputTokens },
    {
      label: t('common:model.cache_read_price'),
      value: (item) => getUsedCacheTokens(item.cacheReadTokens)
    },
    {
      label: t('common:model.cache_creation_price'),
      value: (item) => getUsedCacheTokens(item.cacheCreationTokens)
    },
    { label: t('account_usage:token'), value: (item) => detailTokens(item)?.toLocaleString() },
    { label: t('account_usage:count'), value: (item) => item.count },
    { label: t('account_usage:text_length'), value: (item) => item.charsLength },
    { label: t('account_usage:duration_seconds'), value: (item) => item.duration },
    { label: t('account_usage:pages'), value: (item) => item.pages },
    { label: t('account_usage:points_value'), value: (item) => formatNumber(item.amount) }
  ];
  const visibleColumns = columns.filter(({ value }) =>
    usage.list.some((item) => value(item) !== undefined)
  );
  const minWidth = visibleColumns.reduce((sum, { width }) => sum + (width ?? 92), 0);

  return (
    <MyModal
      autoFocus
      onClose={onClose}
      title={t('account_usage:usage_detail')}
      w="1000px"
      minH="min(516px, 80vh)"
      headerStyles={{ px: [4, 8] }}
      bodyStyles={{ px: [4, 8] }}
    >
      <Grid
        as="dl"
        templateColumns={{ base: '100px minmax(0, 1fr)', sm: 'repeat(2, 100px minmax(0, 1fr))' }}
        autoRows="minmax(32px, auto)"
        alignItems="center"
        overflowWrap="anywhere"
        flexShrink={0}
      >
        {fields.map(([label, value]) => (
          <React.Fragment key={label}>
            <Box as="dt" fontWeight="medium">
              {label}:
            </Box>
            <Box as="dd" pe={2}>
              {value}
            </Box>
          </React.Fragment>
        ))}
      </Grid>
      {visibleColumns.length > 0 && (
        <>
          <Box fontWeight="medium" py="6px">
            {t('account_usage:billing_module')}:
          </Box>
          <FixedTableContainer
            flexShrink={0}
            maxH="none"
            sx={{
              '& [data-fixed-table-body-content]': { w: '100%' },
              '& th, & td': { px: 3, whiteSpace: 'normal', overflowWrap: 'anywhere' },
              '& th': { textTransform: 'none', h: '40px', py: 1 }
            }}
          >
            <Table layout="fixed" minW={`${minWidth}px`}>
              <Thead>
                <Tr>
                  {visibleColumns.map(({ label, width }) => (
                    <Th key={label} w={width && `${width}px`}>
                      {label}
                    </Th>
                  ))}
                </Tr>
              </Thead>
              <Tbody>
                {usage.list.map((item, index) => (
                  <Tr key={index}>
                    {visibleColumns.map(({ label, value }) => (
                      <Td key={label}>{value(item) ?? '—'}</Td>
                    ))}
                  </Tr>
                ))}
              </Tbody>
            </Table>
          </FixedTableContainer>
        </>
      )}
    </MyModal>
  );
};

export default UsageDetail;
