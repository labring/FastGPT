import {
  MARKETPLACE_PLUGIN_TYPES,
  type MarketplacePluginType
} from '@fastgpt/global/core/plugin/marketplace/type';
import { MongoDownloadCount, type MongoPluginSchemaType } from '../mongo/models/download';
import type { AdminDownloadDailyPoint, AdminPluginDownloadsDetail } from '@/global/admin/type';
import { getPluginDownloadStatKey } from '@/global/admin/utils';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.MODULE.DOWNLOAD);

const BATCH_INTERVAL = 10000; // 10 seconds

// Global cache storage for Next.js environment
declare global {
  var __downloadCache:
    | Array<{
        toolId: string;
        type: MongoPluginSchemaType['type'];
        hour: Date;
      }>
    | undefined;
  var __batchTimer: NodeJS.Timeout | undefined;
  var __batchWriteInFlight: boolean | undefined;
}

// Initialize global cache if not exists
if (!global.__downloadCache) {
  global.__downloadCache = [];
}

// Start batch timer
const startBatchTimer = () => {
  // Batch update to database
  const batchUpdate = async () => {
    // 写库前切换缓存，让后续下载独立排入下一批，避免旧批完成时清掉新记录。
    const records = global.__downloadCache!;
    global.__downloadCache = [];
    global.__batchTimer = undefined;

    if (records.length === 0) {
      return;
    }
    const batchMap = new Map<
      string,
      { toolId: string; type: string; hour: Date; downloadCount: number }
    >();
    records.forEach((record) => {
      const key = `${record.toolId}-${record.type}-${record.hour.getTime()}`;
      if (batchMap.has(key)) {
        batchMap.get(key)!.downloadCount++;
      } else {
        batchMap.set(key, {
          toolId: record.toolId,
          type: record.type,
          hour: record.hour,
          downloadCount: 1
        });
      }
    });

    const bulkOps = Array.from(batchMap.values()).map((record) => ({
      updateOne: {
        filter: {
          toolId: record.toolId,
          type: record.type,
          time: record.hour
        },
        update: {
          $inc: {
            downloadCount: record.downloadCount
          }
        },
        upsert: true
      }
    }));

    global.__batchWriteInFlight = true;
    try {
      await MongoDownloadCount.bulkWrite(bulkOps);
      logger.info(`Batch update download counts: ${bulkOps.length} items`);
    } catch (error) {
      logger.error('Batch update download counts failed', { error });
    } finally {
      // 成功或失败都释放写入名额；写入期间积压在缓存中的下载由这里发起下一次调度。
      global.__batchWriteInFlight = false;
      if (global.__downloadCache!.length > 0) {
        startBatchTimer();
      }
    }
  };

  // 进程内最多一批写入在途：已有定时器或写入未结束时不再新建调度，
  // 新下载先留在缓存中，等在途写入结束后再统一排入下一批。
  if (global.__batchTimer || global.__batchWriteInFlight) {
    return;
  }

  global.__batchTimer = setTimeout(() => {
    batchUpdate();
  }, BATCH_INTERVAL);
};

// Get hour start time
const getHourStart = (date: Date = new Date()): Date => {
  const hourStart = new Date(date);
  hourStart.setMinutes(0, 0, 0);
  hourStart.setMilliseconds(0);
  return hourStart;
};

// Increase download count (with cache)
export const increaseDownloadCount = async (
  toolId: string,
  type: MongoPluginSchemaType['type']
) => {
  const hour = getHourStart();

  // Add to cache array
  global.__downloadCache!.push({
    toolId,
    type,
    hour
  });

  // Start timer (if not already started)
  startBatchTimer();
};

// Get download counts
export const getDownloadCounts = async () => {
  // Aggregate download counts by toolId directly in database
  const dbCounts = await MongoDownloadCount.aggregate([
    {
      $group: {
        _id: '$toolId',
        type: { $first: '$type' },
        downloadCount: { $sum: '$downloadCount' }
      }
    }
  ]);

  // Create result map with aggregated data
  const resultMap = new Map<string, { type: string; downloadCount: number }>();

  dbCounts.forEach((item) => {
    resultMap.set(item._id, {
      type: item.type,
      downloadCount: item.downloadCount
    });
  });

  return resultMap;
};

const DAY_MS = 24 * 60 * 60 * 1000;

const getUtcDayStart = (date: Date) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

const formatUtcDateKey = (date: Date) => date.toISOString().slice(0, 10);

const buildDownloadWindows = ({ days = 30, now = new Date() }: { days?: number; now?: Date }) => {
  const safeDays = Math.max(1, Math.floor(days));
  const todayUtc = getUtcDayStart(now);
  return {
    safeDays,
    since7d: new Date(todayUtc.getTime() - 6 * DAY_MS),
    // 近 30 天口径固定为 30 个 UTC 自然日，不随趋势图 days 参数漂移。
    since30d: new Date(todayUtc.getTime() - 29 * DAY_MS),
    sinceDaily: new Date(todayUtc.getTime() - (safeDays - 1) * DAY_MS)
  };
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 兼容历史缺失 type 字段的记录（在仅支持 tool 时期写入），同时排除空串与 `/` 开头的异常 ID，
// 避免全站汇总、单插件归并与日趋势过滤口径不一致。
const buildAdminValidRecordMatch = () => ({
  toolId: { $type: 'string', $regex: '^[^/]' },
  $or: [
    { type: { $in: [...MARKETPLACE_PLUGIN_TYPES] } },
    { type: { $exists: false } },
    { type: null }
  ]
});

// 工具集子工具下载计数按 `parentId/childId` 写入，按单插件汇总与日趋势时需统一归并父插件及其子工具。
const buildPluginRecordMatch = ({
  pluginId,
  type
}: {
  pluginId: string;
  type: MarketplacePluginType;
}) => {
  const toolIdMatch = { $regex: `^${escapeRegExp(pluginId)}(?:/|$)` };
  return type === 'tool'
    ? {
        toolId: toolIdMatch,
        $or: [{ type: 'tool' }, { type: { $exists: false } }, { type: null }]
      }
    : {
        type,
        toolId: toolIdMatch
      };
};

const aggregateDailyCounts = async ({
  match,
  sinceDaily
}: {
  match: Record<string, unknown>;
  sinceDaily: Date;
}): Promise<Map<string, number>> => {
  const dailyRows = await MongoDownloadCount.aggregate<{
    _id: string;
    count: number;
  }>([
    {
      $match: {
        ...match,
        time: { $gte: sinceDaily }
      }
    },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$time' } },
        count: { $sum: '$downloadCount' }
      }
    }
  ]);

  const dailyCountMap = new Map<string, number>();
  for (const row of dailyRows) {
    if (!row._id) continue;
    dailyCountMap.set(row._id, Number(row.count) || 0);
  }
  return dailyCountMap;
};

export type PluginDownloadStat = {
  total: number;
  last7d: number;
  last30d: number;
};

export type AdminDownloadStatsResult = {
  byPlugin: Map<string, PluginDownloadStat>;
  totalDownloads: number;
  downloads7d: number;
  downloads30d: number;
  dailyDownloads: AdminDownloadDailyPoint[];
};

/**
 * 将按日聚合的稀疏下载计数补齐为连续 N 天的 UTC 日期序列（缺省补 0）。
 */
export const buildDailyDownloadSeries = ({
  countByDate,
  days = 30,
  now = new Date()
}: {
  countByDate: Map<string, number>;
  days?: number;
  now?: Date;
}): AdminDownloadDailyPoint[] => {
  const safeDays = Math.max(1, Math.floor(days));
  const todayUtc = getUtcDayStart(now);
  const points: AdminDownloadDailyPoint[] = [];

  for (let offset = safeDays - 1; offset >= 0; offset--) {
    const day = new Date(todayUtc.getTime() - offset * DAY_MS);
    const key = formatUtcDateKey(day);
    points.push({
      date: key,
      count: countByDate.get(key) ?? 0
    });
  }

  return points;
};

/**
 * 汇总管理台所需的全量插件下载指标（按 type+toolId 分组及近 N 天全局日趋势）。
 */
export const getAdminDownloadStats = async ({
  days = 30,
  now = new Date()
}: {
  days?: number;
  now?: Date;
} = {}): Promise<AdminDownloadStatsResult> => {
  const { safeDays, since7d, since30d, sinceDaily } = buildDownloadWindows({ days, now });
  const baseMatch = buildAdminValidRecordMatch();

  const [perPluginRows, dailyCountMap] = await Promise.all([
    MongoDownloadCount.aggregate<{
      _id: { type: MarketplacePluginType; toolId: string };
      total: number;
      last7d: number;
      last30d: number;
    }>([
      {
        $match: baseMatch
      },
      {
        $group: {
          _id: {
            type: { $ifNull: ['$type', 'tool'] },
            // 将 `parentId/childId` 子工具下载记录统一归并到父插件维度。
            toolId: { $arrayElemAt: [{ $split: ['$toolId', '/'] }, 0] }
          },
          total: { $sum: '$downloadCount' },
          last7d: {
            $sum: {
              $cond: [{ $gte: ['$time', since7d] }, '$downloadCount', 0]
            }
          },
          last30d: {
            $sum: {
              $cond: [{ $gte: ['$time', since30d] }, '$downloadCount', 0]
            }
          }
        }
      }
    ]),
    aggregateDailyCounts({ match: baseMatch, sinceDaily })
  ]);

  const byPlugin = new Map<string, PluginDownloadStat>();
  let totalDownloads = 0;
  let downloads7d = 0;
  let downloads30d = 0;

  for (const row of perPluginRows) {
    if (!row._id?.toolId || !row._id?.type) continue;
    const total = Number(row.total) || 0;
    const last7d = Number(row.last7d) || 0;
    const last30d = Number(row.last30d) || 0;

    byPlugin.set(getPluginDownloadStatKey({ type: row._id.type, pluginId: row._id.toolId }), {
      total,
      last7d,
      last30d
    });
    totalDownloads += total;
    downloads7d += last7d;
    downloads30d += last30d;
  }

  return {
    byPlugin,
    totalDownloads,
    downloads7d,
    downloads30d,
    dailyDownloads: buildDailyDownloadSeries({
      countByDate: dailyCountMap,
      days: safeDays,
      now
    })
  };
};

/**
 * 查询单个插件的累计、近 7 天、近 30 天及按日下载趋势。
 */
export const getPluginDownloadStats = async ({
  pluginId,
  type,
  days = 30,
  now = new Date()
}: {
  pluginId: string;
  type: MarketplacePluginType;
  days?: number;
  now?: Date;
}): Promise<AdminPluginDownloadsDetail> => {
  const { safeDays, since7d, since30d, sinceDaily } = buildDownloadWindows({ days, now });
  const pluginMatch = buildPluginRecordMatch({ pluginId, type });

  const [summaryRows, dailyCountMap] = await Promise.all([
    MongoDownloadCount.aggregate<{
      _id: null;
      total: number;
      last7d: number;
      last30d: number;
    }>([
      {
        $match: pluginMatch
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$downloadCount' },
          last7d: {
            $sum: {
              $cond: [{ $gte: ['$time', since7d] }, '$downloadCount', 0]
            }
          },
          last30d: {
            $sum: {
              $cond: [{ $gte: ['$time', since30d] }, '$downloadCount', 0]
            }
          }
        }
      }
    ]),
    aggregateDailyCounts({ match: pluginMatch, sinceDaily })
  ]);

  const summary = summaryRows[0];

  return {
    total: Number(summary?.total) || 0,
    last7d: Number(summary?.last7d) || 0,
    last30d: Number(summary?.last30d) || 0,
    daily: buildDailyDownloadSeries({
      countByDate: dailyCountMap,
      days: safeDays,
      now
    })
  };
};
