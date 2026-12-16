import { mergeWorkflowSystemVariables } from '../../../../common/workflow/editor/variables';
import { isPlainRecord } from '../../../../common/system/utils';
import {
  areWorkflowValueTypesCompatible,
  getWorkflowReferenceSourceNodes,
  isWorkflowReferenceItem
} from '../../../../common/workflow/reference';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '../../constants';
import { FlowNodeInputTypeEnum, FlowNodeTypeEnum } from '../../node/constant';
import type { CanonicalWorkflowData } from '../schema';

/** 仅允许已核对执行语义的源版本，旧图之外的入口不推断来源。 */
export const isLegacyVariableUpdateVersion = (version: unknown) =>
  version === '4.14.6' || version === '4.15.0';

/** 仅在导入方确认来源后转换。4.14.6 按元组首项取值，4.15.0 已按 renderType 取值。 */
export const migrateLegacyVariableUpdates = (
  workflow: CanonicalWorkflowData,
  sourceVersion: string
) => {
  const useTuple = sourceVersion === '4.14.6';
  if (!isLegacyVariableUpdateVersion(sourceVersion)) return;

  const nodes = new Map(workflow.nodes.map((node) => [node.nodeId, node]));
  const variables = mergeWorkflowSystemVariables(workflow.chatConfig.variables ?? []);
  const resolveType = ([id, key]: [string, string]) => {
    if (id !== VARIABLE_NODE_ID)
      return nodes.get(id)?.outputs.find((output) => output.id === key)?.valueType;
    const variable = variables.find((item) => item.key === key);
    if (variable?.type === VariableInputEnum.password || variable?.type === VariableInputEnum.file)
      return;
    return variable?.valueType;
  };

  // workflow 是迁移入口刚解析出的副本，不修改导入原图。
  for (const node of workflow.nodes) {
    if (node.flowNodeType !== FlowNodeTypeEnum.variableUpdate) continue;
    const input = node.inputs.find((input) => input.key === NodeInputKeyEnum.updateList);
    if (!Array.isArray(input?.value)) continue;
    const sources = useTuple
      ? getWorkflowReferenceSourceNodes({
          nodeId: node.nodeId,
          getNodeById: (id) => nodes.get(id),
          edges: workflow.edges
        })
      : [];
    input.value = input.value.map((row: unknown) => {
      if (!isPlainRecord(row) || !isWorkflowReferenceItem(row.variable)) return row;
      const target = resolveType(row.variable);
      if (!target) return row;
      const { value, renderType, valueType, numberOperator, arrayMode, booleanMode, ...rest } = row;
      if (
        booleanMode !== undefined ||
        (numberOperator !== undefined && numberOperator !== '=') ||
        (arrayMode !== undefined && arrayMode !== 'equal')
      )
        return row;

      // 4.14.6 由元组决定来源，即使保存的模式相反。仅恢复可解析、类型兼容且可达的引用。
      // 4.15.0 保留声明的模式。两版都不推断残缺元组或未选引用。
      if (useTuple && Array.isArray(value) && value[0]) {
        if (renderType === FlowNodeInputTypeEnum.reference) return row;
        const references = isWorkflowReferenceItem(value) ? [value] : value;
        for (const reference of references) {
          if (!isWorkflowReferenceItem(reference)) return row;
          const actual = resolveType(reference);
          if (!actual || !areWorkflowValueTypesCompatible({ actual, expected: target })) return row;
          if (
            reference[0] !== VARIABLE_NODE_ID &&
            !sources.some((source) => source.nodeId === reference[0])
          )
            return row;
        }
        return { ...row, renderType: FlowNodeInputTypeEnum.reference };
      }
      const base = { ...rest, renderType: FlowNodeInputTypeEnum.input };
      const text = { ...base, valueType: WorkflowIOValueTypeEnum.string, value: ['', ''] };
      const manual = renderType === FlowNodeInputTypeEnum.input;

      // 旧版手填文本丢失整个 value 与显式 null、未选引用分开处理。
      if (
        useTuple &&
        manual &&
        !('value' in row) &&
        target === WorkflowIOValueTypeEnum.string &&
        valueType === WorkflowIOValueTypeEnum.string
      )
        return text;

      if (!useTuple && !manual) return row;
      if (!Array.isArray(value) || value.length !== 2 || value[0] !== '') return row;
      if (value[1] !== '') {
        // 旧全局数组会再次按声明解析 JSON。字符串目标和节点输出不能按外观改写。
        if (
          value[1] === '[]' &&
          row.variable[0] === VARIABLE_NODE_ID &&
          target.startsWith('array') &&
          valueType === WorkflowIOValueTypeEnum.string
        ) {
          return { ...base, valueType: target, arrayMode: 'clear' };
        }
        if (!manual && value[1] !== null && value[1] !== undefined) {
          return { ...row, renderType: FlowNodeInputTypeEnum.input };
        }
        return row;
      }

      if (
        (target === WorkflowIOValueTypeEnum.string || target === WorkflowIOValueTypeEnum.any) &&
        (valueType === WorkflowIOValueTypeEnum.string || valueType === WorkflowIOValueTypeEnum.any)
      ) {
        return text;
      }
      if (
        target === WorkflowIOValueTypeEnum.number &&
        (valueType === WorkflowIOValueTypeEnum.number || valueType === WorkflowIOValueTypeEnum.any)
      ) {
        return { ...base, valueType: target, numberOperator: 'clear' };
      }
      if (
        target.startsWith('array') &&
        (valueType === target || valueType === WorkflowIOValueTypeEnum.string)
      ) {
        return { ...base, valueType: target, arrayMode: 'clear' };
      }
      return row;
    });
  }
};
