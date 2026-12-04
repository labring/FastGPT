import { PluginTextSchema } from '@fastgpt/global/core/plugin/type';
import {
  MarketplaceCommunitySource,
  MarketplaceOfficialSource
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import {
  AdminPluginDetailResponseSchema,
  AdminPluginsListResponseSchema,
  type AdminPluginDetailResponse,
  type AdminPluginListItem,
  type AdminPluginManifestDetail,
  type AdminPluginType,
  type AdminPluginVersionSummary,
  type AdminPluginsListResponse
} from '@/global/admin/type';
import { getPluginDownloadStatKey, isPlainRecord, parseStringArray } from '@/global/admin/utils';
import { getAdminDownloadStats, getPluginDownloadStats } from '../downloadCount';
import { getLogger, LogCategories } from '../logger';
import type { MarketplaceToolIndexSchemaType } from '../mongo/models/tool';
import { compareVersions, pluginRepo } from '../plugin/repo';
import { getPkgDownloadURLByKey, getPkgObjectKey } from '../s3';

const logger = getLogger(LogCategories.MODULE.API);

const MANIFEST_FETCH_CONCURRENCY = 8;

const parsePluginText = (value: unknown, fallback: string) => {
  const parsed = PluginTextSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
};

const hasSecretProperties = (secretSchema: unknown) => {
  if (!isPlainRecord(secretSchema)) return false;
  const properties = secretSchema.properties;
  return isPlainRecord(properties) && Object.keys(properties).length > 0;
};

const getSafeFallbackDownloadUrl = (index: MarketplaceToolIndexSchemaType): string => {
  try {
    return getPkgDownloadURLByKey(getPkgObjectKey(index));
  } catch {
    return '';
  }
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
    const key = getPluginDownloadStatKey({ type: index.type, pluginId: index.pluginId });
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
        const tool = isPlainRecord(manifest.tool) ? manifest.tool : {};
        const children = Array.isArray(tool.children) ? tool.children : [];
        const isToolset = latestIndex.type === 'tool' && children.length > 0;

        return {
          pluginId: latestIndex.pluginId,
          type: latestIndex.type,
          source: latestSource,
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
          downloadUrl: getSafeFallbackDownloadUrl(latestIndex),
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

  let officialVersionCount = 0;
  let communityVersionCount = 0;
  let otherVersionCount = 0;
  for (const index of indexes) {
    const source = index.source ?? MarketplaceOfficialSource;
    if (source === MarketplaceOfficialSource) {
      officialVersionCount += 1;
    } else if (source === MarketplaceCommunitySource) {
      communityVersionCount += 1;
    } else {
      otherVersionCount += 1;
    }
  }

  return AdminPluginsListResponseSchema.parse({
    summary: {
      totalPlugins: list.length,
      toolCount,
      moderationCount,
      totalVersions: indexes.length,
      officialVersionCount,
      communityVersionCount,
      otherVersionCount,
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
 * 当目标版本的 S3 manifest 损坏或缺失时，返回降级结构（manifest=null + manifestLoadError），
 * 确保管理员仍可查看版本列表与下载量并安全删除损坏版本。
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

  const [manifestResult, downloads] = await Promise.all([
    pluginRepo
      .getToolManifest(targetIndex)
      .then((manifest) => ({ manifest, error: undefined }))
      .catch((error: unknown) => {
        logger.warning('Admin detail failed to load plugin manifest', {
          pluginId: targetIndex.pluginId,
          version: targetIndex.version,
          type: targetIndex.type,
          error
        });
        return {
          manifest: null,
          error: error instanceof Error ? error.message : 'Failed to load manifest'
        };
      }),
    getPluginDownloadStats({ pluginId, type, days: 30 })
  ]);

  let normalizedManifest: AdminPluginManifestDetail | null = null;
  if (manifestResult.manifest) {
    const manifest = manifestResult.manifest;
    const normalizedReadmeUrls = manifest.readmeUrls
      ? Object.fromEntries(
          Object.entries(manifest.readmeUrls).filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === 'string' && entry[1].length > 0
          )
        )
      : undefined;

    normalizedManifest = {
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
    };
  }

  return AdminPluginDetailResponseSchema.parse({
    pluginId,
    type,
    latestVersion: latestIndex.version,
    selectedVersion: targetIndex.version,
    versions: sortedIndexes.map(toVersionSummary),
    manifest: normalizedManifest,
    ...(manifestResult.error ? { manifestLoadError: manifestResult.error } : {}),
    downloads
  });
};
