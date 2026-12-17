import { workflowStartNodeId } from '@/web/core/app/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import {
  FlowNodeTemplateTypeEnum,
  NodeInputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { PublishAppBodySchema } from '@fastgpt/global/openapi/core/app/version/api';
import {
  appWorkflow2Form,
  form2AppWorkflow,
  upsertSimpleAppSelectedTool
} from '@/pageComponents/app/detail/Edit/SimpleApp/utils';
import { hydrateWorkflowNodeSecrets } from '@fastgpt/service/core/app/tool/secretBinding';
import { describe, expect, it } from 'vitest';
import { RunAppNode } from '@fastgpt/global/core/workflow/template/system/runApp';
import { Input_Template_Stream_MODE } from '@fastgpt/global/core/workflow/template/input';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';

const getModelInputs = ({ modelId, model }: { modelId?: string; model?: string }) => {
  const form = getDefaultAppForm();
  form.aiSettings.modelId = modelId;
  form.aiSettings.model = model;

  const workflow = form2AppWorkflow(form, (key: string) => key);
  return workflow.nodes
    .flatMap((node) => node.inputs)
    .filter((input) =>
      [NodeInputKeyEnum.aiModelId, NodeInputKeyEnum.aiModel].includes(input.key as NodeInputKeyEnum)
    );
};

const getFormWithDataset = () => {
  const form = getDefaultAppForm();
  form.dataset.datasets = [
    {
      datasetId: 'dataset-id',
      avatar: 'dataset.svg',
      name: 'Dataset',
      vectorModel: { model: 'embedding-model' }
    }
  ];
  return form;
};

describe('form2AppWorkflow model reference', () => {
  it('defaults search enhancements off and preserves explicitly enabled saved settings', () => {
    const empty = appWorkflow2Form({ nodes: [], chatConfig: {} });
    expect(empty.dataset).toMatchObject({
      usingReRank: false,
      datasetSearchUsingExtensionQuery: false
    });
    const form = getDefaultAppForm();
    form.dataset.datasets = [
      {
        datasetId: 'dataset-id',
        avatar: 'dataset.svg',
        name: 'Dataset',
        vectorModel: { model: 'embedding-model' }
      }
    ];
    form.dataset.usingReRank = true;
    form.dataset.datasetSearchUsingExtensionQuery = true;
    const restored = appWorkflow2Form(form2AppWorkflow(form, (key: string) => key));
    expect(restored.dataset).toMatchObject({
      usingReRank: true,
      datasetSearchUsingExtensionQuery: true
    });
  });

  it.each([
    { type: FlowNodeTypeEnum.appModule, hasStreamInput: true },
    { type: FlowNodeTypeEnum.appModule, hasStreamInput: false },
    { type: FlowNodeTypeEnum.pluginModule, hasStreamInput: true },
    { type: FlowNodeTypeEnum.pluginModule, hasStreamInput: false }
  ])(
    'disables child streaming for $type (existing switch=$hasStreamInput)',
    ({ type, hasStreamInput }) => {
      const form = getDefaultAppForm();
      form.selectedTools = [
        {
          ...RunAppNode,
          flowNodeType: type,
          id: 'child-app',
          pluginId: 'child-app',
          name: 'Child app',
          inputs: hasStreamInput ? [{ ...Input_Template_Stream_MODE, value: false }] : [],
          outputs: []
        }
      ];
      const workflow = form2AppWorkflow(form, (key: string) => key);
      const childNode = workflow.nodes.find((node) => node.pluginId === 'child-app');
      expect(
        childNode?.inputs.find((input) => input.key === NodeInputKeyEnum.forbidStream)?.value
      ).toBe(true);
      expect(form.selectedTools[0].inputs).toEqual(
        hasStreamInput ? [{ ...Input_Template_Stream_MODE, value: false }] : []
      );
    }
  );

  it.each([
    [undefined, false],
    [false, false],
    [true, false],
    [undefined, true],
    [false, true],
    [true, true]
  ])('allows images with legacy vision=%s and sandbox=%s', (vision, useAgentSandbox) => {
    const form = getDefaultAppForm();
    form.aiSettings.aiChatVision = vision;
    form.aiSettings.aiChatAudio = vision;
    form.aiSettings.aiChatVideo = vision;
    form.aiSettings.aiChatExtractFiles = vision;
    form.aiSettings.useAgentSandbox = useAgentSandbox;

    const workflow = form2AppWorkflow(form, (key: string) => key);
    const restoredForm = appWorkflow2Form(workflow);
    const restoredWorkflow = form2AppWorkflow(restoredForm, (key: string) => key);

    for (const result of [workflow, restoredWorkflow]) {
      const inputs = result.nodes.flatMap((node) => node.inputs);
      for (const key of [
        NodeInputKeyEnum.aiChatVision,
        NodeInputKeyEnum.aiChatAudio,
        NodeInputKeyEnum.aiChatVideo,
        NodeInputKeyEnum.aiChatExtractFiles
      ]) {
        expect(inputs.filter((input) => input.key === key)).toEqual([
          expect.objectContaining({ value: true })
        ]);
      }
      expect(inputs.find((input) => input.key === NodeInputKeyEnum.fileUrlList)?.value).toEqual(
        expect.arrayContaining([expect.any(Array)])
      );
    }
  });

  it('preserves an empty modelId instead of falling back to legacy model', () => {
    expect(getModelInputs({ modelId: '', model: 'legacy-model' })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: NodeInputKeyEnum.aiModelId, value: '' }),
        expect.objectContaining({ key: NodeInputKeyEnum.aiModel, value: 'legacy-model' })
      ])
    );
  });

  it('emits only the legacy reference when modelId is absent', () => {
    const inputs = getModelInputs({ model: 'legacy-model' });

    expect(inputs).toEqual([
      expect.objectContaining({ key: NodeInputKeyEnum.aiModel, value: 'legacy-model' })
    ]);
  });

  it('keeps the canonical input shape when no model reference exists', () => {
    expect(getModelInputs({ model: '' })).toEqual([
      expect.objectContaining({ key: NodeInputKeyEnum.aiModelId, value: undefined })
    ]);
  });

  it('preserves empty dataset model IDs instead of falling back to legacy fields', () => {
    const form = getFormWithDataset();
    form.dataset.rerankModelId = '';
    form.dataset.rerankModel = 'legacy-rerank';
    form.dataset.datasetSearchExtensionModelId = '';
    form.dataset.datasetSearchExtensionModel = 'legacy-extension';

    const inputs = form2AppWorkflow(form, (key: string) => key).nodes.flatMap(
      (node) => node.inputs
    );

    expect(inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: NodeInputKeyEnum.datasetSearchRerankModelId, value: '' }),
        expect.objectContaining({
          key: NodeInputKeyEnum.datasetSearchRerankModel,
          value: 'legacy-rerank'
        }),
        expect.objectContaining({ key: NodeInputKeyEnum.datasetSearchExtensionModelId, value: '' }),
        expect.objectContaining({
          key: NodeInputKeyEnum.datasetSearchExtensionModel,
          value: 'legacy-extension'
        })
      ])
    );
  });

  it('saves a structured filter marker and round-trips conditions without a form version', () => {
    const form = getFormWithDataset();
    form.dataset.collectionFilterMatch = {
      logic: 'OR',
      conditions: [{ tag: 'price', tagType: 'number', op: '$gte', value: 10 }]
    };

    const workflow = form2AppWorkflow(form, (key: string) => key);
    const inputs = workflow.nodes.flatMap((node) => node.inputs);
    expect(inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: NodeInputKeyEnum.collectionFilterVersion,
          value: 'structured'
        }),
        expect.objectContaining({
          key: NodeInputKeyEnum.collectionFilterMatch,
          renderTypeList: ['datasetTagFilter', 'reference'],
          value: form.dataset.collectionFilterMatch
        })
      ])
    );
    expect(appWorkflow2Form(workflow).dataset).toMatchObject({
      collectionFilterMatch: form.dataset.collectionFilterMatch
    });
  });

  it('prioritizes pluginData name and avatar in appWorkflow2Form and falls back to node snapshot', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'tool-node-1',
        position: { x: 0, y: 0 },
        pluginId: 'plugin-1',
        name: 'Snapshot Name 1',
        avatar: 'snapshot/avatar/1',
        metadataLocale: 'en',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: [],
        pluginData: {
          name: 'Updated Live Name 1',
          avatar: 'live/avatar/1'
        }
      },
      {
        position: { x: 0, y: 0 },
        nodeId: 'tool-node-2',
        pluginId: 'plugin-2',
        name: 'Snapshot Name 2',
        avatar: 'snapshot/avatar/2',
        metadataLocale: 'zh-CN',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: [],
        pluginData: {
          error: 'resource_no_permission'
        }
      }
    ];

    const form = appWorkflow2Form({ nodes, chatConfig: {} });
    expect(form.selectedTools).toHaveLength(2);
    expect(form.selectedTools[0].name).toBe('Updated Live Name 1');
    expect(form.selectedTools[0].avatar).toBe('live/avatar/1');
    expect(form.selectedTools[0].metadataLocale).toBe('en');
    expect(form.selectedTools[1].metadataLocale).toBe('zh-CN');

    const savedWorkflow = form2AppWorkflow(form, (key: string) => key);
    const savedTools = savedWorkflow.nodes.filter((node) => node.pluginId);
    expect(savedTools.map((node) => node.metadataLocale)).toEqual(['en', 'zh-CN']);
    expect(form.selectedTools[1].name).toBe('Snapshot Name 2');
    expect(form.selectedTools[1].avatar).toBe('snapshot/avatar/2');
  });

  it('defaults new simple apps to user quote role and preserves saved system role on edit round-trip', () => {
    const newWorkflow = form2AppWorkflow(getFormWithDataset(), (key: string) => key);
    const newChatNode = newWorkflow.nodes.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.chatNode
    );
    expect(
      newChatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatQuoteRole)?.value
    ).toBe('user');

    // 模拟存量 v4.17.5 简易应用保存了 aiChatQuoteRole: 'system'，编辑温度后重新发布。
    const legacyNodes = newWorkflow.nodes.map((node) =>
      node.flowNodeType === FlowNodeTypeEnum.chatNode
        ? {
            ...node,
            inputs: node.inputs.map((input) =>
              input.key === NodeInputKeyEnum.aiChatQuoteRole ? { ...input, value: 'system' } : input
            )
          }
        : node
    );
    const restoredForm = appWorkflow2Form({ nodes: legacyNodes, chatConfig: {} });
    expect(restoredForm.aiSettings.aiChatQuoteRole).toBe('system');

    restoredForm.aiSettings.temperature = 0.7;
    const republishedWorkflow = form2AppWorkflow(restoredForm, (key: string) => key);
    const republishedChatNode = republishedWorkflow.nodes.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.chatNode
    );
    expect(
      republishedChatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatQuoteRole)
        ?.value
    ).toBe('system');
    expect(
      republishedChatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatTemperature)
        ?.value
    ).toBe(0.7);
  });

  it.each(['', 'invalid', null, undefined])(
    'falls back to default user quote role when form2AppWorkflow receives invalid or missing value (%s)',
    (invalidRole) => {
      const form = getFormWithDataset();
      (form.aiSettings as Record<string, unknown>).aiChatQuoteRole = invalidRole;

      const workflow = form2AppWorkflow(form, (key: string) => key);
      const chatNode = workflow.nodes.find(
        (node) => node.flowNodeType === FlowNodeTypeEnum.chatNode
      );
      expect(
        chatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatQuoteRole)?.value
      ).toBe('user');
    }
  );
});

describe('SimpleApp tool nodeId stability and secret hydration', () => {
  const createStoredSystemToolWorkflow = ({
    nodeId,
    secretCipher
  }: {
    nodeId: string;
    secretCipher: string;
  }) => {
    const form = getDefaultAppForm();
    form.selectedTools = [
      {
        id: nodeId,
        pluginId: 'systemTool-search',
        source: 'system',
        templateType: FlowNodeTemplateTypeEnum.other,
        flowNodeType: FlowNodeTypeEnum.tool,
        name: 'Search Tool',
        avatar: 'core/workflow/template/tool',
        intro: 'Search',
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            label: '',
            valueType: WorkflowIOValueTypeEnum.object,
            value: {
              type: SystemToolSecretInputTypeEnum.manual,
              value: {
                apiKey: { secret: secretCipher }
              }
            }
          }
        ],
        outputs: []
      }
    ];

    return form2AppWorkflow(form, (key: string) => key);
  };

  it('allocates a unique nodeId once for newly added tools and preserves it across updates', () => {
    const previewTool = {
      id: 'systemTool-search',
      pluginId: 'systemTool-search',
      source: 'system' as const,
      templateType: FlowNodeTemplateTypeEnum.other,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Search Tool',
      avatar: 'core/workflow/template/tool',
      intro: 'Search',
      inputs: [],
      outputs: []
    };

    const afterAdd = upsertSimpleAppSelectedTool([], previewTool);
    expect(afterAdd).toHaveLength(1);
    const allocatedNodeId = afterAdd[0].id;
    expect(allocatedNodeId).toBeTruthy();
    expect(allocatedNodeId).not.toBe('systemTool-search');
    expect(afterAdd[0].pluginId).toBe('systemTool-search');

    // Re-configuring or switching versions keeps the allocated nodeId stable
    const afterUpdate = upsertSimpleAppSelectedTool(afterAdd, {
      ...previewTool,
      id: 'systemTool-search',
      name: 'Search Tool Updated'
    });
    expect(afterUpdate).toHaveLength(1);
    expect(afterUpdate[0].id).toBe(allocatedNodeId);
    expect(afterUpdate[0].pluginId).toBe('systemTool-search');
    expect(afterUpdate[0].name).toBe('Search Tool Updated');
  });

  it('preserves stored tool nodeId on round-trip save and hydrates manual secrets from draft', async () => {
    const storedWorkflow = createStoredSystemToolWorkflow({
      nodeId: 'tool-node-saved',
      secretCipher: 'cipher-saved-v1'
    });

    const form = appWorkflow2Form({
      nodes: storedWorkflow.nodes,
      chatConfig: storedWorkflow.chatConfig
    });
    const roundTripped = form2AppWorkflow(form, (key: string) => key);

    const {
      nodes: parsedNodes = [],
      edges: parsedEdges = [],
      chatConfig: parsedChatConfig
    } = PublishAppBodySchema.parse({
      nodes: roundTripped.nodes,
      edges: roundTripped.edges,
      chatConfig: roundTripped.chatConfig
    });
    const migrated = migrateWorkflowToCurrent({
      nodes: parsedNodes,
      edges: parsedEdges,
      chatConfig: parsedChatConfig
    });
    assertWorkflowDocumentStructure(migrated);

    const storedMigrated = migrateWorkflowToCurrent({
      nodes: storedWorkflow.nodes,
      edges: storedWorkflow.edges,
      chatConfig: storedWorkflow.chatConfig
    });

    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: migrated.nodes,
        loadPreviousNodes: async () => storedMigrated.nodes,
        onUnmatchedCipher: 'reject'
      })
    ).resolves.toBe(migrated.nodes);

    const hydratedToolNode = migrated.nodes.find((node) => node.pluginId === 'systemTool-search');
    expect(hydratedToolNode?.nodeId).toBe('tool-node-saved');
    expect(
      hydratedToolNode?.inputs.find((input) => input.key === NodeInputKeyEnum.systemInputConfig)
        ?.value
    ).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {
        apiKey: { secret: 'cipher-saved-v1' }
      }
    });
  });

  it('hydrates manual secrets when restoring SimpleApp V1 after draft removed the tool', async () => {
    const v1Workflow = createStoredSystemToolWorkflow({
      nodeId: 'tool-node-v1',
      secretCipher: 'cipher-from-v1'
    });
    const currentDraftWithoutTool = form2AppWorkflow(getDefaultAppForm(), (key: string) => key);

    const restoredForm = appWorkflow2Form({
      nodes: v1Workflow.nodes,
      chatConfig: v1Workflow.chatConfig
    });
    restoredForm.chatConfig.welcomeText = 'Restored from V1';
    const submittedWorkflow = form2AppWorkflow(restoredForm, (key: string) => key);

    const {
      nodes: parsedNodes = [],
      edges: parsedEdges = [],
      chatConfig: parsedChatConfig
    } = PublishAppBodySchema.parse({
      nodes: submittedWorkflow.nodes,
      edges: submittedWorkflow.edges,
      chatConfig: submittedWorkflow.chatConfig,
      sourceVersionId: '68ad85a7463006c963799a06'
    });
    const migratedForV1 = migrateWorkflowToCurrent({
      nodes: parsedNodes,
      edges: parsedEdges,
      chatConfig: parsedChatConfig
    });
    assertWorkflowDocumentStructure(migratedForV1);

    const v1Migrated = migrateWorkflowToCurrent({
      nodes: v1Workflow.nodes,
      edges: []
    });
    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: migratedForV1.nodes,
        loadPreviousNodes: async () => v1Migrated.nodes,
        onUnmatchedCipher: 'reject'
      })
    ).resolves.toBe(migratedForV1.nodes);

    const hydratedToolNode = migratedForV1.nodes.find(
      (node) => node.pluginId === 'systemTool-search'
    );
    expect(hydratedToolNode?.nodeId).toBe('tool-node-v1');
    expect(
      hydratedToolNode?.inputs.find((input) => input.key === NodeInputKeyEnum.systemInputConfig)
        ?.value
    ).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {
        apiKey: { secret: 'cipher-from-v1' }
      }
    });

    // Without sourceVersionId (against empty draft), hydration rejects as expected
    const migratedForDraft = migrateWorkflowToCurrent({
      nodes: parsedNodes,
      edges: parsedEdges,
      chatConfig: parsedChatConfig
    });
    const draftMigrated = migrateWorkflowToCurrent({
      nodes: currentDraftWithoutTool.nodes,
      edges: []
    });
    const rejectedError: unknown = await hydrateWorkflowNodeSecrets({
      nodes: migratedForDraft.nodes,
      loadPreviousNodes: async () => draftMigrated.nodes,
      onUnmatchedCipher: 'reject'
    }).catch((err: unknown) => err);
    expect(rejectedError).toBeInstanceOf(UserConfigError);
    expect(rejectedError).toMatchObject({
      displayMessage: i18nT('app:secret_binding_error_reconfigure_required')
    });
  });

  it('allocates unique fallback nodeIds when selectedTools have reserved or duplicate ids', () => {
    const form = getDefaultAppForm();
    const baseTool = {
      pluginId: 'systemTool-search',
      source: 'system' as const,
      templateType: FlowNodeTemplateTypeEnum.other,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Search Tool',
      avatar: 'core/workflow/template/tool',
      intro: 'Search',
      inputs: [],
      outputs: []
    };
    form.selectedTools = [
      { ...baseTool, id: workflowStartNodeId },
      { ...baseTool, id: 'dup-id', pluginId: 'systemTool-a' },
      { ...baseTool, id: 'dup-id', pluginId: 'systemTool-b' }
    ];

    const workflow = form2AppWorkflow(form, (key: string) => key);
    assertWorkflowDocumentStructure(workflow);

    const toolNodes = workflow.nodes.filter((node: StoreNodeItemType) => Boolean(node.pluginId));
    expect(toolNodes).toHaveLength(3);
    expect(new Set(workflow.nodes.map((node) => node.nodeId)).size).toBe(workflow.nodes.length);
    expect(toolNodes[0].nodeId).not.toBe(workflowStartNodeId);
    expect(toolNodes[1].nodeId).toBe('dup-id');
    expect(toolNodes[2].nodeId).not.toBe('dup-id');
  });
});
