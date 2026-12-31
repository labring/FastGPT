import type { ToolDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { GetMarketplaceToolDetailQueryType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { getDownloadCounts } from '../downloadCount';
import { invalidateModelPresetZipCache } from '../modelPreset/zip';
import { compareVersions, MARKETPLACE_TOOL_LIST_CACHE_TTL_MS, pluginRepo } from '../plugin/repo';
import { getPkgDownloadURLByKey, getPkgObjectKey } from '../s3';
import type { MarketplaceToolManifestSchemaType } from '../mongo/models/tool';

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
  meta?: Record<string, unknown>;
};

declare global {
  var toolListData: MarketplaceToolListDataItem[];
  var expire: Date;
}

export const getToolVersionList = async (toolId?: string, type?: MarketplacePluginType) => {
  const displayRecords = await (type
    ? pluginRepo.listToolVersionIndexes(toolId, type)
    : pluginRepo.listToolVersionIndexes(toolId));

  return displayRecords
    .sort((a, b) => {
      const pluginCompare = a.pluginId.localeCompare(b.pluginId);
      if (pluginCompare !== 0) return pluginCompare;
      return compareVersions(b.version, a.version);
    })
    .map((record) => ({
      toolId: record.pluginId,
      version: record.version,
      etag: record.etag,
      type: record.type,
      ...(record.type === 'model'
        ? { downloadUrl: getPkgDownloadURLByKey(getPkgObjectKey(record)) }
        : {})
    }));
};

const getMarketplaceToolFromRecord = ({
  record,
  downloadCount,
  isLatestVersion = true
}: {
  record: MarketplaceToolManifestSchemaType;
  downloadCount: number;
  isLatestVersion?: boolean;
}): MarketplaceToolListDataItem => {
  const tool = record.tool as ToolDetailType;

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
  isLatestVersion = true
}: {
  record: MarketplaceToolManifestSchemaType;
  isLatestVersion?: boolean;
}) => {
  if (record.type !== 'tool') return [];
  const tool = record.tool as ToolDetailType;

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
      isToolset: false,
      downloadUrl: record.downloadUrl,
      downloadCount: 0
    };
  }) as MarketplaceToolListDataItem[];
};

const getToolListFromRepo = async ({
  type,
  toolId,
  version,
  latestOnly = true
}: {
  type?: MarketplacePluginType;
  toolId?: string;
  version?: string;
  latestOnly?: boolean;
} = {}) => {
  const parsedRecords = await pluginRepo.listToolManifests({
    ...(toolId ? { toolId } : {}),
    ...(version ? { version } : {}),
    ...(type && type !== 'tool' ? { type } : {}),
    latestOnly
  });

  if (parsedRecords.length === 0) return [];

  const downloadCount = await getDownloadCounts();

  return parsedRecords.flatMap((record) => [
    getMarketplaceToolFromRecord({
      record,
      downloadCount: downloadCount.get(record.pluginId)?.downloadCount ?? 0
    }),
    ...getMarketplaceChildToolsFromRecord({ record })
  ]);
};

export const getToolList = async ({
  type,
  toolId,
  version
}: {
  type?: MarketplacePluginType;
  toolId?: string;
  version?: string;
} = {}) => {
  if (toolId || version) {
    // 仅在显式指定版本时放开 latestOnly，防止按 toolId 查询泄漏全部历史版本。
    return getToolListFromRepo({ type, toolId, version, latestOnly: !version });
  }

  if (type === 'model') {
    const items = await getToolListFromRepo({ type: 'model', latestOnly: true });
    return items.sort((a, b) => {
      const orderA =
        typeof a.meta?.order === 'number' ? a.meta.order : Number.MAX_SAFE_INTEGER;
      const orderB =
        typeof b.meta?.order === 'number' ? b.meta.order : Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return a.toolId.localeCompare(b.toolId);
    });
  }

  if (type && type !== 'tool') {
    return getToolListFromRepo({ type, latestOnly: true });
  }

  if (!global.toolListData || global.toolListData.length === 0 || global.expire < new Date()) {
    global.expire = new Date(Date.now() + MARKETPLACE_TOOL_LIST_CACHE_TTL_MS);
    const tools = await getToolListFromRepo({ type: 'tool' });
    if (tools.length > 0) {
      global.toolListData = tools;
      return global.toolListData;
    }
    global.toolListData = [];
  }
  return global.toolListData;
};

/**
 * 读取指定版本或最新匹配版本的工具详情与对应父插件包。
 * 在索引层按版本降序筛选并按需加载 manifest，确保返回单一版本且不放大 S3 读取。
 */
export const getToolDetails = async ({
  toolId,
  version,
  type
}: GetMarketplaceToolDetailQueryType) => {
  const parentToolId = toolId.split('/')[0];
  if (!parentToolId) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  // 1. 查询父插件全部轻量版本索引并降序排列，确定真实最新版本。
  const indexes = await pluginRepo.listToolIndexes({
    ...(type ? { type } : {}),
    toolId: parentToolId
  });
  if (indexes.length === 0) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  const sortedIndexes = [...indexes].sort((a, b) => compareVersions(b.version, a.version));
  const latestVersion = sortedIndexes[0].version;
  const candidateIndexes = version
    ? sortedIndexes.filter((index) => index.version === version)
    : sortedIndexes;
  if (candidateIndexes.length === 0) {
    return { tools: [], packageTool: undefined, parentToolId };
  }

  // 2. 按版本降序按需加载 manifest：父工具直接命中首条，子工具顺次匹配包含该子工具的最新版本。
  const isChildQuery = toolId !== parentToolId;
  for (const index of candidateIndexes) {
    const manifest = await pluginRepo.getToolManifest(index);
    const isLatestVersion = manifest.version === latestVersion;
    const childTools = getMarketplaceChildToolsFromRecord({ record: manifest, isLatestVersion });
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
      isLatestVersion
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
  global.toolListData = [];
  global.expire = new Date(0);
  pluginRepo.invalidateToolCache();
  invalidateModelPresetZipCache();
};
