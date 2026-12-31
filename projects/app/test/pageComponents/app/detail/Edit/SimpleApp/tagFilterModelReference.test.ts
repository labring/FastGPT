import { describe, expect, it } from 'vitest';
import { formatModels } from '@fastgpt/global/common/workflow/model/format';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { WorkflowModelCheckData } from '@fastgpt/global/core/workflow/model/type';
import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { createWorkflowDocument } from '@fastgpt/workflow-core/domain/document';
import { checkWorkflowModels } from '@fastgpt/workflow-core/validation/model';
import { materializeNode } from '@/global/core/workflow/materializeNode';
import {
  appWorkflow2Form,
  form2AppWorkflow
} from '@/pageComponents/app/detail/Edit/SimpleApp/utils';

const models = [
  { model: 'legacy-llm', modelId: 'llm-id', type: ModelTypeEnum.llm },
  { model: 'default-llm', modelId: 'default-llm-id', type: ModelTypeEnum.llm }
];
const defaultModelIds = { [ModelTypeEnum.llm]: 'default-llm-id' };
const modelData: WorkflowModelCheckData = {
  references: [{ modelId: 'llm-id', type: ModelTypeEnum.llm, legacyModel: 'legacy-llm' }],
  defaultModelIds
};

const buildForm = ({
  modelId,
  model,
  useAgentSandbox = false
}: {
  modelId?: string;
  model?: string;
  useAgentSandbox?: boolean;
}) => {
  const form = getDefaultAppForm();
  form.dataset.datasets = [
    {
      datasetId: 'dataset-id',
      avatar: 'dataset.svg',
      name: 'Dataset',
      vectorModel: { model: 'embedding-model' }
    }
  ];
  form.dataset.collectionFilterMatch = { logic: 'AND', mode: 'auto', conditions: [] };
  form.aiSettings.modelId = modelId;
  form.aiSettings.model = model;
  form.aiSettings.useAgentSandbox = useAgentSandbox;
  return form;
};

/**
 * 简易应用的标签过滤模型链路：存量表单 → 画布模板合并后的预检 → 发布格式化 → 读回表单。
 * 预检走真实的模板合并，避免只校验隐藏输入而漏掉控件类型被模板覆盖的场景。
 */
const runTagFilterModelRoundTrip = ({
  modelId,
  model,
  useAgentSandbox
}: {
  modelId?: string;
  model?: string;
  useAgentSandbox: boolean;
}) => {
  const storedWorkflow = form2AppWorkflow(
    buildForm({ modelId, model, useAgentSandbox }),
    (key: string) => key
  );
  // 存量表单：已保存版本读回表单，再由表单转图。
  const restoredForm = appWorkflow2Form({
    nodes: storedWorkflow.nodes,
    chatConfig: storedWorkflow.chatConfig
  });
  const workflow = form2AppWorkflow(restoredForm, (key: string) => key);

  // 预检：画布节点恢复模板输入后再校验模型槽位。
  const document = createWorkflowDocument({
    nodes: workflow.nodes.map((node) => ({
      nodeId: node.nodeId,
      name: node.name,
      flowNodeType: node.flowNodeType,
      inputs: materializeNode({
        storeNode: node,
        isTool: false,
        translate: (key: string) => key
      }).inputs,
      outputs: []
    })),
    executionEdges: [],
    chatConfig: workflow.chatConfig
  });
  const diagnostics = checkWorkflowModels({ document, modelData, templates: moduleTemplatesFlat });

  // 发布：服务端按同一份主模型引用解析标签模型。
  const publishNodes: StoreNodeItemType[] = workflow.nodes;
  formatModels({
    nodes: publishNodes,
    chatConfig: workflow.chatConfig,
    models,
    defaultModelIds,
    modelReferencePolicy: 'validate'
  });

  return {
    diagnostics,
    publishNodes,
    readBackForm: appWorkflow2Form({
      nodes: publishNodes,
      chatConfig: workflow.chatConfig
    })
  };
};

const getTagFilterModelInput = (nodes: StoreNodeItemType[]) =>
  nodes
    .find((node) => node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode)
    ?.inputs.find((input) => input.key === NodeInputKeyEnum.collectionFilterModelId);

describe('simple app tag filter model reference', () => {
  it.each([
    { graph: 'chat graph', useAgentSandbox: false },
    { graph: 'sandbox tool graph', useAgentSandbox: true }
  ])('keeps the legacy main model as the tag filter model in the $graph', ({ useAgentSandbox }) => {
    const { diagnostics, publishNodes, readBackForm } = runTagFilterModelRoundTrip({
      model: 'legacy-llm',
      useAgentSandbox
    });

    // 旧名主模型不再要求选择没有入口的标签模型。
    expect(diagnostics).toEqual([]);
    // 标签模型复用主模型本身，不是系统默认模型。
    expect(getTagFilterModelInput(publishNodes)?.value).toBe('llm-id');
    expect(getTagFilterModelInput(publishNodes)?.value).not.toBe(
      defaultModelIds[ModelTypeEnum.llm]
    );
    expect(readBackForm.aiSettings.modelId).toBe('llm-id');
  });

  it.each([
    { graph: 'chat graph', useAgentSandbox: false },
    { graph: 'sandbox tool graph', useAgentSandbox: true }
  ])(
    'keeps the stable main model id as the tag filter model in the $graph',
    ({ useAgentSandbox }) => {
      const { diagnostics, publishNodes, readBackForm } = runTagFilterModelRoundTrip({
        modelId: 'llm-id',
        useAgentSandbox
      });

      expect(diagnostics).toEqual([]);
      expect(getTagFilterModelInput(publishNodes)?.value).toBe('llm-id');
      expect(readBackForm.aiSettings.modelId).toBe('llm-id');
    }
  );

  it('still requires an explicit tag filter model in a normal workflow', () => {
    const workflow = form2AppWorkflow(buildForm({ modelId: 'llm-id' }), (key: string) => key);
    const searchNode = workflow.nodes.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode
    );
    if (!searchNode) throw new Error('dataset search node is missing');

    // 工作流节点上的标签模型由用户独立选择，清空后必须报缺项。
    searchNode.inputs = searchNode.inputs.filter(
      (input) => input.key !== NodeInputKeyEnum.collectionFilterModelId
    );
    const document = createWorkflowDocument({
      nodes: [
        {
          nodeId: searchNode.nodeId,
          name: searchNode.name,
          flowNodeType: searchNode.flowNodeType,
          inputs: materializeNode({
            storeNode: searchNode,
            isTool: false,
            translate: (key: string) => key
          }).inputs,
          outputs: []
        }
      ],
      executionEdges: [],
      chatConfig: workflow.chatConfig
    });

    expect(
      checkWorkflowModels({ document, modelData, templates: moduleTemplatesFlat }).map(
        (issue) => issue.code
      )
    ).toContain('WORKFLOW_MODEL_REQUIRED');
  });
});
