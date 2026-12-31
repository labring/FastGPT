import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  FlowNodeTemplateTypeEnum,
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { ToolCallNode } from '@fastgpt/global/core/workflow/template/system/toolCall';
import { WorkflowStart } from '@fastgpt/global/core/workflow/template/system/workflowStart';
import { userFilesInput } from '@fastgpt/global/core/workflow/template/output';
import {
  AiChatModule,
  AiChatQuoteRole,
  AiChatQuoteSettings
} from '@fastgpt/global/core/workflow/template/system/aiChat/index';
import { parseAiChatQuoteRole } from '@fastgpt/global/core/workflow/template/system/aiChat/type';
import { DatasetSearchModule } from '@fastgpt/global/core/workflow/template/system/datasetSearch';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  Input_Template_File_Link,
  Input_Template_Stream_MODE,
  Input_Template_UserChatInput
} from '@fastgpt/global/core/workflow/template/input';
import { workflowStartNodeId } from '@/web/core/app/constants';
import {
  DatasetSearchModeEnum,
  DatasetTagFilterVersionEnum
} from '@fastgpt/global/core/dataset/constants';
import { isAutoDatasetTagFilterValue } from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';
import { getAppChatConfig } from '@fastgpt/global/common/app/chat';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import {
  resolvePersistedReasoningEffort,
  splitPersistedReasoningEffort,
  stripToolInputDefaultMode
} from '@fastgpt/global/core/app/formEdit/utils';

/**
 * 标签过滤输入的控件类型取自检索节点模板：
 * 表单转图与画布模板共用同一份定义，避免自动过滤在物化后被固化为手动输入。
 */
const collectionFilterRenderTypeList = DatasetSearchModule.inputs.find(
  (input) => input.key === NodeInputKeyEnum.collectionFilterMatch
)?.renderTypeList ?? [FlowNodeInputTypeEnum.datasetTagFilter, FlowNodeInputTypeEnum.reference];

/** 将简易应用的已存工作流还原为表单；标签过滤版本沿用默认的 structured。 */
export const appWorkflow2Form = ({
  nodes,
  chatConfig
}: {
  nodes: StoreNodeItemType[];
  chatConfig: AppChatConfigType;
}) => {
  const defaultAppForm = getDefaultAppForm();
  defaultAppForm.chatConfig = getAppChatConfig({
    chatConfig,
    isPublicFetch: true
  });
  const findInputValueByKey = (inputs: FlowNodeInputItemType[], key: string) => {
    return inputs.find((item) => item.key === key)?.value;
  };

  nodes.forEach((node) => {
    if (
      node.flowNodeType === FlowNodeTypeEnum.chatNode ||
      node.flowNodeType === FlowNodeTypeEnum.toolCall
    ) {
      defaultAppForm.aiSettings.modelId = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiModelId
      );
      defaultAppForm.aiSettings.model = findInputValueByKey(node.inputs, NodeInputKeyEnum.aiModel);
      defaultAppForm.aiSettings.systemPrompt = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiSystemPrompt
      );
      defaultAppForm.aiSettings.temperature = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiChatTemperature
      );
      defaultAppForm.aiSettings.maxToken = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiChatMaxToken
      );
      defaultAppForm.aiSettings.maxHistories = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.history
      );
      defaultAppForm.aiSettings.aiChatReasoning = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiChatReasoning
      );
      const { aiChatReasoningEffort, rawAiChatReasoningEffort } = splitPersistedReasoningEffort(
        findInputValueByKey(node.inputs, NodeInputKeyEnum.aiChatReasoningEffort)
      );
      defaultAppForm.aiSettings.aiChatReasoningEffort = aiChatReasoningEffort;
      if (rawAiChatReasoningEffort !== undefined) {
        defaultAppForm.aiSettings.rawAiChatReasoningEffort = rawAiChatReasoningEffort;
      }
      defaultAppForm.aiSettings.aiChatTopP = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiChatTopP
      );
      defaultAppForm.aiSettings.aiChatStopSign = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiChatStopSign
      );
      defaultAppForm.aiSettings.aiChatResponseFormat = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiChatResponseFormat
      );
      defaultAppForm.aiSettings.aiChatJsonSchema = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiChatJsonSchema
      );
      defaultAppForm.aiSettings.useAgentSandbox = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.useAgentSandbox
      );
      defaultAppForm.aiSettings.sandboxEntrypoint = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.sandboxEntrypoint
      );
      /** @deprecated 旧简易应用可能保存了引用角色。 */
      const role = parseAiChatQuoteRole(
        findInputValueByKey(node.inputs, NodeInputKeyEnum.aiChatQuoteRole)
      );
      defaultAppForm.aiSettings.aiChatQuoteRole = role;
      if (node.flowNodeType === FlowNodeTypeEnum.chatNode) {
        // 表单已有角色字段。仅透传其余引用配置和无法识别的旧角色。
        defaultAppForm.aiSettings.rawQuoteInputs = node.inputs.filter(
          ({ key }) =>
            (!role && key === NodeInputKeyEnum.aiChatQuoteRole) ||
            key === NodeInputKeyEnum.aiChatQuoteTemplate ||
            key === NodeInputKeyEnum.aiChatQuotePrompt ||
            key === NodeInputKeyEnum.aiChatQuoteSettings
        );
      }
    } else if (node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode) {
      defaultAppForm.dataset.datasets = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSelectList
      );
      defaultAppForm.dataset.similarity = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSimilarity
      );
      defaultAppForm.dataset.limit = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetMaxTokens
      );
      defaultAppForm.dataset.searchMode =
        findInputValueByKey(node.inputs, NodeInputKeyEnum.datasetSearchMode) ||
        DatasetSearchModeEnum.embedding;
      defaultAppForm.dataset.embeddingWeight = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchEmbeddingWeight
      );
      // Rerank
      defaultAppForm.dataset.usingReRank = !!findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchUsingReRank
      );
      defaultAppForm.dataset.rerankModelId = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchRerankModelId
      );
      defaultAppForm.dataset.rerankModel = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchRerankModel
      );
      defaultAppForm.dataset.rerankWeight = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchRerankWeight
      );
      defaultAppForm.dataset.rerankCandidateNum = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchRerankCandidateNum
      );
      // Query extension
      defaultAppForm.dataset.datasetSearchUsingExtensionQuery = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchUsingExtensionQuery
      );
      defaultAppForm.dataset.datasetSearchExtensionModelId = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchExtensionModelId
      );
      defaultAppForm.dataset.datasetSearchExtensionModel = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchExtensionModel
      );
      defaultAppForm.dataset.datasetSearchExtensionBg = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.datasetSearchExtensionBg
      );
      defaultAppForm.dataset.authTmbId = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.authTmbId
      );
      defaultAppForm.dataset.collectionFilterMatch = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.collectionFilterMatch
      );
    } else if (
      node.flowNodeType === FlowNodeTypeEnum.pluginModule ||
      node.flowNodeType === FlowNodeTypeEnum.appModule ||
      node.flowNodeType === FlowNodeTypeEnum.tool ||
      node.flowNodeType === FlowNodeTypeEnum.toolSet
    ) {
      if (!node.pluginId) return;

      defaultAppForm.selectedTools.push({
        id: node.nodeId,
        pluginId: node.pluginId,
        source: node.source,
        metadataLocale: node.metadataLocale,
        isFolder: node.isFolder,
        name: node.pluginData?.name ?? node.name,
        avatar: node.pluginData?.avatar ?? node.avatar,
        intro: node.intro || '',
        flowNodeType: node.flowNodeType,
        showStatus: node.showStatus,
        version: node.version,
        inputs: node.inputs,
        outputs: node.outputs,
        templateType: FlowNodeTemplateTypeEnum.other,
        pluginData: node.pluginData,
        courseUrl: node.pluginData?.courseUrl,
        readmeUrl: node.pluginData?.readmeUrl,
        userGuide: node.pluginData?.userGuide,
        toolConfig: node.toolConfig,
        hasSystemSecret: node.hasSystemSecret,
        systemKeyCost: node.systemKeyCost
      });
    }
  });

  return defaultAppForm;
};

export type WorkflowType = {
  nodes: StoreNodeItemType[];
  edges: StoreEdgeItemType[];
};

/** 简易应用保存为工作流时固定写入 structured 标记，供工作流画布选择新版过滤编辑器。 */
export function form2AppWorkflow(
  data: AppFormEditFormType,
  t: any // i18nT
): WorkflowType & {
  chatConfig: AppChatConfigType;
} {
  const datasetNodeId = 'iKBoX2vIzETU';
  const aiChatNodeId = '7BdojPlukIQw';
  const selectedDatasets = data.dataset.datasets;
  const modelMultimodal = {
    // 表单只控制文件上传；媒体传递和链接提取统一放行，实际能力由运行时模型配置判断。
    vision: true,
    audio: true,
    video: true,
    extractFiles: true
  };

  const getModelReferenceInputs = (formData: AppFormEditFormType): FlowNodeInputItemType[] => [
    ...(formData.aiSettings.modelId !== undefined || !formData.aiSettings.model
      ? [
          {
            key: NodeInputKeyEnum.aiModelId,
            renderTypeList: [
              FlowNodeInputTypeEnum.settingLLMModel,
              FlowNodeInputTypeEnum.reference
            ],
            label: '',
            valueType: WorkflowIOValueTypeEnum.string,
            value: formData.aiSettings.modelId
          }
        ]
      : []),
    ...(formData.aiSettings.model
      ? [
          {
            key: NodeInputKeyEnum.aiModel,
            renderTypeList: [
              FlowNodeInputTypeEnum.settingLLMModel,
              FlowNodeInputTypeEnum.reference
            ],
            label: '',
            valueType: WorkflowIOValueTypeEnum.string,
            value: formData.aiSettings.model
          }
        ]
      : [])
  ];

  function workflowStartTemplate(): StoreNodeItemType {
    return {
      nodeId: workflowStartNodeId,
      name: t(WorkflowStart.name),
      intro: '',
      avatar: WorkflowStart.avatar,
      flowNodeType: WorkflowStart.flowNodeType,
      position: {
        x: 558.4082376415505,
        y: 123.72387429194112
      },
      version: WorkflowStart.version,
      inputs: WorkflowStart.inputs,
      outputs: [...WorkflowStart.outputs, userFilesInput]
    };
  }
  function aiChatTemplate(formData: AppFormEditFormType): StoreNodeItemType {
    /** @deprecated 旧简易应用可能保存了引用角色。 */
    const role = parseAiChatQuoteRole(formData.aiSettings.aiChatQuoteRole);
    const quoteInputs =
      formData.aiSettings.rawQuoteInputs ??
      (role ? [] : [{ ...AiChatQuoteSettings, value: AiChatQuoteSettings.defaultValue }]);
    return {
      nodeId: aiChatNodeId,
      name: t(AiChatModule.name),
      intro: t(AiChatModule.intro),
      avatar: AiChatModule.avatar,
      flowNodeType: AiChatModule.flowNodeType,
      showStatus: true,
      position: {
        x: 1106.3238387960757,
        y: -350.6030674683474
      },
      version: AiChatModule.version,
      inputs: [
        ...getModelReferenceInputs(formData),
        {
          key: NodeInputKeyEnum.aiChatTemperature,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          value: formData.aiSettings.temperature,
          valueType: WorkflowIOValueTypeEnum.number,
          min: 0,
          max: 10,
          step: 1
        },
        {
          key: NodeInputKeyEnum.aiChatMaxToken,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          value: formData.aiSettings.maxToken,
          valueType: WorkflowIOValueTypeEnum.number,
          min: 100,
          max: 4000,
          step: 50
        },
        {
          key: NodeInputKeyEnum.aiChatIsResponseText,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          value: true,
          valueType: WorkflowIOValueTypeEnum.boolean
        },
        ...(role ? [{ ...AiChatQuoteRole, value: role }] : []),
        ...quoteInputs,
        {
          key: NodeInputKeyEnum.aiSystemPrompt,
          renderTypeList: [FlowNodeInputTypeEnum.textarea, FlowNodeInputTypeEnum.reference],
          max: 3000,
          valueType: WorkflowIOValueTypeEnum.string,
          label: 'core.ai.Prompt',
          description: 'core.app.tip.systemPromptTip',
          placeholder: 'core.app.tip.chatNodeSystemPromptTip',
          value: formData.aiSettings.systemPrompt
        },
        {
          key: NodeInputKeyEnum.history,
          renderTypeList: [FlowNodeInputTypeEnum.numberInput, FlowNodeInputTypeEnum.reference],
          valueType: WorkflowIOValueTypeEnum.chatHistory,
          label: 'core.module.input.label.chat history',
          required: true,
          min: 0,
          max: 30,
          value: formData.aiSettings.maxHistories
        },
        {
          key: NodeInputKeyEnum.userChatInput,
          renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.textarea],
          valueType: WorkflowIOValueTypeEnum.string,
          label: i18nT('common:core.module.input.label.user question'),
          required: true,
          toolDescription: i18nT('common:core.module.input.label.user question'),
          value: [workflowStartNodeId, NodeInputKeyEnum.userChatInput]
        },
        {
          key: NodeInputKeyEnum.aiChatDatasetQuote,
          renderTypeList: [FlowNodeInputTypeEnum.settingDatasetQuotePrompt],
          label: '',
          debugLabel: i18nT('common:core.module.Dataset quote.label'),
          description: '',
          valueType: WorkflowIOValueTypeEnum.datasetQuote,
          value: selectedDatasets?.length > 0 ? [datasetNodeId, 'quoteQA'] : undefined
        },
        {
          ...Input_Template_File_Link,
          value: [[workflowStartNodeId, NodeOutputKeyEnum.userFiles]]
        },
        {
          key: NodeInputKeyEnum.aiChatVision,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: modelMultimodal.vision
        },
        {
          key: NodeInputKeyEnum.aiChatAudio,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: modelMultimodal.audio
        },
        {
          key: NodeInputKeyEnum.aiChatVideo,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: modelMultimodal.video
        },
        {
          key: NodeInputKeyEnum.aiChatExtractFiles,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: modelMultimodal.extractFiles
        },
        {
          key: NodeInputKeyEnum.aiChatReasoning,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: formData.aiSettings.aiChatReasoning
        },
        {
          key: NodeInputKeyEnum.aiChatReasoningEffort,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.string,
          value: resolvePersistedReasoningEffort(formData.aiSettings)
        },
        {
          key: NodeInputKeyEnum.aiChatTopP,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.number,
          value: formData.aiSettings.aiChatTopP
        },
        {
          key: NodeInputKeyEnum.aiChatStopSign,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.string,
          value: formData.aiSettings.aiChatStopSign
        },
        {
          key: NodeInputKeyEnum.aiChatResponseFormat,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.string,
          value: formData.aiSettings.aiChatResponseFormat
        },
        {
          key: NodeInputKeyEnum.aiChatJsonSchema,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.string,
          value: formData.aiSettings.aiChatJsonSchema
        }
      ],
      outputs: AiChatModule.outputs
    };
  }
  function datasetNodeTemplate(
    formData: AppFormEditFormType,
    question: any,
    isTool = false
  ): StoreNodeItemType {
    return {
      nodeId: datasetNodeId,
      name: t(DatasetSearchModule.name),
      intro: DatasetSearchModule.intro,
      avatar: DatasetSearchModule.avatar,
      flowNodeType: DatasetSearchModule.flowNodeType,
      showStatus: true,
      position: {
        x: 918.5901682164496,
        y: -227.11542247619582
      },
      version: DatasetSearchModule.version,
      inputs: [
        {
          key: NodeInputKeyEnum.datasetSelectList,
          renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
          label: i18nT('common:core.module.input.label.Select dataset'),
          value: selectedDatasets,
          valueType: WorkflowIOValueTypeEnum.selectDataset,
          list: [],
          required: true
        },
        {
          key: NodeInputKeyEnum.datasetSimilarity,
          renderTypeList: [FlowNodeInputTypeEnum.selectDatasetParamsModal],
          label: '',
          value: formData.dataset.similarity,
          valueType: WorkflowIOValueTypeEnum.number
        },
        {
          key: NodeInputKeyEnum.datasetMaxTokens,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          value: formData.dataset.limit,
          valueType: WorkflowIOValueTypeEnum.number
        },
        {
          key: NodeInputKeyEnum.datasetSearchMode,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.string,
          value: formData.dataset.searchMode
        },
        {
          key: NodeInputKeyEnum.datasetSearchEmbeddingWeight,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.number,
          value: formData.dataset.embeddingWeight
        },
        {
          key: NodeInputKeyEnum.datasetSearchUsingReRank,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: formData.dataset.usingReRank
        },
        ...(formData.dataset.rerankModelId !== undefined || !formData.dataset.rerankModel
          ? [
              {
                key: NodeInputKeyEnum.datasetSearchRerankModelId,
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                label: '',
                valueType: WorkflowIOValueTypeEnum.string,
                value: formData.dataset.rerankModelId
              }
            ]
          : []),
        ...(formData.dataset.rerankModel
          ? [
              {
                key: NodeInputKeyEnum.datasetSearchRerankModel,
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                label: '',
                valueType: WorkflowIOValueTypeEnum.string,
                value: formData.dataset.rerankModel
              }
            ]
          : []),
        {
          key: NodeInputKeyEnum.datasetSearchRerankWeight,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.number,
          value: formData.dataset.rerankWeight
        },
        {
          key: NodeInputKeyEnum.datasetSearchRerankCandidateNum,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.number,
          value: formData.dataset.rerankCandidateNum
        },
        {
          key: NodeInputKeyEnum.datasetSearchUsingExtensionQuery,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: formData.dataset.datasetSearchUsingExtensionQuery
        },
        ...(formData.dataset.datasetSearchExtensionModelId !== undefined ||
        !formData.dataset.datasetSearchExtensionModel
          ? [
              {
                key: NodeInputKeyEnum.datasetSearchExtensionModelId,
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                label: '',
                valueType: WorkflowIOValueTypeEnum.string,
                value: formData.dataset.datasetSearchExtensionModelId
              }
            ]
          : []),
        ...(formData.dataset.datasetSearchExtensionModel
          ? [
              {
                key: NodeInputKeyEnum.datasetSearchExtensionModel,
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                label: '',
                valueType: WorkflowIOValueTypeEnum.string,
                value: formData.dataset.datasetSearchExtensionModel
              }
            ]
          : []),
        {
          key: NodeInputKeyEnum.datasetSearchExtensionBg,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.string,
          value: formData.dataset.datasetSearchExtensionBg
        },
        {
          key: NodeInputKeyEnum.authTmbId,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.boolean,
          value: formData.dataset.authTmbId
        },
        {
          key: NodeInputKeyEnum.collectionFilterVersion,
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          label: '',
          valueType: WorkflowIOValueTypeEnum.string,
          value: DatasetTagFilterVersionEnum.structured
        },
        {
          key: NodeInputKeyEnum.collectionFilterMatch,
          renderTypeList: collectionFilterRenderTypeList,
          // 自动过滤显式写入控件类型：selectedType 缺省时会在归一化阶段被固化为手动输入，
          // 画布会同时渲染手动条件行与标签模型选择器，用户改写的手动条件还会被运行时的自动抽取忽略。
          selectedType: isAutoDatasetTagFilterValue(formData.dataset.collectionFilterMatch)
            ? FlowNodeInputTypeEnum.datasetTagFilterAuto
            : FlowNodeInputTypeEnum.datasetTagFilter,
          label: i18nT('workflow:tag_filter'),
          valueType: WorkflowIOValueTypeEnum.string,
          isPro: true,
          description: i18nT('workflow:tag_filter_description'),
          value: formData.dataset.collectionFilterMatch
        },
        // 自动过滤复用 AI 配置中的大模型：表单转图时把主模型引用显式写入标签模型槽位，
        // 稳定 ID 与旧名各占一个通道，预检与发布共用这份引用，不再从控件类型猜来源。
        ...(formData.aiSettings.modelId
          ? [
              {
                key: NodeInputKeyEnum.collectionFilterModelId,
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                label: '',
                valueType: WorkflowIOValueTypeEnum.string,
                value: formData.aiSettings.modelId
              }
            ]
          : []),
        ...(!formData.aiSettings.modelId && formData.aiSettings.model
          ? [
              {
                key: NodeInputKeyEnum.collectionFilterModel,
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                label: '',
                valueType: WorkflowIOValueTypeEnum.string,
                value: formData.aiSettings.model
              }
            ]
          : []),
        {
          ...Input_Template_UserChatInput,
          key: NodeInputKeyEnum.datasetSearchInput,
          valueType: WorkflowIOValueTypeEnum.arrayString,
          toolDescription: i18nT('workflow:content_to_search'),
          defaultToAgentGenerated: isTool,
          value: question
        }
      ],
      outputs: DatasetSearchModule.outputs
    };
  }

  // Start, AiChat
  function simpleChatTemplate(formData: AppFormEditFormType): WorkflowType {
    return {
      nodes: [aiChatTemplate(formData)],
      edges: [
        {
          source: workflowStartNodeId,
          target: aiChatNodeId,
          sourceHandle: `${workflowStartNodeId}-source-right`,
          targetHandle: `${aiChatNodeId}-target-left`
        }
      ]
    };
  }
  // Start, Dataset search, AiChat
  function datasetTemplate(formData: AppFormEditFormType): WorkflowType {
    return {
      nodes: [
        aiChatTemplate(formData),
        datasetNodeTemplate(formData, [
          [workflowStartNodeId, NodeOutputKeyEnum.userChatInput],
          [workflowStartNodeId, NodeOutputKeyEnum.userFiles]
        ])
      ],
      edges: [
        {
          source: workflowStartNodeId,
          target: datasetNodeId,
          sourceHandle: `${workflowStartNodeId}-source-right`,
          targetHandle: `${datasetNodeId}-target-left`
        },
        {
          source: datasetNodeId,
          target: aiChatNodeId,
          sourceHandle: `${datasetNodeId}-source-right`,
          targetHandle: `${aiChatNodeId}-target-left`
        }
      ]
    };
  }
  function toolTemplates(formData: AppFormEditFormType): WorkflowType {
    const normalizedSandboxEntrypoint = formData.aiSettings.sandboxEntrypoint?.trim() || undefined;

    const toolNodeId = getNanoid(6);

    // Dataset tool config
    const datasetTool: WorkflowType | null =
      selectedDatasets.length > 0
        ? {
            nodes: [datasetNodeTemplate(formData, '', true)],
            edges: [
              {
                source: toolNodeId,
                target: datasetNodeId,
                sourceHandle: 'selectedTools',
                targetHandle: 'selectedTools'
              }
            ]
          }
        : null;

    // Computed tools config
    const tools: WorkflowType[] = formData.selectedTools.map((tool, i) => {
      const nodeId = getNanoid(6);
      return {
        nodes: [
          {
            nodeId,
            pluginId: tool.pluginId,
            source: tool.source,
            metadataLocale: tool.metadataLocale,
            name: tool.name,
            intro: tool.intro,
            avatar: tool.avatar,
            flowNodeType: tool.flowNodeType,
            showStatus: tool.showStatus,
            position: {
              x: 500 + 500 * (i + 1),
              y: 545
            },
            toolConfig: tool.toolConfig,
            pluginData: tool.pluginData,
            courseUrl: tool.courseUrl,
            readmeUrl: tool.readmeUrl,
            userGuide: tool.userGuide,
            inputs: [
              // 历史或系统工作流工具可能没有显式开关；表单生成时补齐禁流配置。
              ...([FlowNodeTypeEnum.appModule, FlowNodeTypeEnum.pluginModule].includes(
                tool.flowNodeType
              ) && !tool.inputs.some((input) => input.key === NodeInputKeyEnum.forbidStream)
                ? [{ ...Input_Template_Stream_MODE, value: true }]
                : []),
              ...tool.inputs.map((input) => {
                // Special key value
                if (input.key === NodeInputKeyEnum.forbidStream) {
                  // 只改生成结果，避免污染共享工具模板及工作流编辑器的原始开关。
                  return { ...input, value: true };
                }
                // Special tool
                if (
                  tool.flowNodeType === FlowNodeTypeEnum.appModule &&
                  input.key === NodeInputKeyEnum.history
                ) {
                  return stripToolInputDefaultMode({
                    ...input,
                    value: formData.aiSettings.maxHistories
                  });
                }
                if (input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect)) {
                  input.value = [[workflowStartNodeId, NodeOutputKeyEnum.userFiles]];
                }
                return stripToolInputDefaultMode(input);
              })
            ],
            outputs: tool.outputs
          }
        ],
        edges: [
          {
            source: toolNodeId,
            target: nodeId,
            sourceHandle: 'selectedTools',
            targetHandle: 'selectedTools'
          }
        ]
      };
    });

    const config: WorkflowType = {
      nodes: [
        {
          nodeId: toolNodeId,
          name: ToolCallNode.name,
          intro: ToolCallNode.intro,
          avatar: ToolCallNode.avatar,
          flowNodeType: ToolCallNode.flowNodeType,
          showStatus: true,
          position: {
            x: 1062.1738942532802,
            y: -223.65033022650476
          },
          version: ToolCallNode.version,
          inputs: [
            ...getModelReferenceInputs(formData).map((input) => ({
              ...input,
              label: t('common:core.module.input.label.aiModel')
            })),
            {
              key: NodeInputKeyEnum.aiChatTemperature,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              value: formData.aiSettings.temperature,
              valueType: WorkflowIOValueTypeEnum.number,
              min: 0,
              max: 10,
              step: 1
            },
            {
              key: NodeInputKeyEnum.aiChatTopP,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.number,
              value: formData.aiSettings.aiChatTopP
            },
            {
              key: NodeInputKeyEnum.aiChatMaxToken,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              value: formData.aiSettings.maxToken,
              valueType: WorkflowIOValueTypeEnum.number,
              min: 100,
              max: 4000,
              step: 50
            },
            {
              key: NodeInputKeyEnum.useAgentSandbox,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: formData.aiSettings.useAgentSandbox ?? false
            },
            {
              key: NodeInputKeyEnum.sandboxEntrypoint,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.string,
              value: normalizedSandboxEntrypoint
            },
            {
              key: NodeInputKeyEnum.aiSystemPrompt,
              renderTypeList: [FlowNodeInputTypeEnum.textarea, FlowNodeInputTypeEnum.reference],
              max: 3000,
              valueType: WorkflowIOValueTypeEnum.string,
              label: t('common:core.ai.Prompt'),
              description: 'core.app.tip.systemPromptTip',
              placeholder: 'core.app.tip.chatNodeSystemPromptTip',
              value: formData.aiSettings.systemPrompt
            },
            {
              key: NodeInputKeyEnum.history,
              renderTypeList: [FlowNodeInputTypeEnum.numberInput, FlowNodeInputTypeEnum.reference],
              valueType: WorkflowIOValueTypeEnum.chatHistory,
              label: t('common:core.module.input.label.chat history'),
              required: true,
              min: 0,
              max: 30,
              value: formData.aiSettings.maxHistories
            },
            {
              ...Input_Template_File_Link,
              value: [[workflowStartNodeId, NodeOutputKeyEnum.userFiles]]
            },
            {
              key: NodeInputKeyEnum.userChatInput,
              renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.textarea],
              valueType: WorkflowIOValueTypeEnum.string,
              label: i18nT('common:core.module.input.label.user question'),
              required: true,
              value: [workflowStartNodeId, 'userChatInput']
            },
            {
              key: NodeInputKeyEnum.aiChatVision,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: modelMultimodal.vision
            },
            {
              key: NodeInputKeyEnum.aiChatAudio,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: modelMultimodal.audio
            },
            {
              key: NodeInputKeyEnum.aiChatVideo,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: modelMultimodal.video
            },
            {
              key: NodeInputKeyEnum.aiChatExtractFiles,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: modelMultimodal.extractFiles
            },
            {
              key: NodeInputKeyEnum.aiChatReasoning,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: formData.aiSettings.aiChatReasoning
            },
            {
              key: NodeInputKeyEnum.aiChatReasoningEffort,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.string,
              value: resolvePersistedReasoningEffort(formData.aiSettings)
            }
          ],
          outputs: ToolCallNode.outputs
        },
        // tool nodes
        ...(datasetTool ? datasetTool.nodes : []),
        ...tools.map((tool) => tool.nodes).flat()
      ],
      edges: [
        {
          source: workflowStartNodeId,
          target: toolNodeId,
          sourceHandle: `${workflowStartNodeId}-source-right`,
          targetHandle: `${toolNodeId}-target-left`
        },
        // tool edges
        ...(datasetTool ? datasetTool.edges : []),
        ...tools.map((tool) => tool.edges).flat()
      ]
    };

    // Add t
    config.nodes.forEach((node) => {
      node.name = t(node.name);
      node.intro = t(node.intro);

      node.inputs.forEach((input) => {
        input.label = t(input.label);
        input.description = t(input.description);
        input.toolDescription = t(input.toolDescription);
      });
    });

    return config;
  }

  const workflow = (() => {
    if (data.selectedTools.length > 0 || data.aiSettings.useAgentSandbox)
      return toolTemplates(data);
    if (selectedDatasets.length > 0) return datasetTemplate(data);
    return simpleChatTemplate(data);
  })();

  return {
    nodes: [workflowStartTemplate(), ...workflow.nodes],
    edges: workflow.edges,
    chatConfig: data.chatConfig
  };
}
