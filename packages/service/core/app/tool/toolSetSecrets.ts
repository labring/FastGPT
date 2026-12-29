import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { isMaskedSecretValue, isSecretValueConfigured } from '@fastgpt/global/common/secret/utils';
import {
  StoreSecretValueTypeSchema,
  type StoreSecretValueType
} from '@fastgpt/global/common/secret/type';
import { str2OpenApiSchema } from '@fastgpt/global/core/app/jsonschema';
import { parseOpenAPISchemaString } from '@fastgpt/global/common/string/swagger';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { resolveClientStoreSecretValue, storeSecretValue } from '../../../common/secret/utils';
import {
  TARGET_URL_CHANGED_ERROR,
  assertHttpBaseCredentialTargetUnchanged,
  assertHttpToolEndpointUnchanged,
  assertHttpToolTargetAuthorized,
  assertMcpCredentialTargetUnchanged,
  isSameToolTargetEndpoint,
  tryResolveHttpToolOutboundUrl
} from '../httpTool/url';
import { buildOpenAPIHttpRequest } from '../httpTool/request';
import { fetchOpenAPISchemaByUrl } from '../httpTool/schema';

export const AMBIGUOUS_HTTP_TOOL_MATCH_ERROR = i18nT('app:http_tool_secret_ambiguous_match');

export type SavedHttpToolSecretEntry = {
  name?: string;
  path?: string;
  method?: string;
  headerSecret?: StoreSecretValueType;
};

export type SavedHttpToolSetSecretConfig = {
  baseUrl: string;
  apiSchemaStr?: string;
  apiSchemaUrl?: string;
  headerSecret?: StoreSecretValueType;
  toolList: SavedHttpToolSecretEntry[];
};

export type SavedMcpToolSetSecretConfig = {
  url: string;
  headerSecret?: StoreSecretValueType;
};

export type SavedHttpToolMatchResult =
  | { status: 'matched'; entry: SavedHttpToolSecretEntry; index: number }
  | { status: 'ambiguous' }
  | { status: 'not_found' };

const hasMaskedEntry = (headerSecret?: StoreSecretValueType | null): boolean =>
  Boolean(headerSecret && Object.values(headerSecret).some(isMaskedSecretValue));

const hasConfiguredHeaderSecret = (headerSecret?: unknown): boolean =>
  isPlainRecord(headerSecret) && Object.values(headerSecret).some(isSecretValueConfigured);

/** 同步提取 OpenAPI Schema 中的 serverPath（与 str2OpenApiSchema 保持一致），供保存/回填时推导有效基础地址。 */
export const extractOpenApiServerPath = (apiSchemaStr?: string): string => {
  const trimmed = apiSchemaStr?.trim();
  if (!trimmed) return '';
  try {
    const data = parseOpenAPISchemaString(trimmed);
    if (!isPlainRecord(data)) return '';
    if (Array.isArray(data.servers) && data.servers.length > 0) {
      const firstServer = data.servers[0];
      if (isPlainRecord(firstServer) && typeof firstServer.url === 'string') {
        return firstServer.url.trim();
      }
    }
    const host = typeof data.host === 'string' ? data.host.trim() : '';
    const basePath = typeof data.basePath === 'string' ? data.basePath.trim() : '';
    if (host || basePath) {
      const firstScheme =
        Array.isArray(data.schemes) && typeof data.schemes[0] === 'string'
          ? data.schemes[0].trim()
          : 'https';
      return `${firstScheme || 'https'}://${host}${basePath}`;
    }
  } catch {
    return '';
  }
  return '';
};

/**
 * 校验复用已保存 HTTP 工具集父级 `headerSecret` 时，目标基址及全部继承父级凭据的子工具出站地址均未越界：
 * - 存在有效已保存基址（`baseUrl` 或 OpenAPI `serverPath`）时，校验新基址仍位于其前缀内，
 *   且每个不带非空子级 `headerSecret` 的子工具实际出站 URL 均落在该基址前缀内（拦截绝对 URL、协议相对 `//` 及 `/../` 越界）；
 * - 无已保存基址但存在 `apiSchemaUrl`（内联工具集）时，禁止改写 `baseUrl` 或 `apiSchemaUrl`；
 * - 手动完整 URL 模式（无已保存基址与 `apiSchemaUrl`）时，禁止新增非空 `baseUrl`，且每个继承父级凭据的子工具出站地址必须命中原已保存端点。
 */
export const assertHttpToolSetParentCredentialTargetsAuthorized = ({
  savedToolSet,
  targetBaseUrl,
  targetApiSchemaStr,
  targetApiSchemaUrl,
  toolList
}: {
  savedToolSet?: SavedHttpToolSetSecretConfig;
  targetBaseUrl?: string;
  targetApiSchemaStr?: string;
  targetApiSchemaUrl?: string;
  toolList: readonly { path?: string; headerSecret?: unknown }[];
}): void => {
  const effectiveSavedBaseUrl =
    savedToolSet?.baseUrl.trim() || extractOpenApiServerPath(savedToolSet?.apiSchemaStr);
  const effectiveTargetBaseUrl =
    targetBaseUrl?.trim() || extractOpenApiServerPath(targetApiSchemaStr);
  const savedApiSchemaUrl = savedToolSet?.apiSchemaUrl?.trim() ?? '';
  const nextApiSchemaUrl = targetApiSchemaUrl?.trim() ?? '';
  const inheritingToolsWithPath = toolList.filter(
    (tool): tool is { path: string; headerSecret?: unknown } =>
      typeof tool.path === 'string' &&
      tool.path.trim() !== '' &&
      !hasConfiguredHeaderSecret(tool.headerSecret)
  );

  // 禁止在复用父级凭据时引入新的或更改后的 apiSchemaUrl（避免动态拉取外部 Schema 携带任意路径外泄凭据）。
  if (nextApiSchemaUrl !== '' && nextApiSchemaUrl !== savedApiSchemaUrl) {
    if (savedApiSchemaUrl !== '') {
      assertMcpCredentialTargetUnchanged({
        savedUrl: savedApiSchemaUrl,
        targetUrl: nextApiSchemaUrl
      });
    } else {
      throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
    }
  }

  if (effectiveSavedBaseUrl !== '') {
    assertHttpBaseCredentialTargetUnchanged({
      savedBaseUrl: effectiveSavedBaseUrl,
      targetBaseUrl: effectiveTargetBaseUrl
    });
    for (const tool of inheritingToolsWithPath) {
      assertHttpToolTargetAuthorized({
        usingChildSecret: false,
        savedBaseUrl: effectiveSavedBaseUrl,
        targetBaseUrl: effectiveTargetBaseUrl,
        targetToolPath: tool.path
      });
    }
    return;
  }

  const assertInheritingToolsMatchSavedEndpoints = () => {
    if (inheritingToolsWithPath.length === 0) return;
    const savedEndpoints = (savedToolSet?.toolList ?? [])
      .map((item) =>
        item.path ? tryResolveHttpToolOutboundUrl({ baseUrl: '', toolPath: item.path }) : undefined
      )
      .filter((url): url is URL => Boolean(url));
    for (const tool of inheritingToolsWithPath) {
      const targetOutbound = tryResolveHttpToolOutboundUrl({
        baseUrl: effectiveTargetBaseUrl,
        toolPath: tool.path
      });
      if (
        !savedEndpoints.some((savedUrl) =>
          isSameToolTargetEndpoint({ savedUrl, targetUrl: targetOutbound })
        )
      ) {
        throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
      }
    }
  };

  if (savedApiSchemaUrl !== '') {
    if (effectiveTargetBaseUrl !== '' || nextApiSchemaUrl !== savedApiSchemaUrl) {
      assertMcpCredentialTargetUnchanged({
        savedUrl: savedApiSchemaUrl,
        targetUrl: effectiveTargetBaseUrl || nextApiSchemaUrl
      });
    }
    assertInheritingToolsMatchSavedEndpoints();
    return;
  }

  if (effectiveTargetBaseUrl !== '') {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
  assertInheritingToolsMatchSavedEndpoints();
};

/** 从已持久化节点中提取 HTTP 工具集目标地址与凭据结构，供调试与更新时查库回填。 */
export const parseSavedHttpToolSetSecretConfig = (
  rawToolSet: unknown
): SavedHttpToolSetSecretConfig | undefined => {
  if (!isPlainRecord(rawToolSet)) return undefined;
  const baseUrl = typeof rawToolSet.baseUrl === 'string' ? rawToolSet.baseUrl : '';
  const apiSchemaStr =
    typeof rawToolSet.apiSchemaStr === 'string' ? rawToolSet.apiSchemaStr : undefined;
  const apiSchemaUrl =
    typeof rawToolSet.apiSchemaUrl === 'string' ? rawToolSet.apiSchemaUrl : undefined;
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
    apiSchemaStr,
    apiSchemaUrl,
    headerSecret,
    toolList
  };
};

/** 从已保存的 HTTP 工具集配置确定有效基础地址：优先显式 `baseUrl`，缺失时从已保存 Schema 或 `apiSchemaUrl` 的 `serverPath` 推导。 */
export const resolveSavedHttpToolSetBaseUrl = async (
  savedToolSet: SavedHttpToolSetSecretConfig
): Promise<string> => {
  if (savedToolSet.baseUrl.trim()) {
    return savedToolSet.baseUrl.trim();
  }
  const savedApiSchemaStr = savedToolSet.apiSchemaStr?.trim();
  if (savedApiSchemaStr) {
    const parsed = await str2OpenApiSchema(savedApiSchemaStr).catch(() => undefined);
    if (parsed?.serverPath?.trim()) {
      return parsed.serverPath.trim();
    }
  }
  const savedApiSchemaUrl = savedToolSet.apiSchemaUrl?.trim();
  if (savedApiSchemaUrl) {
    const bundledSchema = await fetchOpenAPISchemaByUrl(savedApiSchemaUrl).catch(() => undefined);
    if (bundledSchema) {
      const serialized = JSON.stringify(bundledSchema);
      const parsed = serialized
        ? await str2OpenApiSchema(serialized).catch(() => undefined)
        : undefined;
      if (parsed?.serverPath?.trim()) {
        return parsed.serverPath.trim();
      }
    }
  }
  return '';
};

/**
 * 为工作流单节点调试预解析内联 HTTP 工具集的有效基础地址：
 * 仅对提交了脱敏占位 `httpTool.headerSecret` 且草稿对应 `httpToolSet` 未填 `baseUrl` 的节点解析 `serverPath`。
 */
export const resolveInlineHttpToolSetBaseUrls = async ({
  nodes,
  previousNodes
}: {
  nodes?: Array<{ nodeId: string; toolConfig?: unknown }>;
  previousNodes?: Array<{ nodeId: string; toolConfig?: unknown }>;
}): Promise<Map<string, string>> => {
  const resolved = new Map<string, string>();
  if (!nodes?.length || !previousNodes?.length) return resolved;

  const prevNodeMap = new Map(previousNodes.map((node) => [node.nodeId, node]));
  await Promise.all(
    nodes.map(async (node) => {
      if (!isPlainRecord(node.toolConfig) || !isPlainRecord(node.toolConfig.httpTool)) return;
      const currentHeaderSecret = node.toolConfig.httpTool.headerSecret;
      if (
        !isPlainRecord(currentHeaderSecret) ||
        !Object.values(currentHeaderSecret).some(isMaskedSecretValue)
      ) {
        return;
      }
      const prevNode = prevNodeMap.get(node.nodeId);
      if (
        !prevNode ||
        !isPlainRecord(prevNode.toolConfig) ||
        isPlainRecord(prevNode.toolConfig.httpTool) ||
        !isPlainRecord(prevNode.toolConfig.httpToolSet)
      ) {
        return;
      }
      const savedHttpToolSet = parseSavedHttpToolSetSecretConfig(prevNode.toolConfig.httpToolSet);
      if (!savedHttpToolSet || savedHttpToolSet.baseUrl.trim()) return;
      const effectiveBaseUrl = await resolveSavedHttpToolSetBaseUrl(savedHttpToolSet);
      if (effectiveBaseUrl) {
        resolved.set(node.nodeId, effectiveBaseUrl);
      }
    })
  );

  return resolved;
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

const isSameEndpoint = ({
  entry,
  path,
  savedBaseUrl,
  targetBaseUrl
}: {
  entry: SavedHttpToolSecretEntry;
  path?: string;
  savedBaseUrl?: string;
  targetBaseUrl?: string;
}): boolean => {
  if (path === undefined) return true;
  if (entry.path === undefined) return false;

  const savedOutbound = tryResolveHttpToolOutboundUrl({
    baseUrl: savedBaseUrl,
    toolPath: entry.path
  });
  const targetOutbound = tryResolveHttpToolOutboundUrl({
    baseUrl: targetBaseUrl,
    toolPath: path
  });
  if (savedOutbound || targetOutbound) {
    return isSameToolTargetEndpoint({ savedUrl: savedOutbound, targetUrl: targetOutbound });
  }
  return entry.path.trim() === path.trim();
};

const isSameMethodAndEndpoint = ({
  entry,
  method,
  path,
  savedBaseUrl,
  targetBaseUrl
}: {
  entry: SavedHttpToolSecretEntry;
  method?: string;
  path?: string;
  savedBaseUrl?: string;
  targetBaseUrl?: string;
}): boolean => {
  const normalizedMethod = method?.toUpperCase();
  if (
    normalizedMethod !== undefined &&
    (entry.method === undefined || entry.method.toUpperCase() !== normalizedMethod)
  ) {
    return false;
  }
  return isSameEndpoint({ entry, path, savedBaseUrl, targetBaseUrl });
};

/**
 * 按精确 (name, method, endpoint) → 唯一 name → 唯一 (method, endpoint) → 唯一 endpoint 在已保存的 HTTP 工具列表中定位对应子工具。
 * 改名或同时修改名称与方法但目标地址不变时，若仅匹配唯一历史工具则保留凭据；存在多条候选时返回 `ambiguous`，禁止静默清空或错配。
 */
export const matchSavedHttpToolEntry = ({
  toolList,
  name,
  method,
  path,
  savedBaseUrl,
  targetBaseUrl
}: {
  toolList: SavedHttpToolSecretEntry[];
  name?: string;
  method?: string;
  path?: string;
  savedBaseUrl?: string;
  targetBaseUrl?: string;
}): SavedHttpToolMatchResult => {
  const candidates = toolList.map((entry, index) => ({ entry, index }));

  if (name !== undefined) {
    const nameMatches = candidates.filter(({ entry }) => entry.name === name);
    if (nameMatches.length > 0) {
      const exactMatches = nameMatches.filter(({ entry }) =>
        isSameMethodAndEndpoint({ entry, method, path, savedBaseUrl, targetBaseUrl })
      );
      if (exactMatches.length === 1) {
        return { status: 'matched', ...exactMatches[0] };
      }
      if (exactMatches.length > 1) {
        return { status: 'ambiguous' };
      }
      if (nameMatches.length === 1) {
        return { status: 'matched', ...nameMatches[0] };
      }
      return { status: 'ambiguous' };
    }
  }

  if (method !== undefined && path !== undefined) {
    const methodEndpointMatches = candidates.filter(({ entry }) =>
      isSameMethodAndEndpoint({ entry, method, path, savedBaseUrl, targetBaseUrl })
    );
    if (methodEndpointMatches.length === 1) {
      return { status: 'matched', ...methodEndpointMatches[0] };
    }
    if (methodEndpointMatches.length > 1) {
      return { status: 'ambiguous' };
    }
  }

  if (path !== undefined) {
    const endpointMatches = candidates.filter(({ entry }) =>
      isSameEndpoint({ entry, path, savedBaseUrl, targetBaseUrl })
    );
    if (endpointMatches.length === 1) {
      return { status: 'matched', ...endpointMatches[0] };
    }
    if (endpointMatches.length > 1) {
      return { status: 'ambiguous' };
    }
  }

  return { status: 'not_found' };
};

/** 批量为待保存的 HTTP 子工具列表匹配历史来源：先按名称认领，再在未认领项中依次按唯一 (method, endpoint) 与唯一 endpoint 识别改名或改方法项。 */
export const matchSavedHttpToolList = <
  TTool extends { name?: string; method?: string; path?: string }
>({
  toolList,
  savedToolList,
  savedBaseUrl,
  targetBaseUrl
}: {
  toolList: readonly TTool[];
  savedToolList: SavedHttpToolSecretEntry[];
  savedBaseUrl?: string;
  targetBaseUrl?: string;
}): SavedHttpToolMatchResult[] => {
  const results: Array<SavedHttpToolMatchResult | undefined> = Array.from(
    { length: toolList.length },
    () => undefined
  );
  const claimedIndices = new Set<number>();

  // Pass 1: 按名称（精确优先、其次唯一名称）认领未改名的已有子工具。
  toolList.forEach((tool, idx) => {
    if (tool.name === undefined) return;
    const nameMatches = savedToolList
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry, index }) => !claimedIndices.has(index) && entry.name === tool.name);
    if (nameMatches.length === 0) return;

    const exactMatches = nameMatches.filter(({ entry }) =>
      isSameMethodAndEndpoint({
        entry,
        method: tool.method,
        path: tool.path,
        savedBaseUrl,
        targetBaseUrl
      })
    );
    if (exactMatches.length === 1) {
      claimedIndices.add(exactMatches[0].index);
      results[idx] = { status: 'matched', ...exactMatches[0] };
      return;
    }
    if (exactMatches.length > 1) {
      results[idx] = { status: 'ambiguous' };
      return;
    }
    if (nameMatches.length === 1) {
      claimedIndices.add(nameMatches[0].index);
      results[idx] = { status: 'matched', ...nameMatches[0] };
      return;
    }
    results[idx] = { status: 'ambiguous' };
  });

  const runUnclaimedPass = (matchCandidate: (tool: TTool) => SavedHttpToolMatchResult) => {
    const matchedIndexCounts = new Map<number, number>();
    const pendingMatches = new Map<number, SavedHttpToolMatchResult>();

    toolList.forEach((tool, idx) => {
      if (results[idx] !== undefined) return;
      const match = matchCandidate(tool);
      if (match.status === 'not_found') return;
      pendingMatches.set(idx, match);
      if (match.status === 'matched') {
        matchedIndexCounts.set(match.index, (matchedIndexCounts.get(match.index) ?? 0) + 1);
      }
    });

    pendingMatches.forEach((match, idx) => {
      if (match.status === 'matched' && (matchedIndexCounts.get(match.index) ?? 0) > 1) {
        results[idx] = { status: 'ambiguous' };
        return;
      }
      if (match.status === 'matched') {
        claimedIndices.add(match.index);
      }
      results[idx] = match;
    });
  };

  // Pass 2: 仅改名项在未认领集合中按唯一 (method, endpoint) 匹配；多条竞争同一来源均判为歧义。
  runUnclaimedPass((tool) => {
    if (tool.method === undefined || tool.path === undefined) return { status: 'not_found' };
    const candidates = savedToolList
      .map((entry, index) => ({ entry, index }))
      .filter(
        ({ entry, index }) =>
          !claimedIndices.has(index) &&
          isSameMethodAndEndpoint({
            entry,
            method: tool.method,
            path: tool.path,
            savedBaseUrl,
            targetBaseUrl
          })
      );
    if (candidates.length === 1) return { status: 'matched', ...candidates[0] };
    if (candidates.length > 1) return { status: 'ambiguous' };
    return { status: 'not_found' };
  });

  // Pass 3: 同时改名和改方法但端点不变时，在剩余未认领集合中按唯一 endpoint 匹配。
  runUnclaimedPass((tool) => {
    if (tool.path === undefined) return { status: 'not_found' };
    const candidates = savedToolList
      .map((entry, index) => ({ entry, index }))
      .filter(
        ({ entry, index }) =>
          !claimedIndices.has(index) &&
          isSameEndpoint({
            entry,
            path: tool.path,
            savedBaseUrl,
            targetBaseUrl
          })
      );
    if (candidates.length === 1) return { status: 'matched', ...candidates[0] };
    if (candidates.length > 1) return { status: 'ambiguous' };
    return { status: 'not_found' };
  });

  return results.map((item) => item ?? { status: 'not_found' });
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

  const effectiveSavedBaseUrl = await resolveSavedHttpToolSetBaseUrl(savedToolSet);
  const matchResult = matchSavedHttpToolEntry({
    toolList: savedToolSet.toolList,
    name: toolName,
    method,
    path: toolPath,
    savedBaseUrl: effectiveSavedBaseUrl,
    targetBaseUrl: baseUrl
  });
  if (matchResult.status === 'ambiguous') {
    throw new UserConfigError(AMBIGUOUS_HTTP_TOOL_MATCH_ERROR);
  }
  const matchedTool = matchResult.status === 'matched' ? matchResult.entry : undefined;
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
    assertHttpToolTargetAuthorized({
      usingChildSecret,
      savedBaseUrl: effectiveSavedBaseUrl,
      matchedSavedToolPath: matchedTool?.path,
      targetBaseUrl: baseUrl,
      targetToolPath: effectiveToolPath
    });
  }

  return resolved;
};

/**
 * 校验并加密 HTTP 工具集更新请求中的父级与子工具级 `headerSecret`：
 * - 硬拒绝客户端提交的真实密文；
 * - 复用脱敏占位标记时查库回填并校验目标地址未发生变更；
 * - 仅改名且唯一匹配同一 (method, endpoint) 时保留历史请求头，存在歧义时报错提示重新填写。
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
  apiSchemaStr,
  headerSecret,
  toolList,
  loadSavedToolSet
}: {
  baseUrl?: string;
  apiSchemaStr?: string;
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
  const savedBaseUrl =
    savedToolSet?.baseUrl.trim() || extractOpenApiServerPath(savedToolSet?.apiSchemaStr);
  const targetBaseUrl = baseUrl?.trim() || extractOpenApiServerPath(apiSchemaStr);
  const savedToolList = savedToolSet?.toolList ?? [];

  const { resolved: hydratedParentSecret, usedStoredSecret: parentUsedStored } =
    headerSecret !== undefined
      ? resolveClientStoreSecretValue({
          storeSecret: headerSecret,
          previousStoreSecret: savedToolSet?.headerSecret,
          onUnresolvedMask: 'throw'
        })
      : { resolved: undefined, usedStoredSecret: false };

  const matchedTools = matchSavedHttpToolList({
    toolList,
    savedToolList,
    savedBaseUrl,
    targetBaseUrl
  });

  const formattedToolList = toolList.map((tool, index) => {
    if (!tool.headerSecret) {
      return {
        ...tool,
        headerSecret: undefined
      };
    }

    const matchResult = matchedTools[index];
    if (matchResult.status === 'ambiguous' && hasMaskedEntry(tool.headerSecret)) {
      throw new UserConfigError(AMBIGUOUS_HTTP_TOOL_MATCH_ERROR);
    }
    const prevTool = matchResult.status === 'matched' ? matchResult.entry : undefined;
    const { resolved: hydratedChildSecret, usedStoredSecret: childUsedStored } =
      resolveClientStoreSecretValue({
        storeSecret: tool.headerSecret,
        previousStoreSecret: prevTool?.headerSecret,
        onUnresolvedMask: 'throw'
      });

    if (childUsedStored && prevTool?.path) {
      assertHttpToolEndpointUnchanged({
        savedBaseUrl,
        savedToolPath: prevTool.path,
        targetBaseUrl,
        targetToolPath: tool.path
      });
    }

    return {
      ...tool,
      headerSecret: storeSecretValue(hydratedChildSecret)
    };
  });

  if (parentUsedStored) {
    assertHttpToolSetParentCredentialTargetsAuthorized({
      savedToolSet,
      targetBaseUrl: baseUrl,
      targetApiSchemaStr: apiSchemaStr,
      toolList: formattedToolList
    });
  }

  return {
    headerSecret: storeSecretValue(hydratedParentSecret),
    toolList: formattedToolList
  };
};

/**
 * 解析 MCP 工具调试/拉取/更新时的 `headerSecret`：
 * - 硬拒绝客户端提交的真实密文；
 * - 复用脱敏占位标记时要求提供 `appId` 并由上层鉴权查库，且校验目标 URL 未发生变更；找不到已存凭据时报错提示重填。
 */
export const resolveMcpToolHeaderSecret = async ({
  headerSecret,
  appId,
  url,
  loadSavedToolSet
}: {
  headerSecret?: StoreSecretValueType;
  appId?: string;
  url: string;
  loadSavedToolSet: (appId: string) => Promise<SavedMcpToolSetSecretConfig | undefined>;
}): Promise<StoreSecretValueType | undefined> => {
  if (headerSecret === undefined) return undefined;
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
    throw new UserConfigError('Saved MCP toolset configuration not found');
  }

  const { resolved, usedStoredSecret } = resolveClientStoreSecretValue({
    storeSecret: headerSecret,
    previousStoreSecret: savedToolSet.headerSecret,
    onUnresolvedMask: 'throw'
  });

  if (usedStoredSecret && savedToolSet.url.trim()) {
    assertMcpCredentialTargetUnchanged({
      savedUrl: savedToolSet.url,
      targetUrl: url
    });
  }

  return resolved;
};
