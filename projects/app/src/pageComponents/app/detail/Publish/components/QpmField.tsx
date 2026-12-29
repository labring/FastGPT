import React from 'react';
import { FormControl, FormHelperText, FormLabel } from '@chakra-ui/react';
import { DEFAULT_OUT_LINK_QPM } from '@fastgpt/global/support/outLink/constant';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { useTranslation } from 'next-i18next';
import { qpmRules } from '../utils';

// 仅在控件挂载时补齐表单值，保留列表原值用于增量提交，避免保存隐藏字段。
const getQpmInputProps = (required: string, initialQpm?: number) =>
  ({
    name: 'limit.QPM',
    defaultValue: DEFAULT_OUT_LINK_QPM,
    rules: {
      ...qpmRules,
      required,
      // API 允许保存高于表单上限的正整数。仅放行未改的原值，编辑后仍执行表单上限。
      ...(initialQpm !== undefined &&
        initialQpm > qpmRules.max && {
          max: initialQpm,
          validate: (value: number | undefined) =>
            value !== undefined &&
            qpmRules.validate(value) &&
            (value === initialQpm || value <= qpmRules.max)
        })
    }
  }) as const;

/** 各渠道的表单类型不同，由调用方绑定对应的 control。 */
export default function QpmField({
  initialQpm,
  labelWidth,
  mt,
  children
}: {
  initialQpm?: number;
  labelWidth?: string;
  mt?: number;
  children: (props: ReturnType<typeof getQpmInputProps>) => React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <FormControl
      isRequired
      mt={mt}
      display="grid"
      gridTemplateColumns={labelWidth ? `${labelWidth} minmax(0, 1fr)` : 'minmax(0, 1fr)'}
      alignItems="center"
      rowGap={2}
    >
      <FormLabel m={0} fontSize="sm" color="myGray.900">
        QPM
        <QuestionTip ml={1} label={t('publish:qpm_tips')} />
      </FormLabel>
      {children(getQpmInputProps(t('publish:qpm_is_empty'), initialQpm))}
      {initialQpm === undefined && (
        <FormHelperText gridColumn="1 / -1" mt={0} color="myGray.600" fontSize="xs">
          {t('publish:qpm_unset_tips')}
        </FormHelperText>
      )}
    </FormControl>
  );
}
