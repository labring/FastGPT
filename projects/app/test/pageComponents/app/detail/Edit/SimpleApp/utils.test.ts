import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import {
  AiChatQuoteRole,
  AiChatQuotePrompt,
  AiChatQuoteTemplate
} from '@fastgpt/global/core/workflow/template/system/aiChat';
import {
  mergeAiSettingsFromModal,
  serializeAppFormForExport
} from '@fastgpt/global/core/app/formEdit/utils';
import { PublishAppBodySchema } from '@fastgpt/global/openapi/core/app/version/api';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  appWorkflow2Form,
  form2AppWorkflow
} from '@/pageComponents/app/detail/Edit/SimpleApp/utils';
import { describe, expect, it } from 'vitest';
import { RunAppNode } from '@fastgpt/global/core/workflow/template/system/runApp';
import { Input_Template_Stream_MODE } from '@fastgpt/global/core/workflow/template/input';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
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

  it('reuses the app main model as the tag filter model of the search node', () => {
    const form = getFormWithDataset();
    form.aiSettings.modelId = 'main-model-id';

    const inputs = form2AppWorkflow(form, (key: string) => key).nodes.flatMap(
      (node) => node.inputs
    );

    expect(inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: NodeInputKeyEnum.collectionFilterModelId,
          value: 'main-model-id'
        })
      ])
    );
  });

  it('writes the legacy main model name into the tag filter model name channel', () => {
    const form = getFormWithDataset();
    form.aiSettings.model = 'legacy-model';

    const inputs = form2AppWorkflow(form, (key: string) => key).nodes.flatMap(
      (node) => node.inputs
    );

    // 旧名主模型走标签模型的旧名通道，稳定 ID 通道留空：引用不再依赖控件类型推断。
    expect(inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: NodeInputKeyEnum.collectionFilterModel,
          value: 'legacy-model'
        })
      ])
    );
    expect(
      inputs.filter((input) => input.key === NodeInputKeyEnum.collectionFilterModelId)
    ).toEqual([]);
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
          // 控件类型与检索节点模板保持一致，手动条件仍是手动控件。
          renderTypeList: ['datasetTagFilter', 'datasetTagFilterAuto', 'off', 'reference'],
          selectedType: 'datasetTagFilter',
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
      newChatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatQuoteRole)
    ).toBeUndefined();
    expect(
      newChatNode?.inputs.some(
        (input) => input.key === 'quoteTemplate' || input.key === 'quotePrompt'
      )
    ).toBe(false);
    expect(newChatNode?.inputs.find((input) => input.key === 'aiChatQuoteSettings')?.value).toEqual(
      { replyLanguage: '与问题相同的语言', showCite: true }
    );

    // 模拟存量 v4.17.5 简易应用保存了 aiChatQuoteRole: 'system'，编辑温度后重新发布。
    const legacyNodes = newWorkflow.nodes.map((node) =>
      node.flowNodeType === FlowNodeTypeEnum.chatNode
        ? {
            ...node,
            inputs: [
              ...node.inputs.filter((input) => input.key !== 'aiChatQuoteSettings'),
              { ...AiChatQuoteRole, value: 'system' },
              { ...AiChatQuoteTemplate, value: '{{q}}' },
              { ...AiChatQuotePrompt, value: '资料：{{quote}}' }
            ]
          }
        : node
    );
    const restoredForm = appWorkflow2Form({ nodes: legacyNodes, chatConfig: {} });
    expect(restoredForm.aiSettings.aiChatQuoteRole).toBe('system');

    expect(
      restoredForm.aiSettings.rawQuoteInputs?.some((input) => input.key === AiChatQuoteRole.key)
    ).toBe(false);
    expect(serializeAppFormForExport(restoredForm).aiSettings).not.toHaveProperty('rawQuoteInputs');
    restoredForm.aiSettings.temperature = 0.7;
    const republishedWorkflow = form2AppWorkflow(restoredForm, (key: string) => key);
    const republishedChatNode = republishedWorkflow.nodes.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.chatNode
    );
    expect(
      republishedChatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatQuoteRole)
        ?.value
    ).toBe('system');
    expect(republishedChatNode?.inputs.find((input) => input.key === 'quotePrompt')?.value).toBe(
      '资料：{{quote}}'
    );
    expect(republishedChatNode?.inputs.find((input) => input.key === 'quoteTemplate')?.value).toBe(
      '{{q}}'
    );
    expect(republishedChatNode?.inputs.some((input) => input.key === 'aiChatQuoteSettings')).toBe(
      false
    );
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
        chatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatQuoteRole)
      ).toBeUndefined();
    }
  );

  it('separates UI display value from preserved unknown reasoningEffort and keeps it across unrelated edits', () => {
    const baseWorkflow = form2AppWorkflow(getFormWithDataset(), (key: string) => key);
    const withReasoningEffort = (value: unknown) =>
      baseWorkflow.nodes.map((node) =>
        node.flowNodeType === FlowNodeTypeEnum.chatNode
          ? {
              ...node,
              inputs: node.inputs.map((input) =>
                input.key === NodeInputKeyEnum.aiChatReasoningEffort ? { ...input, value } : input
              )
            }
          : node
      );

    expect(
      appWorkflow2Form({ nodes: withReasoningEffort('medium'), chatConfig: {} }).aiSettings
    ).toMatchObject({ aiChatReasoningEffort: 'medium' });
    expect(
      appWorkflow2Form({ nodes: withReasoningEffort('medium'), chatConfig: {} }).aiSettings
        .rawAiChatReasoningEffort
    ).toBeUndefined();
    expect(
      appWorkflow2Form({ nodes: withReasoningEffort(null), chatConfig: {} }).aiSettings
        .aiChatReasoningEffort
    ).toBeNull();

    // 1. 未来等级 'max' 在 UI 展示位降级为 undefined，同时单独保留原始持久化值
    const restoredForm = appWorkflow2Form({ nodes: withReasoningEffort('max'), chatConfig: {} });
    expect(restoredForm.aiSettings.aiChatReasoningEffort).toBeUndefined();
    expect(restoredForm.aiSettings.rawAiChatReasoningEffort).toBe('max');

    // 2. 只编辑系统提示词并保存（含 JSON 序列化与 PublishAppBodySchema 写校验），保留原 'max'
    const editedPromptForm = {
      ...restoredForm,
      aiSettings: {
        ...restoredForm.aiSettings,
        systemPrompt: 'Updated prompt only'
      }
    };
    const savedWorkflow = form2AppWorkflow(editedPromptForm, (key: string) => key);
    const serialized = JSON.parse(
      JSON.stringify({
        nodes: savedWorkflow.nodes,
        edges: savedWorkflow.edges,
        chatConfig: savedWorkflow.chatConfig
      })
    );
    const parsedPublishBody = PublishAppBodySchema.parse(serialized);
    const publishedChatNode = parsedPublishBody.nodes?.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.chatNode
    );
    expect(
      publishedChatNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiSystemPrompt)
        ?.value
    ).toBe('Updated prompt only');
    expect(
      publishedChatNode?.inputs.find(
        (input) => input.key === NodeInputKeyEnum.aiChatReasoningEffort
      )?.value
    ).toBe('max');

    // 2b. 切换到工具调用分支（useAgentSandbox）且未改动思考等级时同样保留原 'max'
    const sandboxWorkflow = form2AppWorkflow(
      {
        ...editedPromptForm,
        aiSettings: { ...editedPromptForm.aiSettings, useAgentSandbox: true }
      },
      (key: string) => key
    );
    const toolCallNode = sandboxWorkflow.nodes.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.toolCall
    );
    expect(
      toolCallNode?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatReasoningEffort)
        ?.value
    ).toBe('max');

    // 3. 在模型参数弹窗仅修改 temperature（未触碰思考等级）时继续保留原 'max'
    const modalTempOnlyForm = {
      ...restoredForm,
      aiSettings: mergeAiSettingsFromModal(restoredForm.aiSettings, {
        temperature: 0.6,
        aiChatReasoningEffort: undefined
      })
    };
    expect(modalTempOnlyForm.aiSettings.rawAiChatReasoningEffort).toBe('max');

    // 4. 用户显式修改思考等级为 'high'（或显式选 null 跟随模型默认）时替换原值并清除保留字段
    const editedEffortForm = {
      ...restoredForm,
      aiSettings: mergeAiSettingsFromModal(restoredForm.aiSettings, {
        aiChatReasoningEffort: 'high'
      })
    };
    expect(editedEffortForm.aiSettings.rawAiChatReasoningEffort).toBeUndefined();
    const publishedHigh = PublishAppBodySchema.parse(
      JSON.parse(JSON.stringify(form2AppWorkflow(editedEffortForm, (key: string) => key)))
    );
    expect(
      publishedHigh.nodes
        ?.find((node) => node.flowNodeType === FlowNodeTypeEnum.chatNode)
        ?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatReasoningEffort)?.value
    ).toBe('high');

    const editedDefaultForm = {
      ...restoredForm,
      aiSettings: mergeAiSettingsFromModal(restoredForm.aiSettings, {
        aiChatReasoningEffort: null
      })
    };
    expect(editedDefaultForm.aiSettings.rawAiChatReasoningEffort).toBeUndefined();
    const publishedDefault = PublishAppBodySchema.parse(
      JSON.parse(JSON.stringify(form2AppWorkflow(editedDefaultForm, (key: string) => key)))
    );
    expect(
      publishedDefault.nodes
        ?.find((node) => node.flowNodeType === FlowNodeTypeEnum.chatNode)
        ?.inputs.find((input) => input.key === NodeInputKeyEnum.aiChatReasoningEffort)?.value
    ).toBeNull();
  });
});
