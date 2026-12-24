import { describe, expect, it } from 'vitest';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  getDisplayedVariableInputType,
  getVariableDefaultValueType,
  normalizeVariableForEdit,
  snapTextInputValueType
} from '@/components/core/app/VariableEditModal/utils';

describe('snapTextInputValueType', () => {
  it('undefined → string，不清空 defaultValue（legacy 隐式 string）', () => {
    expect(snapTextInputValueType(undefined)).toEqual({
      valueType: WorkflowIOValueTypeEnum.string,
      resetDefault: false
    });
  });

  it.each([
    WorkflowIOValueTypeEnum.string,
    WorkflowIOValueTypeEnum.object,
    WorkflowIOValueTypeEnum.arrayString,
    WorkflowIOValueTypeEnum.arrayNumber,
    WorkflowIOValueTypeEnum.arrayBoolean,
    WorkflowIOValueTypeEnum.arrayObject
  ])('合法 valueType %s 原样返回，不清 defaultValue', (valueType) => {
    expect(snapTextInputValueType(valueType)).toEqual({
      valueType,
      resetDefault: false
    });
  });

  it.each([
    WorkflowIOValueTypeEnum.number,
    WorkflowIOValueTypeEnum.boolean,
    WorkflowIOValueTypeEnum.any,
    WorkflowIOValueTypeEnum.arrayAny,
    WorkflowIOValueTypeEnum.chatHistory,
    WorkflowIOValueTypeEnum.datasetQuote
  ])('非法 valueType %s snap 回 string，并要求清 defaultValue', (valueType) => {
    expect(snapTextInputValueType(valueType)).toEqual({
      valueType: WorkflowIOValueTypeEnum.string,
      resetDefault: true
    });
  });
});

describe('legacy textarea helpers', () => {
  it('maps legacy textarea to input only for display selection', () => {
    expect(getDisplayedVariableInputType(VariableInputEnum.textarea)).toBe(VariableInputEnum.input);
    expect(getDisplayedVariableInputType(VariableInputEnum.input)).toBe(VariableInputEnum.input);
    expect(getDisplayedVariableInputType(VariableInputEnum.password)).toBe(
      VariableInputEnum.password
    );
  });

  it('resolves defaultValueType for legacy textarea as string', () => {
    expect(getVariableDefaultValueType(VariableInputEnum.textarea)).toBe(
      WorkflowIOValueTypeEnum.string
    );
    expect(getVariableDefaultValueType(VariableInputEnum.numberInput)).toBe(
      WorkflowIOValueTypeEnum.number
    );
  });

  it('fills missing valueType for legacy textarea while preserving type and other fields', () => {
    const legacy = {
      key: 'legacyKey',
      label: '历史变量',
      description: 'desc',
      type: VariableInputEnum.textarea,
      required: false,
      defaultValue: 'line1\nline2',
      maxLength: 500
    };

    expect(normalizeVariableForEdit(legacy)).toEqual({
      ...legacy,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(
      normalizeVariableForEdit({ ...legacy, valueType: WorkflowIOValueTypeEnum.string })
    ).toEqual({
      ...legacy,
      valueType: WorkflowIOValueTypeEnum.string
    });
  });
});
