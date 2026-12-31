import type { FlowNodeInputItemType, InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  createUnconfiguredSystemToolInputConfig,
  isUnconfiguredSystemToolInputConfig
} from '@fastgpt/global/core/app/tool/systemTool/secret';
import {
  UNRESOLVED_MASKED_SECRET_ERROR,
  encryptSecretValue,
  resolveClientSecretValue,
  resolveClientStoreSecretValue,
  resolveSecretValue,
  storeSecretValue
} from '../../../common/secret/utils';
import {
  StoreSecretValueTypeApiInputSchema,
  isMaskedSecretValue,
  isSecretValueConfigured,
  maskSecretValue,
  maskStoreSecretValue,
  normalizeDeclaredPasswordValue,
  parseSecretValue,
  type SecretValueReferenceResolver
} from '@fastgpt/global/common/secret/utils';
import { valueTypeFormat } from '@fastgpt/global/core/workflow/runtime/utils';
import { normalizeToolInputValue } from '@fastgpt/global/core/app/tool/systemTool/codec';
import {
  getWorkflowSecretInputKind,
  inputTypeValueTypeMap
} from '@fastgpt/global/common/workflow/input';
import {
  StoreSecretValueTypeSchema,
  type SecretValueType,
  type StoreSecretValueType
} from '@fastgpt/global/common/secret/type';
import { nodeInputIsReference } from '@fastgpt/global/common/workflow/reference';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  getAgentToolIdentityKey,
  getPromptRefToolId,
  type PromptRefTool
} from '@fastgpt/global/core/workflow/node/agent/promptRef/registry';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import type { NodeToolConfigType } from '@fastgpt/global/core/workflow/type/node';
import {
  assertHttpRequestCredentialTargetUnchanged,
  assertHttpToolEndpointUnchanged,
  assertHttpToolTargetAuthorized,
  assertMcpCredentialTargetUnchanged
} from '../httpTool/url';
import {
  AMBIGUOUS_HTTP_TOOL_MATCH_ERROR,
  assertHttpToolSetParentCredentialTargetsAuthorized,
  extractOpenApiServerPath,
  matchSavedHttpToolEntry,
  matchSavedHttpToolList,
  parseSavedHttpToolSetSecretConfig
} from './toolSetSecrets';

const TOOL_CONFIG_SECRET_KEYS = ['mcpTool', 'httpTool', 'mcpToolSet', 'httpToolSet'] as const;

/** 识别旧版单 MCP 工具节点携带的 `system_toolData` / `toolData` 凭据容器，避免影响普通业务同名参数。 */
const isLegacyMcpToolDataInput = ({
  flowNodeType,
  inputKey
}: {
  flowNodeType?: FlowNodeTypeEnum;
  inputKey: string;
}): boolean =>
  flowNodeType === FlowNodeTypeEnum.tool &&
  (inputKey === NodeInputKeyEnum.toolData || inputKey === 'toolData');

/** 仅在非已声明密码字段且确含 `headerSecret` 时视为旧版 MCP `toolData` 容器。 */
const isLegacyMcpToolDataContainer = ({
  flowNodeType,
  inputKey,
  value,
  isDeclaredPassword = false
}: {
  flowNodeType?: FlowNodeTypeEnum;
  inputKey: string;
  value: Record<string, unknown>;
  isDeclaredPassword?: boolean;
}): boolean =>
  !isDeclaredPassword &&
  isLegacyMcpToolDataInput({ flowNodeType, inputKey }) &&
  value.headerSecret !== undefined &&
  value.headerSecret !== null;

type ParsedLegacyMcpHeaderSecret =
  | { kind: 'single'; value: SecretValueType }
  | { kind: 'map'; value: StoreSecretValueType };

const parseLegacyMcpHeaderSecret = (
  headerSecret: unknown
): ParsedLegacyMcpHeaderSecret | undefined => {
  const single = parseSecretValue(headerSecret);
  if (single) {
    return { kind: 'single', value: single };
  }
  if (!isPlainRecord(headerSecret)) return undefined;
  const map = StoreSecretValueTypeApiInputSchema.safeParse(headerSecret);
  if (map.success) {
    return { kind: 'map', value: map.data };
  }
  return undefined;
};

const FLOW_NODE_TYPE_LIST = Object.values(FlowNodeTypeEnum);
const parseFlowNodeType = (value: unknown): FlowNodeTypeEnum => {
  if (typeof value === 'string') {
    for (const candidate of FLOW_NODE_TYPE_LIST) {
      if (candidate === value) return candidate;
    }
  }
  return FlowNodeTypeEnum.tool;
};

/**
 * 保护工具专用配置中的鉴权头，包括工具集与历史子工具的配置。
 * 密文和引用保持不变；无法识别的历史鉴权数据不向外返回，普通业务字段不参与处理。
 */
export const formatToolConfigHeaderSecrets = (toolConfig: unknown) => {
  if (!isPlainRecord(toolConfig)) return;

  const formatHeaders = (value: unknown) => {
    if (!isPlainRecord(value) || value.headerSecret === undefined || value.headerSecret === null)
      return;
    const parsed = StoreSecretValueTypeSchema.safeParse(value.headerSecret);
    if (parsed.success) {
      value.headerSecret = storeSecretValue(parsed.data);
    } else {
      delete value.headerSecret;
    }
  };

  TOOL_CONFIG_SECRET_KEYS.forEach((key) => {
    const tool = toolConfig[key];
    formatHeaders(tool);
    if (isPlainRecord(tool) && Array.isArray(tool.toolList)) {
      tool.toolList.forEach(formatHeaders);
    }
  });
};

/** 将工具配置中的鉴权头脱敏为占位标记，禁止把密文或明文返回给编辑态客户端。 */
const maskToolConfigHeaderSecrets = (toolConfig: unknown) => {
  if (!isPlainRecord(toolConfig)) return;

  const maskHeaders = (value: unknown) => {
    if (!isPlainRecord(value) || value.headerSecret === undefined || value.headerSecret === null)
      return;
    const parsed = StoreSecretValueTypeSchema.safeParse(value.headerSecret);
    if (parsed.success) {
      value.headerSecret = maskStoreSecretValue(parsed.data);
    } else {
      delete value.headerSecret;
    }
  };

  TOOL_CONFIG_SECRET_KEYS.forEach((key) => {
    const tool = toolConfig[key];
    maskHeaders(tool);
    if (isPlainRecord(tool) && Array.isArray(tool.toolList)) {
      tool.toolList.forEach(maskHeaders);
    }
  });
};

const omitHeaderSecret = <T extends Record<string, unknown>>(value: T): T => {
  if (!('headerSecret' in value)) return value;
  const next = { ...value };
  delete next.headerSecret;
  return next;
};

const formatLegacyMcpToolDataValue = (value: Record<string, unknown>): Record<string, unknown> => {
  if (value.headerSecret === undefined || value.headerSecret === null) {
    return value;
  }
  const parsed = parseLegacyMcpHeaderSecret(value.headerSecret);
  if (!parsed) {
    return omitHeaderSecret(value);
  }
  return {
    ...value,
    headerSecret:
      parsed.kind === 'single' ? encryptSecretValue(parsed.value) : storeSecretValue(parsed.value)
  };
};

const maskLegacyMcpToolDataValue = (value: Record<string, unknown>): Record<string, unknown> => {
  if (value.headerSecret === undefined || value.headerSecret === null) {
    return value;
  }
  const parsed = parseLegacyMcpHeaderSecret(value.headerSecret);
  if (!parsed) {
    return omitHeaderSecret(value);
  }
  return {
    ...value,
    headerSecret:
      parsed.kind === 'single' ? maskSecretValue(parsed.value) : maskStoreSecretValue(parsed.value)
  };
};

const stripToolSetHeaderSecrets = <T extends Record<string, unknown>>(value: T): T => {
  const next = omitHeaderSecret(value);
  if (!Array.isArray(next.toolList)) return next;
  return {
    ...next,
    toolList: next.toolList.map((item) => (isPlainRecord(item) ? omitHeaderSecret(item) : item))
  };
};

/** 面向只读预览接口剥离工具配置中的所有内联鉴权头，不修改调用方入参。 */
const stripToolConfigHeaderSecrets = (
  toolConfig?: NodeToolConfigType
): NodeToolConfigType | undefined => {
  if (!toolConfig) return toolConfig;

  const nextConfig: NodeToolConfigType = { ...toolConfig };
  if (toolConfig.mcpTool) {
    nextConfig.mcpTool = omitHeaderSecret(toolConfig.mcpTool);
  }
  if (toolConfig.httpTool) {
    nextConfig.httpTool = omitHeaderSecret(toolConfig.httpTool);
  }
  if (toolConfig.mcpToolSet) {
    nextConfig.mcpToolSet = stripToolSetHeaderSecrets(toolConfig.mcpToolSet);
  }
  if (toolConfig.httpToolSet) {
    nextConfig.httpToolSet = stripToolSetHeaderSecrets(toolConfig.httpToolSet);
  }
  return nextConfig;
};

/** 面向只读预览和对话初始化剥离输入列表中的密码默认值及凭据容器，不修改原数组。 */
export const stripClientSecretInputs = <
  T extends Pick<FlowNodeInputItemType, 'key' | 'value' | 'defaultValue' | 'renderTypeList'>
>({
  inputs,
  flowNodeType
}: {
  inputs: T[];
  flowNodeType?: FlowNodeTypeEnum;
}): T[] => {
  return inputs.map((input) => {
    const secretInputKind = flowNodeType
      ? getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key })
      : undefined;
    const isPassword = Boolean(input.renderTypeList?.includes(FlowNodeInputTypeEnum.password));

    if (!isPassword && !secretInputKind) {
      if (isLegacyMcpToolDataInput({ flowNodeType, inputKey: input.key })) {
        const hasValueHeader = isPlainRecord(input.value) && 'headerSecret' in input.value;
        const hasDefaultHeader =
          isPlainRecord(input.defaultValue) && 'headerSecret' in input.defaultValue;
        if (!hasValueHeader && !hasDefaultHeader) {
          return input;
        }
        return {
          ...input,
          ...(hasValueHeader && isPlainRecord(input.value)
            ? { value: omitHeaderSecret(input.value) }
            : {}),
          ...(hasDefaultHeader && isPlainRecord(input.defaultValue)
            ? { defaultValue: omitHeaderSecret(input.defaultValue) }
            : {})
        };
      }
      return input;
    }

    const next = { ...input };
    delete next.value;
    if (isPassword) {
      delete next.defaultValue;
    }
    return next;
  });
};

/** 面向只读预览节点统一剥离输入凭据和内联工具鉴权头。 */
export const stripClientPreviewSecrets = <
  T extends {
    flowNodeType: FlowNodeTypeEnum;
    inputs: FlowNodeInputItemType[];
    toolConfig?: NodeToolConfigType;
  }
>(
  preview: T
): T => ({
  ...preview,
  inputs: stripClientSecretInputs({
    inputs: preview.inputs,
    flowNodeType: preview.flowNodeType
  }),
  ...(preview.toolConfig !== undefined
    ? { toolConfig: stripToolConfigHeaderSecrets(preview.toolConfig) }
    : {})
});

/** 面向只读对话初始化剥离 chatConfig 中密码变量的静态默认值。 */
export const stripChatConfigSecretsForPreview = <T extends AppChatConfigType | undefined>(
  chatConfig: T
): T => {
  if (!chatConfig?.variables?.length) return chatConfig;

  return {
    ...chatConfig,
    variables: chatConfig.variables.map((variable) => {
      if (variable.type !== VariableInputEnum.password || variable.defaultValue === undefined) {
        return variable;
      }
      const next = { ...variable };
      delete next.defaultValue;
      return next;
    })
  };
};

/** 面向编辑态详情脱敏 chatConfig 中密码变量的静态默认值，禁止回传密文或明文。 */
export const maskChatConfigSecretsForDetail = <T extends AppChatConfigType | undefined>(
  chatConfig: T
): T => {
  if (!chatConfig?.variables?.length) return chatConfig;

  return {
    ...chatConfig,
    variables: chatConfig.variables.map((variable) => {
      if (variable.type !== VariableInputEnum.password || variable.defaultValue === undefined) {
        return variable;
      }
      const normalizedDefault = normalizeDeclaredPasswordValue(variable.defaultValue);
      const parsed = parseSecretValue(normalizedDefault);
      if (parsed) {
        return {
          ...variable,
          defaultValue: maskSecretValue(parsed)
        };
      }
      return variable;
    })
  };
};

/** 解析系统工具手工输入；未配置的静态项省略，显式 0/false 和引用结果保留。 */
export const resolveToolInputValues = ({
  value,
  inputList,
  resolveReference
}: {
  value?: Record<string, unknown>;
  inputList?: InputConfigType[];
  resolveReference?: SecretValueReferenceResolver;
}) => {
  if (!value) return value;

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, rawValue]) => {
      if (rawValue === undefined || rawValue === null) return [];
      const input = inputList?.find((item) => item.key === key);
      const secretValue = input
        ? normalizeToolInputValue({ value: rawValue, inputType: input.inputType })
        : parseSecretValue(rawValue);
      // 在解析引用前判断来源是否已配置，避免空静态项覆盖默认值，也保留有效引用的空结果。
      if (secretValue && 'value' in secretValue && secretValue.value === '') return [];
      if (secretValue && !('value' in secretValue) && !isSecretValueConfigured(secretValue))
        return [];
      const resolvedValue = resolveSecretValue({
        value:
          secretValue && 'value' in secretValue && typeof secretValue.value !== 'string'
            ? secretValue.value
            : (secretValue ?? rawValue),
        resolveReference
      });
      if (!input) return [[key, resolvedValue]];

      const valueType = inputTypeValueTypeMap[input.inputType];
      if (resolvedValue !== null && typeof resolvedValue === 'object') {
        throw new Error(`System tool input ${key} must resolve to a scalar`);
      }

      const valueForFormatting =
        input.inputType === 'switch' && (resolvedValue === 'true' || resolvedValue === 'false')
          ? resolvedValue === 'true'
          : resolvedValue;

      return [[key, valueTypeFormat({ value: valueForFormatting, valueType })]];
    })
  );
};

/**
 * 格式化工具输入中的敏感值。
 * 保存和详情读取都经过这里，确保 Agent 嵌套工具与普通工具使用一致的密钥规则。
 * 系统容器必须匹配节点类型和系统 key，普通业务中的同名参数保持原样。
 */
export const formatToolInputSecrets = ({
  inputs,
  flowNodeType
}: {
  inputs: Pick<
    FlowNodeInputItemType,
    'key' | 'value' | 'defaultValue' | 'renderTypeList' | 'inputList'
  >[];
  flowNodeType: FlowNodeTypeEnum;
}) => {
  inputs.forEach((input) => {
    const secretInputKind = getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key });
    if (
      secretInputKind === 'systemConfig' &&
      typeof input.value === 'object' &&
      input.value !== null
    ) {
      if (isUnconfiguredSystemToolInputConfig(input.value)) {
        input.value = createUnconfiguredSystemToolInputConfig();
      } else if (input.value.type === SystemToolSecretInputTypeEnum.team) {
        delete input.value.value;
        if (typeof input.value.secretId === 'string') {
          input.value.secretId = input.value.secretId.trim();
        }
      } else if (input.value.type !== SystemToolSecretInputTypeEnum.manual) {
        delete input.value.value;
        delete input.value.secretId;
      } else {
        delete input.value.secretId;
        if (
          input.value.value &&
          typeof input.value.value === 'object' &&
          !Array.isArray(input.value.value)
        ) {
          input.inputList?.forEach((inputItem) => {
            if (inputItem.inputType !== 'secret') return;
            const value = input.value.value?.[inputItem.key];
            input.value.value[inputItem.key] = encryptSecretValue(value);
          });
        }
      }
    }

    if (secretInputKind === 'headers' && typeof input.value === 'object' && input.value !== null) {
      input.value = storeSecretValue(input.value);
    }

    const isPassword = Boolean(input.renderTypeList?.includes(FlowNodeInputTypeEnum.password));

    if (
      isPlainRecord(input.value) &&
      isLegacyMcpToolDataContainer({
        flowNodeType,
        inputKey: input.key,
        value: input.value,
        isDeclaredPassword: isPassword
      })
    ) {
      input.value = formatLegacyMcpToolDataValue(input.value);
    }

    if (isPassword) {
      const normalizedVal = normalizeDeclaredPasswordValue(input.value);
      const parsedVal = parseSecretValue(normalizedVal);
      if (parsedVal) {
        input.value = encryptSecretValue(parsedVal);
      }
      if (input.defaultValue !== undefined) {
        const normalizedDefault = normalizeDeclaredPasswordValue(input.defaultValue);
        const parsedDefault = parseSecretValue(normalizedDefault);
        if (parsedDefault) {
          input.defaultValue = encryptSecretValue(parsedDefault);
        }
      }
    }
  });
};

/** 持久化前加密 chatConfig 中密码变量的静态默认值，保留引用与空值。 */
export const formatChatConfigSecrets = (chatConfig?: AppChatConfigType): void => {
  if (!chatConfig?.variables?.length) return;

  chatConfig.variables.forEach((variable) => {
    if (variable.type !== VariableInputEnum.password || variable.defaultValue === undefined) {
      return;
    }
    const parsed = parseSecretValue(normalizeDeclaredPasswordValue(variable.defaultValue));
    if (parsed) {
      variable.defaultValue = encryptSecretValue(parsed);
    }
  });
};

const FLOW_NODE_INPUT_TYPE_SET = new Set<string>(Object.values(FlowNodeInputTypeEnum));
const isFlowNodeInputType = (value: unknown): value is FlowNodeInputTypeEnum =>
  typeof value === 'string' && FLOW_NODE_INPUT_TYPE_SET.has(value);

type SecretMaskInputConfigItem = {
  key: string;
  inputType: string;
};

type SecretMaskInput = {
  key: string;
  value?: unknown;
  defaultValue?: unknown;
  renderTypeList?: readonly FlowNodeInputTypeEnum[];
  selectedType?: FlowNodeInputTypeEnum;
  inputList?: readonly SecretMaskInputConfigItem[];
};

const isSecretMaskInputConfigItem = (value: unknown): value is SecretMaskInputConfigItem =>
  isPlainRecord(value) && typeof value.key === 'string' && typeof value.inputType === 'string';

const isSecretMaskInput = (value: unknown): value is SecretMaskInput =>
  isPlainRecord(value) &&
  typeof value.key === 'string' &&
  (value.renderTypeList === undefined ||
    (Array.isArray(value.renderTypeList) && value.renderTypeList.every(isFlowNodeInputType))) &&
  (value.selectedType === undefined || isFlowNodeInputType(value.selectedType)) &&
  (value.inputList === undefined ||
    (Array.isArray(value.inputList) && value.inputList.every(isSecretMaskInputConfigItem)));

const toSecretMaskInputs = (items: unknown): SecretMaskInput[] | undefined =>
  Array.isArray(items) ? items.filter(isSecretMaskInput) : undefined;

type SecretInspectableNode = {
  nodeId: string;
  flowNodeType: FlowNodeTypeEnum;
  inputs?: SecretMaskInput[];
  toolConfig?: unknown;
};

const maskSystemInputConfigValue = ({
  value,
  inputList
}: {
  value: unknown;
  inputList?: readonly SecretMaskInputConfigItem[];
}): unknown => {
  if (!isPlainRecord(value)) return value;
  if (isUnconfiguredSystemToolInputConfig(value)) {
    return createUnconfiguredSystemToolInputConfig();
  }
  if (value.type === SystemToolSecretInputTypeEnum.team) {
    const next = { ...value };
    delete next.value;
    if (typeof next.secretId === 'string') {
      next.secretId = next.secretId.trim();
    }
    return next;
  }
  if (value.type !== SystemToolSecretInputTypeEnum.manual) {
    const next = { ...value };
    delete next.value;
    delete next.secretId;
    return next;
  }

  const next = { ...value };
  delete next.secretId;
  if (isPlainRecord(value.value)) {
    const hasSchema = Array.isArray(inputList);
    const secretKeys = new Set(
      (inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key)
    );
    const nextValues: Record<string, unknown> = { ...value.value };
    Object.entries(value.value).forEach(([key, fieldValue]) => {
      const parsed = parseSecretValue(fieldValue);
      // 缺少 schema 时（如未解析/失效的 Agent 子工具）按 fail-closed 脱敏所有静态凭据包装（含明文与密文）。
      const shouldMask = hasSchema
        ? secretKeys.has(key) || (parsed !== undefined && 'secret' in parsed)
        : parsed !== undefined && !('ref' in parsed);
      if (shouldMask) {
        nextValues[key] = maskSecretValue(
          secretKeys.has(key) ? normalizeDeclaredPasswordValue(fieldValue) : fieldValue
        );
      }
    });
    next.value = nextValues;
  }
  return next;
};

/** 面向编辑态详情脱敏节点输入中的所有静态凭据，禁止向客户端回传真实密文或明文。 */
export const maskToolInputSecrets = ({
  inputs,
  flowNodeType
}: {
  inputs: SecretMaskInput[];
  flowNodeType: FlowNodeTypeEnum;
}) => {
  inputs.forEach((input) => {
    const secretInputKind = getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key });
    if (secretInputKind === 'systemConfig' && isPlainRecord(input.value)) {
      input.value = maskSystemInputConfigValue({
        value: input.value,
        inputList: input.inputList
      });
    }

    if (secretInputKind === 'headers' && isPlainRecord(input.value)) {
      const parsed = StoreSecretValueTypeSchema.safeParse(input.value);
      input.value = parsed.success ? maskStoreSecretValue(parsed.data) : {};
    }

    const isPassword = Boolean(input.renderTypeList?.includes(FlowNodeInputTypeEnum.password));

    if (
      isPlainRecord(input.value) &&
      isLegacyMcpToolDataContainer({
        flowNodeType,
        inputKey: input.key,
        value: input.value,
        isDeclaredPassword: isPassword
      })
    ) {
      input.value = maskLegacyMcpToolDataValue(input.value);
    }

    if (isPassword) {
      input.value = maskSecretValue(normalizeDeclaredPasswordValue(input.value));
      if (input.defaultValue !== undefined) {
        input.defaultValue = maskSecretValue(normalizeDeclaredPasswordValue(input.defaultValue));
      }
    }
  });
};

const maskAgentSelectedToolConfig = ({
  config,
  flowNodeType,
  inputList,
  passwordKeys
}: {
  config: unknown;
  flowNodeType?: FlowNodeTypeEnum;
  inputList?: readonly SecretMaskInputConfigItem[];
  passwordKeys?: ReadonlySet<string>;
}) => {
  if (!isPlainRecord(config)) return;

  Object.entries(config).forEach(([key, val]) => {
    if (key === NodeInputKeyEnum.systemInputConfig && isPlainRecord(val)) {
      config[key] = maskSystemInputConfigValue({ value: val, inputList });
      return;
    }
    if (
      isPlainRecord(val) &&
      isLegacyMcpToolDataContainer({
        flowNodeType,
        inputKey: key,
        value: val,
        isDeclaredPassword: Boolean(passwordKeys?.has(key))
      })
    ) {
      config[key] = maskLegacyMcpToolDataValue(val);
      return;
    }
    const normalized = passwordKeys?.has(key) ? normalizeDeclaredPasswordValue(val) : val;
    const parsed = parseSecretValue(normalized);
    if (parsed && !('ref' in parsed)) {
      config[key] = maskSecretValue(parsed);
    }
  });
};

/** 面向编辑态详情脱敏整份工作流节点中的全部凭据（节点输入、Agent 子工具与 toolConfig）。 */
export const maskWorkflowNodesSecretsForDetail = (nodes: SecretInspectableNode[]) => {
  nodes.forEach((node) => {
    if (Array.isArray(node.inputs)) {
      maskToolInputSecrets({ inputs: node.inputs, flowNodeType: node.flowNodeType });

      if (node.flowNodeType === FlowNodeTypeEnum.agent) {
        const selectedTools = node.inputs.find(
          (input) => input.key === NodeInputKeyEnum.selectedTools
        );
        if (
          selectedTools &&
          !nodeInputIsReference(selectedTools) &&
          Array.isArray(selectedTools.value)
        ) {
          selectedTools.value.forEach((tool) => {
            if (!isPlainRecord(tool)) return;
            const toolFlowNodeType = parseFlowNodeType(tool.flowNodeType);
            maskToolConfigHeaderSecrets(tool.toolConfig);
            const toolInputs = toSecretMaskInputs(tool.inputs);
            if (toolInputs) {
              maskToolInputSecrets({
                inputs: toolInputs,
                flowNodeType: toolFlowNodeType
              });
            }
            const toolRawInputs = toSecretMaskInputs(tool.rawInputs);
            if (toolRawInputs) {
              maskToolInputSecrets({
                inputs: toolRawInputs,
                flowNodeType: toolFlowNodeType
              });
            }
            const systemConfigInput = toolInputs?.find(
              (item) => item.key === NodeInputKeyEnum.systemInputConfig
            );
            const passwordKeys = new Set(
              (toolInputs ?? [])
                .filter((item) => item.renderTypeList?.includes(FlowNodeInputTypeEnum.password))
                .map((item) => item.key)
            );
            maskAgentSelectedToolConfig({
              config: tool.config,
              flowNodeType: toolFlowNodeType,
              inputList: systemConfigInput?.inputList,
              passwordKeys
            });
          });
        }
      }
    }

    maskToolConfigHeaderSecrets(node.toolConfig);
  });
};

export const getAgentToolPreviewKey = (nodeId: string, toolIndex: number) =>
  `${nodeId}:${toolIndex}`;

export type AgentToolSecretPreview = {
  flowNodeType?: FlowNodeTypeEnum;
  inputs: readonly SecretMaskInput[];
};

/**
 * 统一格式化 Agent 选中工具 `config` 的存储凭据：
 * - 优先依据工具预览定义处理已声明字段与旧版 MCP `headerSecret` 容器；
 * - 预览不可用或遇到未声明字段时，仍拒绝未解析的脱敏占位符，并加密可确认的旧版 MCP 容器及系统工具凭据。
 */
export const formatAgentSelectedToolConfigSecrets = ({
  config,
  flowNodeType,
  preview,
  isSystemOrCommercialTool = false
}: {
  config: Record<string, unknown>;
  flowNodeType?: unknown;
  preview?: {
    flowNodeType: FlowNodeTypeEnum;
    inputs: readonly Pick<
      FlowNodeInputItemType,
      'key' | 'value' | 'defaultValue' | 'renderTypeList' | 'inputList'
    >[];
  };
  isSystemOrCommercialTool?: boolean;
}): void => {
  const effectiveFlowNodeType = preview?.flowNodeType ?? parseFlowNodeType(flowNodeType);

  const formatUndeclaredEntry = (key: string, value: unknown) => {
    if (isMaskedSecretValue(value)) {
      throw new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR);
    }
    if (
      isPlainRecord(value) &&
      isLegacyMcpToolDataContainer({
        flowNodeType: effectiveFlowNodeType,
        inputKey: key,
        value
      })
    ) {
      config[key] = formatLegacyMcpToolDataValue(value);
    }
  };

  if (preview) {
    const inputMap = new Map(preview.inputs.map((input) => [input.key, input]));
    const configInputs = Object.keys(config)
      .map((key) => inputMap.get(key))
      .filter((input): input is (typeof preview.inputs)[number] => !!input)
      .map((input) => ({
        ...input,
        value: config[input.key]
      }));

    formatToolInputSecrets({ inputs: configInputs, flowNodeType: preview.flowNodeType });
    configInputs.forEach((input) => {
      config[input.key] = input.value;
    });

    Object.entries(config).forEach(([key, value]) => {
      if (inputMap.has(key)) return;
      formatUndeclaredEntry(key, value);
    });
    return;
  }

  Object.entries(config).forEach(([key, value]) => {
    formatUndeclaredEntry(key, value);
  });

  if (!isSystemOrCommercialTool) return;
  const emptyRenderTypes: FlowNodeInputTypeEnum[] = [];
  const fallbackInput = {
    key: NodeInputKeyEnum.systemInputConfig,
    renderTypeList: emptyRenderTypes,
    value: config[NodeInputKeyEnum.systemInputConfig]
  };
  formatToolInputSecrets({
    flowNodeType: FlowNodeTypeEnum.tool,
    inputs: [fallbackInput]
  });
  config[NodeInputKeyEnum.systemInputConfig] = fallbackInput.value;
};

/** 校验并回填单个 headerSecret 字典；即使存在畸形条目也逐项拒绝客户端真密文。 */
const hydrateHeaderSecretRecord = ({
  rawHeaderSecret,
  previousHeaderSecret,
  onUnresolvedMask = 'clear'
}: {
  rawHeaderSecret: Record<string, unknown>;
  previousHeaderSecret?: StoreSecretValueType;
  onUnresolvedMask?: 'clear' | 'throw';
}): { resolved: StoreSecretValueType; usedStoredSecret: boolean } => {
  const parsed = StoreSecretValueTypeSchema.safeParse(rawHeaderSecret);
  if (parsed.success) {
    return resolveClientStoreSecretValue({
      storeSecret: parsed.data,
      previousStoreSecret: previousHeaderSecret,
      onUnresolvedMask
    });
  }

  let usedStoredSecret = false;
  const resolvedEntries: [string, SecretValueType][] = [];
  for (const [key, rawValue] of Object.entries(rawHeaderSecret)) {
    const { resolved, usedStoredSecret: entryUsedStored } = resolveClientSecretValue({
      value: rawValue,
      previousValue: previousHeaderSecret?.[key],
      onUnresolvedMask
    });
    if (entryUsedStored) {
      usedStoredSecret = true;
    }
    const parsedEntry = parseSecretValue(resolved);
    if (!parsedEntry) continue;
    if (isMaskedSecretValue(rawValue) && !entryUsedStored) continue;
    resolvedEntries.push([key, parsedEntry]);
  }

  return {
    resolved: Object.fromEntries(resolvedEntries),
    usedStoredSecret
  };
};

const hydrateToolConfigHeaderSecrets = ({
  toolConfig,
  previousToolConfig,
  resolvedHttpToolSetBaseUrl
}: {
  toolConfig: unknown;
  previousToolConfig?: unknown;
  resolvedHttpToolSetBaseUrl?: string;
}) => {
  if (!isPlainRecord(toolConfig)) return;
  const prevConfig = isPlainRecord(previousToolConfig) ? previousToolConfig : undefined;

  const hydrateHeaders = ({
    current,
    previousHeaderSecret,
    onUnresolvedMask = 'clear'
  }: {
    current: unknown;
    previousHeaderSecret?: StoreSecretValueType;
    onUnresolvedMask?: 'clear' | 'throw';
  }): { usedStoredSecret: boolean } => {
    if (
      !isPlainRecord(current) ||
      current.headerSecret === undefined ||
      current.headerSecret === null
    ) {
      return { usedStoredSecret: false };
    }
    if (!isPlainRecord(current.headerSecret)) {
      delete current.headerSecret;
      return { usedStoredSecret: false };
    }
    const { resolved, usedStoredSecret } = hydrateHeaderSecretRecord({
      rawHeaderSecret: current.headerSecret,
      previousHeaderSecret,
      onUnresolvedMask
    });
    current.headerSecret = resolved;
    return { usedStoredSecret };
  };

  TOOL_CONFIG_SECRET_KEYS.forEach((key) => {
    const current = toolConfig[key];
    if (!isPlainRecord(current)) return;

    // 单节点调试内联工具集时，前端会将 mcpToolSet/httpToolSet 展开为单工具 mcpTool/httpTool。
    if (
      key === 'mcpTool' &&
      !isPlainRecord(prevConfig?.mcpTool) &&
      isPlainRecord(prevConfig?.mcpToolSet)
    ) {
      const prevToolSet = prevConfig.mcpToolSet;
      const prevHeaderSecret =
        prevToolSet.headerSecret !== undefined
          ? StoreSecretValueTypeSchema.safeParse(prevToolSet.headerSecret).data
          : undefined;
      const { usedStoredSecret } = hydrateHeaders({
        current,
        previousHeaderSecret: prevHeaderSecret
      });
      if (
        usedStoredSecret &&
        typeof prevToolSet.url === 'string' &&
        prevToolSet.url.trim() !== ''
      ) {
        assertMcpCredentialTargetUnchanged({
          savedUrl: prevToolSet.url,
          targetUrl: typeof current.url === 'string' ? current.url : undefined
        });
      }
      return;
    }

    if (
      key === 'httpTool' &&
      !isPlainRecord(prevConfig?.httpTool) &&
      isPlainRecord(prevConfig?.httpToolSet)
    ) {
      const savedHttpToolSet = parseSavedHttpToolSetSecretConfig(prevConfig.httpToolSet);
      const effectiveSavedBaseUrl =
        resolvedHttpToolSetBaseUrl?.trim() ||
        savedHttpToolSet?.baseUrl.trim() ||
        extractOpenApiServerPath(savedHttpToolSet?.apiSchemaStr);
      const targetBaseUrl =
        (typeof current.baseUrl === 'string' ? current.baseUrl.trim() : '') ||
        extractOpenApiServerPath(
          typeof current.apiSchemaStr === 'string' ? current.apiSchemaStr : undefined
        );
      const targetToolPath = typeof current.path === 'string' ? current.path : '';
      const matchResult = savedHttpToolSet
        ? matchSavedHttpToolEntry({
            toolList: savedHttpToolSet.toolList,
            name: typeof current.name === 'string' ? current.name : undefined,
            method: typeof current.method === 'string' ? current.method : undefined,
            path: targetToolPath,
            savedBaseUrl: effectiveSavedBaseUrl,
            targetBaseUrl
          })
        : ({ status: 'not_found' } as const);
      if (
        matchResult.status === 'ambiguous' &&
        isPlainRecord(current.headerSecret) &&
        Object.values(current.headerSecret).some(isMaskedSecretValue)
      ) {
        throw new UserConfigError(AMBIGUOUS_HTTP_TOOL_MATCH_ERROR);
      }
      const matchedChild = matchResult.status === 'matched' ? matchResult.entry : undefined;
      const usingChildSecret = Boolean(
        matchedChild?.headerSecret && Object.keys(matchedChild.headerSecret).length > 0
      );
      const previousHeaderSecret = usingChildSecret
        ? matchedChild?.headerSecret
        : savedHttpToolSet?.headerSecret;
      const { usedStoredSecret } = hydrateHeaders({ current, previousHeaderSecret });
      if (usedStoredSecret && savedHttpToolSet) {
        assertHttpToolTargetAuthorized({
          usingChildSecret,
          savedBaseUrl: effectiveSavedBaseUrl,
          matchedSavedToolPath: matchedChild?.path,
          targetBaseUrl,
          targetToolPath
        });
      }
      return;
    }

    const previous = prevConfig?.[key];
    const prevHeaderSecret =
      isPlainRecord(previous) && previous.headerSecret !== undefined
        ? StoreSecretValueTypeSchema.safeParse(previous.headerSecret).data
        : undefined;
    const { usedStoredSecret } = hydrateHeaders({
      current,
      previousHeaderSecret: prevHeaderSecret
    });

    const savedHttpToolSet =
      Array.isArray(current.toolList) || key === 'httpToolSet'
        ? parseSavedHttpToolSetSecretConfig(previous)
        : undefined;
    const prevBaseUrl =
      savedHttpToolSet || (usedStoredSecret && key === 'httpToolSet')
        ? savedHttpToolSet?.baseUrl.trim() ||
          extractOpenApiServerPath(savedHttpToolSet?.apiSchemaStr)
        : undefined;
    const nextBaseUrl =
      savedHttpToolSet || (usedStoredSecret && key === 'httpToolSet')
        ? (typeof current.baseUrl === 'string' ? current.baseUrl.trim() : '') ||
          extractOpenApiServerPath(
            typeof current.apiSchemaStr === 'string' ? current.apiSchemaStr : undefined
          )
        : undefined;

    if (Array.isArray(current.toolList)) {
      const prevToolList = savedHttpToolSet?.toolList ?? [];

      const recordTools = current.toolList.map((tool) => (isPlainRecord(tool) ? tool : undefined));
      const matchedTools = matchSavedHttpToolList({
        toolList: recordTools.map((tool) => ({
          name: typeof tool?.name === 'string' ? tool.name : undefined,
          method: typeof tool?.method === 'string' ? tool.method : undefined,
          path: typeof tool?.path === 'string' ? tool.path : undefined
        })),
        savedToolList: prevToolList,
        savedBaseUrl: prevBaseUrl,
        targetBaseUrl: nextBaseUrl
      });

      recordTools.forEach((tool, index) => {
        if (!tool) return;
        const matchResult = matchedTools[index];
        if (
          matchResult.status === 'ambiguous' &&
          isPlainRecord(tool.headerSecret) &&
          Object.values(tool.headerSecret).some(isMaskedSecretValue)
        ) {
          throw new UserConfigError(AMBIGUOUS_HTTP_TOOL_MATCH_ERROR);
        }
        const prevTool = matchResult.status === 'matched' ? matchResult.entry : undefined;
        const { usedStoredSecret: childUsedStored } = hydrateHeaders({
          current: tool,
          previousHeaderSecret: prevTool?.headerSecret,
          onUnresolvedMask: isPlainRecord(previous) ? 'throw' : 'clear'
        });
        if (childUsedStored && prevTool?.path) {
          assertHttpToolEndpointUnchanged({
            savedBaseUrl: prevBaseUrl,
            savedToolPath: prevTool.path,
            targetBaseUrl: nextBaseUrl,
            targetToolPath: typeof tool.path === 'string' ? tool.path : ''
          });
        }
      });
    }

    if (usedStoredSecret && isPlainRecord(previous)) {
      if (
        (key === 'mcpToolSet' || key === 'mcpTool') &&
        typeof previous.url === 'string' &&
        previous.url.trim() !== ''
      ) {
        assertMcpCredentialTargetUnchanged({
          savedUrl: previous.url,
          targetUrl: typeof current.url === 'string' ? current.url : undefined
        });
      }
      if (key === 'httpTool') {
        const prevBaseUrl =
          (typeof previous.baseUrl === 'string' ? previous.baseUrl.trim() : '') ||
          extractOpenApiServerPath(
            typeof previous.apiSchemaStr === 'string' ? previous.apiSchemaStr : undefined
          );
        const prevPath = typeof previous.path === 'string' ? previous.path : '';
        const nextBaseUrl =
          (typeof current.baseUrl === 'string' ? current.baseUrl.trim() : '') ||
          extractOpenApiServerPath(
            typeof current.apiSchemaStr === 'string' ? current.apiSchemaStr : undefined
          );
        const nextPath = typeof current.path === 'string' ? current.path : '';
        if (prevPath.trim() !== '' || nextPath.trim() !== '') {
          assertHttpToolEndpointUnchanged({
            savedBaseUrl: prevBaseUrl,
            savedToolPath: prevPath,
            targetBaseUrl: nextBaseUrl,
            targetToolPath: nextPath
          });
        } else {
          assertMcpCredentialTargetUnchanged({
            savedUrl: prevBaseUrl,
            targetUrl: nextBaseUrl
          });
        }
      }
      if (key === 'httpToolSet') {
        assertHttpToolSetParentCredentialTargetsAuthorized({
          savedToolSet: savedHttpToolSet,
          targetApiSchemaUrl:
            typeof current.apiSchemaUrl === 'string' ? current.apiSchemaUrl : undefined,
          savedEffectiveBaseUrl: prevBaseUrl ?? '',
          targetEffectiveBaseUrl: nextBaseUrl ?? '',
          toolList: Array.isArray(current.toolList)
            ? current.toolList.filter(isPlainRecord).map((tool) => ({
                path: typeof tool.path === 'string' ? tool.path : undefined,
                headerSecret: tool.headerSecret
              }))
            : []
        });
      }
    }
  });
};

const hydrateSystemInputConfigValue = ({
  value,
  previousValue,
  inputList
}: {
  value: unknown;
  previousValue?: unknown;
  inputList?: readonly SecretMaskInputConfigItem[];
}): unknown => {
  if (!isPlainRecord(value) || value.type !== SystemToolSecretInputTypeEnum.manual) {
    return value;
  }
  if (!isPlainRecord(value.value)) return value;

  const prevManualValues =
    isPlainRecord(previousValue) &&
    previousValue.type === SystemToolSecretInputTypeEnum.manual &&
    isPlainRecord(previousValue.value)
      ? previousValue.value
      : undefined;
  const hasSchema = Array.isArray(inputList);
  const secretKeys = new Set(
    (inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key)
  );

  const nextValues: Record<string, unknown> = { ...value.value };
  Object.entries(value.value).forEach(([fieldKey, fieldVal]) => {
    const rawPrevious = prevManualValues?.[fieldKey];
    const shouldNormalizeLegacyPrevious = hasSchema
      ? secretKeys.has(fieldKey)
      : isMaskedSecretValue(fieldVal);
    const { resolved } = resolveClientSecretValue({
      value: fieldVal,
      previousValue: shouldNormalizeLegacyPrevious
        ? normalizeDeclaredPasswordValue(rawPrevious)
        : rawPrevious,
      onUnresolvedMask: 'clear'
    });
    nextValues[fieldKey] = resolved;
  });

  return {
    ...value,
    value: nextValues
  };
};

const hydrateLegacyMcpToolDataValue = ({
  value,
  previousValue
}: {
  value: Record<string, unknown>;
  previousValue?: unknown;
}): Record<string, unknown> => {
  if (value.headerSecret === undefined || value.headerSecret === null) {
    return value;
  }

  const prevRecord = isPlainRecord(previousValue) ? previousValue : undefined;
  const prevParsed =
    prevRecord?.headerSecret !== undefined
      ? parseLegacyMcpHeaderSecret(prevRecord.headerSecret)
      : undefined;

  const currentSingle = parseSecretValue(value.headerSecret);
  if (currentSingle) {
    const prevSingle =
      prevParsed?.kind === 'single'
        ? prevParsed.value
        : prevParsed?.kind === 'map'
          ? prevParsed.value.Authorization
          : undefined;
    const { resolved, usedStoredSecret } = resolveClientSecretValue({
      value: currentSingle,
      previousValue: prevSingle,
      onUnresolvedMask: 'clear'
    });
    if (usedStoredSecret) {
      assertMcpCredentialTargetUnchanged({
        savedUrl: typeof prevRecord?.url === 'string' ? prevRecord.url : undefined,
        targetUrl: typeof value.url === 'string' ? value.url : undefined
      });
    }
    return {
      ...value,
      headerSecret: resolved
    };
  }

  if (!isPlainRecord(value.headerSecret)) {
    return omitHeaderSecret(value);
  }

  const prevMap =
    prevParsed?.kind === 'map'
      ? prevParsed.value
      : prevParsed?.kind === 'single'
        ? { Authorization: prevParsed.value }
        : undefined;
  const { resolved, usedStoredSecret } = hydrateHeaderSecretRecord({
    rawHeaderSecret: value.headerSecret,
    previousHeaderSecret: prevMap,
    onUnresolvedMask: 'clear'
  });
  if (usedStoredSecret) {
    assertMcpCredentialTargetUnchanged({
      savedUrl: typeof prevRecord?.url === 'string' ? prevRecord.url : undefined,
      targetUrl: typeof value.url === 'string' ? value.url : undefined
    });
  }
  return {
    ...value,
    headerSecret: resolved
  };
};

const hydrateInputsSecrets = ({
  inputs,
  previousInputs,
  flowNodeType
}: {
  inputs: SecretMaskInput[];
  previousInputs?: SecretMaskInput[];
  flowNodeType: FlowNodeTypeEnum;
}) => {
  const prevInputMap = new Map((previousInputs ?? []).map((item) => [item.key, item]));
  const currentInputMap = new Map(inputs.map((item) => [item.key, item]));

  inputs.forEach((input) => {
    const prevInput = prevInputMap.get(input.key);
    const secretInputKind = getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key });

    if (secretInputKind === 'systemConfig' && isPlainRecord(input.value)) {
      input.value = hydrateSystemInputConfigValue({
        value: input.value,
        previousValue: prevInput?.value,
        inputList: input.inputList
      });
    }

    if (secretInputKind === 'headers' && isPlainRecord(input.value)) {
      const prevParsed =
        prevInput?.value !== undefined
          ? StoreSecretValueTypeSchema.safeParse(prevInput.value)
          : undefined;
      const { resolved, usedStoredSecret } = hydrateHeaderSecretRecord({
        rawHeaderSecret: input.value,
        previousHeaderSecret: prevParsed?.success ? prevParsed.data : undefined
      });
      if (usedStoredSecret) {
        const prevUrlValue = prevInputMap.get(NodeInputKeyEnum.httpReqUrl)?.value;
        const targetUrlValue = currentInputMap.get(NodeInputKeyEnum.httpReqUrl)?.value;
        assertHttpRequestCredentialTargetUnchanged({
          savedUrl: typeof prevUrlValue === 'string' ? prevUrlValue : undefined,
          targetUrl: typeof targetUrlValue === 'string' ? targetUrlValue : undefined
        });
      }
      input.value = resolved;
    }

    const isPassword = Boolean(input.renderTypeList?.includes(FlowNodeInputTypeEnum.password));

    if (
      isPlainRecord(input.value) &&
      isLegacyMcpToolDataContainer({
        flowNodeType,
        inputKey: input.key,
        value: input.value,
        isDeclaredPassword: isPassword
      })
    ) {
      input.value = hydrateLegacyMcpToolDataValue({
        value: input.value,
        previousValue: prevInput?.value
      });
    }

    if (isPassword) {
      input.value = resolveClientSecretValue({
        value: input.value,
        previousValue: normalizeDeclaredPasswordValue(prevInput?.value),
        onUnresolvedMask: 'clear'
      }).resolved;
      if (input.defaultValue !== undefined) {
        input.defaultValue = resolveClientSecretValue({
          value: input.defaultValue,
          previousValue: normalizeDeclaredPasswordValue(prevInput?.defaultValue),
          onUnresolvedMask: 'clear'
        }).resolved;
      }
    }
  });
};

const toPromptRefTool = (tool: Record<string, unknown>): PromptRefTool => {
  const rawToolConfig = isPlainRecord(tool.toolConfig) ? tool.toolConfig : undefined;
  const toolConfig: NodeToolConfigType | undefined = rawToolConfig
    ? {
        ...(isPlainRecord(rawToolConfig.mcpTool) && typeof rawToolConfig.mcpTool.toolId === 'string'
          ? { mcpTool: { toolId: rawToolConfig.mcpTool.toolId } }
          : {}),
        ...(isPlainRecord(rawToolConfig.httpTool) &&
        typeof rawToolConfig.httpTool.toolId === 'string'
          ? { httpTool: { toolId: rawToolConfig.httpTool.toolId } }
          : {}),
        ...(isPlainRecord(rawToolConfig.systemTool) &&
        typeof rawToolConfig.systemTool.source === 'string'
          ? {
              systemTool: {
                toolId:
                  typeof rawToolConfig.systemTool.toolId === 'string'
                    ? rawToolConfig.systemTool.toolId
                    : '',
                source: rawToolConfig.systemTool.source
              }
            }
          : {}),
        ...(isPlainRecord(rawToolConfig.systemToolSet) &&
        typeof rawToolConfig.systemToolSet.source === 'string'
          ? {
              systemToolSet: {
                toolId:
                  typeof rawToolConfig.systemToolSet.toolId === 'string'
                    ? rawToolConfig.systemToolSet.toolId
                    : '',
                source: rawToolConfig.systemToolSet.source,
                toolList: []
              }
            }
          : {})
      }
    : undefined;

  return {
    id: typeof tool.id === 'string' ? tool.id : undefined,
    pluginId: typeof tool.pluginId === 'string' ? tool.pluginId : undefined,
    flowNodeType:
      typeof tool.flowNodeType === 'string' ? parseFlowNodeType(tool.flowNodeType) : undefined,
    source: typeof tool.source === 'string' ? tool.source : undefined,
    toolConfig
  };
};

/** 复用共享的 Agent 工具规范身份键（区分显式 source 与旧 toolConfig.source）；缺少工具 ID 时不匹配。 */
const getAgentToolLookupKey = (tool: Record<string, unknown>): string | undefined => {
  const promptRefTool = toPromptRefTool(tool);
  if (!getPromptRefToolId(promptRefTool).trim()) {
    return undefined;
  }
  return getAgentToolIdentityKey(promptRefTool) || undefined;
};

/** 检查客户端传入的工作流节点、chatConfig 或变量中是否包含脱敏占位标记，用于按需加载草稿库。 */
export const containsMaskedSecretValue = (value: unknown): boolean => {
  if (isMaskedSecretValue(value)) return true;
  if (Array.isArray(value)) {
    return value.some(containsMaskedSecretValue);
  }
  if (isPlainRecord(value)) {
    return Object.values(value).some(containsMaskedSecretValue);
  }
  return false;
};

/**
 * 校验并回填客户端提交的工作流节点与 chatConfig 凭据：
 * - 硬拒绝客户端直接提交的真实密文；
 * - 占位标记仅从同位置历史版本/草稿回填真实密文；复制节点等无历史位置场景自动清空。
 */
export const hydrateClientWorkflowSecrets = ({
  nodes,
  previousNodes,
  chatConfig,
  previousChatConfig,
  resolvedHttpToolSetBaseUrls,
  agentToolPreviews
}: {
  nodes?: SecretInspectableNode[];
  previousNodes?: SecretInspectableNode[];
  chatConfig?: AppChatConfigType;
  previousChatConfig?: AppChatConfigType;
  resolvedHttpToolSetBaseUrls?: ReadonlyMap<string, string>;
  agentToolPreviews?: ReadonlyMap<string, AgentToolSecretPreview>;
}) => {
  const prevNodeMap = new Map((previousNodes ?? []).map((node) => [node.nodeId, node]));

  nodes?.forEach((node) => {
    const prevNode = prevNodeMap.get(node.nodeId);

    if (Array.isArray(node.inputs)) {
      hydrateInputsSecrets({
        inputs: node.inputs,
        previousInputs: prevNode?.inputs,
        flowNodeType: node.flowNodeType
      });

      if (node.flowNodeType === FlowNodeTypeEnum.agent) {
        const selectedTools = node.inputs.find(
          (input) => input.key === NodeInputKeyEnum.selectedTools
        );
        const prevSelectedTools = prevNode?.inputs?.find(
          (input) => input.key === NodeInputKeyEnum.selectedTools
        );
        const prevToolMap = new Map<string, Record<string, unknown>>();
        if (Array.isArray(prevSelectedTools?.value)) {
          prevSelectedTools.value.forEach((tool) => {
            if (!isPlainRecord(tool)) return;
            const key = getAgentToolLookupKey(tool);
            if (key) prevToolMap.set(key, tool);
          });
        }

        if (
          selectedTools &&
          !nodeInputIsReference(selectedTools) &&
          Array.isArray(selectedTools.value)
        ) {
          selectedTools.value.forEach((tool, toolIndex) => {
            if (!isPlainRecord(tool)) return;
            const toolKey = getAgentToolLookupKey(tool);
            const prevTool = toolKey ? prevToolMap.get(toolKey) : undefined;
            const prevToolConfigMap = isPlainRecord(prevTool?.config) ? prevTool.config : undefined;
            const preview = agentToolPreviews?.get(getAgentToolPreviewKey(node.nodeId, toolIndex));
            const toolFlowNodeType = preview?.flowNodeType ?? parseFlowNodeType(tool.flowNodeType);

            hydrateToolConfigHeaderSecrets({
              toolConfig: tool.toolConfig,
              previousToolConfig: prevTool?.toolConfig
            });

            const toolInputs = toSecretMaskInputs(tool.inputs);
            if (toolInputs) {
              const prevInputs: SecretMaskInput[] =
                toSecretMaskInputs(prevTool?.inputs) ??
                Object.entries(prevToolConfigMap ?? {}).map(([key, value]) => ({
                  key,
                  value,
                  renderTypeList: []
                }));
              hydrateInputsSecrets({
                inputs: toolInputs,
                previousInputs: prevInputs,
                flowNodeType: toolFlowNodeType
              });
            }

            const toolRawInputs = toSecretMaskInputs(tool.rawInputs);
            if (toolRawInputs) {
              hydrateInputsSecrets({
                inputs: toolRawInputs,
                previousInputs: toSecretMaskInputs(prevTool?.rawInputs),
                flowNodeType: toolFlowNodeType
              });
            }

            if (isPlainRecord(tool.config)) {
              const toolConfigRecord = tool.config;
              const prevToolInputMap = new Map(
                (toSecretMaskInputs(prevTool?.inputs) ?? []).map((item) => [item.key, item.value])
              );
              const previewInputs = preview?.inputs;
              const schemaInputs = [...(toolInputs ?? []), ...(previewInputs ?? [])];
              const systemConfigInput = schemaInputs.find(
                (item) => item.key === NodeInputKeyEnum.systemInputConfig && item.inputList
              );
              const declaredInputMap = new Map(
                schemaInputs
                  .filter(
                    (
                      item
                    ): item is SecretMaskInput & {
                      renderTypeList: readonly FlowNodeInputTypeEnum[];
                    } => Array.isArray(item.renderTypeList)
                  )
                  .map((item) => [item.key, item])
              );
              Object.entries(toolConfigRecord).forEach(([configKey, configVal]) => {
                if (configKey === NodeInputKeyEnum.systemInputConfig && isPlainRecord(configVal)) {
                  toolConfigRecord[configKey] = hydrateSystemInputConfigValue({
                    value: configVal,
                    previousValue:
                      prevToolConfigMap?.[configKey] ?? prevToolInputMap.get(configKey),
                    inputList: systemConfigInput?.inputList
                  });
                  return;
                }
                const declaredInput = declaredInputMap.get(configKey);
                const isDeclaredPassword = Boolean(
                  declaredInput?.renderTypeList.includes(FlowNodeInputTypeEnum.password)
                );
                if (
                  isPlainRecord(configVal) &&
                  isLegacyMcpToolDataContainer({
                    flowNodeType: toolFlowNodeType,
                    inputKey: configKey,
                    value: configVal,
                    isDeclaredPassword
                  })
                ) {
                  toolConfigRecord[configKey] = hydrateLegacyMcpToolDataValue({
                    value: configVal,
                    previousValue: prevToolConfigMap?.[configKey] ?? prevToolInputMap.get(configKey)
                  });
                  return;
                }
                const rawPrevious =
                  prevToolConfigMap?.[configKey] ?? prevToolInputMap.get(configKey);
                // 预览加载失败且客户端提交稀疏 inputs（无 renderTypeList）时，若匹配到同源旧工具且提交了脱敏占位符，
                // 按历史字符串密码归一化并加密保留，避免自动保存静默清空旧凭据；普通字符串与显式清空均非占位符，不受影响。
                const shouldNormalizeLegacyPrevious = declaredInput
                  ? isDeclaredPassword
                  : isMaskedSecretValue(configVal);
                const { resolved } = resolveClientSecretValue({
                  value: configVal,
                  previousValue: shouldNormalizeLegacyPrevious
                    ? normalizeDeclaredPasswordValue(rawPrevious)
                    : rawPrevious,
                  onUnresolvedMask: 'clear'
                });
                toolConfigRecord[configKey] = resolved;
              });
            }
          });
        }
      }
    }

    hydrateToolConfigHeaderSecrets({
      toolConfig: node.toolConfig,
      previousToolConfig: prevNode?.toolConfig,
      resolvedHttpToolSetBaseUrl: resolvedHttpToolSetBaseUrls?.get(node.nodeId)
    });
  });

  if (chatConfig?.variables?.length) {
    const prevVarMap = new Map(
      (previousChatConfig?.variables ?? []).map((variable) => [variable.key, variable])
    );
    chatConfig.variables.forEach((variable) => {
      if (variable.type !== VariableInputEnum.password || variable.defaultValue === undefined) {
        return;
      }
      const prevVar = prevVarMap.get(variable.key);
      const { resolved } = resolveClientSecretValue({
        value: variable.defaultValue,
        previousValue: normalizeDeclaredPasswordValue(prevVar?.defaultValue),
        onUnresolvedMask: 'clear'
      });
      variable.defaultValue = resolved;
    });
  }
};
