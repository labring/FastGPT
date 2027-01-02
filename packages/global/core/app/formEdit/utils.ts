import { NodeInputKeyEnum } from '../../workflow/constants';
import { FlowNodeInputTypeEnum, FlowNodeTypeEnum } from '../../workflow/node/constant';
import type { FlowNodeInputItemType } from '../../workflow/type/io';
import type { FlowNodeTemplateType } from '../../workflow/type/node';
import type { CanonicalFlowNodeInputItem } from '../../workflow/migration';
import { getSelectedInputRenderType } from '../../../common/workflow/reference';
import {
  normalizeDatasetIdList,
  normalizeDatasetSelectValue
} from '../../../common/workflow/input';
import type { AppFormEditFormType, SelectedToolItemType } from './type';
import { ReasoningEffortLevelReadSchema } from '../../ai/model/schema';
import type { ReasoningEffort } from '../../ai/llm/type';
import { AgentToolInputModeEnum } from '../tool/constants';
import { isSecretValueConfigured } from '../../../common/secret/utils';
import { SecretRefValueSchema } from '../../../common/secret/type';
import { normalizeToolInputValue } from '../tool/systemTool/codec';
import { SystemToolSecretInputTypeEnum } from '../tool/systemTool/constants';
import { isUnconfiguredSystemToolInputConfig } from '../tool/systemTool/secret';
import { isTeamPluginSource } from '../tool/utils';
import { PluginStatusEnum } from '../../plugin/type';

const formRenderTypesMap: Record<string, boolean> = {
  [FlowNodeInputTypeEnum.input]: true,
  [FlowNodeInputTypeEnum.textarea]: true,
  [FlowNodeInputTypeEnum.numberInput]: true,
  [FlowNodeInputTypeEnum.password]: true,
  [FlowNodeInputTypeEnum.switch]: true,
  [FlowNodeInputTypeEnum.select]: true,
  [FlowNodeInputTypeEnum.multipleSelect]: true,
  [FlowNodeInputTypeEnum.JSONEditor]: true,
  [FlowNodeInputTypeEnum.selectLLMModel]: true,
  [FlowNodeInputTypeEnum.selectDataset]: true,
  [FlowNodeInputTypeEnum.fileSelect]: true,
  [FlowNodeInputTypeEnum.timePointSelect]: true,
  [FlowNodeInputTypeEnum.timeRangeSelect]: true
};

const agentGeneratedDenyRenderTypes = new Set<FlowNodeInputTypeEnum>([
  FlowNodeInputTypeEnum.password,
  FlowNodeInputTypeEnum.selectLLMModel,
  FlowNodeInputTypeEnum.settingLLMModel,
  FlowNodeInputTypeEnum.hidden,
  FlowNodeInputTypeEnum.customVariable,
  FlowNodeInputTypeEnum.custom,
  FlowNodeInputTypeEnum.addInputParam,
  FlowNodeInputTypeEnum.selectApp,
  FlowNodeInputTypeEnum.selectSkill,
  FlowNodeInputTypeEnum.selectTool,
  FlowNodeInputTypeEnum.selectDataset,
  FlowNodeInputTypeEnum.selectDatasetParamsModal,
  FlowNodeInputTypeEnum.settingDatasetQuotePrompt,
  FlowNodeInputTypeEnum.datasetTagFilter,
  // off 面向第三方接口调用方，不参与 Agent 生成。
  FlowNodeInputTypeEnum.off
]);

// 工具配置不能处理依赖文件、知识库高级参数弹窗、带参数弹窗的模型配置或外部动态上下文的输入。
const unsupportedToolInputRenderTypes = new Set<FlowNodeInputTypeEnum>([
  FlowNodeInputTypeEnum.fileSelect,
  FlowNodeInputTypeEnum.selectDatasetParamsModal,
  FlowNodeInputTypeEnum.settingDatasetQuotePrompt,
  FlowNodeInputTypeEnum.settingLLMModel,
  FlowNodeInputTypeEnum.customVariable,
  FlowNodeInputTypeEnum.addInputParam
]);

type InputRenderTypeState = {
  renderTypeList?: FlowNodeInputItemType['renderTypeList'];
  selectedType?: FlowNodeInputItemType['selectedType'];
};

type SavedToolInputTypeState = InputRenderTypeState;

type ToolInputTypeState = InputRenderTypeState &
  Pick<FlowNodeInputItemType, 'key' | 'renderTypeList'>;

type ToolInputDefaultModeOptions = {
  forceDefaultMode?: boolean;
  allowUserChatInputAgentGenerated?: boolean;
};

export type NormalizeFlowNodeInputTypeOptions = {
  isTool?: boolean;
  forceDefaultMode?: boolean;
  deferDefaultSelection?: boolean;
};

const manualInputRenderTypes = new Set<FlowNodeInputTypeEnum>([
  FlowNodeInputTypeEnum.input,
  FlowNodeInputTypeEnum.textarea,
  FlowNodeInputTypeEnum.numberInput,
  FlowNodeInputTypeEnum.switch,
  FlowNodeInputTypeEnum.select,
  FlowNodeInputTypeEnum.multipleSelect,
  FlowNodeInputTypeEnum.JSONEditor,
  FlowNodeInputTypeEnum.selectLLMModel,
  FlowNodeInputTypeEnum.selectDataset,
  FlowNodeInputTypeEnum.fileSelect,
  FlowNodeInputTypeEnum.timePointSelect,
  FlowNodeInputTypeEnum.timeRangeSelect,
  FlowNodeInputTypeEnum.password
]);

/**
 * 判断工具入参当前最终类型是否为 Agent 生成。
 */
export const isAgentGeneratedToolInput = (input: InputRenderTypeState) =>
  getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.agentGenerated;

export type JsonEditorValueParseResult =
  | { success: true; value: unknown }
  | { success: false; value: string };

/** 将 JSON Editor 文本转换为原生 JSON 值；输入中的半成品保留文本供表单继续编辑。 */
export const parseJsonEditorValue = (value: unknown): JsonEditorValueParseResult => {
  if (typeof value !== 'string') return { success: true, value };

  try {
    return { success: true, value: JSON.parse(value) };
  } catch {
    return { success: false, value };
  }
};

/** 将已持久化的 JSON Editor 值转换为编辑文本；历史字符串本身就是编辑文本。 */
export const formatJsonEditorValue = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value, null, 2) ?? '';
};

/**
 * 服务端 runtime schema 的安全边界：即使持久化数据被篡改，也只允许普通可生成字段进入模型 schema。
 */
export const canInputBeAgentGenerated = (
  input: Pick<FlowNodeInputItemType, 'key' | 'canAgentGenerated'> & {
    renderTypeList?: FlowNodeInputItemType['renderTypeList'];
  }
) => {
  if (input.canAgentGenerated === false) return false;
  if (input.key === NodeInputKeyEnum.systemInputConfig) return false;
  if (input.key === NodeInputKeyEnum.forbidStream) return false;
  if (!Array.isArray(input.renderTypeList)) return false;
  return !input.renderTypeList.some((type) => agentGeneratedDenyRenderTypes.has(type));
};

/**
 * 归一当前节点输入的可选来源和默认选择。
 *
 * 所有支持 AI 生成的输入都会补充 agentGenerated；工具上下文才允许选中该类型，
 * 并在没有明确选择时按 defaultToAgentGenerated 应用默认值。
 * 最终为手动知识库选择时清理无效项，避免旧引用模式回退后仍保留引用值。
 */
export const normalizeFlowNodeInputType = <T extends CanonicalFlowNodeInputItem>(
  input: T,
  {
    isTool = false,
    forceDefaultMode = false,
    deferDefaultSelection = false
  }: NormalizeFlowNodeInputTypeOptions = {}
): T => {
  const inputRenderTypeList = input.renderTypeList ?? [];
  const recommendsAgentGenerated =
    input.defaultToAgentGenerated === true ||
    (input.defaultToAgentGenerated !== false &&
      isTool &&
      input.key === NodeInputKeyEnum.userChatInput);
  const supportsAgentGenerated = canInputBeAgentGenerated(input);
  const canUseAgentGenerated = isTool && supportsAgentGenerated;
  const renderTypeList = Array.from(
    new Set([
      ...(supportsAgentGenerated ? [FlowNodeInputTypeEnum.agentGenerated] : []),
      ...inputRenderTypeList.filter(
        (type) => supportsAgentGenerated || type !== FlowNodeInputTypeEnum.agentGenerated
      )
    ])
  );

  const savedSelectedType = forceDefaultMode ? undefined : input.selectedType;
  const shouldDefaultToAgentGenerated = canUseAgentGenerated && recommendsAgentGenerated;
  const defaultManualType = renderTypeList.find(
    (type) => type !== FlowNodeInputTypeEnum.agentGenerated
  );
  const selectedType =
    deferDefaultSelection && recommendsAgentGenerated && !savedSelectedType
      ? undefined
      : savedSelectedType &&
          renderTypeList.includes(savedSelectedType) &&
          (isTool ||
            deferDefaultSelection ||
            savedSelectedType !== FlowNodeInputTypeEnum.agentGenerated)
        ? savedSelectedType
        : shouldDefaultToAgentGenerated
          ? FlowNodeInputTypeEnum.agentGenerated
          : defaultManualType;

  return {
    ...input,
    renderTypeList,
    selectedType,
    // 未显式配置的输入继续使用原有 defaultValue，不能用空数组覆盖默认值。
    ...(selectedType === FlowNodeInputTypeEnum.selectDataset && input.value !== undefined
      ? { value: normalizeDatasetSelectValue(input.value) }
      : {})
  } as T;
};

/**
 * 判断工具入参是否存在可供开发者配置的手动输入控件。
 * reference 只表示工作流连线方式，不属于 Agent 工具配置里的手动输入。
 */
export const canInputBeManuallyConfigured = (
  input: Pick<FlowNodeInputItemType, 'renderTypeList'>
) => input.renderTypeList.some((type) => manualInputRenderTypes.has(type));

/** 父级工作流或 Agent 只展示能够由 AI 生成或具有通用手动控件的工具参数。 */
export const canInputBeConfiguredAsToolParam = (
  input: Pick<FlowNodeInputItemType, 'key' | 'renderTypeList'>
) => canInputBeAgentGenerated(input) || canInputBeManuallyConfigured(input);

const shouldUseAgentGeneratedOnly = (
  input: Pick<FlowNodeInputItemType, 'key' | 'renderTypeList'>
) =>
  input.renderTypeList.length > 0 &&
  canInputBeAgentGenerated(input) &&
  !canInputBeManuallyConfigured(input);

const getManualRenderTypeCandidates = (renderTypeList: FlowNodeInputTypeEnum[] = []) =>
  renderTypeList.filter((type) => manualInputRenderTypes.has(type));

/**
 * 取工具入参在“手动输入”下唯一使用的那个控件。
 *
 * 这里只使用 renderType 状态：已选中的手动控件优先，否则取 renderTypeList 中第一个手动控件
 * （JSON Schema 投影和节点模板都会把主控件放在第一位）。
 * 必须折叠成一个：NodeInputSelect 里 input/textarea/JSONEditor/numberInput 的菜单标题都是
 * “手动输入”，同时展示会出现同名重复项。
 *
 * 刻意不看 valueType：控件由 renderTypeList 声明，valueType 只描述值形状。
 * 例如知识库搜索的 datasetSearchInput 是 arrayString 却声明 textarea，就该渲染 textarea。
 * 没有手动候选时返回 undefined，调用方不能把它伪造成手动输入。
 */
export const getToolInputManualRenderType = (input: InputRenderTypeState) => {
  const candidates = getManualRenderTypeCandidates(input.renderTypeList);
  const selectedType = getSelectedInputRenderType(input);

  return selectedType && candidates.includes(selectedType) ? selectedType : candidates[0];
};

const getToolInputAllowedValues = (input: FlowNodeInputItemType) => {
  const selectedType = getSelectedInputRenderType(input);
  if (
    ![FlowNodeInputTypeEnum.select, FlowNodeInputTypeEnum.multipleSelect].includes(
      selectedType as FlowNodeInputTypeEnum
    )
  ) {
    return undefined;
  }

  return [
    input.list?.map((item) => item.value),
    input.enums?.map((item) => item.value),
    input.enum?.split('\n').filter(Boolean)
  ].find((values) => values && values.length > 0);
};

/**
 * 切换工作流版本时迁移输入配置。
 *
 * 按新工具定义迁移同 key 输入，保留用户标题和说明；输入类型变化时清理旧值，
 * 类型保持时仅保留新类型仍允许的枚举值，避免版本切换留下不兼容配置。
 */
export const migrateToolInputConfig = ({
  input,
  sourceInput
}: {
  input: FlowNodeInputItemType;
  sourceInput?: FlowNodeInputItemType;
}): FlowNodeInputItemType => {
  if (!sourceInput) return input;

  const getConstrainedSelectedType = (targetInput: FlowNodeInputItemType) => {
    const selectedType = getSelectedInputRenderType(targetInput);
    return selectedType && targetInput.renderTypeList.includes(selectedType)
      ? selectedType
      : targetInput.renderTypeList[0];
  };
  const sourceSelectedType = getConstrainedSelectedType(sourceInput);
  const selectedType = input.renderTypeList.includes(sourceSelectedType as FlowNodeInputTypeEnum)
    ? sourceSelectedType
    : getConstrainedSelectedType(input);
  const selectedTypeChanged = sourceSelectedType !== selectedType;

  const value = (() => {
    if (selectedTypeChanged) return undefined;

    const allowedValues = getToolInputAllowedValues({ ...input, selectedType });
    if (!allowedValues) return sourceInput.value;

    if (selectedType === FlowNodeInputTypeEnum.multipleSelect) {
      return Array.isArray(sourceInput.value)
        ? sourceInput.value.filter((item) => allowedValues.includes(item))
        : undefined;
    }

    return allowedValues.includes(sourceInput.value) ? sourceInput.value : undefined;
  })();

  return {
    ...input,
    label: sourceInput.label ?? input.label,
    description: sourceInput.description ?? input.description,
    selectedType,
    value
  };
};

/**
 * 构造工作流画布上的输入类型候选。
 * 工具模式只展示一个与 valueType 匹配的手动控件，避免多个底层控件显示成重复的“手动输入”。
 */
export const getToolInputDisplayRenderTypeList = ({
  input,
  showAgentGenerated
}: {
  input: FlowNodeInputItemType;
  showAgentGenerated: boolean;
}) => {
  if (!(showAgentGenerated && canInputBeAgentGenerated(input))) {
    return Array.from(
      new Set(input.renderTypeList.filter((type) => type !== FlowNodeInputTypeEnum.agentGenerated))
    );
  }

  const manualRenderType = getToolInputManualRenderType(input);

  return Array.from(
    new Set([
      FlowNodeInputTypeEnum.agentGenerated,
      ...(manualRenderType ? [manualRenderType] : []),
      ...input.renderTypeList.filter(
        (type) => type !== FlowNodeInputTypeEnum.agentGenerated && !manualInputRenderTypes.has(type)
      )
    ])
  );
};

export type AgentToolLegacyInputMode = 'allAgentGenerated' | 'toolDescription';

/**
 * 将 Agent 专用的 key + mode 配置合并回最新工具定义。
 * 工具定义负责控件类型和推荐默认值，mode 只表达用户最终选择的输入来源；
 * legacyDefaultMode 仅用于恢复未保存 inputs 的历史工具行为。
 */
export const initAgentToolInputType = <T extends FlowNodeInputItemType>({
  input,
  mode,
  legacyDefaultMode
}: {
  input: T;
  mode?: AgentToolInputModeEnum;
  legacyDefaultMode?: AgentToolLegacyInputMode;
}): T => {
  const inputWithoutSelection = {
    ...input,
    selectedType: undefined
  } as T;
  const shouldUseLegacyAgentGenerated =
    mode === undefined &&
    (legacyDefaultMode === 'allAgentGenerated' ||
      (legacyDefaultMode === 'toolDescription' && !!input.toolDescription));
  const shouldUseAgentGenerated =
    mode === AgentToolInputModeEnum.agentGenerated || shouldUseLegacyAgentGenerated;

  if (shouldUseAgentGenerated && canInputBeAgentGenerated(inputWithoutSelection)) {
    const renderTypeList = inputWithoutSelection.renderTypeList.includes(
      FlowNodeInputTypeEnum.agentGenerated
    )
      ? inputWithoutSelection.renderTypeList
      : [FlowNodeInputTypeEnum.agentGenerated, ...inputWithoutSelection.renderTypeList];

    return {
      ...inputWithoutSelection,
      renderTypeList,
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    };
  }

  if (mode === AgentToolInputModeEnum.manual) {
    const manualType = getToolInputManualRenderType(inputWithoutSelection);
    if (manualType) {
      // manualType 一定来自 renderTypeList，这里只需补上可切回的 agentGenerated。
      const renderTypeList = Array.from(
        new Set([
          ...(canInputBeAgentGenerated(inputWithoutSelection)
            ? [FlowNodeInputTypeEnum.agentGenerated]
            : []),
          ...inputWithoutSelection.renderTypeList
        ])
      );

      return {
        ...inputWithoutSelection,
        renderTypeList,
        selectedType: manualType
      };
    }
  }

  return initToolInputTypeByDefaultMode(inputWithoutSelection, {
    forceDefaultMode: true,
    allowUserChatInputAgentGenerated: true
  });
};

export const getAgentToolInputMode = (input: InputRenderTypeState) =>
  isAgentGeneratedToolInput(input)
    ? AgentToolInputModeEnum.agentGenerated
    : AgentToolInputModeEnum.manual;

/** 将应用内完整 NodeIO 工具投影为 Agent 持久化所需的稀疏配置。 */
export const serializeAgentTool = ({ tool }: { tool: SelectedToolItemType }) => {
  const isInvalidTool = Boolean(tool.pluginData?.error);
  const config = isInvalidTool
    ? (tool.config ?? {})
    : tool.inputs.reduce<Record<string, unknown>>((acc, input) => {
        if (
          input.key === NodeInputKeyEnum.forbidStream ||
          (tool.flowNodeType === FlowNodeTypeEnum.appModule &&
            input.key === NodeInputKeyEnum.history)
        ) {
          return acc;
        }
        acc[input.key] = input.value;
        return acc;
      }, {});

  return {
    id: tool.pluginId ?? tool.id,
    name: tool.name,
    avatar: tool.avatar,
    version: tool.version,
    ...(tool.metadataLocale !== undefined ? { metadataLocale: tool.metadataLocale } : {}),
    source: tool.source,
    toolConfig: tool.toolConfig,
    inputs: isInvalidTool
      ? tool.rawInputs
      : tool.inputs.filter(canInputBeAgentGenerated).map((input) => ({
          key: input.key,
          mode: getAgentToolInputMode(input)
        })),
    config: isInvalidTool
      ? config
      : filterToolConfiguredParams({ params: config, inputs: tool.inputs })
  };
};

/**
 * 读取当前工具配置里的最终选择。
 */
export const getSavedToolInputSelectedType = ({
  savedInput,
  defaultInput,
  allowUserChatInputAgentGenerated = false
}: {
  savedInput?: SavedToolInputTypeState;
  defaultInput: ToolInputTypeState;
  allowUserChatInputAgentGenerated?: boolean;
}) => {
  if (!savedInput) return;
  if (
    (allowUserChatInputAgentGenerated || defaultInput.key !== NodeInputKeyEnum.userChatInput) &&
    shouldUseAgentGeneratedOnly(defaultInput)
  ) {
    return FlowNodeInputTypeEnum.agentGenerated;
  }
  return savedInput.selectedType;
};

/**
 * 删除工具定义携带的默认输入方式，避免把它当成用户在配置页的最终选择持久化。
 */
export const stripToolInputDefaultMode = <T extends FlowNodeInputItemType>(
  input: T
): Omit<T, 'defaultToAgentGenerated'> => {
  const inputWithoutDefaultMode = { ...input };
  delete inputWithoutDefaultMode.defaultToAgentGenerated;
  return inputWithoutDefaultMode;
};

/**
 * 从模型返回的参数中只保留当前协议允许 Agent 生成的字段。
 * 运行时必须以用户最终选择的 selectedType 为准，避免模型覆盖开发者手动配置的参数。
 */
export const filterAgentGeneratedToolParams = ({
  params = {},
  inputs,
  additionalAllowedKeys = []
}: {
  params?: Record<string, any>;
  inputs: (Pick<FlowNodeInputItemType, 'key'> & InputRenderTypeState)[];
  additionalAllowedKeys?: string[];
}) => {
  const allowedKeys = new Set(additionalAllowedKeys);

  inputs.forEach((input) => {
    if (isAgentGeneratedToolInput(input) && canInputBeAgentGenerated(input)) {
      allowedKeys.add(input.key);
    }
  });

  return Object.fromEntries(Object.entries(params).filter(([key]) => allowedKeys.has(key)));
};

/**
 * 从开发者配置中移除最终由 Agent 生成的参数。
 * 该过滤同时用于持久化和运行时，避免存量固定值在模型未返回可选参数时继续进入工具请求。
 */
export const filterToolConfiguredParams = ({
  params = {},
  inputs
}: {
  params?: Record<string, any>;
  inputs: (Pick<FlowNodeInputItemType, 'key'> & InputRenderTypeState)[];
}) => {
  const agentGeneratedKeys = new Set(
    inputs
      .filter((input) => isAgentGeneratedToolInput(input) && canInputBeAgentGenerated(input))
      .map((input) => input.key)
  );

  return Object.fromEntries(Object.entries(params).filter(([key]) => !agentGeneratedKeys.has(key)));
};

/**
 * 工具首次加入工作流/Agent 时，将默认输入方式固化为 selectedType。
 * defaultToAgentGenerated 只表达初始化默认输入方式；toolDescription 只作为模型参数描述。
 */
export const initToolInputTypeByDefaultMode = <T extends FlowNodeInputItemType>(
  input: T,
  {
    forceDefaultMode = false,
    allowUserChatInputAgentGenerated = false
  }: ToolInputDefaultModeOptions = {}
): T => {
  const isTool = allowUserChatInputAgentGenerated || input.key !== NodeInputKeyEnum.userChatInput;
  const normalizedInput = normalizeFlowNodeInputType(input, { isTool, forceDefaultMode });

  // Agent 配置不展示 reference 等工作流专用类型；没有手动控件时只能由 Agent 生成。
  if (isTool && shouldUseAgentGeneratedOnly(normalizedInput)) {
    return {
      ...normalizedInput,
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    };
  }

  return normalizedInput;
};

export const initToolInputsTypeByDefaultMode = <T extends FlowNodeInputItemType>(
  inputs: T[],
  options?: ToolInputDefaultModeOptions
): T[] => inputs.map((input) => initToolInputTypeByDefaultMode(input, options));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 配置值是否已填写；ref 是合法绑定，对象和数组递归检查，空值不参与判定。 */
const hasConfiguredValue = (value: unknown): boolean => {
  if (value === undefined || value === null || value === '') return false;
  if (isRecord(value)) {
    if ('ref' in value) return SecretRefValueSchema.safeParse(value).success;
    return Object.values(value).some(hasConfiguredValue);
  }
  if (Array.isArray(value)) return value.some(hasConfiguredValue);
  return true;
};

/**
 * 判断开发者手动配置的工具入参是否已有有效值。
 * 节点上未显式覆盖时，工作流/工作流工具会在运行时使用 defaultValue，
 * 因而默认值同样满足工具配置校验。
 * 这里和 Agent 工具配置弹窗共用同一套判定，避免 required 字段被弹窗放行后又显示为未配置。
 */
export const isToolInputValueConfigured = ({
  input,
  value = input.value,
  hasSystemSecret,
  allowOptionalUnconfiguredSecret = false
}: {
  input: Pick<
    FlowNodeInputItemType,
    'key' | 'renderTypeList' | 'selectedType' | 'value' | 'defaultValue' | 'inputList'
  >;
  value?: FlowNodeInputItemType['value'];
  /** 传入 false 表示系统密钥未配置或已被管理员清除，绑定 type=system 应回退未激活态。 */
  hasSystemSecret?: boolean;
  /** 运行时注册场景允许仅含可选密钥字段的显式未激活工具继续暴露给模型。 */
  allowOptionalUnconfiguredSecret?: boolean;
}) => {
  const configuredValue = value ?? input.defaultValue;
  if (input.key === NodeInputKeyEnum.systemInputConfig && isRecord(configuredValue)) {
    if (isUnconfiguredSystemToolInputConfig(configuredValue)) {
      if (
        allowOptionalUnconfiguredSecret &&
        Array.isArray(input.inputList) &&
        !input.inputList.some((config) => config.required === true)
      ) {
        return true;
      }
      return false;
    }
    // 平台托管优先，旧数据残留的空 value 表不影响已激活状态；若明确无系统密钥则回到未激活。
    if (configuredValue.type === SystemToolSecretInputTypeEnum.system) {
      return hasSystemSecret !== false;
    }
    // 托管命名密钥（个人/团队共享）：静态结构校验要求存在非空 secretId，是否存在或满足版本必填项由后端列表状态进一步校验。
    if (configuredValue.type === SystemToolSecretInputTypeEnum.team) {
      return (
        typeof configuredValue.secretId === 'string' && configuredValue.secretId.trim().length > 0
      );
    }

    const configValue = configuredValue.value;
    if (!isRecord(configValue)) return false;
    if (!Array.isArray(input.inputList)) return hasConfiguredValue(configValue);

    // 引用和静态值都满足对应项；只有必填项缺少有效来源时才需要重新配置。
    return input.inputList.every(
      (config) => config.required !== true || hasConfiguredValue(configValue[config.key])
    );
  }
  // 候选控件中包含 password 不代表当前在手动密码模式；普通引用仍保存原始 tuple。
  if (getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.password) {
    return isSecretValueConfigured(
      normalizeToolInputValue({ value: configuredValue, inputType: 'secret' })
    );
  }
  if (getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.selectDataset) {
    return normalizeDatasetIdList(configuredValue).length > 0;
  }
  if (configuredValue === undefined || configuredValue === null || configuredValue === '') {
    return false;
  }

  if (input.renderTypeList.includes(FlowNodeInputTypeEnum.timeRangeSelect)) {
    return Array.isArray(configuredValue) && !!configuredValue[0] && !!configuredValue[1];
  }

  if (Array.isArray(configuredValue) && configuredValue.length === 0) return false;
  if (typeof configuredValue === 'object' && Object.keys(configuredValue).length === 0) {
    return false;
  }
  return true;
};

/**
 * 校验工具是否能够加入应用级工具列表。
 * 应用级工具支持基础表单、LLM 模型选择与知识库选择，但无法渲染知识库参数弹窗、完整模型参数弹窗等特殊输入。
 */
export const validateToolConfiguration = ({
  toolTemplate,
  canUploadFile,
  isAppTool = false
}: {
  toolTemplate: Pick<FlowNodeTemplateType, 'flowNodeType' | 'inputs'>;
  canUploadFile?: boolean;
  isAppTool?: boolean;
}): boolean => {
  // 检查文件上传配置
  const oneFileInput =
    toolTemplate.inputs.filter((input) =>
      input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect)
    ).length === 1;

  const hasValidFileInput = oneFileInput && !!canUploadFile;

  // 检查是否有无效的输入配置
  const hasInvalidInput = toolTemplate.inputs.some((input) => {
    if (isAgentGeneratedToolInput(input)) {
      return !canInputBeAgentGenerated(input);
    }

    // 引用类型但没有工具描述
    if (
      input.renderTypeList.length === 1 &&
      input.renderTypeList[0] === FlowNodeInputTypeEnum.reference &&
      !input.toolDescription
    ) {
      return true;
    }

    // 文件选择但配置无效
    if (
      isAppTool &&
      input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect) &&
      !hasValidFileInput
    ) {
      return true;
    }

    // 包含特殊输入类型
    if (
      isAppTool &&
      input.renderTypeList.some((type) => unsupportedToolInputRenderTypes.has(type))
    ) {
      return true;
    }
    return false;
  });

  if (hasInvalidInput) {
    return false;
  }

  return true;
};

export const checkNeedsUserConfiguration = (toolTemplate: {
  inputs: FlowNodeTemplateType['inputs'];
}): boolean => {
  return (
    (toolTemplate.inputs.length > 0 &&
      toolTemplate.inputs.some((input) => {
        const normalizedInput = initToolInputTypeByDefaultMode(input, {
          allowUserChatInputAgentGenerated: true
        });
        // Agent 生成字段不需要开发者配置
        if (isAgentGeneratedToolInput(normalizedInput) && canInputBeAgentGenerated(normalizedInput))
          return false;
        // 禁用流的不需要配置
        if (input.key === NodeInputKeyEnum.forbidStream) return false;
        // 历史记录不需要配置
        if (input.key === NodeInputKeyEnum.history) return false;
        // 系统输入配置需要配置
        if (input.key === NodeInputKeyEnum.systemInputConfig) return true;
        if (!canInputBeConfiguredAsToolParam(normalizedInput)) return false;

        // 检查是否包含表单类型的输入
        return normalizedInput.renderTypeList.some((type) => formRenderTypesMap[type]);
      })) ||
    false
  );
};

/**
 * 只根据完整工具输入推导配置完整性，不保存派生状态，也不判断资源是否可加载。
 * AI 生成字段不要求开发者填写；手动必填项、默认值和密钥激活沿用同一套配置规则。
 */
export const getToolConfigStatus = ({
  tool,
  allowOptionalUnconfiguredSecret = false
}: {
  tool: {
    inputs?: FlowNodeTemplateType['inputs'];
    hasSystemSecret?: boolean;
    source?: string;
  };
  allowOptionalUnconfiguredSecret?: boolean;
}): {
  needConfig: boolean;
  status: 'noConfig' | 'waitingForConfig' | 'configured';
} => {
  // 编辑详情使用完整 NodeIO；仅有持久化输入来源的快照无法推导必填项，等待详情加载后检查。
  const templateInputs = tool.inputs?.filter((input) => Array.isArray(input.renderTypeList)) ?? [];

  if (templateInputs.length === 0) {
    return {
      needConfig: false,
      status: 'noConfig'
    };
  }

  // Check if tool needs configuration
  const needsConfig = checkNeedsUserConfiguration({ inputs: templateInputs });
  if (!needsConfig) {
    return {
      needConfig: false,
      status: 'noConfig'
    };
  }

  // Find all inputs that need configuration(Only check the required items)
  const configInputs = templateInputs.filter((input) => {
    const normalizedInput = initToolInputTypeByDefaultMode(input, {
      allowUserChatInputAgentGenerated: true
    });
    if (input.key === NodeInputKeyEnum.forbidStream) return false;
    if (input.key === NodeInputKeyEnum.history) return false;
    if (input.key === NodeInputKeyEnum.systemInputConfig) return true;
    if (!canInputBeConfiguredAsToolParam(normalizedInput)) return false;
    if (isAgentGeneratedToolInput(normalizedInput) && canInputBeAgentGenerated(normalizedInput))
      return false;
    if (input.required !== true) return false;
    return normalizedInput.renderTypeList.some((type) => formRenderTypesMap[type]);
  });

  // Check if all required fields are filled
  const effectiveHasSystemSecret = isTeamPluginSource(tool.source) ? false : tool.hasSystemSecret;
  const allConfigured = configInputs.every((input) => {
    return isToolInputValueConfigured({
      input,
      hasSystemSecret: effectiveHasSystemSecret,
      allowOptionalUnconfiguredSecret
    });
  });

  return {
    needConfig: !allConfigured,
    status: allConfigured ? 'configured' : 'waitingForConfig'
  };
};

/** 先检查工具资源有效性，再推导配置完整性，供卡片、提示词和运行/发布校验共用。 */
export const getAgentToolRuntimeStatus = (
  tool: Pick<
    FlowNodeTemplateType,
    'inputs' | 'status' | 'pluginData' | 'hasSystemSecret' | 'source' | 'compatible'
  >,
  options?: { allowOptionalUnconfiguredSecret?: boolean }
) => {
  if (tool.pluginData?.error) return 'invalid';
  if (tool.compatible === false || tool.pluginData?.compatible === false) return 'incompatible';
  if ((tool.status ?? tool.pluginData?.status) === PluginStatusEnum.Offline) return 'offline';
  return getToolConfigStatus({ tool, ...options }).status;
};

/**
 * 拆解工作流节点中的思考等级：
 * - `aiChatReasoningEffort` 始终为当前版本可展示的合法等级、`null`（跟随模型默认）或 `undefined`；
 * - `rawAiChatReasoningEffort` 仅在持久化值为当前版本不认识的非空字符串（如未来等级 `'max'`）时保留原值，
 *   确保用户仅编辑其他字段或触发离开自动保存时不会静默清空。
 */
export const splitPersistedReasoningEffort = (
  rawValue: unknown
): {
  aiChatReasoningEffort: ReasoningEffort | undefined;
  rawAiChatReasoningEffort?: string;
} => {
  const aiChatReasoningEffort = ReasoningEffortLevelReadSchema.parse(rawValue);
  if (
    aiChatReasoningEffort === undefined &&
    typeof rawValue === 'string' &&
    rawValue.trim().length > 0
  ) {
    return {
      aiChatReasoningEffort: undefined,
      rawAiChatReasoningEffort: rawValue
    };
  }
  return { aiChatReasoningEffort };
};

/**
 * 解析写回工作流节点时的思考等级：
 * 用户显式设置合法等级或 `null`（跟随模型默认）时优先使用当前值；未显式修改（`undefined`）时回落到保留的原始未知等级。
 */
export const resolvePersistedReasoningEffort = (
  aiSettings: Pick<
    AppFormEditFormType['aiSettings'],
    NodeInputKeyEnum.aiChatReasoningEffort | 'rawAiChatReasoningEffort'
  >
): ReasoningEffort | string | undefined => {
  if (aiSettings.aiChatReasoningEffort !== undefined) {
    return aiSettings.aiChatReasoningEffort;
  }
  return typeof aiSettings.rawAiChatReasoningEffort === 'string' &&
    aiSettings.rawAiChatReasoningEffort.trim().length > 0
    ? aiSettings.rawAiChatReasoningEffort
    : undefined;
};

/**
 * 将简单应用编辑器表单序列化为公开导出/复制对象：
 * 若存在未改动的保留原始思考等级（如 `'max'`），恢复到公开字段 `aiChatReasoningEffort` 并剥离内部键 `rawAiChatReasoningEffort`。
 */
export const serializeAppFormForExport = (appForm: AppFormEditFormType) => {
  const {
    rawAiChatReasoningEffort,
    rawQuoteInputs: _rawQuoteInputs,
    ...publicAiSettings
  } = appForm.aiSettings;
  const exportedReasoningEffort = resolvePersistedReasoningEffort({
    aiChatReasoningEffort: publicAiSettings.aiChatReasoningEffort,
    rawAiChatReasoningEffort
  });

  return {
    ...appForm,
    aiSettings: {
      ...publicAiSettings,
      ...(exportedReasoningEffort !== undefined
        ? { [NodeInputKeyEnum.aiChatReasoningEffort]: exportedReasoningEffort }
        : {})
    }
  };
};

/** 合并模型参数配置面板提交的改动：仅当用户显式修改思考等级（合法等级或 `null`）时清除保留的原始未知等级。 */
export const mergeAiSettingsFromModal = (
  current: AppFormEditFormType['aiSettings'],
  patch: Partial<AppFormEditFormType['aiSettings']>
): AppFormEditFormType['aiSettings'] => {
  const next: AppFormEditFormType['aiSettings'] = { ...current, ...patch };
  if (patch.aiChatReasoningEffort !== undefined) {
    delete next.rawAiChatReasoningEffort;
  }
  return next;
};
