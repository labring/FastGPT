import React, { useMemo } from 'react';
import { Box, Flex } from '@chakra-ui/react';
import MyTag from '@fastgpt/web/components/common/Tag';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import {
  collectionIdOperators,
  createTimeOperators,
  DatasetTagFilterFieldEnum,
  tagFilterOperators,
  type TagFilterOperator
} from '@fastgpt/global/core/dataset/constants';
import { isTagFilterOpWithoutValue } from '@fastgpt/global/core/dataset/search/tagFilter';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';

type TagFilterValue = NonNullable<ChatHistoryItemResType['collectionFilterMatch']>;
type TagFilterCondition = TagFilterValue['conditions'][number];

const getOperatorList = (condition: TagFilterCondition): TagFilterOperator[] => {
  if (condition.field === DatasetTagFilterFieldEnum.createTime) return createTimeOperators;
  if (condition.field === DatasetTagFilterFieldEnum.collectionId) return collectionIdOperators;
  const tagType = condition.tagType as keyof typeof tagFilterOperators | undefined;
  return (tagType && tagFilterOperators[tagType]) || tagFilterOperators.string;
};

const formatConditionValue = (condition: TagFilterCondition) => {
  const { tagType, value } = condition;
  if (value === undefined || value === null || value === '') return '';

  if (tagType === 'datetime') {
    const time =
      typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(time)) return formatTime2YMDHM(time) || String(value);
  }
  if (Array.isArray(value)) return value.map(String).join('、');
  if (typeof value === 'boolean') return String(value);
  return String(value);
};

/** 日志详情中展示标签过滤条件（自动过滤时展示引擎生成的过滤条件）。 */
const TagFilterConditions = ({
  value,
  filterTime
}: {
  value?: TagFilterValue | null;
  filterTime?: number;
}) => {
  const { t } = useSafeTranslation();
  const conditions = value?.conditions ?? [];
  const logic = value?.logic || 'AND';

  const renderedConditions = useMemo(
    () =>
      conditions.map((condition, index) => {
        const operator = getOperatorList(condition).find((item) => item.value === condition.op);
        const opLabel = operator ? t(operator.label) : condition.op || '';
        const isReference = condition.valueMode === 'reference';
        const showValue = !isTagFilterOpWithoutValue(condition.op || '') && !isReference;
        const valueText = showValue ? formatConditionValue(condition) : '';

        return {
          key: `${condition.field || condition.tag || 'tag'}-${condition.op || ''}-${index}`,
          tag: condition.tag || condition.field || '-',
          opLabel,
          valueText,
          isReference
        };
      }),
    [conditions, t]
  );

  if (renderedConditions.length === 0) return null;

  const showLogic = renderedConditions.length > 1;
  const formattedFilterTime =
    typeof filterTime === 'number' && Number.isFinite(filterTime)
      ? Number(filterTime.toFixed(2))
      : undefined;

  return (
    <Box>
      {formattedFilterTime !== undefined && (
        <Flex justifyContent={'flex-end'} fontSize={'xs'} color={'myGray.500'} mb={1}>
          {formattedFilterTime}s
        </Flex>
      )}
      <Box
        display={'grid'}
        gridTemplateColumns={showLogic ? 'auto auto auto 1fr' : 'auto auto 1fr'}
        alignItems={'center'}
        columnGap={2}
        rowGap={2}
      >
        {renderedConditions.map((condition, index) => (
          <Box key={condition.key} display={'contents'}>
            {showLogic && (
              <Box fontSize={'xs'} fontWeight={'medium'} color={'myGray.500'} whiteSpace={'nowrap'}>
                {index > 0 ? logic : ''}
              </Box>
            )}
            <MyTag colorSchema="blue">{condition.tag}</MyTag>
            <Box fontSize={'xs'} color={'myGray.600'} whiteSpace={'nowrap'}>
              {condition.opLabel}
            </Box>
            {condition.isReference ? (
              <Box fontSize={'xs'} color={'myGray.500'}>
                {t('workflow:tag_filter_input_value')}
              </Box>
            ) : (
              condition.valueText && (
                <Box fontSize={'xs'} color={'myGray.900'} fontWeight={'medium'}>
                  {condition.valueText}
                </Box>
              )
            )}
          </Box>
        ))}
      </Box>
    </Box>
  );
};

export default React.memo(TagFilterConditions);
