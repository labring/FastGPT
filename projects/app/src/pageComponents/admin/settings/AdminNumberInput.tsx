import React, { useState } from 'react';
import {
  NumberInput,
  NumberInputField,
  NumberInputStepper,
  NumberIncrementStepper,
  NumberDecrementStepper,
  type NumberInputProps
} from '@chakra-ui/react';

type AdminNumberInputProps = Omit<NumberInputProps, 'value' | 'onChange'> & {
  value: number | undefined;
  fallbackValue: number;
  onChange: (value: number) => void;
};

/** 失焦时解析并归一化数值草稿：空串或非法值回落 `fallbackValue`，其余按 `[min, max]` 与 `precision` 裁剪取整。 */
export const resolveAdminNumberOnBlur = ({
  draft,
  fallbackValue,
  min,
  max,
  precision
}: {
  draft: string;
  fallbackValue: number;
  min?: number;
  max?: number;
  precision?: number;
}): number => {
  const current = draft.trim();
  const parsed = current === '' ? Number.NaN : Number(current);
  if (!Number.isFinite(parsed)) return fallbackValue;
  const clamp = (num: number) => {
    const lo = typeof min === 'number' ? Math.max(min, num) : num;
    return typeof max === 'number' ? Math.min(max, lo) : lo;
  };
  const clamped = clamp(parsed);
  return typeof precision === 'number' && Number.isInteger(precision) && precision >= 0
    ? clamp(Number(clamped.toFixed(precision)) || 0)
    : clamped;
};

/**
 * 管理端受控数值输入框：编辑期间保留字符串草稿，支持顺畅输入小数（如 0.5）、0 与退格清空；
 * 非编辑态直接映射外部受控值，失焦时若草稿为空或非法则回落到 fallbackValue。
 */
const AdminNumberInput = ({
  value,
  fallbackValue,
  onChange,
  min,
  max,
  precision,
  ...rest
}: AdminNumberInputProps) => {
  const resolvedValue = typeof value === 'number' && Number.isFinite(value) ? value : fallbackValue;
  const [draft, setDraft] = useState<string | null>(null);
  const displayValue = draft ?? String(resolvedValue);

  return (
    <NumberInput
      variant={'whiteOutline'}
      min={min}
      max={max}
      precision={precision}
      clampValueOnBlur={false}
      {...rest}
      value={displayValue}
      onChange={(valueAsString, valueAsNumber) => {
        setDraft(valueAsString);
        if (valueAsString.trim() !== '' && Number.isFinite(valueAsNumber)) {
          onChange(valueAsNumber);
        }
      }}
      onBlur={() => {
        if (draft === null) return;
        const current = draft;
        setDraft(null);
        onChange(resolveAdminNumberOnBlur({ draft: current, fallbackValue, min, max, precision }));
      }}
    >
      <NumberInputField />
      <NumberInputStepper>
        <NumberIncrementStepper />
        <NumberDecrementStepper />
      </NumberInputStepper>
    </NumberInput>
  );
};

export default AdminNumberInput;
