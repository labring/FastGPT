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
  type FieldValues,
  type RegisterOptions
} from 'react-hook-form';
import { parseLimitNumber } from '@/web/core/app/constants';

type LimitNumberInputProps<
  TFieldValues extends FieldValues,
  TName extends FieldPath<TFieldValues>
> = {
  control: Control<TFieldValues>;
  name: TName;
  rules: Omit<
    RegisterOptions<TFieldValues, TName>,
    'valueAsNumber' | 'valueAsDate' | 'setValueAs' | 'disabled'
  >;
  min?: number;
  max?: number;
  step?: number;
  parseValue?: (value: unknown) => number | undefined;
};

const ControlledNumberInput = ({
  name,
  inputRef,
  value,
  onChange,
  onBlur,
  isInvalid,
  min,
  max,
  step,
  parseValue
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
  parseValue: (value: unknown) => number | undefined;
}) => {
  const [draft, setDraft] = useState<string | null>(null);
  const displayValue =
    draft !== null && Object.is(parseValue(draft), value)
      ? draft
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : '';

  return (
    <NumberInput
      variant="whiteOutline"
      w="100%"
      name={name}
      min={min}
      max={max}
      step={step}
      clampValueOnBlur={false}
      isInvalid={isInvalid}
      value={displayValue}
      onChange={(valueAsString) => {
        setDraft(valueAsString);
        onChange(parseValue(valueAsString));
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

/** 发布渠道与 API Key 弹窗复用的白底数值输入框，失焦不自动回填，校验错误交由表单标红。 */
function LimitNumberInput<TFieldValues extends FieldValues, TName extends FieldPath<TFieldValues>>({
  control,
  name,
  rules,
  min,
  max,
  step = 1,
  parseValue = parseLimitNumber
}: LimitNumberInputProps<TFieldValues, TName>) {
  return (
    <Controller
      control={control}
      name={name}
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
          parseValue={parseValue}
        />
      )}
    />
  );
}

export default LimitNumberInput;
