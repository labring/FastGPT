import { MongoDownloadCount } from '../mongo/models/download';
import type { pluginTypeEnum } from '../mongo/models/download';
import type z from 'zod';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.MODULE.DOWNLOAD);

const BATCH_INTERVAL = 10000; // 10 seconds

// Global cache storage for Next.js environment
declare global {
  var __downloadCache:
    | Array<{
        toolId: string;
        type: z.infer<typeof pluginTypeEnum>;
        hour: Date;
      }>
    | undefined;
  var __batchTimer: NodeJS.Timeout | undefined;
}

// Initialize global cache if not exists
if (!global.__downloadCache) {
  global.__downloadCache = [];
}

// Start batch timer
const startBatchTimer = () => {
  // Batch update to database
  const batchUpdate = async () => {
    if (global.__downloadCache!.length === 0) {
      return;
    }
    const batchMap = new Map<
      string,
      { toolId: string; type: string; hour: Date; downloadCount: number }
    >();
    global.__downloadCache!.forEach((record) => {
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

    try {
      await MongoDownloadCount.bulkWrite(bulkOps);
      logger.info(`Batch update download counts: ${bulkOps.length} items`);
    } catch (error) {
      logger.error('Batch update download counts failed', { error });
    }

    // Clear cache
    global.__downloadCache = [];
    global.__batchTimer = undefined;
  };

  if (global.__batchTimer) {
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
  type: z.infer<typeof pluginTypeEnum>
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

export type DownloadDailyPoint = {
  date: string;
  count: number;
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
  dailyDownloads: DownloadDailyPoint[];
};

export const getPluginDownloadStatKey = ({
  type,
  pluginId
}: {
  type: z.infer<typeof pluginTypeEnum>;
  pluginId: string;
}) => `${type}:${pluginId}`;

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
}): DownloadDailyPoint[] => {
  const safeDays = Math.max(1, days);
  const todayUtc = getUtcDayStart(now);
  const points: DownloadDailyPoint[] = [];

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
  const safeDays = Math.max(1, days);
  const todayUtc = getUtcDayStart(now);
  const since7d = new Date(todayUtc.getTime() - 6 * DAY_MS);
  const since30d = new Date(todayUtc.getTime() - (safeDays - 1) * DAY_MS);

  const [perPluginRows, dailyRows] = await Promise.all([
    MongoDownloadCount.aggregate<{
      _id: { type: z.infer<typeof pluginTypeEnum>; toolId: string };
      total: number;
      last7d: number;
      last30d: number;
    }>([
      {
        $group: {
          _id: { type: '$type', toolId: '$toolId' },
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
    MongoDownloadCount.aggregate<{
      _id: string;
      count: number;
    }>([
      {
        $match: {
          time: { $gte: since30d }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$time' } },
          count: { $sum: '$downloadCount' }
        }
      }
    ])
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

  const dailyCountMap = new Map<string, number>();
  for (const row of dailyRows) {
    if (!row._id) continue;
    dailyCountMap.set(row._id, Number(row.count) || 0);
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
  type: z.infer<typeof pluginTypeEnum>;
  days?: number;
  now?: Date;
}): Promise<PluginDownloadStat & { daily: DownloadDailyPoint[] }> => {
  const safeDays = Math.max(1, days);
  const todayUtc = getUtcDayStart(now);
  const since7d = new Date(todayUtc.getTime() - 6 * DAY_MS);
  const since30d = new Date(todayUtc.getTime() - (safeDays - 1) * DAY_MS);

  const [summaryRows, dailyRows] = await Promise.all([
    MongoDownloadCount.aggregate<{
      _id: null;
      total: number;
      last7d: number;
      last30d: number;
    }>([
      {
        $match: {
          type,
          toolId: pluginId
        }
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
    MongoDownloadCount.aggregate<{
      _id: string;
      count: number;
    }>([
      {
        $match: {
          type,
          toolId: pluginId,
          time: { $gte: since30d }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$time' } },
          count: { $sum: '$downloadCount' }
        }
      }
    ])
  ]);

  const summary = summaryRows[0];
  const dailyCountMap = new Map<string, number>();
  for (const row of dailyRows) {
    if (!row._id) continue;
    dailyCountMap.set(row._id, Number(row.count) || 0);
  }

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
