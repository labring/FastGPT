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
  encryptSecretValue,
  resolveClientSecretValue,
  resolveClientStoreSecretValue,
  resolveSecretValue,
  storeSecretValue
} from '../../../common/secret/utils';
import {
  isSecretValueConfigured,
  maskSecretValue,
  maskStoreSecretValue,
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
  type StoreSecretValueType
} from '@fastgpt/global/common/secret/type';
import { nodeInputIsReference } from '@fastgpt/global/common/workflow/reference';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import type { NodeToolConfigType } from '@fastgpt/global/core/workflow/type/node';

const TOOL_CONFIG_SECRET_KEYS = ['mcpTool', 'httpTool', 'mcpToolSet', 'httpToolSet'] as const;
const TARGET_URL_CHANGED_ERROR =
  'Target URL changed; please re-enter credentials instead of reusing saved secrets';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const normalizePathname = (pathname: string): string => {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname || '/';
};

const parseHttpTargetUrl = (rawUrl?: string): URL | undefined => {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  const fullUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(fullUrl);
  } catch {
    return undefined;
  }
};

/** 按运行期相同规则解析 HTTP 工具最终出站 URL，用于已存凭据的目标地址绑定校验。 */
export const resolveHttpToolOutboundUrl = ({
  baseUrl,
  toolPath
}: {
  baseUrl?: string;
  toolPath: string;
}): URL | undefined => {
  const trimmedBase = baseUrl?.trim() ?? '';
  const trimmedPath = toolPath.trim();
  if (!trimmedPath) return undefined;
  const fullBaseUrl = !trimmedBase
    ? ''
    : /^https?:\/\//i.test(trimmedBase)
      ? trimmedBase
      : `https://${trimmedBase}`;
  try {
    return fullBaseUrl ? new URL(trimmedPath, fullBaseUrl) : new URL(trimmedPath);
  } catch {
    return undefined;
  }
};

/** 校验目标出站地址与已保存端点是否一致（同源且归一化路径一致）。 */
export const isSameToolTargetEndpoint = ({
  savedUrl,
  targetUrl
}: {
  savedUrl?: URL;
  targetUrl?: URL;
}): boolean => {
  if (!savedUrl || !targetUrl) return false;
  return (
    savedUrl.origin === targetUrl.origin &&
    normalizePathname(savedUrl.pathname) === normalizePathname(targetUrl.pathname)
  );
};

/** 校验目标出站地址是否仍位于已保存的 baseUrl 同源路径前缀内。 */
export const isTargetUrlWithinBaseUrl = ({
  savedBaseUrl,
  targetUrl
}: {
  savedBaseUrl?: string;
  targetUrl?: URL;
}): boolean => {
  const base = parseHttpTargetUrl(savedBaseUrl);
  if (!base || !targetUrl) return false;
  if (base.origin !== targetUrl.origin) return false;

  const basePath = normalizePathname(base.pathname);
  if (basePath === '/') return true;
  const targetPath = normalizePathname(targetUrl.pathname);
  return targetPath === basePath || targetPath.startsWith(`${basePath}/`);
};

/** 校验复用已保存 MCP 凭据时，目标 MCP 服务地址未发生变更。 */
export const assertMcpCredentialTargetUnchanged = ({
  savedUrl,
  targetUrl
}: {
  savedUrl?: string;
  targetUrl?: string;
}): void => {
  const saved = parseHttpTargetUrl(savedUrl);
  const target = parseHttpTargetUrl(targetUrl);
  if (!isSameToolTargetEndpoint({ savedUrl: saved, targetUrl: target })) {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
};

/** 校验复用已保存 HTTP 工具集父级凭据时，基础地址仍保持同一同源路径前缀。 */
export const assertHttpBaseCredentialTargetUnchanged = ({
  savedBaseUrl,
  targetBaseUrl
}: {
  savedBaseUrl?: string;
  targetBaseUrl?: string;
}): void => {
  const target = parseHttpTargetUrl(targetBaseUrl);
  if (!isTargetUrlWithinBaseUrl({ savedBaseUrl, targetUrl: target })) {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
};

/**
 * 保护工具专用配置中的鉴权头，包括工具集与历史子工具的配置。
 * 密文和引用保持不变；无法识别的历史鉴权数据不向外返回，普通业务字段不参与处理。
 */
export const formatToolConfigHeaderSecrets = (toolConfig: unknown) => {
  if (!isRecord(toolConfig)) return;

  const formatHeaders = (value: unknown) => {
    if (!isRecord(value) || value.headerSecret === undefined || value.headerSecret === null) return;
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
    if (isRecord(tool) && Array.isArray(tool.toolList)) {
      tool.toolList.forEach(formatHeaders);
    }
  });
};

/** 将工具配置中的鉴权头脱敏为占位标记，禁止把密文或明文返回给编辑态客户端。 */
const maskToolConfigHeaderSecrets = (toolConfig: unknown) => {
  if (!isRecord(toolConfig)) return;

  const maskHeaders = (value: unknown) => {
    if (!isRecord(value) || value.headerSecret === undefined || value.headerSecret === null) return;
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
    if (isRecord(tool) && Array.isArray(tool.toolList)) {
      tool.toolList.forEach(maskHeaders);
    }
  });
};

/** 面向只读预览接口剥离工具配置中的所有内联鉴权头，不修改调用方入参。 */
const stripToolConfigHeaderSecrets = (
  toolConfig?: NodeToolConfigType
): NodeToolConfigType | undefined => {
  if (!isRecord(toolConfig)) return toolConfig;

  const stripEntry = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    const next: Record<string, unknown> = { ...value };
    delete next.headerSecret;
    if (Array.isArray(value.toolList)) {
      next.toolList = value.toolList.map((item) => {
        if (!isRecord(item) || !('headerSecret' in item)) return item;
        const nextItem = { ...item };
        delete nextItem.headerSecret;
        return nextItem;
      });
    }
    return next;
  };

  const nextConfig: Record<string, unknown> = { ...toolConfig };
  TOOL_CONFIG_SECRET_KEYS.forEach((key) => {
    if (key in nextConfig) {
      nextConfig[key] = stripEntry(nextConfig[key]);
    }
  });

  return nextConfig as NodeToolConfigType;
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
      const parsed = parseSecretValue(variable.defaultValue);
      if (parsed) {
        return {
          ...variable,
          defaultValue: maskSecretValue(parsed)
        };
      }
      if (typeof variable.defaultValue === 'string' && variable.defaultValue !== '') {
        return {
          ...variable,
          defaultValue: maskSecretValue({ value: variable.defaultValue })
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
  inputs: Pick<FlowNodeInputItemType, 'key' | 'value' | 'renderTypeList' | 'inputList'>[];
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

    if (input.renderTypeList?.includes(FlowNodeInputTypeEnum.password)) {
      input.value = encryptSecretValue(input.value);
    }
  });
};

type SecretMaskInput = Pick<
  FlowNodeInputItemType,
  'key' | 'value' | 'defaultValue' | 'renderTypeList' | 'inputList'
>;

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
  inputList?: InputConfigType[];
}): unknown => {
  if (!isRecord(value)) return value;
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
  if (isRecord(value.value)) {
    const secretKeys = new Set(
      (inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key)
    );
    const nextValues: Record<string, unknown> = { ...value.value };
    Object.entries(value.value).forEach(([key, fieldValue]) => {
      const parsed = parseSecretValue(fieldValue);
      if (secretKeys.has(key) || (parsed && 'secret' in parsed)) {
        nextValues[key] = maskSecretValue(fieldValue);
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
    if (secretInputKind === 'systemConfig' && isRecord(input.value)) {
      input.value = maskSystemInputConfigValue({
        value: input.value,
        inputList: input.inputList
      });
    }

    if (secretInputKind === 'headers' && isRecord(input.value)) {
      const parsed = StoreSecretValueTypeSchema.safeParse(input.value);
      input.value = parsed.success ? maskStoreSecretValue(parsed.data) : {};
    }

    if (input.renderTypeList?.includes(FlowNodeInputTypeEnum.password)) {
      input.value = maskSecretValue(input.value);
      if (input.defaultValue !== undefined) {
        input.defaultValue = maskSecretValue(input.defaultValue);
      }
    }
  });
};

const maskAgentSelectedToolConfig = (config: unknown) => {
  if (!isRecord(config)) return;

  Object.entries(config).forEach(([key, val]) => {
    if (key === NodeInputKeyEnum.systemInputConfig && isRecord(val)) {
      config[key] = maskSystemInputConfigValue({ value: val });
      return;
    }
    const parsed = parseSecretValue(val);
    if (parsed && 'secret' in parsed) {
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
            if (!isRecord(tool)) return;
            const toolFlowNodeType =
              typeof tool.flowNodeType === 'string'
                ? (tool.flowNodeType as FlowNodeTypeEnum)
                : FlowNodeTypeEnum.tool;
            maskToolConfigHeaderSecrets(tool.toolConfig);
            if (Array.isArray(tool.inputs)) {
              maskToolInputSecrets({
                inputs: tool.inputs as SecretMaskInput[],
                flowNodeType: toolFlowNodeType
              });
            }
            if (Array.isArray(tool.rawInputs)) {
              maskToolInputSecrets({
                inputs: tool.rawInputs as SecretMaskInput[],
                flowNodeType: toolFlowNodeType
              });
            }
            maskAgentSelectedToolConfig(tool.config);
          });
        }
      }
    }

    maskToolConfigHeaderSecrets(node.toolConfig);
  });
};

const matchToolListItem = (
  previousToolList: unknown[] | undefined,
  currentTool: Record<string, unknown>
): Record<string, unknown> | undefined => {
  if (!Array.isArray(previousToolList)) return undefined;
  const name = typeof currentTool.name === 'string' ? currentTool.name : undefined;
  const method =
    typeof currentTool.method === 'string' ? currentTool.method.toUpperCase() : undefined;
  const path = typeof currentTool.path === 'string' ? currentTool.path : undefined;

  const exactMatch = previousToolList.find(
    (item): item is Record<string, unknown> =>
      isRecord(item) &&
      (name !== undefined ? item.name === name : true) &&
      (method !== undefined
        ? typeof item.method === 'string' && item.method.toUpperCase() === method
        : true) &&
      (path !== undefined ? item.path === path : true)
  );
  if (exactMatch) return exactMatch;

  if (name !== undefined) {
    return previousToolList.find(
      (item): item is Record<string, unknown> => isRecord(item) && item.name === name
    );
  }
  return undefined;
};

const hydrateToolConfigHeaderSecrets = ({
  toolConfig,
  previousToolConfig
}: {
  toolConfig: unknown;
  previousToolConfig?: unknown;
}) => {
  if (!isRecord(toolConfig)) return;
  const prevConfig = isRecord(previousToolConfig) ? previousToolConfig : undefined;

  const hydrateHeaders = (current: unknown, previous: unknown): { usedStoredSecret: boolean } => {
    if (!isRecord(current) || current.headerSecret === undefined || current.headerSecret === null) {
      return { usedStoredSecret: false };
    }
    const parsed = StoreSecretValueTypeSchema.safeParse(current.headerSecret);
    if (!parsed.success) {
      delete current.headerSecret;
      return { usedStoredSecret: false };
    }
    const prevParsed =
      isRecord(previous) && previous.headerSecret !== undefined
        ? StoreSecretValueTypeSchema.safeParse(previous.headerSecret)
        : undefined;
    const { resolved, usedStoredSecret } = resolveClientStoreSecretValue({
      storeSecret: parsed.data,
      previousStoreSecret: prevParsed?.success ? prevParsed.data : undefined,
      onUnresolvedMask: 'clear'
    });
    current.headerSecret = resolved;
    return { usedStoredSecret };
  };

  TOOL_CONFIG_SECRET_KEYS.forEach((key) => {
    const current = toolConfig[key];
    const previous = prevConfig?.[key];
    const { usedStoredSecret } = hydrateHeaders(current, previous);

    if (usedStoredSecret && isRecord(current) && isRecord(previous)) {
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
      if (
        (key === 'httpToolSet' || key === 'httpTool') &&
        typeof previous.baseUrl === 'string' &&
        previous.baseUrl.trim() !== ''
      ) {
        assertHttpBaseCredentialTargetUnchanged({
          savedBaseUrl: previous.baseUrl,
          targetBaseUrl: typeof current.baseUrl === 'string' ? current.baseUrl : undefined
        });
      }
    }

    if (isRecord(current) && Array.isArray(current.toolList)) {
      const prevToolList =
        isRecord(previous) && Array.isArray(previous.toolList) ? previous.toolList : undefined;
      const prevBaseUrl =
        isRecord(previous) && typeof previous.baseUrl === 'string' ? previous.baseUrl : '';
      const nextBaseUrl = typeof current.baseUrl === 'string' ? current.baseUrl : '';

      current.toolList.forEach((tool) => {
        if (!isRecord(tool)) return;
        const prevTool = matchToolListItem(prevToolList, tool);
        const { usedStoredSecret: childUsedStored } = hydrateHeaders(tool, prevTool);
        if (childUsedStored && prevTool && typeof prevTool.path === 'string') {
          const savedOutbound = resolveHttpToolOutboundUrl({
            baseUrl: prevBaseUrl,
            toolPath: prevTool.path
          });
          const nextOutbound = resolveHttpToolOutboundUrl({
            baseUrl: nextBaseUrl,
            toolPath: typeof tool.path === 'string' ? tool.path : ''
          });
          if (!isSameToolTargetEndpoint({ savedUrl: savedOutbound, targetUrl: nextOutbound })) {
            throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
          }
        }
      });
    }
  });
};

const hydrateSystemInputConfigValue = ({
  value,
  previousValue
}: {
  value: unknown;
  previousValue?: unknown;
}): unknown => {
  if (!isRecord(value) || value.type !== SystemToolSecretInputTypeEnum.manual) {
    return value;
  }
  if (!isRecord(value.value)) return value;

  const prevManualValues =
    isRecord(previousValue) &&
    previousValue.type === SystemToolSecretInputTypeEnum.manual &&
    isRecord(previousValue.value)
      ? previousValue.value
      : undefined;

  const nextValues: Record<string, unknown> = { ...value.value };
  Object.entries(value.value).forEach(([fieldKey, fieldVal]) => {
    const { resolved } = resolveClientSecretValue({
      value: fieldVal,
      previousValue: prevManualValues?.[fieldKey],
      onUnresolvedMask: 'clear'
    });
    nextValues[fieldKey] = resolved;
  });

  return {
    ...value,
    value: nextValues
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

  inputs.forEach((input) => {
    const prevInput = prevInputMap.get(input.key);
    const secretInputKind = getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key });

    if (secretInputKind === 'systemConfig' && isRecord(input.value)) {
      input.value = hydrateSystemInputConfigValue({
        value: input.value,
        previousValue: prevInput?.value
      });
    }

    if (secretInputKind === 'headers' && isRecord(input.value)) {
      const parsed = StoreSecretValueTypeSchema.safeParse(input.value);
      const prevParsed =
        prevInput?.value !== undefined
          ? StoreSecretValueTypeSchema.safeParse(prevInput.value)
          : undefined;
      if (parsed.success) {
        const { resolved } = resolveClientStoreSecretValue({
          storeSecret: parsed.data,
          previousStoreSecret: prevParsed?.success ? prevParsed.data : undefined,
          onUnresolvedMask: 'clear'
        });
        input.value = resolved;
      }
    }

    if (input.renderTypeList?.includes(FlowNodeInputTypeEnum.password)) {
      input.value = resolveClientSecretValue({
        value: input.value,
        previousValue: prevInput?.value,
        onUnresolvedMask: 'clear'
      }).resolved;
      if (input.defaultValue !== undefined) {
        input.defaultValue = resolveClientSecretValue({
          value: input.defaultValue,
          previousValue: prevInput?.defaultValue,
          onUnresolvedMask: 'clear'
        }).resolved;
      }
    }
  });
};

const getAgentToolKey = (tool: Record<string, unknown>): string | undefined => {
  if (typeof tool.id === 'string' && tool.id) return tool.id;
  if (typeof tool.pluginId === 'string' && tool.pluginId) return tool.pluginId;
  return undefined;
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
  previousChatConfig
}: {
  nodes?: SecretInspectableNode[];
  previousNodes?: SecretInspectableNode[];
  chatConfig?: AppChatConfigType;
  previousChatConfig?: AppChatConfigType;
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
            if (!isRecord(tool)) return;
            const key = getAgentToolKey(tool);
            if (key) prevToolMap.set(key, tool);
          });
        }

        if (
          selectedTools &&
          !nodeInputIsReference(selectedTools) &&
          Array.isArray(selectedTools.value)
        ) {
          selectedTools.value.forEach((tool) => {
            if (!isRecord(tool)) return;
            const toolKey = getAgentToolKey(tool);
            const prevTool = toolKey ? prevToolMap.get(toolKey) : undefined;
            const prevToolConfigMap = isRecord(prevTool?.config) ? prevTool.config : undefined;
            const toolFlowNodeType =
              typeof tool.flowNodeType === 'string'
                ? (tool.flowNodeType as FlowNodeTypeEnum)
                : FlowNodeTypeEnum.tool;

            hydrateToolConfigHeaderSecrets({
              toolConfig: tool.toolConfig,
              previousToolConfig: prevTool?.toolConfig
            });

            if (Array.isArray(tool.inputs)) {
              const prevInputs: SecretMaskInput[] = Array.isArray(prevTool?.inputs)
                ? (prevTool.inputs as SecretMaskInput[])
                : Object.entries(prevToolConfigMap ?? {}).map(([key, value]) => ({
                    key,
                    value,
                    renderTypeList: []
                  }));
              hydrateInputsSecrets({
                inputs: tool.inputs as SecretMaskInput[],
                previousInputs: prevInputs,
                flowNodeType: toolFlowNodeType
              });
            }

            if (Array.isArray(tool.rawInputs)) {
              const prevRawInputs = Array.isArray(prevTool?.rawInputs)
                ? (prevTool.rawInputs as SecretMaskInput[])
                : undefined;
              hydrateInputsSecrets({
                inputs: tool.rawInputs as SecretMaskInput[],
                previousInputs: prevRawInputs,
                flowNodeType: toolFlowNodeType
              });
            }

            if (isRecord(tool.config)) {
              Object.entries(tool.config).forEach(([configKey, configVal]) => {
                if (configKey === NodeInputKeyEnum.systemInputConfig && isRecord(configVal)) {
                  tool.config = {
                    ...(tool.config as Record<string, unknown>),
                    [configKey]: hydrateSystemInputConfigValue({
                      value: configVal,
                      previousValue: prevToolConfigMap?.[configKey]
                    })
                  };
                  return;
                }
                const { resolved } = resolveClientSecretValue({
                  value: configVal,
                  previousValue: prevToolConfigMap?.[configKey],
                  onUnresolvedMask: 'clear'
                });
                (tool.config as Record<string, unknown>)[configKey] = resolved;
              });
            }
          });
        }
      }
    }

    hydrateToolConfigHeaderSecrets({
      toolConfig: node.toolConfig,
      previousToolConfig: prevNode?.toolConfig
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
        previousValue: prevVar?.defaultValue,
        onUnresolvedMask: 'clear'
      });
      variable.defaultValue = resolved;
    });
  }
};

/** 面向调试或更新接口解析客户端 headerSecret：拒绝真密文，占位项从服务端记录回填。 */
export const resolveClientHeaderSecret = ({
  headerSecret,
  previousHeaderSecret,
  onUnresolvedMask
}: {
  headerSecret?: StoreSecretValueType;
  previousHeaderSecret?: StoreSecretValueType;
  onUnresolvedMask: 'clear' | 'throw';
}): { resolved: StoreSecretValueType | undefined; usedStoredSecret: boolean } => {
  if (headerSecret === undefined) {
    return { resolved: undefined, usedStoredSecret: false };
  }
  return resolveClientStoreSecretValue({
    storeSecret: headerSecret,
    previousStoreSecret: previousHeaderSecret,
    onUnresolvedMask
  });
};

type SavedHttpToolSecretEntry = {
  name?: string;
  path?: string;
  method?: string;
  headerSecret?: StoreSecretValueType;
};

type SavedHttpToolSetSecretConfig = {
  baseUrl: string;
  headerSecret?: StoreSecretValueType;
  toolList: SavedHttpToolSecretEntry[];
};

type SavedMcpToolSetSecretConfig = {
  url: string;
  headerSecret?: StoreSecretValueType;
};

/** 从已持久化节点中提取 HTTP 工具集目标地址与凭据结构，用于调试与更新时的查库回填。 */
export const parseSavedHttpToolSetSecretConfig = (
  rawToolSet: unknown
): SavedHttpToolSetSecretConfig | undefined => {
  if (!isRecord(rawToolSet)) return undefined;
  const baseUrl = typeof rawToolSet.baseUrl === 'string' ? rawToolSet.baseUrl : '';
  const headerSecret =
    rawToolSet.headerSecret !== undefined
      ? StoreSecretValueTypeSchema.safeParse(rawToolSet.headerSecret).data
      : undefined;
  const toolList: SavedHttpToolSecretEntry[] = Array.isArray(rawToolSet.toolList)
    ? rawToolSet.toolList.flatMap((item): SavedHttpToolSecretEntry[] => {
        if (!isRecord(item)) return [];
        const itemHeaderSecret =
          item.headerSecret !== undefined
            ? StoreSecretValueTypeSchema.safeParse(item.headerSecret).data
            : undefined;
        return [
          {
            name: typeof item.name === 'string' ? item.name : undefined,
            path: typeof item.path === 'string' ? item.path : undefined,
            method: typeof item.method === 'string' ? item.method : undefined,
            headerSecret: itemHeaderSecret
          }
        ];
      })
    : [];

  return {
    baseUrl,
    headerSecret,
    toolList
  };
};

/** 从已持久化节点中提取 MCP 工具集目标地址与凭据结构，用于调试与更新时的查库回填。 */
export const parseSavedMcpToolSetSecretConfig = (
  rawToolSet: unknown
): SavedMcpToolSetSecretConfig | undefined => {
  if (!isRecord(rawToolSet)) return undefined;
  const url = typeof rawToolSet.url === 'string' ? rawToolSet.url : '';
  const headerSecret =
    rawToolSet.headerSecret !== undefined
      ? StoreSecretValueTypeSchema.safeParse(rawToolSet.headerSecret).data
      : undefined;

  return {
    url,
    headerSecret
  };
};
