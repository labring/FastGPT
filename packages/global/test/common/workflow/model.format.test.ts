import { describe, expect, it } from 'vitest';
import { formatModels } from '@fastgpt/global/common/workflow/model/format';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';

const models = [
  { model: 'gpt-4', modelId: '68ad85a7463006c963799a05', type: ModelTypeEnum.llm },
  { model: 'rerank-v1', modelId: '68ad85a7463006c063799a06', type: ModelTypeEnum.rerank }
];
const defaultModelIds = {
  [ModelTypeEnum.llm]: models[0].modelId,
  [ModelTypeEnum.rerank]: models[1].modelId
};

const makeInput = (key: string, value: unknown): FlowNodeInputItemType => ({
  key,
  label: key,
  value,
  renderTypeList: [FlowNodeInputTypeEnum.hidden]
});

describe('formatModels tag filter model slot', () => {
  it('never mirrors a tag filter model into agent dataset params', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          makeInput(NodeInputKeyEnum.datasetParams, {
            datasets: [{ datasetId: 'dataset-1' }],
            collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] }
          })
        ],
        outputs: []
      }
    ];

    formatModels({ nodes, models, defaultModelIds, modelReferencePolicy: 'validate' });

    // Agent 运行时复用主模型抽取标签条件，不维护运行时不消费的并行标签模型槽位。
    expect(nodes[0].inputs[0].value).toEqual({
      datasets: [{ datasetId: 'dataset-1' }],
      collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] }
    });
  });

  it('keeps the independent tag filter model of the workflow search node', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'dataset-search',
        name: 'Dataset search',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            ...makeInput(NodeInputKeyEnum.datasetSelectList, [{ datasetId: 'dataset-1' }]),
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset]
          },
          makeInput(NodeInputKeyEnum.collectionFilterMatch, {
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          {
            ...makeInput(NodeInputKeyEnum.collectionFilterModelId, models[0].modelId),
            renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
          }
        ],
        outputs: []
      }
    ];

    formatModels({ nodes, models, defaultModelIds, modelReferencePolicy: 'validate' });

    expect(nodes[0].inputs[2].value).toBe(models[0].modelId);
  });
});
