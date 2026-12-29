import React from 'react';
import DeprecationTag from '@/components/core/ai/DeprecationTag';
import { Box, Flex } from '@chakra-ui/react';
import { HUGGING_FACE_ICON } from '@fastgpt/global/common/system/constants';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { ModelSummary } from '@fastgpt/global/openapi/core/ai/model/summary';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';

/** 选择器与摘要共用状态展示；只消费详情，不推断默认模型或把网络错误当作下架。 */
export const ModelStatusLabel = ({
  modelId,
  detail,
  loading,
  error,
  emptyLabel,
  avatarSize = '1rem',
  noTruncate = false,
  showUpcomingDeprecationTag = false,
  hideUpcomingDeprecationTagWhenDisabled = false,
  disabledLabel,
  unavailableLabel,
  nameSuffix
}: {
  modelId?: string;
  detail?: ModelSummary;
  loading?: boolean;
  error?: boolean;
  emptyLabel?: string;
  avatarSize?: string;
  noTruncate?: boolean;
  showUpcomingDeprecationTag?: boolean;
  hideUpcomingDeprecationTagWhenDisabled?: boolean;
  disabledLabel?: (modelName: string) => string;
  /** 模型处于 active 状态但缺少当前槽位所需能力（如视觉/音频/视频开关关闭）时的显式标红文案。 */
  unavailableLabel?: (modelName: string) => string;
  /** 将音色等附加展示内容纳入同一个省略和完整名称 tooltip。 */
  nameSuffix?: string;
}) => {
  const { t } = useTranslation();
  if (isEmptyModelValue(modelId)) return <>{emptyLabel ?? t('common:not_model_config')}</>;
  if (error) return <Box color="red.500">{t('common:model_detail_load_failed')}</Box>;
  if (loading || !detail) return <>{t('common:model_loading_label')}</>;
  if (detail.status === 'deleted') return <Box color="red.500">{t('common:model_delisted')}</Box>;
  const isCapabilityUnavailable = detail.status === 'active' && Boolean(unavailableLabel);
  const text =
    detail.status === 'forbidden'
      ? t('common:model_forbidden', { model: detail.name })
      : detail.status === 'disabled'
        ? (disabledLabel?.(detail.name) ?? t('common:model_disabled', { model: detail.name }))
        : isCapabilityUnavailable
          ? unavailableLabel!(detail.name)
          : `${detail.name}${nameSuffix ?? ''}`;
  return (
    <Flex
      alignItems="center"
      w="100%"
      minW={0}
      gap={2}
      color={detail.status === 'active' && !isCapabilityUnavailable ? undefined : 'red.500'}
    >
      <Avatar src={detail.avatar ?? HUGGING_FACE_ICON} w={avatarSize} borderRadius={0} />
      <MyTooltip label={text} showOnlyWhenOverflow shouldWrapChildren={false}>
        <Box
          data-preserve-width
          flex={'1 1 0'}
          minW={noTruncate ? 'max-content' : 0}
          flexShrink={noTruncate ? 0 : undefined}
          noOfLines={noTruncate ? undefined : 1}
          whiteSpace={noTruncate ? 'nowrap' : undefined}
        >
          {text}
        </Box>
      </MyTooltip>
      {showUpcomingDeprecationTag &&
        detail.isUpcomingDeprecation === true &&
        !(
          hideUpcomingDeprecationTagWhenDisabled &&
          (detail.status === 'disabled' || isCapabilityUnavailable)
        ) && (
          <Box mr={2}>
            <DeprecationTag size="sm" plannedDeprecationAt={detail.plannedDeprecationAt} />
          </Box>
        )}
    </Flex>
  );
};
