import { maskSecretValue } from '../utils/maskSecretValue';
import { getWorkflowContext } from '../context';
import {
  type NodeInputKeyEnum,
  VariableInputEnum,
  VARIABLE_NODE_ID,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';

import { valueTypeFormat } from '@fastgpt/global/core/workflow/runtime/utils';
import { getReferenceVariableValue } from '@fastgpt/global/common/workflow/runtime';
import { type TUpdateListItem } from '@fastgpt/global/core/workflow/template/system/variableUpdate/type';
import { ReferenceValueTypeSchema } from '@fastgpt/global/core/workflow/type/io';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { mergeWorkflowSystemVariables } from '@fastgpt/global/common/workflow/editor/variables';
import { isOptionalVariableUpdateText } from '@fastgpt/global/common/workflow/variableUpdate';
import { isValidReferenceValue } from '@fastgpt/global/common/workflow/reference';

import { getLogger, LogCategories } from '../../../../common/logger';
import { replaceEditorVariable } from '../utils/replaceEditorVariable';

const addLog = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

const isArrayValueType = (valueType?: WorkflowIOValueTypeEnum) =>
  typeof valueType === 'string' && valueType.startsWith('array');

const arrayElementType = (valueType?: WorkflowIOValueTypeEnum): WorkflowIOValueTypeEnum => {
  switch (valueType) {
    case WorkflowIOValueTypeEnum.arrayString:
      return WorkflowIOValueTypeEnum.string;
    case WorkflowIOValueTypeEnum.arrayNumber:
      return WorkflowIOValueTypeEnum.number;
    case WorkflowIOValueTypeEnum.arrayBoolean:
      return WorkflowIOValueTypeEnum.boolean;
    case WorkflowIOValueTypeEnum.arrayObject:
      return WorkflowIOValueTypeEnum.object;
    default:
      return WorkflowIOValueTypeEnum.any;
  }
};

const applyNumberOp = (
  oldValue: unknown,
  operator: Exclude<NonNullable<TUpdateListItem['numberOperator']>, '=' | 'clear'>,
  input: unknown
) => {
  const a = Number(oldValue) || 0;
  const b = Number(input) || 0;
  switch (operator) {
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '*':
      return a * b;
    case '/':
      if (b === 0) {
        addLog.warn('[VariableUpdate] Divide by zero, keep old value', { oldValue });
        return oldValue;
      }
      return a / b;
  }
};

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.updateList]: TUpdateListItem[];
}>;
type Response = DispatchNodeResultType<Record<string, never>>;

export const dispatchUpdateVariable = async (props: Props): Promise<Response> => {
  const { params, runtimeNodesMap, runningAppInfo } = props;
  const { variableContext: variableState, workflowStreamResponse } = getWorkflowContext();

  const { updateList } = params;
  const nodeIds = Array.from(runtimeNodesMap.keys());
  const variables = mergeWorkflowSystemVariables(props.chatConfig?.variables ?? []);

  // 顺序执行：同一节点多条 update 依次写入，后一条读到前一条的新值
  const result: unknown[] = [];

  for (const item of updateList) {
    const variable = item.variable;

    if (!isValidReferenceValue(variable, nodeIds)) {
      result.push(null);
      continue;
    }

    const varNodeId = variable[0];
    const varKey = variable[1];

    if (!varKey) {
      result.push(null);
      continue;
    }

    const isInput = item.renderType === FlowNodeInputTypeEnum.input;
    const isArrayVar = isArrayValueType(item.valueType);
    const isArrayAppend = isArrayVar && item.arrayMode === 'append';
    const runtimeVariables = variableState.toRuntimeRecord();

    // 读 oldValue（Number 公式 / Boolean negate / Array append 需要）
    const oldValue =
      varNodeId === VARIABLE_NODE_ID
        ? variableState.get(varKey)
        : runtimeNodesMap.get(varNodeId)?.outputs?.find((o) => o.id === varKey)?.value;

    // 计算原始输入值（clear 分支无输入）
    const rawValue = (() => {
      if (isInput) {
        if (isArrayVar && item.arrayMode === 'clear') return [];
        if (item.valueType === WorkflowIOValueTypeEnum.number && item.numberOperator === 'clear') {
          return null;
        }

        const val =
          typeof item.value?.[1] === 'string'
            ? replaceEditorVariable({
                text: item.value?.[1],
                nodesMap: runtimeNodesMap,
                variables: runtimeVariables
              })
            : item.value?.[1];

        if (val === undefined || val === null) {
          const target =
            varNodeId === VARIABLE_NODE_ID
              ? variables.find(({ key }) => key === varKey)
              : runtimeNodesMap.get(varNodeId)?.outputs.find(({ id }) => id === varKey);
          if (isOptionalVariableUpdateText(item, target ?? { valueType: item.valueType }))
            return '';
        }

        // append 分支：用元素类型格式化单个输入值，避免被当成整个数组
        const formatType = isArrayAppend ? arrayElementType(item.valueType) : item.valueType;
        return valueTypeFormat({ value: val, valueType: formatType });
      }

      // reference
      const parsedRef = ReferenceValueTypeSchema.safeParse(item.value);
      if (!parsedRef.success) return item.value;
      return getReferenceVariableValue({
        value: parsedRef.data,
        variables: runtimeVariables,
        nodesMap: runtimeNodesMap
      });
    })();

    // 类型分派：新字段仅在 renderType === input 时生效（reference 残留字段一律忽略）
    let value: any = rawValue;

    if (
      isInput &&
      item.valueType === WorkflowIOValueTypeEnum.number &&
      item.numberOperator &&
      item.numberOperator !== '=' &&
      item.numberOperator !== 'clear'
    ) {
      value = applyNumberOp(oldValue, item.numberOperator, rawValue);
    }

    if (isInput && item.valueType === WorkflowIOValueTypeEnum.boolean && item.booleanMode) {
      if (item.booleanMode === 'true') value = true;
      else if (item.booleanMode === 'false') value = false;
      else if (item.booleanMode === 'negate') value = !Boolean(oldValue);
    }

    // arrayMode 仅在 input 模式下生效：reference 模式下 rawValue 已是 referenced 整数组，直接替换
    if (isInput && isArrayAppend) {
      const oldArr = Array.isArray(oldValue) ? oldValue : [];
      value = [...oldArr, rawValue];
    }

    // 写回
    if (varNodeId === VARIABLE_NODE_ID) {
      value = await variableState.set(varKey, value);
      if (variables.find(({ key }) => key === varKey)?.type === VariableInputEnum.password) {
        value = maskSecretValue(value);
      }
    } else {
      const node = runtimeNodesMap.get(varNodeId);
      node?.outputs?.find((output) => {
        if (output.id === varKey) {
          output.value = value;
          return true;
        }
      });
    }

    result.push(value);
  }

  if (!runningAppInfo.isChildApp) {
    workflowStreamResponse?.(
      workflowSseEvent.updateVariables(
        variableState.toClientRecord
          ? variableState.toClientRecord()
          : variableState.toStoreRecord()
      )
    );
  }

  return {
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      updateVarResult: result
    }
  };
};
