import {
  chatHistoryValueDesc,
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '../../../node/constant';
import { type FlowNodeTemplateType } from '../../../type/node';
import {
  WorkflowIOValueTypeEnum,
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  FlowNodeTemplateTypeEnum
} from '../../../constants';
import {
  Input_Template_SettingAiModel,
  Input_Template_Dataset_Quote,
  Input_Template_History,
  Input_Template_System_Prompt,
  Input_Template_UserChatInput,
  Input_Template_File_Link
} from '../../input';
import { i18nT } from '../../../../../common/i18n/utils';
import { Output_Template_Error_Message } from '../../output';
import { isEmptyModelValue } from '../../../../ai/model/reference';
import { AiChatQuoteSettingsSchema, DEFAULT_AI_CHAT_QUOTE_ROLE } from './type';

/** @deprecated 仅保留旧节点已有的配置。 */
export const AiChatQuoteRole = {
  key: NodeInputKeyEnum.aiChatQuoteRole,
  deprecated: true,
  renderTypeList: [FlowNodeInputTypeEnum.hidden],
  label: '',
  valueType: WorkflowIOValueTypeEnum.string,
  value: DEFAULT_AI_CHAT_QUOTE_ROLE // user or system
};
/** @deprecated 仅保留旧节点已有的配置。 */
export const AiChatQuoteTemplate = {
  key: NodeInputKeyEnum.aiChatQuoteTemplate,
  deprecated: true,
  renderTypeList: [FlowNodeInputTypeEnum.hidden],
  label: '',
  valueType: WorkflowIOValueTypeEnum.string
};
/** @deprecated 仅保留旧节点已有的配置。 */
export const AiChatQuotePrompt = {
  key: NodeInputKeyEnum.aiChatQuotePrompt,
  deprecated: true,
  renderTypeList: [FlowNodeInputTypeEnum.hidden],
  label: '',
  valueType: WorkflowIOValueTypeEnum.string
};

/** @deprecated 旧字段即使值为空，也须保留原有编辑与执行方式。 */
export const legacyQuoteKeys = [
  NodeInputKeyEnum.aiChatQuoteTemplate,
  NodeInputKeyEnum.aiChatQuotePrompt,
  NodeInputKeyEnum.aiChatQuoteRole
] as const;

/** @deprecated 旧节点兼容期间，界面和调度都以已存字段为准。 */
export const hasLegacyQuoteInputs = (inputs: readonly { key: string }[]) =>
  inputs.some(({ key }) => legacyQuoteKeys.some((legacyKey) => key === legacyKey));

export const AiChatQuoteSettings = {
  key: NodeInputKeyEnum.aiChatQuoteSettings,
  renderTypeList: [FlowNodeInputTypeEnum.hidden],
  label: '',
  valueType: WorkflowIOValueTypeEnum.object,
  defaultValue: AiChatQuoteSettingsSchema.parse({})
};

export const AiChatModule: FlowNodeTemplateType = {
  id: FlowNodeTypeEnum.chatNode,
  templateType: FlowNodeTemplateTypeEnum.ai,
  flowNodeType: FlowNodeTypeEnum.chatNode,
  showSourceHandle: true,
  showTargetHandle: true,
  avatar: 'core/workflow/template/aiChat',
  avatarLinear: 'core/workflow/template/aiChatLinear',
  colorSchema: 'blueDark',
  name: i18nT('workflow:template.ai_chat'),
  intro: i18nT('workflow:template.ai_chat_intro'),
  showStatus: true,
  isTool: true,
  courseUrl: '/guide/build/workflow/nodes/ai_chat',
  version: '4.9.7',
  catchError: false,
  inputs: [
    Input_Template_SettingAiModel,
    // --- settings modal
    {
      key: NodeInputKeyEnum.aiChatTemperature,
      renderTypeList: [FlowNodeInputTypeEnum.hidden], // Set in the pop-up window
      label: '',
      valueType: WorkflowIOValueTypeEnum.number
    },
    {
      key: NodeInputKeyEnum.aiChatMaxToken,
      renderTypeList: [FlowNodeInputTypeEnum.hidden], // Set in the pop-up window
      label: '',
      valueType: WorkflowIOValueTypeEnum.number
    },

    {
      key: NodeInputKeyEnum.aiChatIsResponseText,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      value: true,
      valueType: WorkflowIOValueTypeEnum.boolean
    },
    AiChatQuoteRole,
    AiChatQuoteTemplate,
    AiChatQuotePrompt,
    AiChatQuoteSettings,
    {
      key: NodeInputKeyEnum.aiChatVision,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: true
    },
    {
      key: NodeInputKeyEnum.aiChatAudio,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: false
    },
    {
      key: NodeInputKeyEnum.aiChatVideo,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: false
    },
    {
      key: NodeInputKeyEnum.aiChatExtractFiles,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: true
    },
    {
      key: NodeInputKeyEnum.aiChatReasoning,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: true
    },
    {
      key: NodeInputKeyEnum.aiChatReasoningEffort,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string
    },
    {
      key: NodeInputKeyEnum.aiChatTopP,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.number
    },
    {
      key: NodeInputKeyEnum.aiChatStopSign,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string
    },
    {
      key: NodeInputKeyEnum.aiChatResponseFormat,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string
    },
    {
      key: NodeInputKeyEnum.aiChatJsonSchema,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string
    },
    // settings modal ---
    Input_Template_System_Prompt,
    Input_Template_History,
    Input_Template_Dataset_Quote,
    Input_Template_File_Link,
    Input_Template_UserChatInput
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.history,
      key: NodeOutputKeyEnum.history,
      required: true,
      label: i18nT('common:core.module.output.label.New context'),
      description: i18nT('common:core.module.output.description.New context'),
      valueType: WorkflowIOValueTypeEnum.chatHistory,
      valueDesc: chatHistoryValueDesc,
      type: FlowNodeOutputTypeEnum.static
    },
    {
      id: NodeOutputKeyEnum.answerText,
      key: NodeOutputKeyEnum.answerText,
      required: true,
      label: i18nT('common:core.module.output.label.Ai response content'),
      description: i18nT('common:core.module.output.description.Ai response content'),
      valueType: WorkflowIOValueTypeEnum.string,
      type: FlowNodeOutputTypeEnum.static
    },
    {
      id: NodeOutputKeyEnum.reasoningText,
      key: NodeOutputKeyEnum.reasoningText,
      required: false,
      label: i18nT('workflow:reasoning_content'),
      valueType: WorkflowIOValueTypeEnum.string,
      type: FlowNodeOutputTypeEnum.static,
      invalid: true,
      invalidCondition: ({ inputs, llmModelMap }) => {
        const reasoningEffort = inputs.find(
          (item) => item.key === NodeInputKeyEnum.aiChatReasoningEffort
        )?.value;
        if (reasoningEffort === 'none') return true;

        const modelId = inputs.find((item) => item.key === NodeInputKeyEnum.aiModelId)?.value;
        if (!isEmptyModelValue(modelId)) {
          return typeof modelId !== 'string' || llmModelMap.byId[modelId]?.reasoning !== true;
        }
        const legacyName = inputs.find((item) => item.key === NodeInputKeyEnum.aiModel)?.value;
        return (
          typeof legacyName !== 'string' || llmModelMap.byLegacyName[legacyName]?.reasoning !== true
        );
      }
    },
    Output_Template_Error_Message
  ]
};
