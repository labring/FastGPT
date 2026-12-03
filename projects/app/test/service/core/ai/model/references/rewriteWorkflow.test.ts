import { rewritePublishedWorkflow } from '@/service/core/ai/model/references/rewriteWorkflow';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { getModelTestDefaults } from '@test/modelCache';
import { expect, it } from 'vitest';

it('rewrites only tool Schema model choices and static custom selectors on a copy of the workflow', () => {
  const { llm } = getModelTestDefaults();
  if (!llm) throw new Error('Expected the default LLM test fixture');
  const nodes: StoreNodeItemType[] = [
    {
      nodeId: 'agent',
      name: 'Agent',
      flowNodeType: FlowNodeTypeEnum.agent,
      outputs: [],
      inputs: [
        {
          key: NodeInputKeyEnum.selectedTools,
          label: 'Tools',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: [
            {
              id: 'systemTool-model',
              inputs: [
                { key: 'manualModel', mode: 'manual', value: 'old-model' },
                { key: 'automaticModel', mode: 'agentGenerated' },
                {
                  key: 'legacyText',
                  mode: 'manual',
                  renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
                }
              ],
              config: { manualModel: null, automaticModel: 'old-model', legacyText: 'old-model' }
            }
          ]
        }
      ]
    },
    {
      nodeId: 'custom',
      name: 'Custom tool',
      flowNodeType: FlowNodeTypeEnum.pluginInput,
      outputs: [],
      inputs: [
        {
          key: 'model',
          label: 'Model',
          renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
          defaultValue: 'old-model'
        }
      ]
    }
  ];

  const updated = rewritePublishedWorkflow({
    nodes,
    referenceNodes: nodes,
    resolveTarget: ({ model }, type) =>
      model === 'old-model' && type === ModelTypeEnum.llm ? llm : undefined,
    isKnownModelId: (id) => id === llm.modelId,
    getSelectedToolModelKeys: () => ['manualModel', 'automaticModel']
  });
  expect(updated.replacedReferences).toBe(2);
  expect(updated.nodes[0].inputs[0].value).toEqual([
    expect.objectContaining({
      config: { manualModel: llm.modelId, automaticModel: 'old-model', legacyText: 'old-model' }
    })
  ]);
  expect(updated.nodes[1].inputs[0].defaultValue).toBe(llm.modelId);
  expect(nodes[1].inputs[0].defaultValue).toBe('old-model');
  expect(nodes[0].inputs[0].value).toEqual([
    expect.objectContaining({
      config: { manualModel: null, automaticModel: 'old-model', legacyText: 'old-model' }
    })
  ]);
});
