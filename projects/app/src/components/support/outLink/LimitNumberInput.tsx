import React, { useState } from 'react';
import {
  NumberDecrementStepper,
  NumberIncrementStepper,
  NumberInput,
  NumberInputField,
  NumberInputStepper
} from '@chakra-ui/react';
import {
  Controller,
  type Control,
  type FieldPath,
  type FieldPathValue,
  type FieldValues,
  type RegisterOptions
} from 'react-hook-form';
import { parseLimitNumber } from '@/web/core/app/constants';

type LimitNumberRules<
  TFieldValues extends FieldValues,
  TName extends FieldPath<TFieldValues>
> = Omit<
  RegisterOptions<TFieldValues, TName>,
  'valueAsNumber' | 'valueAsDate' | 'setValueAs' | 'disabled'
>;

type LimitNumberInputProps<
  TFieldValues extends FieldValues,
  TName extends FieldPath<TFieldValues>
> = {
  control: Control<TFieldValues>;
  name: TName;
  defaultValue?: FieldPathValue<TFieldValues, TName>;
  rules: LimitNumberRules<TFieldValues, TName>;
  step?: number;
};

const extractNumericBound = (rule: unknown): number | undefined => {
  if (typeof rule === 'number') return rule;
  if (rule && typeof rule === 'object' && 'value' in rule && typeof rule.value === 'number') {
    return rule.value;
  }
  return undefined;
};

const formatLimitValue = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? String(value) : '';

// 保留完整输入字符串，避免 Chakra 默认过滤把 "1a2" 改写为 "12" 或把 "abc"/纯空格清成空串。
const keepAllCharacters = () => true;

const ControlledNumberInput = ({
  name,
  inputRef,
  value,
  onChange,
  onBlur,
  isInvalid,
  min,
  max,
  step
}: {
  name: string;
  inputRef: React.Ref<HTMLInputElement>;
  value: unknown;
  onChange: (value: number | undefined) => void;
  onBlur: () => void;
  isInvalid: boolean;
  min?: number;
  max?: number;
  step: number;
}) => {
  // 编辑期间独立保留字符串草稿，避免空串转为 undefined 后被 Controller 回落成默认值覆盖界面显示。
  const [draft, setDraft] = useState<string>(() => formatLimitValue(value));

  return (
    <NumberInput
      variant="whiteOutline"
      w="100%"
      name={name}
      min={min}
      max={max}
      step={step}
      clampValueOnBlur={false}
      isValidCharacter={keepAllCharacters}
      isInvalid={isInvalid}
      value={draft}
      onChange={(valueAsString) => {
        setDraft(valueAsString);
        onChange(parseLimitNumber(valueAsString));
      }}
      onBlur={onBlur}
    >
      <NumberInputField ref={inputRef} />
      <NumberInputStepper>
        <NumberIncrementStepper />
        <NumberDecrementStepper />
      </NumberInputStepper>
    </NumberInput>
  );
};

/** 发布渠道与 API Key 弹窗复用的白底数值输入框，步进与无障碍范围直接取自 rules 单一事实源。 */
function LimitNumberInput<TFieldValues extends FieldValues, TName extends FieldPath<TFieldValues>>({
  control,
  name,
  defaultValue,
  rules,
  step = 1
}: LimitNumberInputProps<TFieldValues, TName>) {
  const min = extractNumericBound(rules.min);
  const max = extractNumericBound(rules.max);

  return (
    <Controller
      control={control}
      name={name}
      defaultValue={defaultValue}
      rules={rules}
      render={({ field, fieldState }) => (
        <ControlledNumberInput
          name={field.name}
          inputRef={field.ref}
          value={field.value}
          onChange={field.onChange}
          onBlur={field.onBlur}
          isInvalid={Boolean(fieldState.error)}
          min={min}
          max={max}
          step={step}
        />
      )}
    />
  );
}

export default LimitNumberInput;
