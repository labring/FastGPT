import { describe, expect, it } from 'vitest';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { FlowNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { Node } from '@xyflow/react';
import { checkWorkflowBeforeRunOrPublish } from '@/web/core/workflow/check/check';
import { isCollectionFilterModelInputHidden } from '@/global/core/workflow/datasetFilter';

/** 外部工具可以自由声明同名参数，这里复刻工具集里 HTTP 子工具的必填文本参数。 */
const makeToolInput = (key: string, value?: string): FlowNodeInputItemType => ({
  key,
  label: key,
  renderTypeList: [FlowNodeInputTypeEnum.input],
  valueType: WorkflowIOValueTypeEnum.string,
  required: true,
  value
});

const makeToolNode = (inputs: FlowNodeInputItemType[]): Node<FlowNodeItemType> =>
  ({
    id: 'http-tool',
    type: FlowNodeTypeEnum.tool,
    position: { x: 0, y: 0 },
    data: {
      id: FlowNodeTypeEnum.tool,
      nodeId: 'http-tool',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'HTTP tool',
      inputs,
      outputs: []
    }
  }) as Node<FlowNodeItemType>;

const missingInputKeys = (inputs: FlowNodeInputItemType[]) =>
  checkWorkflowBeforeRunOrPublish({ nodes: [makeToolNode(inputs)], edges: [] })
    .diagnostics.filter((item) => item.code === WorkflowDiagnosticCodeEnum.requiredInputMissing)
    .map((item) => item.inputKey);

describe('external tool inputs named after the tag filter model', () => {
  it('keeps both same-named inputs editable on the canvas', () => {
    const inputs = [
      makeToolInput(NodeInputKeyEnum.collectionFilterModel),
      makeToolInput(NodeInputKeyEnum.collectionFilterModelId)
    ];
    inputs.forEach((input) => {
      expect(
        isCollectionFilterModelInputHidden({
          input,
          isAutoCollectionFilter: false,
          flowNodeType: FlowNodeTypeEnum.tool
        })
      ).toBe(false);
    });
  });

  it('still requires the same-named inputs until they are filled', () => {
    const emptyInputs = [
      makeToolInput(NodeInputKeyEnum.collectionFilterModel),
      makeToolInput(NodeInputKeyEnum.collectionFilterModelId)
    ];
    expect(missingInputKeys(emptyInputs)).toEqual([
      NodeInputKeyEnum.collectionFilterModel,
      NodeInputKeyEnum.collectionFilterModelId
    ]);

    const filledInputs = [
      makeToolInput(NodeInputKeyEnum.collectionFilterModel, 'abc'),
      makeToolInput(NodeInputKeyEnum.collectionFilterModelId, 'abc')
    ];
    expect(missingInputKeys(filledInputs)).toEqual([]);
  });
});
