import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { getModelTestDefaults } from '@test/modelCache';

export const startNode = {
  nodeId: 'start',
  name: 'Start',
  flowNodeType: FlowNodeTypeEnum.workflowStart,
  inputs: [],
  outputs: []
};
export const startEdge = (target: string) => ({
  source: 'start',
  target,
  sourceHandle: 'start-source-right',
  targetHandle: target + '-target-left'
});
export const modelInput = () => ({
  key: NodeInputKeyEnum.aiModelId,
  label: 'Model',
  renderTypeList: [FlowNodeInputTypeEnum.settingLLMModel],
  value: getModelTestDefaults().llm!.modelId
});
export const questionInput = (key: NodeInputKeyEnum) => ({
  key,
  label: 'Question',
  renderTypeList: [FlowNodeInputTypeEnum.reference],
  selectedType: FlowNodeInputTypeEnum.reference,
  value:
    key === NodeInputKeyEnum.datasetSearchInput
      ? [['start', NodeOutputKeyEnum.userChatInput]]
      : ['start', NodeOutputKeyEnum.userChatInput]
});
export const answerGraph = () => ({
  nodes: [
    startNode,
    {
      nodeId: 'answer',
      name: 'Answer',
      flowNodeType: FlowNodeTypeEnum.answerNode,
      inputs: [
        {
          key: NodeInputKeyEnum.answerText,
          label: 'Answer',
          renderTypeList: [FlowNodeInputTypeEnum.textarea],
          value: 'OK'
        }
      ],
      outputs: []
    }
  ],
  edges: [startEdge('answer')]
});
