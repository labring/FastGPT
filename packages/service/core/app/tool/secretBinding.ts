import { UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  type SecretValueType,
  SecretValueTypeSchema,
  type StoreSecretValueType,
  StoreSecretValueTypeSchema
} from '@fastgpt/global/common/secret/type';
import {
  hasClientSecretCipher,
  isClientSecretCipher,
  maskSecretStore,
  maskSecretValue
} from '@fastgpt/global/common/secret/utils';
import { getWorkflowSecretInputKind } from '@fastgpt/global/common/workflow/input';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { encryptSecretValue } from '../../../common/secret/utils';
import { authApp } from '../../../support/permission/app/auth';
import { getAppDraftWorkflow } from '../version/controller';

type AuthAppReqType = Parameters<typeof authApp>[0]['req'];

type OnUnmatchedCipherMode = 'reject' | 'strip';

type SecretTargetSpec =
  | { kind: 'mcp'; url?: string }
  | { kind: 'http'; baseUrl?: string; toolPath?: string };

const UNMATCHED_CIPHER_ERROR = '密钥配置已失效或目标地址已变更，请重新填写密钥';

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasTemplateBraces = (value: string) => value.includes('{') || value.includes('}');

const parseHttpOrHttpsUrl = (rawUrl: string): URL | undefined => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    if (
      !parsed.hostname ||
      hasTemplateBraces(parsed.username) ||
      hasTemplateBraces(parsed.password) ||
      hasTemplateBraces(parsed.host)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
};

const normalizeBaseUrlWithHttpsFallback = (rawUrl?: string): string | undefined => {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  // 协议相对或模板变量开头地址无法确定唯一静态主机，必须拒绝作为绑定目标。
  if (/^(\/\/|\\\\|\{\{)/.test(trimmed)) {
    return undefined;
  }

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;

  const parsed = parseHttpOrHttpsUrl(withScheme);
  return parsed ? parsed.toString() : undefined;
};

/**
 * 提取静态 HTTP(S) URL 的 `origin`（scheme + host + port）。
 * 对协议相对地址、非 HTTP(S) 协议或包含模板变量的 host 返回 `undefined`，防止将密文绑定到可变目标。
 */
const extractStaticUrlOrigin = (rawUrl?: string): string | undefined => {
  const normalized = normalizeBaseUrlWithHttpsFallback(rawUrl);
  if (!normalized) return undefined;
  const parsed = parseHttpOrHttpsUrl(normalized);
  return parsed ? parsed.origin.toLowerCase() : undefined;
};

/**
 * 按与 `runHTTPTool` 一致的 URL 解析语义计算 HTTP 工具真实请求 `origin`。
 * 当 `toolPath` 为绝对 URL、`//host` 或 `{{var}}` 开头时，能识别目标域变更。
 */
const resolveHttpToolTargetOrigin = ({
  baseUrl,
  toolPath
}: {
  baseUrl?: string;
  toolPath?: string;
}): string | undefined => {
  const trimmedBase = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  const trimmedPath = typeof toolPath === 'string' ? toolPath.trim() : '';

  if (/^\{\{/.test(trimmedPath)) {
    return undefined;
  }

  if (!trimmedPath) {
    return extractStaticUrlOrigin(trimmedBase);
  }

  if (trimmedBase) {
    const normalizedBase = normalizeBaseUrlWithHttpsFallback(trimmedBase);
    if (!normalizedBase) return undefined;
    try {
      const resolved = new URL(trimmedPath, normalizedBase);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
        return undefined;
      }
      if (
        !resolved.hostname ||
        hasTemplateBraces(resolved.username) ||
        hasTemplateBraces(resolved.password) ||
        hasTemplateBraces(resolved.host)
      ) {
        return undefined;
      }
      return resolved.origin.toLowerCase();
    } catch {
      return undefined;
    }
  }

  return extractStaticUrlOrigin(trimmedPath);
};

const getSecretTargetOrigin = (target: SecretTargetSpec): string | undefined =>
  target.kind === 'mcp'
    ? extractStaticUrlOrigin(target.url)
    : resolveHttpToolTargetOrigin({ baseUrl: target.baseUrl, toolPath: target.toolPath });

/** 判断两个目标地址的静态 `origin` 是否同时可解析且完全一致。 */
export const isTargetOriginUnchanged = (
  storedTarget: SecretTargetSpec,
  currentTarget: SecretTargetSpec
): boolean => {
  const storedOrigin = getSecretTargetOrigin(storedTarget);
  const currentOrigin = getSecretTargetOrigin(currentTarget);
  return Boolean(storedOrigin && currentOrigin && storedOrigin === currentOrigin);
};

const resolveStoredSingleSecret = (storedValue: unknown): SecretValueType | undefined => {
  const parsed = SecretValueTypeSchema.safeParse(storedValue);
  if (!parsed.success) return undefined;
  const val = parsed.data;
  if ('secret' in val && val.secret !== '') {
    return { secret: val.secret };
  }
  if ('value' in val && val.value !== '') {
    // 兼容历史明文记录，在服务端就地转成密文再交由后续逻辑使用，避免明文继续外流。
    return encryptSecretValue(val);
  }
  return undefined;
};

const mergeSingleSecretItem = ({
  incoming,
  stored,
  targetMatched,
  onUnmatchedCipher,
  errorMessage
}: {
  incoming: unknown;
  stored?: unknown;
  targetMatched: boolean;
  onUnmatchedCipher: OnUnmatchedCipherMode;
  errorMessage?: string;
}): SecretValueType | undefined => {
  if (!isClientSecretCipher(incoming)) {
    const parsed = SecretValueTypeSchema.safeParse(incoming);
    return parsed.success ? parsed.data : undefined;
  }

  // 绝不解密客户端提交的密文；仅当归属目标未变更且服务端存在同槽位真密文时复用。
  const resolved = targetMatched ? resolveStoredSingleSecret(stored) : undefined;
  if (resolved) {
    return resolved;
  }

  if (onUnmatchedCipher === 'reject') {
    throw new UserConfigError(errorMessage ?? UNMATCHED_CIPHER_ERROR);
  }
  return { value: '' };
};

/**
 * 合并客户端提交的 `headerSecret` 与服务端已落库凭据。
 * - 明文 `{ value }` 与环境变量 `{ ref }` 按输入保留；
 * - 任何 `{ secret }` 占位/密文绝不由客户端文本解密，仅当 `targetMatched` 且同 key 存在服务端已保存密文时复用；
 * - 未命中时按 `onUnmatchedCipher` 抛出 `UserConfigError`（测试/调试场景）或剥离为空值（创建/导入/发布兜底）。
 */
export const mergeBoundHeaderSecret = ({
  incoming,
  stored,
  targetMatched,
  onUnmatchedCipher,
  errorMessage
}: {
  incoming: unknown;
  stored?: unknown;
  targetMatched: boolean;
  onUnmatchedCipher: OnUnmatchedCipherMode;
  errorMessage?: string;
}): StoreSecretValueType | undefined => {
  if (incoming === undefined || incoming === null) {
    return undefined;
  }
  if (!isPlainRecord(incoming)) {
    return undefined;
  }

  const parsedStored = StoreSecretValueTypeSchema.safeParse(stored);
  const storedRecord = parsedStored.success ? parsedStored.data : undefined;

  const result: StoreSecretValueType = {};
  for (const [key, item] of Object.entries(incoming)) {
    const storedItem =
      storedRecord && Object.hasOwn(storedRecord, key) ? storedRecord[key] : undefined;

    const merged = mergeSingleSecretItem({
      incoming: item,
      stored: storedItem,
      targetMatched,
      onUnmatchedCipher,
      errorMessage
    });
    if (merged) {
      result[key] = merged;
    }
  }

  return result;
};

const maskStoreSafely = (store: unknown): StoreSecretValueType | undefined => {
  const parsed = StoreSecretValueTypeSchema.safeParse(store);
  if (!parsed.success) return undefined;
  return maskSecretStore(parsed.data);
};

const maskSingleSecretIfConfigured = (value: unknown): unknown => {
  const parsed = SecretValueTypeSchema.safeParse(value);
  return parsed.success ? maskSecretValue(parsed.data) : value;
};

const maskManualSystemConfig = (value: Record<string, unknown>): Record<string, unknown> => {
  if (value.type !== 'manual' || !isPlainRecord(value.value)) {
    return value;
  }
  const maskedEntries = Object.entries(value.value).map(([k, fieldVal]) => [
    k,
    maskSingleSecretIfConfigured(fieldVal)
  ]);
  return {
    ...value,
    value: Object.fromEntries(maskedEntries)
  };
};

const hydrateManualSystemConfig = ({
  incoming,
  stored,
  targetMatched,
  onUnmatchedCipher
}: {
  incoming: Record<string, unknown>;
  stored?: unknown;
  targetMatched: boolean;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}): Record<string, unknown> => {
  if (incoming.type !== 'manual' || !isPlainRecord(incoming.value)) {
    return incoming;
  }
  const prevManualValue =
    isPlainRecord(stored) && stored.type === 'manual' && isPlainRecord(stored.value)
      ? stored.value
      : undefined;

  const nextManualValue: Record<string, unknown> = {};
  for (const [fieldKey, fieldVal] of Object.entries(incoming.value)) {
    if (!isClientSecretCipher(fieldVal)) {
      nextManualValue[fieldKey] = fieldVal;
      continue;
    }
    const storedField =
      prevManualValue && Object.hasOwn(prevManualValue, fieldKey)
        ? prevManualValue[fieldKey]
        : undefined;
    const merged = mergeSingleSecretItem({
      incoming: fieldVal,
      stored: storedField,
      targetMatched,
      onUnmatchedCipher
    });
    if (merged) {
      nextManualValue[fieldKey] = merged;
    }
  }

  return {
    ...incoming,
    value: nextManualValue
  };
};

const maskToolConfigSecrets = (toolConfig: unknown) => {
  if (!isPlainRecord(toolConfig)) return;

  const mcpToolSet = toolConfig.mcpToolSet;
  if (isPlainRecord(mcpToolSet) && mcpToolSet.headerSecret) {
    const masked = maskStoreSafely(mcpToolSet.headerSecret);
    if (masked) mcpToolSet.headerSecret = masked;
  }

  const mcpTool = toolConfig.mcpTool;
  if (isPlainRecord(mcpTool) && mcpTool.headerSecret) {
    const masked = maskStoreSafely(mcpTool.headerSecret);
    if (masked) mcpTool.headerSecret = masked;
  }

  const httpToolSet = toolConfig.httpToolSet;
  if (isPlainRecord(httpToolSet)) {
    if (httpToolSet.headerSecret) {
      const masked = maskStoreSafely(httpToolSet.headerSecret);
      if (masked) httpToolSet.headerSecret = masked;
    }
    if (Array.isArray(httpToolSet.toolList)) {
      for (const tool of httpToolSet.toolList) {
        if (isPlainRecord(tool) && tool.headerSecret) {
          const masked = maskStoreSafely(tool.headerSecret);
          if (masked) tool.headerSecret = masked;
        }
      }
    }
  }

  const httpTool = toolConfig.httpTool;
  if (isPlainRecord(httpTool) && httpTool.headerSecret) {
    const masked = maskStoreSafely(httpTool.headerSecret);
    if (masked) httpTool.headerSecret = masked;
  }
};

const toolConfigHasClientCipher = (toolConfig: unknown): boolean => {
  if (!isPlainRecord(toolConfig)) return false;

  const mcpToolSet = toolConfig.mcpToolSet;
  if (isPlainRecord(mcpToolSet) && hasClientSecretCipher(mcpToolSet.headerSecret)) {
    return true;
  }
  const mcpTool = toolConfig.mcpTool;
  if (isPlainRecord(mcpTool) && hasClientSecretCipher(mcpTool.headerSecret)) {
    return true;
  }
  const httpToolSet = toolConfig.httpToolSet;
  if (isPlainRecord(httpToolSet)) {
    if (hasClientSecretCipher(httpToolSet.headerSecret)) return true;
    if (
      Array.isArray(httpToolSet.toolList) &&
      httpToolSet.toolList.some(
        (tool) => isPlainRecord(tool) && hasClientSecretCipher(tool.headerSecret)
      )
    ) {
      return true;
    }
  }
  const httpTool = toolConfig.httpTool;
  if (isPlainRecord(httpTool) && hasClientSecretCipher(httpTool.headerSecret)) {
    return true;
  }
  return false;
};

const hydrateToolConfigSecrets = ({
  toolConfig,
  prevToolConfig,
  onUnmatchedCipher
}: {
  toolConfig: unknown;
  prevToolConfig: unknown;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}) => {
  if (!isPlainRecord(toolConfig)) return;
  const prevRecord = isPlainRecord(prevToolConfig) ? prevToolConfig : undefined;

  const mcpToolSet = toolConfig.mcpToolSet;
  if (isPlainRecord(mcpToolSet) && hasClientSecretCipher(mcpToolSet.headerSecret)) {
    const prevMcp = isPlainRecord(prevRecord?.mcpToolSet) ? prevRecord.mcpToolSet : undefined;
    const targetMatched = Boolean(
      prevMcp &&
      typeof prevMcp.url === 'string' &&
      typeof mcpToolSet.url === 'string' &&
      isTargetOriginUnchanged(
        { kind: 'mcp', url: prevMcp.url },
        { kind: 'mcp', url: mcpToolSet.url }
      )
    );
    mcpToolSet.headerSecret = mergeBoundHeaderSecret({
      incoming: mcpToolSet.headerSecret,
      stored: prevMcp?.headerSecret,
      targetMatched,
      onUnmatchedCipher
    });
  }

  const mcpTool = toolConfig.mcpTool;
  if (isPlainRecord(mcpTool) && hasClientSecretCipher(mcpTool.headerSecret)) {
    const prevMcpTool =
      isPlainRecord(prevRecord?.mcpTool) && typeof prevRecord.mcpTool.url === 'string'
        ? prevRecord.mcpTool
        : undefined;
    const targetMatched = Boolean(
      prevMcpTool &&
      typeof mcpTool.url === 'string' &&
      isTargetOriginUnchanged(
        { kind: 'mcp', url: prevMcpTool.url as string },
        { kind: 'mcp', url: mcpTool.url }
      )
    );
    mcpTool.headerSecret = mergeBoundHeaderSecret({
      incoming: mcpTool.headerSecret,
      stored: prevMcpTool?.headerSecret,
      targetMatched,
      onUnmatchedCipher
    });
  }

  const httpToolSet = toolConfig.httpToolSet;
  if (isPlainRecord(httpToolSet)) {
    const prevHttp = isPlainRecord(prevRecord?.httpToolSet) ? prevRecord.httpToolSet : undefined;

    if (hasClientSecretCipher(httpToolSet.headerSecret)) {
      const targetMatched = Boolean(
        prevHttp &&
        isTargetOriginUnchanged(
          {
            kind: 'http',
            baseUrl: typeof prevHttp.baseUrl === 'string' ? prevHttp.baseUrl : undefined
          },
          {
            kind: 'http',
            baseUrl: typeof httpToolSet.baseUrl === 'string' ? httpToolSet.baseUrl : undefined
          }
        )
      );
      httpToolSet.headerSecret = mergeBoundHeaderSecret({
        incoming: httpToolSet.headerSecret,
        stored: prevHttp?.headerSecret,
        targetMatched,
        onUnmatchedCipher
      });
    }

    if (Array.isArray(httpToolSet.toolList)) {
      const prevToolList = Array.isArray(prevHttp?.toolList) ? prevHttp.toolList : undefined;
      for (const tool of httpToolSet.toolList) {
        if (!isPlainRecord(tool) || !hasClientSecretCipher(tool.headerSecret)) {
          continue;
        }
        const prevTool = prevToolList?.find(
          (item) => isPlainRecord(item) && typeof tool.name === 'string' && item.name === tool.name
        );
        const prevToolRecord = isPlainRecord(prevTool) ? prevTool : undefined;
        const targetMatched = Boolean(
          prevHttp &&
          prevToolRecord &&
          isTargetOriginUnchanged(
            {
              kind: 'http',
              baseUrl: typeof prevHttp.baseUrl === 'string' ? prevHttp.baseUrl : undefined,
              toolPath: typeof prevToolRecord.path === 'string' ? prevToolRecord.path : undefined
            },
            {
              kind: 'http',
              baseUrl: typeof httpToolSet.baseUrl === 'string' ? httpToolSet.baseUrl : undefined,
              toolPath: typeof tool.path === 'string' ? tool.path : undefined
            }
          )
        );
        tool.headerSecret = mergeBoundHeaderSecret({
          incoming: tool.headerSecret,
          stored: prevToolRecord?.headerSecret,
          targetMatched,
          onUnmatchedCipher
        });
      }
    }
  }

  const httpTool = toolConfig.httpTool;
  if (isPlainRecord(httpTool) && hasClientSecretCipher(httpTool.headerSecret)) {
    const prevHttpTool =
      isPlainRecord(prevRecord?.httpTool) && 'headerSecret' in prevRecord.httpTool
        ? prevRecord.httpTool
        : undefined;
    const targetMatched = Boolean(
      prevHttpTool &&
      isTargetOriginUnchanged(
        {
          kind: 'http',
          baseUrl: typeof prevHttpTool.baseUrl === 'string' ? prevHttpTool.baseUrl : undefined,
          toolPath: typeof prevHttpTool.path === 'string' ? prevHttpTool.path : undefined
        },
        {
          kind: 'http',
          baseUrl: typeof httpTool.baseUrl === 'string' ? httpTool.baseUrl : undefined,
          toolPath: typeof httpTool.path === 'string' ? httpTool.path : undefined
        }
      )
    );
    httpTool.headerSecret = mergeBoundHeaderSecret({
      incoming: httpTool.headerSecret,
      stored: prevHttpTool?.headerSecret,
      targetMatched,
      onUnmatchedCipher
    });
  }
};

const getToolConfigHeadersTarget = (toolConfig: unknown): SecretTargetSpec | undefined => {
  if (!isPlainRecord(toolConfig)) return undefined;

  if (isPlainRecord(toolConfig.mcpToolSet) && typeof toolConfig.mcpToolSet.url === 'string') {
    return { kind: 'mcp', url: toolConfig.mcpToolSet.url };
  }
  if (isPlainRecord(toolConfig.mcpTool) && typeof toolConfig.mcpTool.url === 'string') {
    return { kind: 'mcp', url: toolConfig.mcpTool.url };
  }
  if (isPlainRecord(toolConfig.httpToolSet)) {
    return {
      kind: 'http',
      baseUrl:
        typeof toolConfig.httpToolSet.baseUrl === 'string'
          ? toolConfig.httpToolSet.baseUrl
          : undefined
    };
  }
  if (isPlainRecord(toolConfig.httpTool) && typeof toolConfig.httpTool.path === 'string') {
    return {
      kind: 'http',
      baseUrl:
        typeof toolConfig.httpTool.baseUrl === 'string' ? toolConfig.httpTool.baseUrl : undefined,
      toolPath: toolConfig.httpTool.path
    };
  }
  return undefined;
};

const maskSelectedToolSecrets = (selectedTool: unknown) => {
  if (!isPlainRecord(selectedTool)) return;
  maskToolConfigSecrets(selectedTool.toolConfig);

  if (!isPlainRecord(selectedTool.config)) return;
  const config = selectedTool.config;

  if (isPlainRecord(config[NodeInputKeyEnum.systemInputConfig])) {
    config[NodeInputKeyEnum.systemInputConfig] = maskManualSystemConfig(
      config[NodeInputKeyEnum.systemInputConfig]
    );
  }
  if (config[NodeInputKeyEnum.headerSecret]) {
    const masked = maskStoreSafely(config[NodeInputKeyEnum.headerSecret]);
    if (masked) config[NodeInputKeyEnum.headerSecret] = masked;
  }
  for (const [cfgKey, cfgVal] of Object.entries(config)) {
    if (cfgKey === NodeInputKeyEnum.systemInputConfig || cfgKey === NodeInputKeyEnum.headerSecret) {
      continue;
    }
    config[cfgKey] = maskSingleSecretIfConfigured(cfgVal);
  }
};

const selectedToolHasClientCipher = (selectedTool: unknown): boolean => {
  if (!isPlainRecord(selectedTool)) return false;
  if (toolConfigHasClientCipher(selectedTool.toolConfig)) return true;

  if (!isPlainRecord(selectedTool.config)) return false;
  const config = selectedTool.config;
  const sysConfig = config[NodeInputKeyEnum.systemInputConfig];
  if (
    isPlainRecord(sysConfig) &&
    sysConfig.type === 'manual' &&
    hasClientSecretCipher(sysConfig.value)
  ) {
    return true;
  }
  if (hasClientSecretCipher(config[NodeInputKeyEnum.headerSecret])) {
    return true;
  }
  return Object.entries(config).some(
    ([cfgKey, cfgVal]) =>
      cfgKey !== NodeInputKeyEnum.systemInputConfig &&
      cfgKey !== NodeInputKeyEnum.headerSecret &&
      isClientSecretCipher(cfgVal)
  );
};

const hydrateSelectedToolSecrets = ({
  selectedTool,
  prevSelectedTool,
  onUnmatchedCipher
}: {
  selectedTool: unknown;
  prevSelectedTool: unknown;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}) => {
  if (!isPlainRecord(selectedTool)) return;
  const prevRecord = isPlainRecord(prevSelectedTool) ? prevSelectedTool : undefined;

  hydrateToolConfigSecrets({
    toolConfig: selectedTool.toolConfig,
    prevToolConfig: prevRecord?.toolConfig,
    onUnmatchedCipher
  });

  if (!isPlainRecord(selectedTool.config)) return;
  const config = selectedTool.config;
  const prevConfig = isPlainRecord(prevRecord?.config) ? prevRecord.config : undefined;

  const sysConfig = config[NodeInputKeyEnum.systemInputConfig];
  if (
    isPlainRecord(sysConfig) &&
    sysConfig.type === 'manual' &&
    hasClientSecretCipher(sysConfig.value)
  ) {
    config[NodeInputKeyEnum.systemInputConfig] = hydrateManualSystemConfig({
      incoming: sysConfig,
      stored: prevConfig?.[NodeInputKeyEnum.systemInputConfig],
      targetMatched: Boolean(prevRecord),
      onUnmatchedCipher
    });
  }

  if (hasClientSecretCipher(config[NodeInputKeyEnum.headerSecret])) {
    const getSelectedToolHeaderTarget = (tool: Record<string, unknown> | undefined) => {
      if (!tool) return undefined;
      const fromToolConfig = getToolConfigHeadersTarget(tool.toolConfig);
      if (fromToolConfig) return fromToolConfig;
      const toolCfg = isPlainRecord(tool.config) ? tool.config : undefined;
      const rawUrl = toolCfg?.[NodeInputKeyEnum.httpReqUrl];
      return typeof rawUrl === 'string'
        ? ({ kind: 'mcp', url: rawUrl } as SecretTargetSpec)
        : undefined;
    };
    const prevTarget = getSelectedToolHeaderTarget(prevRecord);
    const currTarget = getSelectedToolHeaderTarget(selectedTool);
    const targetMatched = Boolean(
      prevRecord && prevTarget && currTarget && isTargetOriginUnchanged(prevTarget, currTarget)
    );
    config[NodeInputKeyEnum.headerSecret] = mergeBoundHeaderSecret({
      incoming: config[NodeInputKeyEnum.headerSecret],
      stored: prevConfig?.[NodeInputKeyEnum.headerSecret],
      targetMatched,
      onUnmatchedCipher
    });
  }

  for (const [cfgKey, cfgVal] of Object.entries(config)) {
    if (
      cfgKey === NodeInputKeyEnum.systemInputConfig ||
      cfgKey === NodeInputKeyEnum.headerSecret ||
      !isClientSecretCipher(cfgVal)
    ) {
      continue;
    }
    const storedField =
      prevConfig && Object.hasOwn(prevConfig, cfgKey) ? prevConfig[cfgKey] : undefined;
    config[cfgKey] = mergeSingleSecretItem({
      incoming: cfgVal,
      stored: storedField,
      targetMatched: Boolean(prevRecord),
      onUnmatchedCipher
    });
  }
};

const isPasswordInput = (input: StoreNodeItemType['inputs'][number]) =>
  Boolean(input.renderTypeList?.includes(FlowNodeInputTypeEnum.password));

const maskInputSecretValue = ({
  flowNodeType,
  input
}: {
  flowNodeType: FlowNodeTypeEnum;
  input: StoreNodeItemType['inputs'][number];
}) => {
  if (flowNodeType === FlowNodeTypeEnum.agent && input.key === NodeInputKeyEnum.selectedTools) {
    if (Array.isArray(input.value)) {
      input.value.forEach(maskSelectedToolSecrets);
    }
    return;
  }

  if (isPasswordInput(input)) {
    input.value = maskSingleSecretIfConfigured(input.value);
    return;
  }

  const kind = getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key });
  if (!kind || !isPlainRecord(input.value)) return;

  if (kind === 'headers') {
    const masked = maskStoreSafely(input.value);
    if (masked) {
      input.value = masked;
    }
    return;
  }

  if (input.value.type === 'manual') {
    input.value = maskManualSystemConfig(input.value);
  }
};

/**
 * 在编排详情下发给客户端前，将节点中所有 `{ secret: "<AES-GCM>" }` 替换为 `MASKED_SECRET_VALUE`。
 */
export const maskWorkflowNodesSecrets = (nodes: StoreNodeItemType[]): StoreNodeItemType[] => {
  for (const node of nodes) {
    maskToolConfigSecrets(node.toolConfig);

    if (Array.isArray(node.inputs)) {
      for (const input of node.inputs) {
        maskInputSecretValue({ flowNodeType: node.flowNodeType, input });
      }
    }
  }

  return nodes;
};

const getNodeHeadersTarget = (node?: StoreNodeItemType): SecretTargetSpec | undefined => {
  if (!node) return undefined;

  const fromToolConfig = getToolConfigHeadersTarget(node.toolConfig);
  if (fromToolConfig) return fromToolConfig;

  const reqUrlInput = node.inputs?.find((input) => input.key === NodeInputKeyEnum.httpReqUrl);
  if (reqUrlInput && typeof reqUrlInput.value === 'string') {
    return { kind: 'mcp', url: reqUrlInput.value };
  }

  return undefined;
};

const inputHasClientCipher = ({
  flowNodeType,
  input
}: {
  flowNodeType: FlowNodeTypeEnum;
  input: StoreNodeItemType['inputs'][number];
}): boolean => {
  if (flowNodeType === FlowNodeTypeEnum.agent && input.key === NodeInputKeyEnum.selectedTools) {
    return Array.isArray(input.value) && input.value.some(selectedToolHasClientCipher);
  }

  if (isPasswordInput(input) && isClientSecretCipher(input.value)) {
    return true;
  }

  const kind = getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key });
  if (!kind || !isPlainRecord(input.value)) return false;

  if (kind === 'headers') {
    return hasClientSecretCipher(input.value);
  }

  if (input.value.type === 'manual' && isPlainRecord(input.value.value)) {
    return hasClientSecretCipher(input.value.value);
  }
  return isClientSecretCipher(input.value);
};

const nodesHaveClientSecretCipher = (nodes: StoreNodeItemType[]): boolean =>
  nodes.some(
    (node) =>
      toolConfigHasClientCipher(node.toolConfig) ||
      Boolean(
        node.inputs?.some((input) =>
          inputHasClientCipher({ flowNodeType: node.flowNodeType, input })
        )
      )
  );

const hydrateNodeInputsSecrets = ({
  node,
  prevNode,
  onUnmatchedCipher
}: {
  node: StoreNodeItemType;
  prevNode?: StoreNodeItemType;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}) => {
  if (!Array.isArray(node.inputs)) return;

  for (const input of node.inputs) {
    if (!inputHasClientCipher({ flowNodeType: node.flowNodeType, input })) continue;

    const prevInput = prevNode?.inputs?.find((item) => item.key === input.key);

    if (
      node.flowNodeType === FlowNodeTypeEnum.agent &&
      input.key === NodeInputKeyEnum.selectedTools &&
      Array.isArray(input.value)
    ) {
      const prevSelectedList = Array.isArray(prevInput?.value) ? prevInput.value : undefined;
      for (const selectedTool of input.value) {
        if (!selectedToolHasClientCipher(selectedTool)) continue;
        const prevSelectedTool =
          isPlainRecord(selectedTool) && typeof selectedTool.id === 'string'
            ? prevSelectedList?.find((item) => isPlainRecord(item) && item.id === selectedTool.id)
            : undefined;
        hydrateSelectedToolSecrets({
          selectedTool,
          prevSelectedTool,
          onUnmatchedCipher
        });
      }
      continue;
    }

    if (isPasswordInput(input) && isClientSecretCipher(input.value)) {
      input.value = mergeSingleSecretItem({
        incoming: input.value,
        stored: prevInput?.value,
        targetMatched: Boolean(prevNode),
        onUnmatchedCipher
      });
      continue;
    }

    const kind = getWorkflowSecretInputKind({
      flowNodeType: node.flowNodeType,
      inputKey: input.key
    });

    if (kind === 'headers') {
      const prevTarget = getNodeHeadersTarget(prevNode);
      const currTarget = getNodeHeadersTarget(node);
      const targetMatched = Boolean(
        prevTarget && currTarget && isTargetOriginUnchanged(prevTarget, currTarget)
      );
      input.value = mergeBoundHeaderSecret({
        incoming: input.value,
        stored: prevInput?.value,
        targetMatched,
        onUnmatchedCipher
      });
      continue;
    }

    if (kind === 'systemConfig' && isPlainRecord(input.value) && input.value.type === 'manual') {
      input.value = hydrateManualSystemConfig({
        incoming: input.value,
        stored: prevInput?.value,
        targetMatched: Boolean(prevNode),
        onUnmatchedCipher
      });
    }
  }
};

/**
 * 将工作流节点中的客户端 `{ secret }` 占位/密文回填为服务端同 `(nodeId, slot, key)` 真实密文。
 * 仅在节点确实存在 `{ secret }` 时才懒加载历史节点；`headers` 类凭据额外校验静态 `origin` 未变化。
 */
export const hydrateWorkflowNodeSecrets = async ({
  nodes,
  loadPreviousNodes,
  onUnmatchedCipher
}: {
  nodes: StoreNodeItemType[];
  loadPreviousNodes: () => Promise<StoreNodeItemType[]>;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}): Promise<StoreNodeItemType[]> => {
  if (!nodesHaveClientSecretCipher(nodes)) {
    return nodes;
  }

  const previousNodes = await loadPreviousNodes();
  const prevNodeMap = new Map(previousNodes.map((node) => [node.nodeId, node]));

  for (const node of nodes) {
    const prevNode = prevNodeMap.get(node.nodeId);

    hydrateToolConfigSecrets({
      toolConfig: node.toolConfig,
      prevToolConfig: prevNode?.toolConfig,
      onUnmatchedCipher
    });

    hydrateNodeInputsSecrets({
      node,
      prevNode,
      onUnmatchedCipher
    });
  }

  return nodes;
};

type ResolveToolTestSecretParams =
  | {
      kind: 'mcp';
      req: AuthAppReqType;
      appId?: string;
      nodeId?: string;
      url: string;
      headerSecret?: StoreSecretValueType;
    }
  | {
      kind: 'http';
      req: AuthAppReqType;
      appId?: string;
      nodeId?: string;
      toolName?: string;
      baseUrl: string;
      toolPath: string;
      method?: string;
      headerSecret?: StoreSecretValueType;
    };

const resolveStoredHttpTestTarget = ({
  node,
  toolName,
  baseUrl,
  toolPath
}: {
  node?: StoreNodeItemType;
  toolName?: string;
  baseUrl: string;
  toolPath: string;
}): { stored?: unknown; targetMatched: boolean } => {
  if (!node?.toolConfig) {
    return { targetMatched: false };
  }

  const httpToolSet = node.toolConfig.httpToolSet;
  if (httpToolSet && 'baseUrl' in httpToolSet) {
    const matchedTool = toolName
      ? httpToolSet.toolList?.find((tool) => tool.name === toolName)
      : undefined;
    const matchedToolSecret =
      matchedTool && 'headerSecret' in matchedTool ? matchedTool.headerSecret : undefined;
    const matchedToolPath =
      matchedTool && 'path' in matchedTool && typeof matchedTool.path === 'string'
        ? matchedTool.path
        : undefined;

    // 单个工具显式配置了非空工具级密钥时优先绑定该工具，否则回退绑定工具集公共 headerSecret。
    if (matchedToolSecret && Object.keys(matchedToolSecret).length > 0) {
      return {
        stored: matchedToolSecret,
        targetMatched: isTargetOriginUnchanged(
          {
            kind: 'http',
            baseUrl: httpToolSet.baseUrl,
            toolPath: matchedToolPath
          },
          {
            kind: 'http',
            baseUrl,
            toolPath
          }
        )
      };
    }

    return {
      stored: httpToolSet.headerSecret,
      targetMatched: isTargetOriginUnchanged(
        { kind: 'http', baseUrl: httpToolSet.baseUrl },
        { kind: 'http', baseUrl, toolPath }
      )
    };
  }

  if (node.toolConfig.httpTool && 'headerSecret' in node.toolConfig.httpTool) {
    const httpTool = node.toolConfig.httpTool;
    return {
      stored: httpTool.headerSecret,
      targetMatched: isTargetOriginUnchanged(
        {
          kind: 'http',
          baseUrl: httpTool.baseUrl,
          toolPath: httpTool.path
        },
        {
          kind: 'http',
          baseUrl,
          toolPath
        }
      )
    };
  }

  return { targetMatched: false };
};

/**
 * 为工具调试接口解析并校验 `headerSecret`：
 * - 无客户端 `{ secret }` 时直接透传明文 / `{ ref }`，支持新建工具首次连通性测试；
 * - 携带任何 `{ secret }` 时强制要求 `appId` + `WritePermissionVal` + 目标静态 `origin` 一致，禁止直接解密客户端密文。
 */
export const resolveToolTestHeaderSecret = async (
  params: ResolveToolTestSecretParams
): Promise<StoreSecretValueType | undefined> => {
  if (!hasClientSecretCipher(params.headerSecret)) {
    return params.headerSecret;
  }

  if (!params.appId) {
    throw new UserConfigError('使用已保存的密钥测试工具时必须指定所属应用');
  }

  const { app } = await authApp({
    req: params.req,
    authToken: true,
    appId: params.appId,
    per: WritePermissionVal
  });
  const draftWorkflow = await getAppDraftWorkflow(app._id, app);

  if (params.kind === 'mcp') {
    const targetNode = params.nodeId
      ? draftWorkflow.nodes.find((node) => node.nodeId === params.nodeId)
      : draftWorkflow.nodes.find((node) => Boolean(node.toolConfig?.mcpToolSet));

    const mcpToolSet = targetNode?.toolConfig?.mcpToolSet;
    const storedMcp = mcpToolSet && 'url' in mcpToolSet ? mcpToolSet : undefined;
    const storedInlineTool =
      !storedMcp && targetNode?.toolConfig?.mcpTool && 'url' in targetNode.toolConfig.mcpTool
        ? targetNode.toolConfig.mcpTool
        : undefined;

    const storedUrl = storedMcp?.url ?? storedInlineTool?.url;
    const storedSecret = storedMcp?.headerSecret ?? storedInlineTool?.headerSecret;
    const targetMatched = Boolean(
      (storedMcp || storedInlineTool) &&
      isTargetOriginUnchanged({ kind: 'mcp', url: storedUrl }, { kind: 'mcp', url: params.url })
    );

    return mergeBoundHeaderSecret({
      incoming: params.headerSecret,
      stored: storedSecret,
      targetMatched,
      onUnmatchedCipher: 'reject'
    });
  }

  const targetNode = params.nodeId
    ? draftWorkflow.nodes.find((node) => node.nodeId === params.nodeId)
    : draftWorkflow.nodes.find((node) => Boolean(node.toolConfig?.httpToolSet));

  const { stored, targetMatched } = resolveStoredHttpTestTarget({
    node: targetNode,
    toolName: params.toolName,
    baseUrl: params.baseUrl,
    toolPath: params.toolPath
  });

  return mergeBoundHeaderSecret({
    incoming: params.headerSecret,
    stored,
    targetMatched,
    onUnmatchedCipher: 'reject'
  });
};

/**
 * 在合并服务端已保存会话变量前拦截客户端提交的任何 `{ secret }` 密文对象，防止调试变量解密 oracle。
 */
export const assertNoClientSecretCipherInVariables = (variables?: Record<string, unknown>) => {
  if (!isPlainRecord(variables)) return;

  for (const [key, value] of Object.entries(variables)) {
    if (hasClientSecretCipher(value)) {
      throw new UserConfigError(`变量 ${key} 不允许直接提交密文凭据，请重新输入`);
    }
  }
};
