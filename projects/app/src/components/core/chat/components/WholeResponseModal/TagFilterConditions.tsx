import React, { useMemo } from 'react';
import { Box } from '@chakra-ui/react';
import MyTag from '@fastgpt/web/components/common/Tag';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { z } from 'zod';
import { DatasetTagFilterLogicEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetTagFilterConditionSchema,
  DatasetTagFilterValueSchema,
  type DatasetTagFilterCondition,
  type DatasetTagFilterValue
} from '@fastgpt/global/core/dataset/search/tagFilter/type';
import {
  getTagFilterOpsByCondition,
  isTagFilterAttributeField
} from '@fastgpt/global/core/dataset/search/tagFilter/uiUtils';
import { isTagFilterOpWithoutValue } from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { responseRowValueBoxStyles } from './Row';

/** 自动过滤结果的外层结构：条件行逐行校验，行内容此处只约束为未知值。 */
const AutoTagFilterEnvelopeSchema = DatasetTagFilterValueSchema.extend({
  conditions: z.array(z.unknown())
});

export type ParsedAutoTagFilterValue = {
  /** 保留自动模式标记，使解析结果可再次通过同一校验（详情页与行渲染共用同一入口）。 */
  mode: 'auto';
  logic: DatasetTagFilterValue['logic'];
  conditions: DatasetTagFilterCondition[];
  filterTime?: number;
};

/**
 * 日志侧可展示的条件行：必须能定位到标签或文件属性字段，且操作符在该字段/标签类型的支持集合内。
 * 形如 { invalid: true } 的对象、缺少操作符或使用未知操作符的行都不展示。
 */
const isDisplayableCondition = (condition: DatasetTagFilterCondition): boolean => {
  const hasTag = typeof condition.tag === 'string' && condition.tag.trim().length > 0;
  if (!hasTag && !isTagFilterAttributeField(condition.field)) return false;
  if (!condition.op) return false;
  return getTagFilterOpsByCondition(condition).some((item) => item.value === condition.op);
};

/**
 * 校验工具返回的自动过滤结果：外层结构走共享 Schema，条件行逐行校验。
 * 单行非法只隐藏该行，其余条件与详情照常渲染。
 */
export const parseAutoTagFilterValue = (value: unknown): ParsedAutoTagFilterValue | undefined => {
  // 1. 外层结构校验：非自动模式或结构非法都不进入自动过滤展示。
  const envelope = AutoTagFilterEnvelopeSchema.safeParse(value);
  if (!envelope.success) return undefined;
  if (envelope.data.mode !== 'auto') return undefined;

  // 2. 条件行逐行校验：非法行只隐藏自身，不影响其余条件行渲染。
  const conditions = envelope.data.conditions
    .map((row) => DatasetTagFilterConditionSchema.safeParse(row))
    .filter((result) => result.success)
    .map((result) => result.data)
    .filter(isDisplayableCondition);

  // 3. 过滤耗时是响应侧扩展字段，不在标签过滤 Schema 内，按数值守卫单独读取。
  const filterTime = (() => {
    if (typeof value !== 'object' || value === null) return undefined;
    if (!('filterTime' in value)) return undefined;
    const rawFilterTime = value.filterTime;
    return typeof rawFilterTime === 'number' && Number.isFinite(rawFilterTime)
      ? rawFilterTime
      : undefined;
  })();

  return { mode: 'auto', logic: envelope.data.logic, conditions, filterTime };
};

const formatConditionValue = (condition: DatasetTagFilterCondition) => {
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
const TagFilterConditions = ({ value }: { value: ParsedAutoTagFilterValue }) => {
  const { t } = useSafeTranslation();
  // 条件行已由父组件解析并逐行校验，此处只负责渲染。
  const conditions = value.conditions;
  const logic = value.logic || DatasetTagFilterLogicEnum.AND;

  const renderedConditions = useMemo(
    () =>
      conditions.map((condition, index) => {
        // 操作符列表复用共享 helper，避免各端重复实现解析规则。
        const operator = getTagFilterOpsByCondition(condition).find(
          (item) => item.value === condition.op
        );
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

  return (
    <Box
      {...responseRowValueBoxStyles}
      borderRadius={'6px'}
      fontSize={'12px'}
      data-testid="core-chat-components-whole-response-modal-tag-filter-box"
    >
      <Box
        display={'grid'}
        gridTemplateColumns={showLogic ? 'auto auto auto 1fr' : 'auto auto 1fr'}
        alignItems={'center'}
        columnGap={2}
        rowGap={2}
      >
        {renderedConditions.map((condition, index) => (
          <Box
            key={condition.key}
            display={'contents'}
            data-testid="core-chat-components-whole-response-modal-tag-filter-row"
          >
            {showLogic && (
              <Box fontSize={'xs'} fontWeight={'medium'} color={'myGray.500'} whiteSpace={'nowrap'}>
                {index > 0 ? logic : ''}
              </Box>
            )}
            <MyTag colorSchema="blue">{condition.tag}</MyTag>
            <Box fontSize={'xs'} color={'myGray.600'} whiteSpace={'nowrap'}>
              {condition.opLabel}
            </Box>
            {/* 值列始终占位：无值操作符与引用行不会让后续行错列。 */}
            {condition.isReference ? (
              <Box fontSize={'xs'} color={'myGray.500'}>
                {t('workflow:tag_filter_input_value')}
              </Box>
            ) : (
              <Box fontSize={'xs'} color={'myGray.900'} fontWeight={'medium'}>
                {condition.valueText}
              </Box>
            )}
          </Box>
        ))}
      </Box>
    </Box>
  );
};

export default React.memo(TagFilterConditions);
