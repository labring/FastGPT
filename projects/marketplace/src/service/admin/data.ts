import { PluginTextSchema } from '@fastgpt/global/core/plugin/type';
import {
  MarketplaceCommunitySource,
  MarketplaceOfficialSource
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import {
  getAdminDownloadStats,
  getPluginDownloadStatKey,
  getPluginDownloadStats
} from '../downloadCount';
import { getLogger, LogCategories } from '../logger';
import type { MarketplaceToolIndexSchemaType } from '../mongo/models/tool';
import { compareVersions, pluginRepo } from '../plugin/repo';
import { getPkgDownloadURLByKey, getPkgObjectKey } from '../s3';
import {
  AdminPluginDetailResponseSchema,
  AdminPluginsListResponseSchema,
  type AdminPluginDetailResponse,
  type AdminPluginListItem,
  type AdminPluginType,
  type AdminPluginVersionSummary,
  type AdminPluginsListResponse
} from './type';

const logger = getLogger(LogCategories.MODULE.API);

const MANIFEST_FETCH_CONCURRENCY = 8;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parsePluginText = (value: unknown, fallback: string) => {
  const parsed = PluginTextSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
};

const parseStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
};

const hasSecretProperties = (secretSchema: unknown) => {
  if (!isRecord(secretSchema)) return false;
  const properties = secretSchema.properties;
  return isRecord(properties) && Object.keys(properties).length > 0;
};

const toVersionSummary = (index: MarketplaceToolIndexSchemaType): AdminPluginVersionSummary => ({
  version: index.version,
  etag: index.etag,
  source: index.source ?? MarketplaceOfficialSource,
  filename: index.filename,
  createTime: index.createTime.toISOString(),
  updateTime: index.updateTime.toISOString()
});

const mapWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  });

  await Promise.all(runners);
  return results;
};

/**
 * 聚合管理后台插件列表与全局概览统计。
 * 直接读取数据库全量版本索引（绕过前台 10 分钟缓存），并按受限并发加载各插件最新版本的 manifest。
 */
export const getAdminPluginList = async (): Promise<AdminPluginsListResponse> => {
  const [indexes, downloadStats] = await Promise.all([
    pluginRepo.listAllToolIndexes(),
    getAdminDownloadStats({ days: 30 })
  ]);

  // 1. 按 (type, pluginId) 分组全部版本索引。
  const groupMap = new Map<string, MarketplaceToolIndexSchemaType[]>();
  for (const index of indexes) {
    const key = `${index.type}:${index.pluginId}`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.push(index);
    } else {
      groupMap.set(key, [index]);
    }
  }

  const groups = Array.from(groupMap.values()).map((versionIndexes) =>
    [...versionIndexes].sort((a, b) => compareVersions(b.version, a.version))
  );

  // 2. 按最新版本加载 manifest 摘要；单个异常不阻塞整页管理列表。
  const list = await mapWithConcurrency<MarketplaceToolIndexSchemaType[], AdminPluginListItem>(
    groups,
    MANIFEST_FETCH_CONCURRENCY,
    async (sortedIndexes) => {
      const latestIndex = sortedIndexes[0];
      const versions = sortedIndexes.map(toVersionSummary);
      const sources = Array.from(new Set(versions.map((item) => item.source)));
      const latestSource = latestIndex.source ?? MarketplaceOfficialSource;
      const downloadKey = getPluginDownloadStatKey({
        type: latestIndex.type,
        pluginId: latestIndex.pluginId
      });
      const stat = downloadStats.byPlugin.get(downloadKey) ?? {
        total: 0,
        last7d: 0,
        last30d: 0
      };

      const earliestCreateTime = sortedIndexes.reduce(
        (min, item) => (item.createTime < min ? item.createTime : min),
        latestIndex.createTime
      );
      const latestUpdateTime = sortedIndexes.reduce(
        (max, item) => (item.updateTime > max ? item.updateTime : max),
        latestIndex.updateTime
      );

      try {
        const manifest = await pluginRepo.getToolManifest(latestIndex);
        const tool = isRecord(manifest.tool) ? manifest.tool : {};
        const children = Array.isArray(tool.children) ? tool.children : [];
        const isToolset = latestIndex.type === 'tool' && children.length > 0;

        return {
          pluginId: latestIndex.pluginId,
          type: latestIndex.type,
          source: manifest.source || latestSource,
          sources,
          latestVersion: latestIndex.version,
          etag: latestIndex.etag,
          versionCount: sortedIndexes.length,
          versions,
          name: parsePluginText(tool.name, latestIndex.pluginId),
          description: parsePluginText(tool.description, ''),
          icon: typeof tool.icon === 'string' ? tool.icon : '',
          author: typeof tool.author === 'string' ? tool.author : undefined,
          tags: parseStringArray(tool.tags),
          isToolset,
          childCount: latestIndex.type === 'tool' ? children.length : 0,
          hasSecret: hasSecretProperties(tool.secretSchema),
          permission: parseStringArray(tool.permission),
          size: manifest.size,
          downloadCount: stat.total,
          downloads7d: stat.last7d,
          downloads30d: stat.last30d,
          downloadUrl: manifest.downloadUrl,
          createTime: earliestCreateTime.toISOString(),
          updateTime: latestUpdateTime.toISOString()
        };
      } catch (error) {
        logger.warning('Admin list failed to load plugin manifest', {
          pluginId: latestIndex.pluginId,
          version: latestIndex.version,
          type: latestIndex.type,
          error
        });

        return {
          pluginId: latestIndex.pluginId,
          type: latestIndex.type,
          source: latestSource,
          sources,
          latestVersion: latestIndex.version,
          etag: latestIndex.etag,
          versionCount: sortedIndexes.length,
          versions,
          name: latestIndex.pluginId,
          description: '',
          icon: '',
          tags: [],
          isToolset: false,
          childCount: 0,
          hasSecret: false,
          permission: [],
          size: 0,
          downloadCount: stat.total,
          downloads7d: stat.last7d,
          downloads30d: stat.last30d,
          downloadUrl: getPkgDownloadURLByKey(getPkgObjectKey(latestIndex)),
          createTime: earliestCreateTime.toISOString(),
          updateTime: latestUpdateTime.toISOString(),
          manifestLoadError: error instanceof Error ? error.message : 'Failed to load manifest'
        };
      }
    }
  );

  // 3. 默认按下载量降序，其次最近更新时间降序，最后插件 ID 升序。
  list.sort((a, b) => {
    if (b.downloadCount !== a.downloadCount) return b.downloadCount - a.downloadCount;
    if (b.updateTime !== a.updateTime) return b.updateTime.localeCompare(a.updateTime);
    return a.pluginId.localeCompare(b.pluginId);
  });

  const toolCount = list.filter((item) => item.type === 'tool').length;
  const moderationCount = list.filter((item) => item.type === 'moderation').length;
  const officialCount = list.filter((item) => item.source === MarketplaceOfficialSource).length;
  const communityCount = list.filter((item) => item.source === MarketplaceCommunitySource).length;

  return AdminPluginsListResponseSchema.parse({
    summary: {
      totalPlugins: list.length,
      toolCount,
      moderationCount,
      officialCount,
      communityCount,
      totalVersions: indexes.length,
      totalDownloads: downloadStats.totalDownloads,
      downloads7d: downloadStats.downloads7d,
      downloads30d: downloadStats.downloads30d,
      dailyDownloads: downloadStats.dailyDownloads
    },
    list,
    generatedAt: new Date().toISOString()
  });
};

/**
 * 读取管理台单个插件的详细内容：全部版本元信息、指定版本完整 manifest 及按日下载趋势。
 */
export const getAdminPluginDetail = async ({
  pluginId,
  type = 'tool',
  version
}: {
  pluginId: string;
  type?: AdminPluginType;
  version?: string;
}): Promise<AdminPluginDetailResponse | null> => {
  const indexes = await pluginRepo.listAllToolIndexes({ type, pluginId });
  if (indexes.length === 0) {
    return null;
  }

  const sortedIndexes = [...indexes].sort((a, b) => compareVersions(b.version, a.version));
  const latestIndex = sortedIndexes[0];
  const targetIndex = version
    ? sortedIndexes.find((item) => item.version === version)
    : latestIndex;

  if (!targetIndex) {
    return null;
  }

  const [manifest, downloads] = await Promise.all([
    pluginRepo.getToolManifest(targetIndex),
    getPluginDownloadStats({ pluginId, type, days: 30 })
  ]);

  const normalizedReadmeUrls = manifest.readmeUrls
    ? Object.fromEntries(
        Object.entries(manifest.readmeUrls).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0
        )
      )
    : undefined;

  return AdminPluginDetailResponseSchema.parse({
    pluginId,
    type,
    latestVersion: latestIndex.version,
    selectedVersion: targetIndex.version,
    versions: sortedIndexes.map(toVersionSummary),
    manifest: {
      type: manifest.type,
      pluginId: manifest.pluginId,
      version: manifest.version,
      etag: manifest.etag,
      source: manifest.source,
      filename: manifest.filename,
      size: manifest.size,
      downloadObjectKey: manifest.downloadObjectKey,
      downloadUrl: manifest.downloadUrl,
      readmeUrl: manifest.readmeUrl,
      readmeUrls:
        normalizedReadmeUrls && Object.keys(normalizedReadmeUrls).length > 0
          ? normalizedReadmeUrls
          : undefined,
      createTime: manifest.createTime.toISOString(),
      updateTime: manifest.updateTime.toISOString(),
      tool: manifest.tool
    },
    downloads
  });
};
