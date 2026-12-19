import type { PluginEnginesType, ToolDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { GetMarketplaceToolDetailQueryType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { getDownloadCounts } from '../downloadCount';
import {
  isMarketplaceIndexCompatible,
  selectMarketplacePluginIndex,
  type MarketplaceClientVersionContext
} from '../plugin/compatibility';
import { compareVersions, pluginRepo } from '../plugin/repo';
import type {
  MarketplaceToolIndexSchemaType,
  MarketplaceToolManifestSchemaType
} from '../mongo/models/tool';

export type MarketplaceToolListDataItem = Omit<ToolDetailType, 'type'> & {
  type?: 'tool' | 'moderation';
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
  if (record.type === 'moderation') return [];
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
  type?: 'tool' | 'moderation';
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

/**
 * 按客户端版本上下文查询市场工具列表（同时返回顶层工具与其子工具记录）。
 * 列表场景复用 10 分钟轻量索引缓存与 manifest 内存缓存，按客户端版本动态筛选展示版本。
 */
export const getToolList = async ({
  type,
  toolId,
  version,
  client = DEFAULT_CLIENT_CONTEXT,
  includeIncompatibleInLegacy = false
}: {
  type?: 'tool' | 'moderation';
  toolId?: string;
  version?: string;
  client?: MarketplaceClientVersionContext;
  includeIncompatibleInLegacy?: boolean;
} = {}): Promise<MarketplaceToolListDataItem[]> => {
  const targetType = type ?? 'tool';
  const indexes =
    toolId || version
      ? await pluginRepo.listToolIndexes({
          type: targetType,
          ...(toolId ? { toolId } : {}),
          ...(version ? { version } : {})
        })
      : await pluginRepo.listCachedToolIndexes(targetType);

  if (indexes.length === 0) return [];

  type SelectedRecord = {
    index: MarketplaceToolIndexSchemaType;
    compatible: boolean;
    isLatestVersion: boolean;
    latestVersion: string;
  };

  const selectedItems: SelectedRecord[] = (() => {
    if (version) {
      return evaluateIndexesForClient({
        indexes,
        client,
        includeIncompatibleInLegacy
      }).map(({ index, compatible }) => ({
        index,
        compatible,
        isLatestVersion: true,
        latestVersion: index.version
      }));
    }

    return groupSortedIndexesByPlugin(indexes).flatMap((sortedIndexes) => {
      const selected = selectMarketplacePluginIndex({
        sortedIndexes,
        client,
        includeIncompatibleInLegacy
      });
      return selected ? [selected] : [];
    });
  })();

  if (selectedItems.length === 0) return [];

  const [manifests, downloadCount] = await Promise.all([
    Promise.all(selectedItems.map((item) => pluginRepo.getToolManifest(item.index))),
    getDownloadCounts()
  ]);

  return manifests.flatMap((record, idx) => {
    const selection = selectedItems[idx];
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

  // 1. 查询父插件全部轻量版本索引并降序排列，确定全局最新版本。
  const indexes = await pluginRepo.listToolIndexes({
    ...(type ? { type } : {}),
    toolId: parentToolId
  });
  if (indexes.length === 0) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  const sortedIndexes = [...indexes].sort((a, b) => compareVersions(b.version, a.version));
  const latestVersion = sortedIndexes[0].version;

  type DetailCandidate = {
    index: MarketplaceToolIndexSchemaType;
    compatible: boolean;
  };

  const candidates: DetailCandidate[] = (() => {
    if (version) {
      const matched = sortedIndexes.filter((index) => index.version === version);
      return evaluateIndexesForClient({ indexes: matched, client });
    }

    const evaluated = evaluateIndexesForClient({ indexes: sortedIndexes, client });
    const compatibleCandidates = evaluated.filter((item) => item.compatible);
    const globalLatest = evaluated[0];
    // 兼容版本按降序优先匹配；均未命中时仅回退全局最新版（若不兼容则标 compatible: false），不扫描更老的不兼容版本。
    return globalLatest && !globalLatest.compatible
      ? [...compatibleCandidates, globalLatest]
      : compatibleCandidates;
  })();

  if (candidates.length === 0) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  // 2. 按优先级懒加载 manifest：父工具直接命中首条，子工具顺次匹配包含该子工具的最高优先级版本。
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
      ? childTools.filter(
          (child) => child.toolId === toolId || child.toolId.startsWith(toolId + '/')
        )
      : childTools;

    if (isChildQuery && matchedChildren.length === 0) {
      continue;
    }

    const downloadCounts = await getDownloadCounts();
    const packageTool = getMarketplaceToolFromRecord({
      record: manifest,
      downloadCount: downloadCounts.get(manifest.pluginId)?.downloadCount ?? 0,
      isLatestVersion,
      compatible,
      latestVersion
    });
    return {
      tools: isChildQuery ? matchedChildren : [packageTool, ...matchedChildren],
      packageTool,
      parentToolId
    };
  }

  return { tools: [], packageTool: undefined, parentToolId };
};

export const refreshToolList = async () => {
  pluginRepo.invalidateToolCache();
};
