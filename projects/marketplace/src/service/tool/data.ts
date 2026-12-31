import { batchRun } from '@fastgpt/global/common/system/utils';
import { isFileNotFoundError } from '@fastgpt/service/common/s3/utils/assert';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import type { PluginEnginesType, ToolDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { GetMarketplaceToolDetailQueryType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { getDownloadCounts } from '../downloadCount';
import {
  isMarketplaceIndexCompatible,
  selectMarketplacePluginIndex,
  type MarketplaceClientVersionContext
} from '../plugin/compatibility';
import {
  compareVersions,
  MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
  pluginRepo,
  TOOL_INDEX_IN_QUERY_CHUNK_SIZE
} from '../plugin/repo';
import type {
  MarketplaceToolIndexSchemaType,
  MarketplaceToolManifestSchemaType
} from '../mongo/models/tool';

const MANIFEST_FETCH_CONCURRENCY = 8;

type DownloadCountsMap = Awaited<ReturnType<typeof getDownloadCounts>>;

type CachedDownloadCountsEntry = {
  expiresAt: number;
  counts: DownloadCountsMap;
};

type InflightDownloadCounts = {
  token: symbol;
  promise: Promise<DownloadCountsMap>;
};

declare global {
  var marketplaceDownloadCountsCache: CachedDownloadCountsEntry | undefined;
  var marketplaceDownloadCountsInflight: InflightDownloadCounts | undefined;
  var marketplaceDownloadCountsCacheVersion: number | undefined;
}

/**
 * 独立按前台列表缓存 TTL（10 分钟）缓存全站下载统计，并合并冷启动并发请求；
 * 通过缓存代数与请求令牌校验归属，避免并发 refreshToolList 时陈旧响应覆写新缓存或误释新锁。
 */
const getCachedDownloadCounts = async (): Promise<DownloadCountsMap> => {
  const now = Date.now();
  const cached = global.marketplaceDownloadCountsCache;
  if (cached && cached.expiresAt > now) {
    return cached.counts;
  }
  if (global.marketplaceDownloadCountsInflight) {
    return global.marketplaceDownloadCountsInflight.promise;
  }

  const cacheVersion = global.marketplaceDownloadCountsCacheVersion ?? 0;
  const requestToken = Symbol('marketplace-download-counts');
  const promise = getDownloadCounts()
    .then((counts) => {
      if ((global.marketplaceDownloadCountsCacheVersion ?? 0) === cacheVersion) {
        global.marketplaceDownloadCountsCache = {
          expiresAt: Date.now() + MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
          counts
        };
      }
      return counts;
    })
    .finally(() => {
      if (global.marketplaceDownloadCountsInflight?.token === requestToken) {
        global.marketplaceDownloadCountsInflight = undefined;
      }
    });

  global.marketplaceDownloadCountsInflight = {
    token: requestToken,
    promise
  };
  return promise;
};

export type MarketplaceToolListDataItem = Omit<ToolDetailType, 'type'> & {
  type: MarketplacePluginType;
  toolId: string;
  id: string;
  downloadCount: number;
  downloadUrl?: string;
  readme?: string;
  readmeUrls?: Partial<Record<localeType, string>>;
  parentId?: string;
  source?: string;
  engines?: PluginEnginesType;
  compatible?: boolean;
  isLatestVersion?: boolean;
  latestVersion?: string;
};

const DEFAULT_CLIENT_CONTEXT: MarketplaceClientVersionContext = { mode: 'all' };

/**
 * 计算单条版本索引在当前客户端下的兼容性，并决定是否对 legacy 隐藏不兼容项。
 */
const evaluateIndexesForClient = ({
  indexes,
  client,
  includeIncompatibleInLegacy = false
}: {
  indexes: MarketplaceToolIndexSchemaType[];
  client: MarketplaceClientVersionContext;
  includeIncompatibleInLegacy?: boolean;
}) =>
  indexes.flatMap((index) => {
    const compatible = isMarketplaceIndexCompatible({ engines: index.engines, client });
    if (client.mode === 'legacy' && !compatible && !includeIncompatibleInLegacy) {
      return [];
    }
    return [{ index, compatible }];
  });

/**
 * 将轻量索引按 pluginId 分组，并保证组间按 pluginId 字典序、组内按 SemVer 降序排列。
 */
const groupSortedIndexesByPlugin = (indexes: MarketplaceToolIndexSchemaType[]) => {
  const grouped = new Map<string, MarketplaceToolIndexSchemaType[]>();
  for (const index of indexes) {
    const existing = grouped.get(index.pluginId);
    if (existing) {
      existing.push(index);
    } else {
      grouped.set(index.pluginId, [index]);
    }
  }

  return Array.from(grouped.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, pluginIndexes]) =>
      [...pluginIndexes].sort((a, b) => compareVersions(b.version, a.version))
    );
};

/**
 * 读取清单级或工具对象级的 engines 声明（仅当包含有效 pluginServer 范围时返回）。
 */
const resolveManifestEngines = (
  record: MarketplaceToolManifestSchemaType,
  tool: ToolDetailType
): PluginEnginesType | undefined => {
  if (record.engines?.pluginServer) return record.engines;
  if (tool.engines?.pluginServer) return tool.engines;
  return undefined;
};

const getMarketplaceToolFromRecord = ({
  record,
  downloadCount,
  isLatestVersion = true,
  compatible = true,
  latestVersion
}: {
  record: MarketplaceToolManifestSchemaType;
  downloadCount: number;
  isLatestVersion?: boolean;
  compatible?: boolean;
  latestVersion?: string;
}): MarketplaceToolListDataItem => {
  const tool = record.tool as ToolDetailType;
  const engines = resolveManifestEngines(record, tool);

  return {
    ...tool,
    type: record.type,
    pluginId: record.pluginId,
    toolId: record.pluginId,
    id: record.pluginId,
    version: record.version,
    etag: record.etag,
    source: record.source,
    isLatestVersion,
    compatible,
    ...(latestVersion ? { latestVersion } : {}),
    ...(engines ? { engines } : {}),
    isToolset: record.type === 'tool' ? Boolean(tool.children?.length) : false,
    downloadCount,
    downloadUrl: record.downloadUrl,
    readme: record.readmeUrl,
    readmeUrl: record.readmeUrl,
    readmeUrls: record.readmeUrls ?? tool.readmeUrls
  } as MarketplaceToolListDataItem;
};

const getMarketplaceChildToolsFromRecord = ({
  record,
  isLatestVersion = true,
  compatible = true,
  latestVersion
}: {
  record: MarketplaceToolManifestSchemaType;
  isLatestVersion?: boolean;
  compatible?: boolean;
  latestVersion?: string;
}) => {
  if (record.type !== 'tool') return [];
  const tool = record.tool as ToolDetailType;
  const engines = resolveManifestEngines(record, tool);

  return (tool.children ?? []).map((child) => {
    const toolId = `${record.pluginId}/${child.id}`;
    return {
      ...child,
      type: 'tool',
      pluginId: toolId,
      toolId,
      id: toolId,
      parentId: record.pluginId,
      version: record.version,
      etag: record.etag,
      source: record.source,
      icon: child.icon || tool.icon,
      description: child.description ?? '',
      author: tool.author,
      tags: tool.tags,
      readme: record.readmeUrl,
      readmeUrl: record.readmeUrl,
      readmeUrls: record.readmeUrls ?? tool.readmeUrls,
      isLatestVersion,
      compatible,
      ...(latestVersion ? { latestVersion } : {}),
      ...(engines ? { engines } : {}),
      isToolset: false,
      downloadUrl: record.downloadUrl,
      downloadCount: 0
    };
  }) as MarketplaceToolListDataItem[];
};

/**
 * 查询插件版本列表：
 * - 指定 toolId（详情页版本下拉）：legacy 仅返回兼容版本；versioned 返回全量版本并标 compatible/engines；all 全量兼容；
 * - 未指定 toolId（首页更新检测）：按客户端版本仅返回每个插件的最高兼容版本（无兼容版本不返回，防止不兼容高版本弹出更新红点）。
 */
export const getToolVersionList = async ({
  toolId,
  type,
  client = DEFAULT_CLIENT_CONTEXT
}: {
  toolId?: string;
  type?: MarketplacePluginType;
  client?: MarketplaceClientVersionContext;
} = {}) => {
  if (toolId) {
    const indexes = await pluginRepo.listToolIndexes({
      toolId,
      ...(type ? { type } : {})
    });
    const sorted = [...indexes].sort((a, b) => {
      const pluginCompare = a.pluginId.localeCompare(b.pluginId);
      if (pluginCompare !== 0) return pluginCompare;
      return compareVersions(b.version, a.version);
    });

    return evaluateIndexesForClient({ indexes: sorted, client }).map(({ index: record, compatible }) => ({
      toolId: record.pluginId,
      version: record.version,
      etag: record.etag,
      type: record.type,
      ...(record.engines?.pluginServer ? { engines: record.engines } : {}),
      compatible
    }));
  }

  const indexes = await pluginRepo.listCachedToolIndexes(type ?? 'tool');
  const groups = groupSortedIndexesByPlugin(indexes);

  return groups.flatMap((sortedIndexes) => {
    const selected = selectMarketplacePluginIndex({ sortedIndexes, client });
    if (!selected || !selected.compatible) {
      return [];
    }

    const { index: target } = selected;
    return [
      {
        toolId: target.pluginId,
        version: target.version,
        etag: target.etag,
        type: target.type,
        ...(target.engines?.pluginServer ? { engines: target.engines } : {}),
        compatible: true
      }
    ];
  });
};

const getOwnPropertyValue = (target: object, key: string): unknown =>
  key in target ? Reflect.get(target, key) : undefined;

const isBucketMissingError = (error: object): boolean =>
  [
    getOwnPropertyValue(error, 'code'),
    getOwnPropertyValue(error, 'Code'),
    getOwnPropertyValue(error, 'name')
  ].some((value) => value === 'NoSuchBucket');

const isStorageObjectNotFoundError = (error: unknown): boolean => {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();
  let matchedNotFound = false;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || visited.has(current)) continue;
    visited.add(current);

    // 任一层出现具名 NoSuchBucket 均属于存储桶配置故障，绝不按对象缺失处理。
    if (isBucketMissingError(current)) {
      return false;
    }

    const xmlCode = getOwnPropertyValue(current, 'Code');
    if (
      isFileNotFoundError(current) ||
      xmlCode === 'NoSuchKey' ||
      xmlCode === 'NotFound' ||
      xmlCode === 'NoSuchObject'
    ) {
      matchedNotFound = true;
    }

    const cause = getOwnPropertyValue(current, 'cause');
    if (cause) {
      queue.push(cause);
    }
  }

  return matchedNotFound;
};

const isSameToolIndexRevision = (
  a: MarketplaceToolIndexSchemaType,
  b: MarketplaceToolIndexSchemaType
) => a.version === b.version && a.etag === b.etag && a.publishId === b.publishId;

/**
 * 按客户端版本上下文查询市场展示列表（同时返回顶层工具与其子工具记录）。
 * 列表场景复用 10 分钟轻量索引缓存、独立下载统计缓存与 manifest 内存缓存，冷启动按受限并发加载清单；
 * 若因其他副本删除或覆盖版本导致缓存索引指向的对象缺失，回查权威索引确认变更后失效本地缓存并重选一次，
 * 若权威索引未变则原样保留存储错误，不静默掩盖真实对象损坏。
 */
export const getToolList = async ({
  type,
  client = DEFAULT_CLIENT_CONTEXT
}: {
  type?: MarketplacePluginType;
  client?: MarketplaceClientVersionContext;
} = {}): Promise<MarketplaceToolListDataItem[]> => {
  const targetType = type ?? 'tool';
  const indexes = await pluginRepo.listCachedToolIndexes(targetType);

  if (indexes.length === 0) return [];

  const selectedItems = groupSortedIndexesByPlugin(indexes).flatMap((sortedIndexes) => {
    const selected = selectMarketplacePluginIndex({
      sortedIndexes,
      client
    });
    return selected ? [selected] : [];
  });

  if (selectedItems.length === 0) return [];

  const loadListItem = async (selection: (typeof selectedItems)[number]) => {
    try {
      const record = await pluginRepo.getToolManifest(selection.index);
      return { selection, record };
    } catch (error) {
      if (!isStorageObjectNotFoundError(error)) {
        throw error;
      }

      const authoritativeIndexes = await pluginRepo.listToolIndexes({
        type: targetType,
        toolId: selection.index.pluginId
      });
      const stillMatchesCachedIndex = authoritativeIndexes.some((item) =>
        isSameToolIndexRevision(item, selection.index)
      );
      if (stillMatchesCachedIndex) {
        throw error;
      }

      pluginRepo.invalidateToolCache({
        pluginId: selection.index.pluginId,
        version: selection.index.version
      });

      const nextSortedIndexes = [...authoritativeIndexes].sort((a, b) =>
        compareVersions(b.version, a.version)
      );
      const reselected = selectMarketplacePluginIndex({
        sortedIndexes: nextSortedIndexes,
        client
      });
      if (!reselected) {
        return null;
      }

      const record = await pluginRepo.getToolManifest(reselected.index);
      return { selection: reselected, record };
    }
  };

  const [loadedEntries, downloadCount] = await Promise.all([
    batchRun({
      arr: selectedItems,
      batchSize: MANIFEST_FETCH_CONCURRENCY,
      fn: loadListItem
    }),
    getCachedDownloadCounts()
  ]);

  return loadedEntries.flatMap((entry) => {
    if (!entry) return [];
    const { record, selection } = entry;
    return [
      getMarketplaceToolFromRecord({
        record,
        downloadCount: downloadCount.get(record.pluginId)?.downloadCount ?? 0,
        isLatestVersion: selection.isLatestVersion,
        compatible: selection.compatible,
        latestVersion: selection.latestVersion
      }),
      ...getMarketplaceChildToolsFromRecord({
        record,
        isLatestVersion: selection.isLatestVersion,
        compatible: selection.compatible,
        latestVersion: selection.latestVersion
      })
    ];
  });
};

type ResolvedToolPackage = {
  manifest: MarketplaceToolManifestSchemaType;
  isLatestVersion: boolean;
  compatible: boolean;
  latestVersion: string;
  matchedChildren: MarketplaceToolListDataItem[];
};

/**
 * 统一的选包与子工具匹配核心（详情与单/批量下载共用）：
 * - 指定 `version` 时仅评估该版本；
 * - 未指定 `version` 时按 SemVer 降序优先匹配兼容版本，均未命中时仅回退全局最新版（不扫描更老的不兼容版本）；
 * - 父工具直接命中首条候选，子工具顺次懒加载 manifest 直到命中包含目标子工具的最高优先级版本。
 */
const resolveToolPackageFromIndexes = async ({
  toolId,
  parentToolId,
  version,
  sortedIndexes,
  client,
  includeIncompatibleInLegacy,
  matchChildPrefix
}: {
  toolId: string;
  parentToolId: string;
  version?: string;
  sortedIndexes: MarketplaceToolIndexSchemaType[];
  client: MarketplaceClientVersionContext;
  includeIncompatibleInLegacy: boolean;
  matchChildPrefix: boolean;
}): Promise<ResolvedToolPackage | undefined> => {
  if (sortedIndexes.length === 0) {
    return undefined;
  }

  const latestVersion = sortedIndexes[0].version;
  const candidates = (() => {
    if (version) {
      const matched = sortedIndexes.filter((index) => index.version === version);
      return evaluateIndexesForClient({
        indexes: matched,
        client,
        includeIncompatibleInLegacy
      });
    }

    const evaluated = evaluateIndexesForClient({
      indexes: sortedIndexes,
      client,
      includeIncompatibleInLegacy
    });
    const compatibleCandidates = evaluated.filter((item) => item.compatible);
    const globalLatest = evaluated[0];
    return globalLatest && !globalLatest.compatible
      ? [...compatibleCandidates, globalLatest]
      : compatibleCandidates;
  })();

  if (candidates.length === 0) {
    return undefined;
  }

  const isChildQuery = toolId !== parentToolId;
  for (const { index, compatible } of candidates) {
    const manifest = await pluginRepo.getToolManifest(index);
    const isLatestVersion = manifest.version === latestVersion;
    const childTools = getMarketplaceChildToolsFromRecord({
      record: manifest,
      isLatestVersion,
      compatible,
      latestVersion
    });
    const matchedChildren = isChildQuery
      ? childTools.filter((child) =>
          matchChildPrefix
            ? child.toolId === toolId || child.toolId.startsWith(toolId + '/')
            : child.toolId === toolId
        )
      : childTools;

    if (isChildQuery && matchedChildren.length === 0) {
      continue;
    }

    return {
      manifest,
      isLatestVersion,
      compatible,
      latestVersion,
      matchedChildren
    };
  }

  return undefined;
};

export type ToolDownloadTarget = {
  toolId: string;
  type: MarketplacePluginType;
  version: string;
  downloadUrl?: string;
  compatible: boolean;
};

/**
 * 解析单个工具（或子工具）的下载地址目标：仅查询目标父插件索引并按需懒加载 manifest，不聚合下载统计。
 */
export const resolveToolDownloadTarget = async ({
  toolId,
  version,
  type,
  client = DEFAULT_CLIENT_CONTEXT
}: {
  toolId: string;
  version?: string;
  type?: MarketplacePluginType;
  client?: MarketplaceClientVersionContext;
}): Promise<ToolDownloadTarget | undefined> => {
  const parentToolId = toolId.split('/')[0];
  if (!parentToolId) {
    return undefined;
  }

  const indexes = await pluginRepo.listToolIndexes({
    ...(type ? { type } : {}),
    toolId: parentToolId,
    ...(version ? { version } : {})
  });
  if (indexes.length === 0) {
    return undefined;
  }

  const sortedIndexes = [...indexes].sort((a, b) => compareVersions(b.version, a.version));
  const resolved = await resolveToolPackageFromIndexes({
    toolId,
    parentToolId,
    version,
    sortedIndexes,
    client,
    includeIncompatibleInLegacy: true,
    matchChildPrefix: false
  });
  if (!resolved) {
    return undefined;
  }

  return {
    toolId,
    type: resolved.manifest.type,
    version: resolved.manifest.version,
    downloadUrl: resolved.manifest.downloadUrl,
    compatible: resolved.compatible
  };
};

/**
 * 批量解析多个工具（含子工具）的下载地址目标：
 * - 按父插件分批查询索引并逐批选版，每批仅保留命中的目标摘要而不累计全部历史版本；
 * - 复用与详情一致的子工具逐版匹配逻辑，并限制 manifest 读取并发。
 */
export const resolveToolDownloadTargets = async ({
  toolIds,
  type,
  client = DEFAULT_CLIENT_CONTEXT
}: {
  toolIds: string[];
  type?: MarketplacePluginType;
  client?: MarketplaceClientVersionContext;
}): Promise<Map<string, ToolDownloadTarget>> => {
  const uniqueToolIds = Array.from(new Set(toolIds.filter(Boolean)));
  if (uniqueToolIds.length === 0) {
    return new Map();
  }

  const requestedIdsByParent = new Map<string, string[]>();
  for (const requestedId of uniqueToolIds) {
    const parentToolId = requestedId.split('/')[0];
    if (!parentToolId) continue;
    const list = requestedIdsByParent.get(parentToolId);
    if (list) {
      list.push(requestedId);
    } else {
      requestedIdsByParent.set(parentToolId, [requestedId]);
    }
  }

  const parentToolIds = Array.from(requestedIdsByParent.keys());
  const resolvedMap = new Map<string, ToolDownloadTarget>();

  for (let i = 0; i < parentToolIds.length; i += TOOL_INDEX_IN_QUERY_CHUNK_SIZE) {
    const parentChunk = parentToolIds.slice(i, i + TOOL_INDEX_IN_QUERY_CHUNK_SIZE);
    const chunkIndexes = await pluginRepo.listToolIndexes({
      ...(type ? { type } : {}),
      toolIds: parentChunk
    });
    if (chunkIndexes.length === 0) {
      continue;
    }

    const sortedIndexesByPlugin = new Map<string, MarketplaceToolIndexSchemaType[]>();
    for (const sortedGroup of groupSortedIndexesByPlugin(chunkIndexes)) {
      const pluginId = sortedGroup[0]?.pluginId;
      if (pluginId) {
        sortedIndexesByPlugin.set(pluginId, sortedGroup);
      }
    }

    const chunkRequestedIds = parentChunk.flatMap(
      (parentId) => requestedIdsByParent.get(parentId) ?? []
    );
    const entries = await batchRun({
      arr: chunkRequestedIds,
      batchSize: MANIFEST_FETCH_CONCURRENCY,
      fn: async (requestedId): Promise<[string, ToolDownloadTarget] | undefined> => {
        const parentToolId = requestedId.split('/')[0];
        const sortedIndexes = sortedIndexesByPlugin.get(parentToolId);
        if (!sortedIndexes) {
          return undefined;
        }

        const resolved = await resolveToolPackageFromIndexes({
          toolId: requestedId,
          parentToolId,
          sortedIndexes,
          client,
          includeIncompatibleInLegacy: true,
          matchChildPrefix: false
        });
        if (!resolved) {
          return undefined;
        }

        return [
          requestedId,
          {
            toolId: requestedId,
            type: resolved.manifest.type,
            version: resolved.manifest.version,
            downloadUrl: resolved.manifest.downloadUrl,
            compatible: resolved.compatible
          }
        ];
      }
    });

    for (const entry of entries) {
      if (entry) {
        resolvedMap.set(entry[0], entry[1]);
      }
    }
  }

  return resolvedMap;
};

/**
 * 读取指定版本或最高兼容版本的工具详情与对应父插件包。
 * 在索引层按版本降序与兼容性筛选，按需懒加载 manifest，确保返回单一版本且不放大 S3 读取。
 */
export const getToolDetails = async ({
  toolId,
  version,
  type,
  client = DEFAULT_CLIENT_CONTEXT
}: GetMarketplaceToolDetailQueryType & {
  client?: MarketplaceClientVersionContext;
}) => {
  const parentToolId = toolId.split('/')[0];
  if (!parentToolId) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  const indexes = await pluginRepo.listToolIndexes({
    ...(type ? { type } : {}),
    toolId: parentToolId
  });
  if (indexes.length === 0) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  const sortedIndexes = [...indexes].sort((a, b) => compareVersions(b.version, a.version));
  const resolved = await resolveToolPackageFromIndexes({
    toolId,
    parentToolId,
    version,
    sortedIndexes,
    client,
    includeIncompatibleInLegacy: false,
    matchChildPrefix: true
  });
  if (!resolved) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  const downloadCounts = await getCachedDownloadCounts();
  const packageTool = getMarketplaceToolFromRecord({
    record: resolved.manifest,
    downloadCount: downloadCounts.get(resolved.manifest.pluginId)?.downloadCount ?? 0,
    isLatestVersion: resolved.isLatestVersion,
    compatible: resolved.compatible,
    latestVersion: resolved.latestVersion
  });
  const isChildQuery = toolId !== parentToolId;

  return {
    tools: isChildQuery ? resolved.matchedChildren : [packageTool, ...resolved.matchedChildren],
    packageTool,
    parentToolId
  };
};

export const refreshToolList = async () => {
  pluginRepo.invalidateToolCache();
  global.marketplaceDownloadCountsCacheVersion =
    (global.marketplaceDownloadCountsCacheVersion ?? 0) + 1;
  global.marketplaceDownloadCountsCache = undefined;
  global.marketplaceDownloadCountsInflight = undefined;
};
