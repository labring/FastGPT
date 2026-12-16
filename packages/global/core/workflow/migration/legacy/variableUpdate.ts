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
  const variables = new Map(
    workflow.chatConfig.variables?.map((variable) => [variable.key, variable])
  );
  const resolveType = ([id, key]: [string, string]) => {
    if (id !== VARIABLE_NODE_ID)
      return nodes.get(id)?.outputs.find((output) => output.id === key)?.valueType;
    const variable = variables.get(key);
    if (variable?.type === VariableInputEnum.password || variable?.type === VariableInputEnum.file)
      return;
    return variable?.valueType;
  };

  // workflow 是迁移入口刚解析出的副本，不修改导入原图。
  for (const node of workflow.nodes) {
    if (node.flowNodeType !== FlowNodeTypeEnum.variableUpdate) continue;
    const input = node.inputs.find((input) => input.key === NodeInputKeyEnum.updateList);
    if (!Array.isArray(input?.value)) continue;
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

      // W32 只恢复可确定的旧赋值模式，保留已配置的引用。
      if (useTuple && renderType === undefined && isWorkflowReferenceItem(value)) {
        const actual = resolveType(value);
        if (!actual || !areWorkflowValueTypesCompatible({ actual, expected: target })) return row;
        if (
          value[0] !== VARIABLE_NODE_ID &&
          !getWorkflowReferenceSourceNodes({
            nodeId: node.nodeId,
            getNodeById: (id) => nodes.get(id),
            edges: workflow.edges
          }).some((source) => source.nodeId === value[0])
        )
          return row;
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

      if (!Array.isArray(value) || value.length !== 2 || value[0] !== '') return row;
      if (value[1] !== '') {
        // 旧全局数组会再次按声明解析 JSON。字符串目标和节点输出不能按外观改写。
        if (
          (manual || (useTuple && renderType === undefined)) &&
          value[1] === '[]' &&
          row.variable[0] === VARIABLE_NODE_ID &&
          target.startsWith('array') &&
          valueType === WorkflowIOValueTypeEnum.string
        ) {
          return { ...base, valueType: target, arrayMode: 'clear' };
        }
        if (useTuple && renderType === undefined && value[1] !== null && value[1] !== undefined) {
          return { ...row, renderType: FlowNodeInputTypeEnum.input };
        }
        return row;
      }

      const tupleInput =
        useTuple && (renderType === undefined || renderType === FlowNodeInputTypeEnum.reference);
      if (!manual && !tupleInput) return row;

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
