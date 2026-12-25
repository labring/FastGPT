import type { ClientTeamPlanStatusType } from '@fastgpt/global/support/wallet/sub/type';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { Box, Flex } from '@chakra-ui/react';
import { formatIndexCount, formatPointAmount } from './formatResourceAmount';

export const PointAmount = ({ value, total }: { value: number | null; total?: number | null }) => {
  const { t, i18n } = useSafeTranslation();
  const format = (n: number | null) =>
    n === null
      ? { full: t('account_info:unlimited'), short: t('account_info:unlimited') }
      : formatPointAmount(n, i18n.language);
  const amounts = total === undefined ? [format(value)] : [format(value), format(total)];
  const full = amounts.map((a) => a.full).join(' / ');
  const short = amounts.map((a) => a.short).join(' / ');
  return (
    <MyTooltip
      placement="top"
      offset={[0, 8]}
      label={full}
      shouldWrapChildren={false}
      isDisabled={short === full}
    >
      <Box
        as="span"
        tabIndex={short === full ? undefined : 0}
        aria-label={full}
        dir="ltr"
        whiteSpace="nowrap"
        onClick={(e: React.MouseEvent<HTMLSpanElement>) => e.currentTarget.focus()}
      >
        {short}
      </Box>
    </MyTooltip>
  );
};

export const RemainingPoints = ({ status }: { status: ClientTeamPlanStatusType }) => {
  const value =
    status.remainingPoints !== undefined
      ? status.remainingPoints
      : status.totalPoints === null || status.usedPoints === null
        ? null
        : Math.max(0, status.totalPoints - status.usedPoints);
  return (
    <Box as="span" color={value === 0 ? 'red.600' : undefined}>
      <PointAmount value={value} />
    </Box>
  );
};

export const UsageBar = ({
  value,
  total,
  remaining = false
}: {
  value: number;
  total: number | null;
  remaining?: boolean;
}) => {
  const rate =
    total === null ? 0 : total === 0 ? (value > 0 ? 100 : 0) : Math.min(100, (100 * value) / total);
  const color = remaining || rate < 50 ? 'primary' : rate < 80 ? 'yellow' : 'red';
  return (
    <Box h={2} p={0.5} bg="primary.50" borderRadius="md">
      <Box borderRadius="sm" h="full" transition="width 0.3s" w={rate + '%'} bg={color + '.500'} />
    </Box>
  );
};

export const OverflowLabel = () => {
  const { t } = useSafeTranslation();
  return (
    <Box as="span" px={1.5} bg="red.50" color="red.600" borderRadius="sm" fontSize="xs">
      {t('account_info:over_quota')}
    </Box>
  );
};

export const DatasetUsage = ({ status }: { status: ClientTeamPlanStatusType }) => {
  const { t } = useSafeTranslation();
  const { usedDatasetIndexSize: value, datasetMaxSize: total } = status;
  return (
    <Box>
      <Flex align="center" gap={2} mb={2} wrap="wrap" fontWeight="medium">
        <Box color="myGray.600">{t('account_info:dataset_capacity')}</Box>
        {total !== null && value > total && <OverflowLabel />}
        <Box ms="auto" dir="ltr">
          {formatIndexCount(value)} /{' '}
          {total === null ? t('account_info:unlimited') : formatIndexCount(total)}
        </Box>
      </Flex>
      <UsageBar value={value} total={total} />
    </Box>
  );
};
