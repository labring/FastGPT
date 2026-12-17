import { VariableInputEnum, WorkflowIOValueTypeEnum } from '../../core/workflow/constants';
import { FlowNodeInputTypeEnum } from '../../core/workflow/node/constant';
import type { TUpdateListItem } from '../../core/workflow/template/system/variableUpdate/type';

type UpdateTarget = { valueType?: WorkflowIOValueTypeEnum; type?: string };

const isProtectedTarget = (target?: UpdateTarget) =>
  target?.type === VariableInputEnum.password || target?.type === VariableInputEnum.file;

/** 普通字符串手填可留空。已有 any 目标只接受显式指定的字符串赋值。 */
export const isOptionalVariableUpdateText = (
  item: Partial<TUpdateListItem>,
  target?: UpdateTarget
) =>
  item.renderType === FlowNodeInputTypeEnum.input &&
  !isProtectedTarget(target) &&
  ((target?.valueType === WorkflowIOValueTypeEnum.string &&
    (item.valueType === undefined || item.valueType === WorkflowIOValueTypeEnum.string)) ||
    (target?.valueType === WorkflowIOValueTypeEnum.any &&
      item.valueType === WorkflowIOValueTypeEnum.string));

/** 编辑器与发布共用手填校验，引用由调用方检查来源。 */
export const isVariableUpdateInputMissing = (
  item: Partial<TUpdateListItem>,
  target?: UpdateTarget
) => {
  if (item.renderType !== FlowNodeInputTypeEnum.input) return true;
  const targetType = target?.valueType;
  if (item.numberOperator === 'clear') {
    return (
      isProtectedTarget(target) ||
      item.valueType !== WorkflowIOValueTypeEnum.number ||
      targetType !== item.valueType
    );
  }
  if (item.arrayMode === 'clear') {
    return !targetType?.startsWith('array') || targetType !== item.valueType;
  }
  if (item.booleanMode) return false;

  const { value } = item;
  if (Array.isArray(value) && value[1] !== undefined && value[1] !== null && value[1] !== '') {
    return false;
  }
  // 未填写时可能省略整个 value。带来源的残缺引用仍需修复。
  return !!value?.[0] || !isOptionalVariableUpdateText(item, target);
};
