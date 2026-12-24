import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum,
  textInputVariableValueTypes,
  variableMap
} from '@fastgpt/global/core/workflow/constants';

// 对 text input 变量的 valueType 做 legacy 兜底：
// - undefined: 视为隐式 string，不清 defaultValue
// - 非法值: snap 回 string 并要求清空 defaultValue
// - 合法值: 原样保留
export const snapTextInputValueType = (
  valueType: WorkflowIOValueTypeEnum | undefined
): { valueType: WorkflowIOValueTypeEnum; resetDefault: boolean } => {
  if (valueType === undefined) {
    return { valueType: WorkflowIOValueTypeEnum.string, resetDefault: false };
  }
  if (!textInputVariableValueTypes.includes(valueType)) {
    return { valueType: WorkflowIOValueTypeEnum.string, resetDefault: true };
  }
  return { valueType, resetDefault: false };
};

/** 历史 textarea 变量在左侧类型列表中映射到「文本输入框」回显，不改写实际存储类型。 */
export const getDisplayedVariableInputType = (type: VariableInputEnum): VariableInputEnum =>
  type === VariableInputEnum.textarea ? VariableInputEnum.input : type;

/** 从完整变量类型字典获取默认数据类型，覆盖历史 textarea 等未出现在新建面板中的类型。 */
export const getVariableDefaultValueType = (
  type: VariableInputEnum
): WorkflowIOValueTypeEnum | undefined => variableMap[type]?.defaultValueType;

/** 编辑历史 textarea 变量时补齐缺失的 valueType，同时保留原类型、默认值与长度限制。 */
export const normalizeVariableForEdit = (variable: VariableItemType): VariableItemType => {
  if (variable.type === VariableInputEnum.textarea && variable.valueType === undefined) {
    return {
      ...variable,
      valueType: WorkflowIOValueTypeEnum.string
    };
  }
  return variable;
};
