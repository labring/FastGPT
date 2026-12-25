import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { isMaskedSecretValue } from '@fastgpt/global/common/secret/utils';
import {
  StoreSecretValueTypeSchema,
  type StoreSecretValueType
} from '@fastgpt/global/common/secret/type';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { resolveClientStoreSecretValue, storeSecretValue } from '../../../common/secret/utils';
import {
  TARGET_URL_CHANGED_ERROR,
  assertHttpBaseCredentialTargetUnchanged,
  assertHttpToolEndpointUnchanged,
  assertMcpCredentialTargetUnchanged,
  isSameToolTargetEndpoint,
  isTargetUrlWithinBaseUrl,
  tryResolveHttpToolOutboundUrl
} from '../httpTool/url';
import { buildOpenAPIHttpRequest } from '../httpTool/request';

export type SavedHttpToolSecretEntry = {
  name?: string;
  path?: string;
  method?: string;
  headerSecret?: StoreSecretValueType;
};

export type SavedHttpToolSetSecretConfig = {
  baseUrl: string;
  headerSecret?: StoreSecretValueType;
  toolList: SavedHttpToolSecretEntry[];
};

export type SavedMcpToolSetSecretConfig = {
  url: string;
  headerSecret?: StoreSecretValueType;
};

const hasMaskedEntry = (headerSecret?: StoreSecretValueType | null): boolean =>
  Boolean(headerSecret && Object.values(headerSecret).some(isMaskedSecretValue));

/** 从已持久化节点中提取 HTTP 工具集目标地址与凭据结构，供调试与更新时查库回填。 */
export const parseSavedHttpToolSetSecretConfig = (
  rawToolSet: unknown
): SavedHttpToolSetSecretConfig | undefined => {
  if (!isPlainRecord(rawToolSet)) return undefined;
  const baseUrl = typeof rawToolSet.baseUrl === 'string' ? rawToolSet.baseUrl : '';
  const headerSecret =
    rawToolSet.headerSecret !== undefined
      ? StoreSecretValueTypeSchema.safeParse(rawToolSet.headerSecret).data
      : undefined;
  const toolList: SavedHttpToolSecretEntry[] = Array.isArray(rawToolSet.toolList)
    ? rawToolSet.toolList.flatMap((item): SavedHttpToolSecretEntry[] => {
        if (!isPlainRecord(item)) return [];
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

/** 从已持久化节点中提取 MCP 工具集目标地址与凭据结构，供调试与更新时查库回填。 */
export const parseSavedMcpToolSetSecretConfig = (
  rawToolSet: unknown
): SavedMcpToolSetSecretConfig | undefined => {
  if (!isPlainRecord(rawToolSet)) return undefined;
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

/** 按名称或 (method, path) 在已保存的 HTTP 工具列表中定位对应子工具。 */
export const findSavedHttpToolEntry = ({
  toolList,
  name,
  method,
  path
}: {
  toolList: SavedHttpToolSecretEntry[];
  name?: string;
  method?: string;
  path?: string;
}): SavedHttpToolSecretEntry | undefined => {
  const normalizedMethod = method?.toUpperCase();
  const exactMatch = toolList.find(
    (item) =>
      (name !== undefined ? item.name === name : true) &&
      (normalizedMethod !== undefined
        ? item.method !== undefined && item.method.toUpperCase() === normalizedMethod
        : true) &&
      (path !== undefined ? item.path === path : true)
  );
  if (exactMatch) return exactMatch;

  if (name !== undefined) {
    return toolList.find((item) => item.name === name);
  }
  return undefined;
};

/**
 * 解析 HTTP 工具在线调试时的 `headerSecret`：
 * - 硬拒绝客户端直接提交的真实密文；
 * - 未保存草稿传入明文 `{ value }` 时无需 `appId`；
 * - 复用脱敏占位标记时要求提供 `appId` 并由上层鉴权查库，且校验实际出站 URL（含 OpenAPI 编码路径）仍绑定原保存目标。
 */
export const resolveHttpToolRunHeaderSecret = async ({
  headerSecret,
  appId,
  toolName,
  apiSchemaStr,
  params,
  baseUrl,
  toolPath,
  method,
  loadSavedToolSet
}: {
  headerSecret?: StoreSecretValueType;
  appId?: string;
  toolName?: string;
  apiSchemaStr?: string;
  params: Record<string, unknown>;
  baseUrl: string;
  toolPath: string;
  method: string;
  loadSavedToolSet: (appId: string) => Promise<SavedHttpToolSetSecretConfig | undefined>;
}): Promise<StoreSecretValueType | undefined> => {
  if (!headerSecret) return undefined;
  if (!hasMaskedEntry(headerSecret)) {
    return resolveClientStoreSecretValue({
      storeSecret: headerSecret,
      onUnresolvedMask: 'throw'
    }).resolved;
  }

  if (!appId) {
    throw new UserConfigError('appId is required when reusing saved headerSecret');
  }

  const savedToolSet = await loadSavedToolSet(appId);
  if (!savedToolSet) {
    throw new UserConfigError('Saved HTTP toolset configuration not found');
  }

  const matchedTool = findSavedHttpToolEntry({
    toolList: savedToolSet.toolList,
    name: toolName,
    method,
    path: toolPath
  });
  const childHeaderSecret = matchedTool?.headerSecret;
  const usingChildSecret = Boolean(childHeaderSecret && Object.keys(childHeaderSecret).length > 0);
  const previousHeaderSecret = usingChildSecret ? childHeaderSecret : savedToolSet.headerSecret;

  const { resolved, usedStoredSecret } = resolveClientStoreSecretValue({
    storeSecret: headerSecret,
    previousStoreSecret: previousHeaderSecret,
    onUnresolvedMask: 'throw'
  });

  if (usedStoredSecret) {
    const openApiSchema = apiSchemaStr?.trim();
    const effectiveToolPath = openApiSchema
      ? (
          await buildOpenAPIHttpRequest({
            apiSchemaStr: openApiSchema,
            toolPath,
            method,
            params
          })
        ).toolPath
      : toolPath;
    const targetOutbound = tryResolveHttpToolOutboundUrl({
      baseUrl,
      toolPath: effectiveToolPath
    });
    const matchedSavedOutbound = matchedTool?.path
      ? tryResolveHttpToolOutboundUrl({
          baseUrl: savedToolSet.baseUrl,
          toolPath: matchedTool.path
        })
      : undefined;
    const targetAuthorized = usingChildSecret
      ? isSameToolTargetEndpoint({ savedUrl: matchedSavedOutbound, targetUrl: targetOutbound })
      : savedToolSet.baseUrl.trim()
        ? isTargetUrlWithinBaseUrl({
            savedBaseUrl: savedToolSet.baseUrl,
            targetUrl: targetOutbound
          })
        : isSameToolTargetEndpoint({ savedUrl: matchedSavedOutbound, targetUrl: targetOutbound });

    if (!targetAuthorized) {
      throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
    }
  }

  return resolved;
};

/**
 * 校验并加密 HTTP 工具集更新请求中的父级与子工具级 `headerSecret`：
 * - 硬拒绝客户端提交的真实密文；
 * - 复用脱敏占位标记时查库回填并校验目标地址未发生变更。
 */
export const resolveHttpToolUpdateSecrets = async <
  TTool extends {
    name: string;
    path: string;
    method: string;
    headerSecret?: StoreSecretValueType | null;
  }
>({
  baseUrl,
  headerSecret,
  toolList,
  loadSavedToolSet
}: {
  baseUrl?: string;
  headerSecret?: StoreSecretValueType;
  toolList: TTool[];
  loadSavedToolSet: () => Promise<SavedHttpToolSetSecretConfig | undefined>;
}): Promise<{
  headerSecret: StoreSecretValueType;
  toolList: TTool[];
}> => {
  const needsSavedToolSet =
    hasMaskedEntry(headerSecret) || toolList.some((tool) => hasMaskedEntry(tool.headerSecret));
  const savedToolSet = needsSavedToolSet ? await loadSavedToolSet() : undefined;
  const savedBaseUrl = savedToolSet?.baseUrl ?? '';
  const savedToolList = savedToolSet?.toolList ?? [];

  const { resolved: hydratedParentSecret, usedStoredSecret: parentUsedStored } =
    headerSecret !== undefined
      ? resolveClientStoreSecretValue({
          storeSecret: headerSecret,
          previousStoreSecret: savedToolSet?.headerSecret,
          onUnresolvedMask: 'clear'
        })
      : { resolved: undefined, usedStoredSecret: false };

  if (parentUsedStored && savedBaseUrl.trim() !== '') {
    assertHttpBaseCredentialTargetUnchanged({
      savedBaseUrl,
      targetBaseUrl: baseUrl
    });
  }

  const formattedToolList = toolList.map((tool) => {
    if (!tool.headerSecret) {
      return {
        ...tool,
        headerSecret: undefined
      };
    }

    const prevTool = findSavedHttpToolEntry({
      toolList: savedToolList,
      name: tool.name,
      method: tool.method,
      path: tool.path
    });
    const { resolved: hydratedChildSecret, usedStoredSecret: childUsedStored } =
      resolveClientStoreSecretValue({
        storeSecret: tool.headerSecret,
        previousStoreSecret: prevTool?.headerSecret,
        onUnresolvedMask: 'clear'
      });

    if (childUsedStored && prevTool?.path) {
      assertHttpToolEndpointUnchanged({
        savedBaseUrl,
        savedToolPath: prevTool.path,
        targetBaseUrl: baseUrl ?? '',
        targetToolPath: tool.path
      });
    }

    return {
      ...tool,
      headerSecret: storeSecretValue(hydratedChildSecret)
    };
  });

  return {
    headerSecret: storeSecretValue(hydratedParentSecret),
    toolList: formattedToolList
  };
};

/**
 * 解析 MCP 工具调试/拉取/更新时的 `headerSecret`：
 * - 硬拒绝客户端提交的真实密文；
 * - 复用脱敏占位标记时要求提供 `appId` 并由上层鉴权查库，且校验目标 URL 未发生变更。
 */
export const resolveMcpToolHeaderSecret = async ({
  headerSecret,
  appId,
  url,
  onUnresolvedMask,
  loadSavedToolSet
}: {
  headerSecret?: StoreSecretValueType;
  appId?: string;
  url: string;
  onUnresolvedMask: 'clear' | 'throw';
  loadSavedToolSet: (appId: string) => Promise<SavedMcpToolSetSecretConfig | undefined>;
}): Promise<StoreSecretValueType | undefined> => {
  if (headerSecret === undefined) return undefined;
  if (!hasMaskedEntry(headerSecret)) {
    return resolveClientStoreSecretValue({
      storeSecret: headerSecret,
      onUnresolvedMask
    }).resolved;
  }

  if (!appId) {
    if (onUnresolvedMask === 'throw') {
      throw new UserConfigError('appId is required when reusing saved headerSecret');
    }
    return resolveClientStoreSecretValue({
      storeSecret: headerSecret,
      onUnresolvedMask: 'clear'
    }).resolved;
  }

  const savedToolSet = await loadSavedToolSet(appId);
  if (!savedToolSet && onUnresolvedMask === 'throw') {
    throw new UserConfigError('Saved MCP toolset configuration not found');
  }

  const { resolved, usedStoredSecret } = resolveClientStoreSecretValue({
    storeSecret: headerSecret,
    previousStoreSecret: savedToolSet?.headerSecret,
    onUnresolvedMask
  });

  if (usedStoredSecret && savedToolSet?.url.trim()) {
    assertMcpCredentialTargetUnchanged({
      savedUrl: savedToolSet.url,
      targetUrl: url
    });
  }

  return resolved;
};
