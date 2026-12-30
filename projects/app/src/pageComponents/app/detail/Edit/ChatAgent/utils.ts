import {
  AppFormEditFormV1TypeSchema,
  type SelectedAgentSkillItemType,
  type SelectedToolItemType,
  type AppFormEditFormType
} from '@fastgpt/global/core/app/formEdit/type';
import type { ScheduledTaskClientItemType } from '@fastgpt/global/core/app/scheduledTask/type';
import { isKnownAgentSkillSource } from '@fastgpt/global/core/ai/skill/utils';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import type {
  FlowNodeTemplateType,
  StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import {
  normalizeWorkflowSourceHandle,
  normalizeWorkflowTargetHandle
} from '@fastgpt/global/common/workflow/connection';
import {
  getHandleId,
  getSelectedInputRenderType,
  isWorkflowReferenceItem
} from '@fastgpt/global/common/workflow/reference';
import { WorkflowStart } from '@fastgpt/global/core/workflow/template/system/workflowStart';
import { userFilesInput } from '@fastgpt/global/core/workflow/template/output';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { workflowStartNodeId } from '@/web/core/app/constants';
import { AgentNode } from '@fastgpt/global/core/workflow/template/system/agent/index';
import {
  getDefaultAppForm,
  hasDebugToolInNodes,
  hasEnabledFileSelect
} from '@fastgpt/global/core/app/utils';
import {
  StoredSelectedDatasetSchema,
  type FlowNodeInputItemType
} from '@fastgpt/global/core/workflow/type/io';
import { getAppChatConfig } from '@fastgpt/global/common/app/chat';
import { Input_Template_File_Link } from '@fastgpt/global/core/workflow/template/input';
import {
  resolvePersistedReasoningEffort,
  serializeAgentTool,
  splitPersistedReasoningEffort,
  validateToolConfiguration
} from '@fastgpt/global/core/app/formEdit/utils';
import { getNewToolPreviewNode } from '@/web/core/app/api/tool';
import type { AppFileSelectConfigType } from '@fastgpt/global/core/app/type/config.schema';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { inheritToolInputConfig } from '../FormComponent/ToolSelector/utils';
import {
  getAgentToolSource,
  isSystemOrCommercialToolId
} from '@fastgpt/global/core/app/tool/utils';
import { parseV2RefKey } from '@fastgpt/global/core/workflow/node/agent/promptRef/protocol';
import { toLegacyToolLookup } from '@fastgpt/global/core/workflow/node/agent/promptRef/legacy';
import {
  getAgentToolIdentityKey,
  getPromptRefToolId
} from '@fastgpt/global/core/workflow/node/agent/promptRef/registry';
import {
  CanonicalSelectedAgentToolSchema,
  type CanonicalWorkflowData
} from '@fastgpt/global/core/workflow/migration/schema';
import type { TFunction } from 'next-i18next';

const agentImportToolsSchema = CanonicalSelectedAgentToolSchema.array();
const agentImportFormSchema = AppFormEditFormV1TypeSchema.pick({ aiSettings: true }).extend({
  dataset: AppFormEditFormV1TypeSchema.shape.dataset.extend({
    datasets: StoredSelectedDatasetSchema.array()
  })
});

const createAgentStartEdge = (source: string, target: string): StoreEdgeItemType => ({
  source,
  target,
  sourceHandle: getHandleId({ nodeId: source, type: 'source', key: 'right' }),
  targetHandle: getHandleId({ nodeId: target, type: 'target', key: 'left' })
});

/** 导入首版前，验证 Start 可把本轮问题传给 Agent，且 V2 编辑器能回填表单。 */
export const validateAgentImportWorkflow = (
  { nodes, edges, chatConfig }: Pick<CanonicalWorkflowData, 'nodes' | 'edges' | 'chatConfig'>,
  t: TFunction
) => {
  const start = nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.workflowStart);
  const agent = nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.agent);
  const [edge] = edges;
  if (
    nodes.length !== 2 ||
    !start ||
    !agent ||
    start.nodeId === agent.nodeId ||
    start.nodeId === VARIABLE_NODE_ID ||
    start.parentNodeId ||
    agent.parentNodeId ||
    edges.length !== 1 ||
    edge.source !== start.nodeId ||
    edge.target !== agent.nodeId
  ) {
    throw new Error(t('app:type_not_recognized'));
  }

  const executionEdge = createAgentStartEdge(start.nodeId, agent.nodeId);
  if (
    normalizeWorkflowSourceHandle(edge.sourceHandle, start) !== executionEdge.sourceHandle ||
    normalizeWorkflowTargetHandle(edge.targetHandle, agent.nodeId) !== executionEdge.targetHandle
  ) {
    throw new Error(t('app:type_not_recognized'));
  }

  // 首版直接执行导入图。Start 写入问题输出的 key，Agent 按输出 id 解析引用。
  const questionOutput = start.outputs.find(({ id }) => id === NodeOutputKeyEnum.userChatInput);
  const questionInputs = agent.inputs.filter(({ key }) => key === NodeInputKeyEnum.userChatInput);
  const [questionInput] = questionInputs;
  if (
    questionOutput?.key !== NodeOutputKeyEnum.userChatInput ||
    questionOutput.type !== FlowNodeOutputTypeEnum.static ||
    questionOutput.valueType !== WorkflowIOValueTypeEnum.string ||
    questionOutput.invalid === true ||
    questionInputs.length !== 1 ||
    getSelectedInputRenderType(questionInput) !== FlowNodeInputTypeEnum.reference ||
    questionInput.valueType !== WorkflowIOValueTypeEnum.string ||
    !isWorkflowReferenceItem(questionInput.value) ||
    questionInput.value[0] !== start.nodeId ||
    questionInput.value[1] !== questionOutput.id
  ) {
    throw new Error(t('app:type_not_recognized'));
  }

  // 通用工作流允许用变量引用工具列表，V2 表单要求静态列表。
  if (
    agent.inputs.some(
      ({ key, value }) =>
        key === NodeInputKeyEnum.selectedTools && !agentImportToolsSchema.safeParse(value).success
    )
  ) {
    throw new Error(t('app:type_not_recognized'));
  }

  // 只检验表单读取的设置。工具和知识库展示数据由目标环境按权限回填。
  const form = appWorkflow2AgentForm({ nodes, chatConfig });
  if (!agentImportFormSchema.safeParse(form).success) {
    throw new Error(t('app:type_not_recognized'));
  }

  if (hasDebugToolInNodes(nodes)) {
    throw new Error(t('app:publish_remove_debug_tool_tip'));
  }
};

/* format app nodes to edit form */
export const appWorkflow2AgentForm = ({
  nodes,
  chatConfig,
  scheduledTasks
}: {
  nodes: StoreNodeItemType[];
  chatConfig: AppChatConfigType;
  /** 载入版本的定时任务；缺省按空列表处理。 */
  scheduledTasks?: ScheduledTaskClientItemType[];
}) => {
  const defaultAppForm = getDefaultAppForm();
  defaultAppForm.scheduledTasks = scheduledTasks ?? [];
  defaultAppForm.chatConfig = getAppChatConfig({
    chatConfig,
    isPublicFetch: true
  });
  const findInputValueByKey = (inputs: FlowNodeInputItemType[], key: string) => {
    return inputs.find((item) => item.key === key)?.value;
  };

  nodes.forEach((node) => {
    const inputMap = new Map(node.inputs.map((input) => [input.key, input.value]));
    if (node.flowNodeType === FlowNodeTypeEnum.agent) {
      defaultAppForm.aiSettings.modelId = findInputValueByKey(
        node.inputs,
        NodeInputKeyEnum.aiModelId
      );
      defaultAppForm.aiSettings.model = findInputValueByKey(node.inputs, NodeInputKeyEnum.aiModel);
      defaultAppForm.aiSettings.systemPrompt = inputMap.get(NodeInputKeyEnum.aiSystemPrompt);
      defaultAppForm.aiSettings.temperature = inputMap.get(NodeInputKeyEnum.aiChatTemperature);
      defaultAppForm.aiSettings.maxHistories =
        inputMap.get(NodeInputKeyEnum.history) ?? defaultAppForm.aiSettings.maxHistories;
      defaultAppForm.aiSettings.aiChatReasoning =
        inputMap.get(NodeInputKeyEnum.aiChatReasoning) ?? true;
      const { aiChatReasoningEffort, rawAiChatReasoningEffort } = splitPersistedReasoningEffort(
        inputMap.get(NodeInputKeyEnum.aiChatReasoningEffort)
      );
      defaultAppForm.aiSettings.aiChatReasoningEffort = aiChatReasoningEffort;
      if (rawAiChatReasoningEffort !== undefined) {
        defaultAppForm.aiSettings.rawAiChatReasoningEffort = rawAiChatReasoningEffort;
      }
      defaultAppForm.aiSettings.aiChatTopP = inputMap.get(NodeInputKeyEnum.aiChatTopP);
      const useAgentSandbox = inputMap.get(NodeInputKeyEnum.useAgentSandbox);
      defaultAppForm.aiSettings.useAgentSandbox = useAgentSandbox;
      defaultAppForm.aiSettings.sandboxEntrypoint = inputMap.get(
        NodeInputKeyEnum.sandboxEntrypoint
      );

      const tools = inputMap.get(NodeInputKeyEnum.selectedTools) as SelectedToolItemType[];
      if (tools) {
        defaultAppForm.selectedTools = tools.map((tool) => ({
          ...tool,
          id: tool.pluginId ?? tool.id
        }));
      }

      // Dataset configuration
      const datasetParams = inputMap.get(NodeInputKeyEnum.datasetParams);
      if (datasetParams) {
        const parsedDatasetParams = datasetParams as AppFormEditFormType['dataset'];
        defaultAppForm.dataset = {
          ...defaultAppForm.dataset,
          ...parsedDatasetParams,
          searchMode: parsedDatasetParams.searchMode || DatasetSearchModeEnum.embedding,
          usingReRank: !!parsedDatasetParams.usingReRank
        };
      }

      // Skills configuration
      const skills = inputMap.get(NodeInputKeyEnum.skills) as
        | SelectedAgentSkillItemType[]
        | undefined;
      if (skills && skills.length > 0) {
        defaultAppForm.selectedAgentSkills = skills;
      }
    }
  });

  return defaultAppForm;
};

export type WorkflowType = {
  nodes: StoreNodeItemType[];
  edges: StoreEdgeItemType[];
};

/** 将 Agent 表单转换为工作流，并通过共用 Schema 校验和归一化知识库参数。 */
export function agentForm2AppWorkflow(
  data: AppFormEditFormType,
  t: any // i18nT
): WorkflowType & {
  chatConfig: AppChatConfigType;
} {
  const aiChatNodeId = '7BdojPlukIQw';
  const normalizedSandboxEntrypoint = data.aiSettings.sandboxEntrypoint?.trim() || undefined;
  const modelMultimodal = {
    // 表单只控制文件上传；媒体传递和链接提取统一放行，实际能力由运行时模型配置判断。
    vision: true,
    audio: true,
    video: true,
    extractFiles: true
  };
  const modelReferenceInputs: FlowNodeInputItemType[] = [
    ...(data.aiSettings.modelId !== undefined || !data.aiSettings.model
      ? [
          {
            key: NodeInputKeyEnum.aiModelId,
            renderTypeList: [FlowNodeInputTypeEnum.settingLLMModel],
            label: t('common:core.module.input.label.aiModel'),
            valueType: WorkflowIOValueTypeEnum.string,
            value: data.aiSettings.modelId
          }
        ]
      : []),
    ...(data.aiSettings.model
      ? [
          {
            key: NodeInputKeyEnum.aiModel,
            renderTypeList: [FlowNodeInputTypeEnum.settingLLMModel],
            label: t('common:core.module.input.label.aiModel'),
            valueType: WorkflowIOValueTypeEnum.string,
            value: data.aiSettings.model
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
  function agentChatTemplate(): WorkflowType {
    return {
      nodes: [
        {
          nodeId: aiChatNodeId,
          name: t(AgentNode.name),
          intro: t(AgentNode.intro),
          avatar: AgentNode.avatar,
          flowNodeType: AgentNode.flowNodeType,
          showStatus: true,
          position: {
            x: 1106.3238387960757,
            y: -350.6030674683474
          },
          version: AgentNode.version,
          inputs: [
            ...modelReferenceInputs,
            {
              key: NodeInputKeyEnum.aiSystemPrompt,
              renderTypeList: [FlowNodeInputTypeEnum.textarea, FlowNodeInputTypeEnum.reference],
              label: t('common:core.ai.Prompt'),
              valueType: WorkflowIOValueTypeEnum.string,
              value: data.aiSettings.systemPrompt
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
              value: data.aiSettings.aiChatReasoning ?? true
            },
            {
              key: NodeInputKeyEnum.aiChatReasoningEffort,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.string,
              value: resolvePersistedReasoningEffort(data.aiSettings)
            },
            {
              key: NodeInputKeyEnum.userChatInput,
              renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.textarea],
              valueType: WorkflowIOValueTypeEnum.string,
              label: i18nT('common:core.module.input.label.user question'),
              required: true,
              toolDescription: i18nT('common:core.module.input.label.user question'),
              value: [workflowStartNodeId, NodeOutputKeyEnum.userChatInput]
            },
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.hidden], // Set in the pop-up window
              label: '',
              valueType: WorkflowIOValueTypeEnum.arrayObject,
              value: data.selectedTools.map((tool) => serializeAgentTool({ tool }))
            },
            // Dataset configuration
            {
              key: NodeInputKeyEnum.datasetParams,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.object,
              value: AppFormEditFormV1TypeSchema.shape.dataset.parse({
                datasets: data.dataset.datasets,
                similarity: data.dataset.similarity,
                limit: data.dataset.limit,
                searchMode: data.dataset.searchMode,
                embeddingWeight: data.dataset.embeddingWeight,
                usingReRank: data.dataset.usingReRank,
                rerankModelId: data.dataset.rerankModelId,
                rerankModel: data.dataset.rerankModel,
                rerankWeight: data.dataset.rerankWeight,
                rerankCandidateNum: data.dataset.rerankCandidateNum,
                datasetSearchUsingExtensionQuery: data.dataset.datasetSearchUsingExtensionQuery,
                datasetSearchExtensionModelId: data.dataset.datasetSearchExtensionModelId,
                datasetSearchExtensionModel: data.dataset.datasetSearchExtensionModel,
                datasetSearchExtensionBg: data.dataset.datasetSearchExtensionBg,
                collectionFilterMatch: data.dataset.collectionFilterMatch,
                [NodeInputKeyEnum.authTmbId]: data.dataset.authTmbId
              })
            },
            // agent sandbox
            {
              key: NodeInputKeyEnum.useAgentSandbox,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: data.aiSettings.useAgentSandbox ?? false
            },
            {
              key: NodeInputKeyEnum.sandboxEntrypoint,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              label: '',
              valueType: WorkflowIOValueTypeEnum.string,
              value: normalizedSandboxEntrypoint
            },
            // Skills configuration
            ...(data.selectedAgentSkills && data.selectedAgentSkills.length > 0
              ? [
                  {
                    key: NodeInputKeyEnum.skills,
                    renderTypeList: [FlowNodeInputTypeEnum.hidden],
                    label: '',
                    valueType: WorkflowIOValueTypeEnum.arrayObject,
                    value: data.selectedAgentSkills.map(
                      ({ skillId, source, name, description, avatar }) => ({
                        skillId,
                        ...(isKnownAgentSkillSource(source) ? { source } : {}),
                        name,
                        description,
                        ...(avatar === undefined ? {} : { avatar })
                      })
                    )
                  }
                ]
              : [])
          ],
          outputs: AgentNode.outputs
        }
      ],
      edges: [createAgentStartEdge(workflowStartNodeId, aiChatNodeId)]
    };
  }

  const workflow = agentChatTemplate();

  return {
    nodes: [workflowStartTemplate(), ...workflow.nodes],
    edges: workflow.edges,
    chatConfig: data.chatConfig
  };
}

export const getEmptyAgentConfig = (t: any) => {
  const defaultAppForm = getDefaultAppForm();

  return agentForm2AppWorkflow(
    {
      aiSettings: {
        model: '',
        maxHistories: 6,
        isResponseAnswerText: true,
        aiChatReasoning: true
      },
      dataset: {
        ...defaultAppForm.dataset,
        datasets: [],
        searchMode: DatasetSearchModeEnum.embedding
      },
      selectedTools: [],
      chatConfig: {}
    },
    t
  );
};

/** 按规范工具身份键更新或头插已选工具，避免隐式 source 或旧三段式子工具 ID 导致重复或误覆盖。 */
export const upsertSelectedTool = (
  selectedTools: SelectedToolItemType[],
  tool: SelectedToolItemType
): SelectedToolItemType[] => {
  const toolKey = getAgentToolIdentityKey(tool);
  const exists = selectedTools.some((item) => getAgentToolIdentityKey(item) === toolKey);
  return exists
    ? selectedTools.map((item) => (getAgentToolIdentityKey(item) === toolKey ? tool : item))
    : [tool, ...selectedTools];
};

/** 按规范工具身份键从已选工具列表中移除目标工具。 */
export const removeSelectedTool = (
  selectedTools: SelectedToolItemType[],
  target: { id?: string; pluginId?: string; source?: string }
): SelectedToolItemType[] => {
  const targetKey = getAgentToolIdentityKey(target);
  return selectedTools.filter((item) => getAgentToolIdentityKey(item) !== targetKey);
};

export type VerifiedToolPreviewResult =
  | { status: 'missing' }
  | { status: 'existing'; tool: SelectedToolItemType }
  | { status: 'preview'; tool: FlowNodeTemplateType };

/**
 * 统一解析并校验工具预览（@ 菜单与辅助生成共用）：
 * - 非 MCP/HTTP 子工具命中已有配置时直接复用，避免重复请求；
 * - MCP/HTTP 子工具先经实时预览校验规范身份，防止已删子工具借历史回退误复用或误插入。
 */
export const resolveVerifiedToolPreview = async ({
  toolId,
  source,
  existsTools = []
}: {
  toolId: string;
  source?: string;
  existsTools?: SelectedToolItemType[];
}): Promise<VerifiedToolPreviewResult> => {
  const identityKey = getAgentToolIdentityKey({ id: toolId, source });
  const isSameTool = (tool: FlowNodeTemplateType) => getAgentToolIdentityKey(tool) === identityKey;

  const isMcpOrHttpChild =
    toolId.startsWith('mcp-') ||
    toolId.startsWith('http-') ||
    (toolId.includes('/') && !isSystemOrCommercialToolId(toolId) && !source);

  const existTool = existsTools.find(isSameTool);
  if (existTool && !isMcpOrHttpChild) {
    return { status: 'existing', tool: existTool };
  }

  const preview = await getNewToolPreviewNode({
    appId: toolId,
    source
  });
  if (
    isMcpOrHttpChild &&
    !isSameTool({ ...preview, source: getAgentToolSource(preview) ?? source })
  ) {
    return { status: 'missing' };
  }

  if (existTool) {
    return { status: 'existing', tool: existTool };
  }

  return { status: 'preview', tool: preview };
};

/** 加载辅助生成的工具，同时兼容 V2 canonicalKey 与旧格式 { id, source } / string 引用。 */
export const loadGeneratedTools = async ({
  newToolIds,
  existsTools = [],
  fileSelectConfig
}: {
  newToolIds: Array<string | { id: string; source?: string }>; // 新的，完整的 toolId
  existsTools?: SelectedToolItemType[];
  fileSelectConfig?: AppFileSelectConfigType;
}): Promise<SelectedToolItemType[]> => {
  const results = (
    await Promise.all(
      newToolIds.map<Promise<SelectedToolItemType | undefined>>(async (toolRef) => {
        const { toolId, source } = (() => {
          if (typeof toolRef === 'string') {
            const v2Ref = parseV2RefKey(toolRef);
            if (v2Ref) {
              const legacyLookup = toLegacyToolLookup(v2Ref);
              return legacyLookup
                ? { toolId: legacyLookup.appId, source: legacyLookup.source }
                : { toolId: '', source: undefined };
            }
            return { toolId: toolRef, source: undefined };
          }
          return { toolId: toolRef.id, source: toolRef.source };
        })();
        if (!toolId) return;

        const verified = await resolveVerifiedToolPreview({
          toolId,
          source,
          existsTools
        });
        if (verified.status === 'missing') return;
        if (verified.status === 'existing') {
          // 复用旧配置时补齐显式来源，保持与运行时引用一致。
          if (source === 'system' && !verified.tool.source) {
            return { ...verified.tool, source };
          }
          return verified.tool;
        }

        const tool = verified.tool;
        // 验证工具配置
        const toolValid = validateToolConfiguration({
          toolTemplate: tool,
          isAppTool: true,
          canUploadFile: hasEnabledFileSelect(fileSelectConfig)
        });
        if (!toolValid) {
          return;
        }

        const inheritedTool = inheritToolInputConfig({ tool });
        const previewToolId = getPromptRefToolId(tool);
        const resolvedToolId =
          toolId.includes('/') &&
          (previewToolId.startsWith('mcp-') || previewToolId.startsWith('http-'))
            ? previewToolId
            : toolId;

        return {
          ...inheritedTool,
          id: resolvedToolId,
          source
        };
      })
    )
  ).filter((item) => item !== undefined);

  return results;
};
