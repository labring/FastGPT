import React from 'react';
import { useTranslation } from 'next-i18next';
import { Flex, Box } from '@chakra-ui/react';
import MySelect from '@fastgpt/web/components/common/MySelect';
import MyIcon from '@fastgpt/web/components/common/Icon';
import type { IconNameType } from '@fastgpt/web/components/common/Icon/type';
import InputRender from '@/components/core/app/formRender';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import type { TUpdateListItem } from '@fastgpt/global/core/workflow/template/system/variableUpdate/type';
import type { EditorVariableLabelPickerType } from '@fastgpt/web/components/common/Textarea/PromptEditor/type';
import type { EditorVariablePickerType } from '@fastgpt/global/core/workflow/type/io';

type NumberOperator = NonNullable<TUpdateListItem['numberOperator']>;

// 运算符：存储用 ASCII，展示用图标
const OPERATOR_ICONS: Record<Exclude<NumberOperator, 'clear'>, IconNameType> = {
  '=': 'math/equal',
  '+': 'math/plus',
  '-': 'math/minus',
  '*': 'math/times',
  '/': 'math/divide'
};

const OPERATORS: { value: NumberOperator; label: React.ReactNode }[] = (
  ['=', '+', '-', '*', '/'] as const
).map((op) => ({
  value: op,
  label: <MyIcon name={OPERATOR_ICONS[op]} w={'1rem'} color={'myGray.700'} />
}));

type Props = {
  operator?: NumberOperator;
  value: unknown;
  variables: EditorVariablePickerType[];
  variableLabels: EditorVariableLabelPickerType[];
  onChange: (patch: Partial<TUpdateListItem>) => void;
};

const NumberFormula = ({ operator = '=', value, variables, variableLabels, onChange }: Props) => {
  const { t } = useTranslation();
  return (
    <Flex gap={2} alignItems={'center'}>
      <MySelect<NumberOperator>
        width={'120px'}
        size="sm"
        h={operator === 'clear' ? 8 : 10}
        fontSize="mini"
        lineHeight={4}
        color="#24282C"
        flexShrink={0}
        list={[...OPERATORS, { value: 'clear', label: t('common:Clear') }]}
        value={operator}
        onChange={(numberOperator) =>
          onChange({
            numberOperator,
            ...(numberOperator === 'clear' || operator === 'clear' ? { value: undefined } : {})
          })
        }
      />
      {operator === 'clear' ? (
        <Flex
          flex={1}
          minH={8}
          px={3}
          alignItems="center"
          border="1px solid"
          borderColor="myGray.100"
          borderRadius="sm"
          bg="white"
          fontSize="mini"
          lineHeight={4}
          color="myGray.400"
        >
          {t('workflow:var_update_number_clear_hint')}
        </Flex>
      ) : (
        <Box flex={1} w={0}>
          <InputRender
            inputType={InputTypeEnum.numberInput}
            value={typeof value === 'number' || typeof value === 'string' ? value : undefined}
            onChange={(v) => onChange({ value: v === undefined || v === '' ? undefined : ['', v] })}
            variables={variables}
            variableLabels={variableLabels}
          />
        </Box>
      )}
    </Flex>
  );
};

export default NumberFormula;
