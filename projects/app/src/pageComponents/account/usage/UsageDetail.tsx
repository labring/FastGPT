import React from 'react';
import { Box, Grid, Table, Thead, Tbody, Tr, Th, Td, VisuallyHidden } from '@chakra-ui/react';
import { formatNumber } from '@fastgpt/global/common/math/tools';
import type { UsageListItemResponseType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import {
  MULTIPLE_USAGE_MODELS,
  UsageItemTypeEnum,
  isUsageSummary,
  formatUsageType,
  channelLabels,
  chargeLabels,
  getUsageSourceLabel
} from '@fastgpt/global/support/wallet/usage/constants';
import { usageTokens, getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { formatUsageObject } from './usageObject';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

type Charge = UsageListItemResponseType['list'][number];
type Column = {
  label: string;
  value: (item: Charge) => string | number | undefined;
};

const chargeMinWidth = 200;
const metricMinWidth = 105;

const isChargeKey = (key: string): key is keyof typeof chargeLabels =>
  Object.hasOwn(chargeLabels, key);

const ChargeCell = ({ item }: { item: Charge }) => {
  const { t } = useSafeTranslation();
  const { chargeItem, moduleName, modelId, model, itemType } = item;
  const name =
    chargeItem && isChargeKey(chargeItem) ? t(chargeLabels[chargeItem]) : t(moduleName) || '—';
  const modelName = (() => {
    if (modelId === MULTIPLE_USAGE_MODELS && isUsageSummary(itemType))
      return t('account_usage:multiple_models');
    if (model === 'account_usage:model_unavailable') return t('account_usage:model_unavailable');
    return model || modelId;
  })();

  return (
    <Td>
      <MyTooltip label={name} showOnlyWhenOverflow>
        <Box className="textEllipsis">{name}</Box>
      </MyTooltip>
      {modelName && (
        <MyTooltip label={modelName} showOnlyWhenOverflow>
          <Box className="textEllipsis">
            <VisuallyHidden>{t('account_usage:ai_model')} </VisuallyHidden>
            <span>{modelName}</span>
          </Box>
        </MyTooltip>
      )}
    </Td>
  );
};

const detailTokens = (item: Charge) => {
  const stored = item.totalTokens ?? item.tokens;
  if (stored !== undefined) return stored;

  // 已编号明细可能跨次累加，缺总量时只还原单向计量的训练向量。
  if (item.itemType !== undefined) {
    return item.itemType === UsageItemTypeEnum.training_vector ? usageTokens(item) : undefined;
  }
  // 旧明细也会补上扣费项名称，按可识别的单次调用类型计算。
  const { chargeItem } = item;
  return usageTokens(
    chargeItem && isChargeKey(chargeItem)
      ? { ...item, itemType: UsageItemTypeEnum[chargeItem] }
      : item
  );
};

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
    [t('account_info:ai_points'), formatNumber(usage.totalPoints)]
  ];

  // 第二列按整笔记录决定。旧记录没有主单总量时，只用明细判断是否有 Token。
  const showTokens =
    usage.totalPoints === 0 &&
    (usage.totalTokens !== undefined
      ? usage.totalTokens > 0
      : usage.list.some((item) => (detailTokens(item) ?? 0) > 0));
  const secondColumn: Column = showTokens
    ? { label: t('account_usage:token'), value: (item) => detailTokens(item)?.toLocaleString() }
    : { label: t('account_info:ai_points'), value: (item) => formatNumber(item.amount) };
  const optionalColumns: Column[] = [
    { label: t('account_usage:input_token_length'), value: (item) => item.inputTokens },
    { label: t('account_usage:output_token_length'), value: (item) => item.outputTokens },
    {
      label: t('account_usage:cache_read_token_length'),
      value: (item) => getUsedCacheTokens(item.cacheReadTokens)
    },
    {
      label: t('account_usage:cache_creation_token_length'),
      value: (item) => getUsedCacheTokens(item.cacheCreationTokens)
    },
    { label: t('account_usage:count'), value: (item) => item.count },
    { label: t('account_usage:text_length'), value: (item) => item.charsLength },
    { label: t('account_usage:duration_seconds'), value: (item) => item.duration },
    { label: t('account_usage:pages'), value: (item) => item.pages }
  ];
  const visibleColumns = [
    secondColumn,
    ...optionalColumns.filter(({ value }) => usage.list.some((item) => value(item) !== undefined))
  ];
  // 首列之外最多四个指标时，桌面表格能给扣费项和模型留出更多空间。
  const wideChargeColumn = visibleColumns.length <= 4;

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
      {usage.list.length > 0 && (
        <>
          <Box fontWeight="medium" py="6px">
            {t('account_usage:charge_item')}
          </Box>
          <FixedTableContainer
            horizontalScroll
            flexShrink={0}
            maxH="none"
            sx={{
              '& [data-fixed-table-body-content]': { w: '100%' },
              '& th, & td': { px: 3, whiteSpace: 'normal', overflowWrap: 'anywhere' },
              '& th': {
                textTransform: 'none',
                h: '40px',
                py: 1,
                lineHeight: '16px',
                letterSpacing: '0.58px'
              },
              '& td': {
                h: '53px',
                py: 1.5,
                color: 'myGray.900',
                fontSize: 'sm',
                lineHeight: '20px',
                letterSpacing: '0.1px'
              }
            }}
          >
            <Table
              layout="fixed"
              minW={`${chargeMinWidth + visibleColumns.length * metricMinWidth}px`}
            >
              <Thead>
                <Tr>
                  <Th w={{ base: `${chargeMinWidth}px`, sm: wideChargeColumn ? '40%' : undefined }}>
                    {t('account_usage:charge_item')}
                  </Th>
                  {visibleColumns.map(({ label }, index) => (
                    <Th key={label}>
                      {index === 0 || wideChargeColumn ? label : <Box maxW="68px">{label}</Box>}
                    </Th>
                  ))}
                </Tr>
              </Thead>
              <Tbody>
                {usage.list.map((item, index) => (
                  <Tr key={index}>
                    <ChargeCell item={item} />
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
