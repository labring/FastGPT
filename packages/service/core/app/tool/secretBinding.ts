import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  type SecretValueType,
  SecretValueTypeSchema,
  type StoreSecretValueType,
  StoreSecretValueTypeSchema
} from '@fastgpt/global/common/secret/type';
import {
  hasClientSecretCipher,
  isClientSecretCipher,
  isSecretValueConfigured
} from '@fastgpt/global/common/secret/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { getWorkflowSecretInputKind } from '@fastgpt/global/common/workflow/input';
import { str2OpenApiSchema } from '@fastgpt/global/core/app/jsonschema';
import { pathData2ToolList } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { translateApiMessageWithParams } from '../../../common/i18n/request';
import { encryptSecretValue } from '../../../common/secret/utils';
import { fetchOpenAPISchemaByUrl } from '../httpTool/schema';
import {
  extractStaticUrlOrigin,
  isHttpToolInheritingCommonSecret,
  resolveHttpToolTargetOrigin
} from '../httpTool/url';

type OnUnmatchedCipherMode = 'reject' | 'strip';

type SecretTargetSpec =
  | { kind: 'mcp'; url?: string }
  | { kind: 'http'; baseUrl?: string; toolPath?: string };

type ResolvedOpenApiSchemaTarget = {
  serverPath: string;
  toolList: Array<{ name: string; path: string; method: string }>;
};

const UNMATCHED_CIPHER_ERROR = 'The credential is invalid or the target address has changed';

const createSecretBindingError = ({
  message,
  displayKey,
  params
}: {
  message: string;
  displayKey: string;
  params?: Record<string, unknown>;
}): UserConfigError => {
  if (!params) {
    return new UserConfigError(message, displayKey);
  }
  const translated = translateApiMessageWithParams({ message: displayKey, params });
  return new UserConfigError(message, translated !== displayKey ? translated : undefined);
};

const defaultResolveOpenApiSchema = async (
  apiSchemaUrl: string
): Promise<ResolvedOpenApiSchemaTarget> => {
  const bundledSchema = await fetchOpenAPISchemaByUrl(apiSchemaUrl);
  const apiSchemaStr = JSON.stringify(bundledSchema);
  if (!apiSchemaStr) {
    throw createSecretBindingError({
      message: UNMATCHED_CIPHER_ERROR,
      displayKey: i18nT('app:secret_binding_error_reconfigure_required')
    });
  }
  const { pathData, serverPath } = await str2OpenApiSchema(apiSchemaStr);
  const toolList = await pathData2ToolList(pathData);
  return {
    serverPath,
    toolList: toolList.map(({ name, path, method }) => ({ name, path, method }))
  };
};

const getSecretTargetOrigin = (target: SecretTargetSpec): string | undefined =>
  target.kind === 'mcp'
    ? extractStaticUrlOrigin(target.url)
    : resolveHttpToolTargetOrigin({ baseUrl: target.baseUrl, toolPath: target.toolPath });

const isTargetOriginUnchanged = (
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
  onUnmatchedCipher
}: {
  incoming: unknown;
  stored?: unknown;
  targetMatched: boolean;
  onUnmatchedCipher: OnUnmatchedCipherMode;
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
    throw createSecretBindingError({
      message: UNMATCHED_CIPHER_ERROR,
      displayKey: i18nT('app:secret_binding_error_reconfigure_required')
    });
  }
  return { value: '' };
};

/**
 * 合并客户端提交的 `headerSecret` 与服务端已落库凭据。
 * - 明文 `{ value }` 与环境变量 `{ ref }` 按输入保留；
 * - 任何 `{ secret }` 占位/密文绝不由客户端文本解密，仅当 `targetMatched` 且同 key 存在服务端已保存密文时复用；
 * - 未命中时按 `onUnmatchedCipher` 抛出 `UserConfigError`（保存/更新/测试/调试）或剥离为空值（创建导入兜底）。
 */
const mergeBoundHeaderSecret = ({
  incoming,
  stored,
  targetMatched,
  onUnmatchedCipher
}: {
  incoming: unknown;
  stored?: unknown;
  targetMatched: boolean;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}): StoreSecretValueType | undefined => {
  if (incoming === undefined || incoming === null || !isPlainRecord(incoming)) {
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
      onUnmatchedCipher
    });
    if (merged) {
      result[key] = merged;
    }
  }

  return result;
};

/** 校验并回填 MCP 工具集（或工作流内联 MCP 节点）的 `headerSecret`。 */
export const hydrateMcpToolSetHeaderSecret = ({
  incomingUrl,
  incomingHeaderSecret,
  storedMcpToolSet,
  onUnmatchedCipher
}: {
  incomingUrl: unknown;
  incomingHeaderSecret: unknown;
  storedMcpToolSet: unknown;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}): StoreSecretValueType | undefined => {
  if (!hasClientSecretCipher(incomingHeaderSecret)) {
    return StoreSecretValueTypeSchema.safeParse(incomingHeaderSecret).data;
  }

  const prevMcp = isPlainRecord(storedMcpToolSet) ? storedMcpToolSet : undefined;
  const targetMatched = Boolean(
    prevMcp &&
    typeof prevMcp.url === 'string' &&
    typeof incomingUrl === 'string' &&
    isTargetOriginUnchanged({ kind: 'mcp', url: prevMcp.url }, { kind: 'mcp', url: incomingUrl })
  );

  return mergeBoundHeaderSecret({
    incoming: incomingHeaderSecret,
    stored: prevMcp?.headerSecret,
    targetMatched,
    onUnmatchedCipher
  });
};

const hasConfiguredHeaderSecret = (store: unknown): boolean =>
  isPlainRecord(store) && Object.values(store).some(isSecretValueConfigured);

const getPinnedHttpToolSetOrigin = (httpToolSet?: Record<string, unknown>): string | undefined => {
  if (!httpToolSet) return undefined;
  const baseUrl = typeof httpToolSet.baseUrl === 'string' ? httpToolSet.baseUrl.trim() : '';
  if (baseUrl) {
    return extractStaticUrlOrigin(baseUrl);
  }
  const secretOrigin =
    typeof httpToolSet.secretOrigin === 'string' ? httpToolSet.secretOrigin.trim() : '';
  return extractStaticUrlOrigin(secretOrigin);
};

const resolveOpenApiServiceOrigin = async ({
  apiSchemaUrl,
  resolveOpenApiSchema
}: {
  apiSchemaUrl: string;
  resolveOpenApiSchema: (apiSchemaUrl: string) => Promise<ResolvedOpenApiSchemaTarget>;
}): Promise<string | undefined> => {
  const schema = await resolveOpenApiSchema(apiSchemaUrl);
  const serverOrigin = extractStaticUrlOrigin(schema.serverPath);
  if (!serverOrigin) return undefined;

  const allToolsMatchOrigin = schema.toolList.every(
    (tool) =>
      resolveHttpToolTargetOrigin({
        baseUrl: schema.serverPath,
        toolPath: tool.path
      }) === serverOrigin
  );
  return allToolsMatchOrigin ? serverOrigin : undefined;
};

const isInlineHttpToolSetConfig = (
  incoming: Record<string, unknown>,
  prev?: Record<string, unknown>
): boolean => {
  if (
    typeof incoming.apiSchemaUrl === 'string' ||
    typeof prev?.apiSchemaUrl === 'string' ||
    typeof incoming.secretOrigin === 'string' ||
    typeof prev?.secretOrigin === 'string'
  ) {
    return true;
  }
  const hasStandaloneMarkers =
    'apiSchemaStr' in incoming ||
    (Array.isArray(incoming.toolList) &&
      incoming.toolList.some((tool) => isPlainRecord(tool) && typeof tool.path === 'string'));
  if (hasStandaloneMarkers) return false;

  return (
    !('apiSchemaStr' in (prev ?? {})) &&
    !(
      Array.isArray(prev?.toolList) &&
      prev.toolList.some((tool) => isPlainRecord(tool) && typeof tool.path === 'string')
    )
  );
};

const isStandaloneHttpCommonTargetMatched = ({
  incoming,
  prevHttp
}: {
  incoming: { baseUrl?: unknown; toolList?: unknown };
  prevHttp?: Record<string, unknown>;
}): boolean => {
  if (!prevHttp) return false;

  const storedBase = typeof prevHttp.baseUrl === 'string' ? prevHttp.baseUrl.trim() : '';
  const incomingBase = typeof incoming.baseUrl === 'string' ? incoming.baseUrl.trim() : '';
  const storedBaseOrigin = extractStaticUrlOrigin(storedBase);
  const incomingBaseOrigin = extractStaticUrlOrigin(incomingBase);

  const incomingTools = Array.isArray(incoming.toolList)
    ? incoming.toolList.filter(isPlainRecord)
    : [];
  const inheritingTools = incomingTools.filter((tool) =>
    isHttpToolInheritingCommonSecret(tool.headerSecret)
  );
  const prevToolList = Array.isArray(prevHttp.toolList) ? prevHttp.toolList : undefined;

  if (storedBase || incomingBase) {
    if (!storedBaseOrigin || !incomingBaseOrigin || storedBaseOrigin !== incomingBaseOrigin) {
      return false;
    }

    // 公共凭据不仅绑定 baseUrl，还必须确保所有继承公共凭据的子工具最终请求 origin 未偏离。
    return inheritingTools.every((tool) => {
      if (typeof tool.path !== 'string') return false;
      const toolOrigin = resolveHttpToolTargetOrigin({
        baseUrl: incomingBase,
        toolPath: tool.path
      });
      return toolOrigin === storedBaseOrigin;
    });
  }

  // 无 baseUrl 时，子工具路径自身承载完整 URL，仅当存在继承子工具且各子工具目标均匹配时才允许复用。
  if (inheritingTools.length === 0) {
    return false;
  }

  return inheritingTools.every((tool) => {
    if (typeof tool.name !== 'string' || typeof tool.path !== 'string') return false;
    const prevTool = prevToolList?.find((item) => isPlainRecord(item) && item.name === tool.name);
    const prevToolPath =
      isPlainRecord(prevTool) && typeof prevTool.path === 'string' ? prevTool.path : undefined;
    if (!prevToolPath) return false;

    return isTargetOriginUnchanged(
      { kind: 'http', baseUrl: undefined, toolPath: prevToolPath },
      { kind: 'http', baseUrl: undefined, toolPath: tool.path }
    );
  });
};

/**
 * 校验并回填独立 HTTP 工具集的公共 `headerSecret` 与子工具 `headerSecret`：
 * - 公共 `headerSecret` 按最终继承它的全部子工具实际出站 `origin` 校验，阻断跨源 `toolPath` 借用公共密钥。
 */
export const hydrateHttpToolSetSecrets = ({
  incoming,
  stored,
  onUnmatchedCipher
}: {
  incoming: {
    baseUrl?: unknown;
    headerSecret?: unknown;
    toolList?: unknown;
  };
  stored: unknown;
  onUnmatchedCipher: OnUnmatchedCipherMode;
}): {
  headerSecret: StoreSecretValueType | undefined;
  toolList: unknown[] | undefined;
} => {
  const prevHttp = isPlainRecord(stored) ? stored : undefined;

  const nextHeaderSecret = hasClientSecretCipher(incoming.headerSecret)
    ? mergeBoundHeaderSecret({
        incoming: incoming.headerSecret,
        stored: prevHttp?.headerSecret,
        targetMatched: isStandaloneHttpCommonTargetMatched({ incoming, prevHttp }),
        onUnmatchedCipher
      })
    : StoreSecretValueTypeSchema.safeParse(incoming.headerSecret).data;

  const prevToolList = Array.isArray(prevHttp?.toolList) ? prevHttp.toolList : undefined;
  const storedBase = typeof prevHttp?.baseUrl === 'string' ? prevHttp.baseUrl : undefined;
  const incomingBase = typeof incoming.baseUrl === 'string' ? incoming.baseUrl : undefined;

  const nextToolList = Array.isArray(incoming.toolList)
    ? incoming.toolList.map((tool) => {
        if (!isPlainRecord(tool) || !hasClientSecretCipher(tool.headerSecret)) {
          return tool;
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
              baseUrl: storedBase,
              toolPath: typeof prevToolRecord.path === 'string' ? prevToolRecord.path : undefined
            },
            {
              kind: 'http',
              baseUrl: incomingBase,
              toolPath: typeof tool.path === 'string' ? tool.path : undefined
            }
          )
        );
        return {
          ...tool,
          headerSecret: mergeBoundHeaderSecret({
            incoming: tool.headerSecret,
            stored: prevToolRecord?.headerSecret,
            targetMatched,
            onUnmatchedCipher
          })
        };
      })
    : undefined;

  return {
    headerSecret: nextHeaderSecret,
    toolList: nextToolList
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

const hydrateInlineHttpToolSet = async ({
  httpToolSet,
  prevHttpToolSet,
  onUnmatchedCipher,
  resolveOpenApiSchema
}: {
  httpToolSet: Record<string, unknown>;
  prevHttpToolSet?: unknown;
  onUnmatchedCipher: OnUnmatchedCipherMode;
  resolveOpenApiSchema: (apiSchemaUrl: string) => Promise<ResolvedOpenApiSchemaTarget>;
}) => {
  const prevHttp = isPlainRecord(prevHttpToolSet) ? prevHttpToolSet : undefined;
  const storedPinnedOrigin = getPinnedHttpToolSetOrigin(prevHttp);
  const incomingBase = typeof httpToolSet.baseUrl === 'string' ? httpToolSet.baseUrl.trim() : '';
  const incomingBaseOrigin = extractStaticUrlOrigin(incomingBase);
  const incomingSchemaUrl =
    typeof httpToolSet.apiSchemaUrl === 'string' ? httpToolSet.apiSchemaUrl.trim() : '';
  const hasCipher = hasClientSecretCipher(httpToolSet.headerSecret);

  if (incomingBase) {
    if (hasCipher) {
      const targetMatched = Boolean(
        storedPinnedOrigin && incomingBaseOrigin && storedPinnedOrigin === incomingBaseOrigin
      );
      httpToolSet.headerSecret = mergeBoundHeaderSecret({
        incoming: httpToolSet.headerSecret,
        stored: prevHttp?.headerSecret,
        targetMatched,
        onUnmatchedCipher
      });
    }
    delete httpToolSet.secretOrigin;
    return;
  }

  if (!hasCipher && !hasConfiguredHeaderSecret(httpToolSet.headerSecret)) {
    delete httpToolSet.secretOrigin;
    return;
  }

  if (hasCipher) {
    if (!storedPinnedOrigin) {
      httpToolSet.headerSecret = mergeBoundHeaderSecret({
        incoming: httpToolSet.headerSecret,
        stored: prevHttp?.headerSecret,
        targetMatched: false,
        onUnmatchedCipher
      });
      if (!hasConfiguredHeaderSecret(httpToolSet.headerSecret)) {
        delete httpToolSet.secretOrigin;
        return;
      }
    } else {
      const currentServiceOrigin = incomingSchemaUrl
        ? await resolveOpenApiServiceOrigin({
            apiSchemaUrl: incomingSchemaUrl,
            resolveOpenApiSchema
          })
        : undefined;
      const targetMatched = Boolean(
        currentServiceOrigin && currentServiceOrigin === storedPinnedOrigin
      );
      httpToolSet.headerSecret = mergeBoundHeaderSecret({
        incoming: httpToolSet.headerSecret,
        stored: prevHttp?.headerSecret,
        targetMatched,
        onUnmatchedCipher
      });
      if (!hasConfiguredHeaderSecret(httpToolSet.headerSecret)) {
        delete httpToolSet.secretOrigin;
        return;
      }
      const nextOrigin = targetMatched ? storedPinnedOrigin : currentServiceOrigin;
      if (!nextOrigin) {
        throw createSecretBindingError({
          message: UNMATCHED_CIPHER_ERROR,
          displayKey: i18nT('app:secret_binding_error_reconfigure_required')
        });
      }
      httpToolSet.secretOrigin = nextOrigin;
      return;
    }
  }

  // 仅配置 apiSchemaUrl 且存在新配置的明文/引用凭据时，在服务端固定 OpenAPI 实际服务 origin。
  const currentServiceOrigin = incomingSchemaUrl
    ? await resolveOpenApiServiceOrigin({
        apiSchemaUrl: incomingSchemaUrl,
        resolveOpenApiSchema
      })
    : undefined;
  if (!currentServiceOrigin) {
    throw createSecretBindingError({
      message: UNMATCHED_CIPHER_ERROR,
      displayKey: i18nT('app:secret_binding_error_reconfigure_required')
    });
  }
  httpToolSet.secretOrigin = currentServiceOrigin;
};

const toolConfigHasInlineHttpToolSet = (toolConfig: unknown): boolean =>
  isPlainRecord(toolConfig) &&
  isPlainRecord(toolConfig.httpToolSet) &&
  !('toolId' in toolConfig.httpToolSet) &&
  isInlineHttpToolSetConfig(toolConfig.httpToolSet);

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

const resolveExpandedHttpToolSource = async ({
  httpTool,
  prevHttpSet,
  resolveOpenApiSchema
}: {
  httpTool: Record<string, unknown>;
  prevHttpSet: Record<string, unknown>;
  resolveOpenApiSchema: (apiSchemaUrl: string) => Promise<ResolvedOpenApiSchemaTarget>;
}): Promise<{ stored?: unknown; targetMatched: boolean }> => {
  const prevBaseUrl = typeof prevHttpSet.baseUrl === 'string' ? prevHttpSet.baseUrl.trim() : '';
  const prevSchemaUrl =
    typeof prevHttpSet.apiSchemaUrl === 'string' ? prevHttpSet.apiSchemaUrl.trim() : '';
  const currBaseUrl = typeof httpTool.baseUrl === 'string' ? httpTool.baseUrl : undefined;
  const currToolPath = typeof httpTool.path === 'string' ? httpTool.path : undefined;
  const prevToolList = Array.isArray(prevHttpSet.toolList) ? prevHttpSet.toolList : undefined;
  const matchedPrevTool = prevToolList?.find(
    (item) =>
      isPlainRecord(item) && typeof httpTool.name === 'string' && item.name === httpTool.name
  );
  const matchedPrevRecord = isPlainRecord(matchedPrevTool) ? matchedPrevTool : undefined;
  const matchedPrevPath =
    typeof matchedPrevRecord?.path === 'string' ? matchedPrevRecord.path : undefined;
  const matchedPrevSecret = matchedPrevRecord?.headerSecret;

  // 若父工具集子项显式配置了独立密钥，则只按该子项与对应路径绑定；否则回退绑定父工具集公共密钥。
  if (matchedPrevRecord && !isHttpToolInheritingCommonSecret(matchedPrevSecret)) {
    return {
      stored: matchedPrevSecret,
      targetMatched: isTargetOriginUnchanged(
        { kind: 'http', baseUrl: prevBaseUrl || undefined, toolPath: matchedPrevPath },
        { kind: 'http', baseUrl: currBaseUrl, toolPath: currToolPath }
      )
    };
  }

  if (prevBaseUrl) {
    return {
      stored: prevHttpSet.headerSecret,
      targetMatched: isTargetOriginUnchanged(
        { kind: 'http', baseUrl: prevBaseUrl, toolPath: matchedPrevPath },
        { kind: 'http', baseUrl: currBaseUrl, toolPath: currToolPath }
      )
    };
  }

  if (prevSchemaUrl) {
    const pinnedOrigin = getPinnedHttpToolSetOrigin(prevHttpSet);
    if (!pinnedOrigin) {
      return {
        stored: prevHttpSet.headerSecret,
        targetMatched: false
      };
    }

    const schema = await resolveOpenApiSchema(prevSchemaUrl);
    const currMethod = typeof httpTool.method === 'string' ? httpTool.method.toUpperCase() : '';
    const schemaTool = schema.toolList.find(
      (item) =>
        typeof httpTool.name === 'string' &&
        item.name === httpTool.name &&
        item.path === currToolPath &&
        (!currMethod || item.method.toUpperCase() === currMethod)
    );
    const schemaOrigin = extractStaticUrlOrigin(schema.serverPath);
    const schemaToolOrigin = schemaTool
      ? resolveHttpToolTargetOrigin({
          baseUrl: schema.serverPath,
          toolPath: schemaTool.path
        })
      : undefined;
    const currTargetOrigin = resolveHttpToolTargetOrigin({
      baseUrl: currBaseUrl,
      toolPath: currToolPath
    });
    return {
      stored: prevHttpSet.headerSecret,
      targetMatched: Boolean(
        schemaTool &&
        schemaOrigin === pinnedOrigin &&
        schemaToolOrigin === pinnedOrigin &&
        currTargetOrigin === pinnedOrigin
      )
    };
  }

  if (matchedPrevPath) {
    return {
      stored: prevHttpSet.headerSecret,
      targetMatched: isTargetOriginUnchanged(
        { kind: 'http', baseUrl: undefined, toolPath: matchedPrevPath },
        { kind: 'http', baseUrl: currBaseUrl, toolPath: currToolPath }
      )
    };
  }

  return { targetMatched: false };
};

const hydrateToolConfigSecrets = async ({
  toolConfig,
  prevToolConfig,
  onUnmatchedCipher,
  allowExpandedToolSetFallback,
  resolveOpenApiSchema
}: {
  toolConfig: unknown;
  prevToolConfig: unknown;
  onUnmatchedCipher: OnUnmatchedCipherMode;
  allowExpandedToolSetFallback: boolean;
  resolveOpenApiSchema: (apiSchemaUrl: string) => Promise<ResolvedOpenApiSchemaTarget>;
}) => {
  if (!isPlainRecord(toolConfig)) return;
  const prevRecord = isPlainRecord(prevToolConfig) ? prevToolConfig : undefined;

  const mcpToolSet = toolConfig.mcpToolSet;
  if (isPlainRecord(mcpToolSet) && hasClientSecretCipher(mcpToolSet.headerSecret)) {
    mcpToolSet.headerSecret = hydrateMcpToolSetHeaderSecret({
      incomingUrl: mcpToolSet.url,
      incomingHeaderSecret: mcpToolSet.headerSecret,
      storedMcpToolSet: prevRecord?.mcpToolSet,
      onUnmatchedCipher
    });
  }

  const mcpTool = toolConfig.mcpTool;
  if (isPlainRecord(mcpTool) && hasClientSecretCipher(mcpTool.headerSecret)) {
    const prevMcpTool =
      isPlainRecord(prevRecord?.mcpTool) && typeof prevRecord.mcpTool.url === 'string'
        ? prevRecord.mcpTool
        : undefined;
    // 画布单步调试会将内联 mcpToolSet 展开为同 nodeId 的 mcpTool 节点。
    const fallbackParentMcp =
      !prevMcpTool &&
      allowExpandedToolSetFallback &&
      isPlainRecord(prevRecord?.mcpToolSet) &&
      typeof prevRecord.mcpToolSet.url === 'string'
        ? prevRecord.mcpToolSet
        : undefined;

    mcpTool.headerSecret = hydrateMcpToolSetHeaderSecret({
      incomingUrl: mcpTool.url,
      incomingHeaderSecret: mcpTool.headerSecret,
      storedMcpToolSet: prevMcpTool ?? fallbackParentMcp,
      onUnmatchedCipher
    });
  }

  const httpToolSet = toolConfig.httpToolSet;
  if (isPlainRecord(httpToolSet) && !('toolId' in httpToolSet)) {
    const prevHttpToolSet = isPlainRecord(prevRecord?.httpToolSet)
      ? prevRecord.httpToolSet
      : undefined;
    if (isInlineHttpToolSetConfig(httpToolSet, prevHttpToolSet)) {
      await hydrateInlineHttpToolSet({
        httpToolSet,
        prevHttpToolSet,
        onUnmatchedCipher,
        resolveOpenApiSchema
      });
    } else if (
      hasClientSecretCipher(httpToolSet.headerSecret) ||
      (Array.isArray(httpToolSet.toolList) &&
        httpToolSet.toolList.some(
          (tool) => isPlainRecord(tool) && hasClientSecretCipher(tool.headerSecret)
        ))
    ) {
      const hydrated = hydrateHttpToolSetSecrets({
        incoming: httpToolSet,
        stored: prevHttpToolSet,
        onUnmatchedCipher
      });
      if (hasClientSecretCipher(httpToolSet.headerSecret)) {
        httpToolSet.headerSecret = hydrated.headerSecret;
      }
      if (hydrated.toolList !== undefined) {
        httpToolSet.toolList = hydrated.toolList;
      }
    }
  }

  const httpTool = toolConfig.httpTool;
  if (isPlainRecord(httpTool) && hasClientSecretCipher(httpTool.headerSecret)) {
    const prevHttpTool =
      isPlainRecord(prevRecord?.httpTool) && 'headerSecret' in prevRecord.httpTool
        ? prevRecord.httpTool
        : undefined;

    if (prevHttpTool) {
      const targetMatched = isTargetOriginUnchanged(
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
      );
      httpTool.headerSecret = mergeBoundHeaderSecret({
        incoming: httpTool.headerSecret,
        stored: prevHttpTool.headerSecret,
        targetMatched,
        onUnmatchedCipher
      });
    } else if (
      allowExpandedToolSetFallback &&
      isPlainRecord(prevRecord?.httpToolSet) &&
      !('toolId' in prevRecord.httpToolSet)
    ) {
      const { stored, targetMatched } = await resolveExpandedHttpToolSource({
        httpTool,
        prevHttpSet: prevRecord.httpToolSet,
        resolveOpenApiSchema
      });
      httpTool.headerSecret = mergeBoundHeaderSecret({
        incoming: httpTool.headerSecret,
        stored,
        targetMatched,
        onUnmatchedCipher
      });
    } else {
      httpTool.headerSecret = mergeBoundHeaderSecret({
        incoming: httpTool.headerSecret,
        stored: undefined,
        targetMatched: false,
        onUnmatchedCipher
      });
    }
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

const hydrateSelectedToolSecrets = async ({
  selectedTool,
  prevSelectedTool,
  onUnmatchedCipher,
  resolveOpenApiSchema
}: {
  selectedTool: unknown;
  prevSelectedTool: unknown;
  onUnmatchedCipher: OnUnmatchedCipherMode;
  resolveOpenApiSchema: (apiSchemaUrl: string) => Promise<ResolvedOpenApiSchemaTarget>;
}) => {
  if (!isPlainRecord(selectedTool)) return;
  const prevRecord = isPlainRecord(prevSelectedTool) ? prevSelectedTool : undefined;

  await hydrateToolConfigSecrets({
    toolConfig: selectedTool.toolConfig,
    prevToolConfig: prevRecord?.toolConfig,
    onUnmatchedCipher,
    allowExpandedToolSetFallback: false,
    resolveOpenApiSchema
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

const selectedToolNeedsSecretBinding = (selectedTool: unknown): boolean =>
  selectedToolHasClientCipher(selectedTool) ||
  (isPlainRecord(selectedTool) && toolConfigHasInlineHttpToolSet(selectedTool.toolConfig));

const inputNeedsSecretBinding = ({
  flowNodeType,
  input
}: {
  flowNodeType: FlowNodeTypeEnum;
  input: StoreNodeItemType['inputs'][number];
}): boolean => {
  if (flowNodeType === FlowNodeTypeEnum.agent && input.key === NodeInputKeyEnum.selectedTools) {
    return Array.isArray(input.value) && input.value.some(selectedToolNeedsSecretBinding);
  }
  return inputHasClientCipher({ flowNodeType, input });
};

const nodeHasClientSecretCipher = (node: StoreNodeItemType): boolean =>
  toolConfigHasClientCipher(node.toolConfig) ||
  Boolean(
    node.inputs?.some((input) => inputHasClientCipher({ flowNodeType: node.flowNodeType, input }))
  );

const nodeNeedsSecretBinding = (node: StoreNodeItemType): boolean =>
  nodeHasClientSecretCipher(node) ||
  toolConfigHasInlineHttpToolSet(node.toolConfig) ||
  Boolean(
    node.inputs?.some((input) => inputNeedsSecretBinding({ flowNodeType: node.flowNodeType, input }))
  );

const hydrateNodeInputsSecrets = async ({
  node,
  prevNode,
  onUnmatchedCipher,
  resolveOpenApiSchema
}: {
  node: StoreNodeItemType;
  prevNode?: StoreNodeItemType;
  onUnmatchedCipher: OnUnmatchedCipherMode;
  resolveOpenApiSchema: (apiSchemaUrl: string) => Promise<ResolvedOpenApiSchemaTarget>;
}) => {
  if (!Array.isArray(node.inputs)) return;

  for (const input of node.inputs) {
    if (!inputNeedsSecretBinding({ flowNodeType: node.flowNodeType, input })) continue;

    const prevInput = prevNode?.inputs?.find((item) => item.key === input.key);

    if (
      node.flowNodeType === FlowNodeTypeEnum.agent &&
      input.key === NodeInputKeyEnum.selectedTools &&
      Array.isArray(input.value)
    ) {
      const prevSelectedList = Array.isArray(prevInput?.value) ? prevInput.value : undefined;
      for (const selectedTool of input.value) {
        if (!selectedToolNeedsSecretBinding(selectedTool)) continue;
        const prevSelectedTool =
          isPlainRecord(selectedTool) && typeof selectedTool.id === 'string'
            ? prevSelectedList?.find((item) => isPlainRecord(item) && item.id === selectedTool.id)
            : undefined;
        await hydrateSelectedToolSecrets({
          selectedTool,
          prevSelectedTool,
          onUnmatchedCipher,
          resolveOpenApiSchema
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
 * 将工作流节点中的客户端 `{ secret }` 占位/密文回填为服务端同 `(nodeId, slot, key)` 真实密文，
 * 并为仅配置 `apiSchemaUrl` 的内联 HTTP 工具集在服务端固定实际服务 `secretOrigin`。
 * - 仅在节点确实存在 `{ secret }` 时才懒加载已保存节点（草稿或显式指定的历史源版本）；
 * - `allowExpandedToolSetFallback` 供工作流单步调试将展开后的子工具映射回草稿父工具集。
 */
export const hydrateWorkflowNodeSecrets = async ({
  nodes,
  loadPreviousNodes,
  onUnmatchedCipher,
  allowExpandedToolSetFallback = false,
  resolveOpenApiSchema = defaultResolveOpenApiSchema
}: {
  nodes: StoreNodeItemType[];
  loadPreviousNodes: () => Promise<StoreNodeItemType[]>;
  onUnmatchedCipher: OnUnmatchedCipherMode;
  allowExpandedToolSetFallback?: boolean;
  resolveOpenApiSchema?: (apiSchemaUrl: string) => Promise<ResolvedOpenApiSchemaTarget>;
}): Promise<StoreNodeItemType[]> => {
  if (!nodes.some(nodeNeedsSecretBinding)) {
    return nodes;
  }

  const prevNodeMap = nodes.some(nodeHasClientSecretCipher)
    ? new Map((await loadPreviousNodes()).map((node) => [node.nodeId, node]))
    : undefined;

  const schemaCache = new Map<string, Promise<ResolvedOpenApiSchemaTarget>>();
  const cachedResolveOpenApiSchema = (apiSchemaUrl: string) => {
    let pending = schemaCache.get(apiSchemaUrl);
    if (!pending) {
      pending = resolveOpenApiSchema(apiSchemaUrl);
      schemaCache.set(apiSchemaUrl, pending);
    }
    return pending;
  };

  for (const node of nodes) {
    if (!nodeNeedsSecretBinding(node)) continue;

    const prevNode = prevNodeMap?.get(node.nodeId);

    await hydrateToolConfigSecrets({
      toolConfig: node.toolConfig,
      prevToolConfig: prevNode?.toolConfig,
      onUnmatchedCipher,
      allowExpandedToolSetFallback,
      resolveOpenApiSchema: cachedResolveOpenApiSchema
    });

    await hydrateNodeInputsSecrets({
      node,
      prevNode,
      onUnmatchedCipher,
      resolveOpenApiSchema: cachedResolveOpenApiSchema
    });
  }

  return nodes;
};

type ResolveToolTestSecretParams =
  | {
      kind: 'mcp';
      loadStoredNodes?: () => Promise<StoreNodeItemType[]>;
      nodeId?: string;
      url: string;
      headerSecret?: StoreSecretValueType;
    }
  | {
      kind: 'http';
      loadStoredNodes?: () => Promise<StoreNodeItemType[]>;
      nodeId?: string;
      toolName?: string;
      baseUrl: string;
      toolPath: string;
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
  if (httpToolSet && !('toolId' in httpToolSet)) {
    const pinnedOrigin = getPinnedHttpToolSetOrigin(httpToolSet as Record<string, unknown>);
    const targetOrigin = resolveHttpToolTargetOrigin({ baseUrl, toolPath });
    const matchedTool = toolName
      ? httpToolSet.toolList?.find((tool) => tool.name === toolName)
      : undefined;
    const matchedToolSecret =
      matchedTool && 'headerSecret' in matchedTool ? matchedTool.headerSecret : undefined;
    const matchedToolPath =
      matchedTool && 'path' in matchedTool && typeof matchedTool.path === 'string'
        ? matchedTool.path
        : undefined;

    if (matchedTool) {
      if (!isHttpToolInheritingCommonSecret(matchedToolSecret)) {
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

      if (matchedToolPath) {
        return {
          stored: httpToolSet.headerSecret,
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
        targetMatched: Boolean(pinnedOrigin && targetOrigin && pinnedOrigin === targetOrigin)
      };
    }

    return {
      stored: httpToolSet.headerSecret,
      targetMatched: Boolean(pinnedOrigin && targetOrigin && pinnedOrigin === targetOrigin)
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
 * - 携带任何 `{ secret }` 时必须经由调用方注入的已鉴权 `loadStoredNodes` 按目标静态 `origin` 回填，禁止直接解密客户端密文。
 */
export const resolveToolTestHeaderSecret = async (
  params: ResolveToolTestSecretParams
): Promise<StoreSecretValueType | undefined> => {
  if (!hasClientSecretCipher(params.headerSecret)) {
    return params.headerSecret;
  }

  if (!params.loadStoredNodes) {
    throw createSecretBindingError({
      message: 'An app ID is required when testing a tool with saved credentials',
      displayKey: i18nT('app:secret_binding_error_app_required')
    });
  }

  const storedNodes = await params.loadStoredNodes();

  if (params.kind === 'mcp') {
    const targetNode = params.nodeId
      ? storedNodes.find((node) => node.nodeId === params.nodeId)
      : storedNodes.find((node) => Boolean(node.toolConfig?.mcpToolSet));

    const mcpToolSet = targetNode?.toolConfig?.mcpToolSet;
    const storedMcp = mcpToolSet && 'url' in mcpToolSet ? mcpToolSet : undefined;
    const storedInlineTool =
      !storedMcp && targetNode?.toolConfig?.mcpTool && 'url' in targetNode.toolConfig.mcpTool
        ? targetNode.toolConfig.mcpTool
        : undefined;

    return hydrateMcpToolSetHeaderSecret({
      incomingUrl: params.url,
      incomingHeaderSecret: params.headerSecret,
      storedMcpToolSet: storedMcp ?? storedInlineTool,
      onUnmatchedCipher: 'reject'
    });
  }

  const targetNode = params.nodeId
    ? storedNodes.find((node) => node.nodeId === params.nodeId)
    : storedNodes.find((node) => Boolean(node.toolConfig?.httpToolSet));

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
      throw createSecretBindingError({
        message: `Variable ${key} cannot submit encrypted credentials directly`,
        displayKey: i18nT('app:secret_binding_error_variable_cipher'),
        params: { variable: key }
      });
    }
  }
};
