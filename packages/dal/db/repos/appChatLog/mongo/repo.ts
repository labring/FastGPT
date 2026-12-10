import type { FilterQuery } from 'mongoose';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import {
  buildChatPublishSourceExpr,
  buildChatPublishSourceFilter
} from '@fastgpt/global/core/chat/publishSource/utils';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  APP_CHAT_LOG_MERGE_WINDOW_MS,
  AppChatLogDailyMetricReadSchema,
  AppChatLogDashboardBucketReadSchema,
  AppChatLogDashboardGranularitySchema,
  AppChatLogReadSchema,
  AppChatLogRetentionBucketReadSchema,
  AppChatLogSourceCountBucketReadSchema,
  AppChatLogTotalStatsReadSchema,
  AppChatLogUserCountBucketReadSchema,
  AppChatLogUserStatReadSchema,
  DEFAULT_APP_CHAT_LOG_USERS_PAGE_LIMIT,
  IncrementAppChatLogBucketWriteSchema,
  IncrementAppChatLogFeedbackWriteSchema,
  MAX_APP_CHAT_LOG_USERS_PAGE_LIMIT,
  RecordAppChatLogRoundWriteSchema,
  type AggregateAppChatLogUsersParams,
  type AppChatLogChartAggregatesDTO,
  type AppChatLogDashboardBucketDTO,
  type AppChatLogDashboardGranularity,
  type AppChatLogRepository,
  type AppChatLogTotalStatsDTO,
  type AppChatLogUsersPageDTO,
  type GetAppChatLogChartAggregatesParams,
  type GetAppChatLogDashboardStatsParams,
  type IncrementAppChatLogBucketWriteInput,
  type IncrementAppChatLogFeedbackWriteInput,
  type RecordAppChatLogRoundWriteInput
} from '../repo.type';
import { appChatLogMongoCollection, type AppChatLogMongoDoc } from './schema';

const DAY_MS = 24 * 60 * 60 * 1000;

const AggregateUsersArgsSchema = z.object({
  dateStart: PersistedDateSchema,
  dateEnd: PersistedDateSchema
});

const AppChatLogTimespanWriteSchema = strictEnum(AppLogTimespanEnum, {
  reason: 'DAL 图表聚合周期参数不可静默回退到其他周期桶'
});

const GetChartAggregatesArgsSchema = z.object({
  dateStart: PersistedDateSchema,
  dateEnd: PersistedDateSchema,
  offsetMilliseconds: z.number().int(),
  retentionOffsetMilliseconds: z.number().int(),
  userTimespan: AppChatLogTimespanWriteSchema,
  sourceTimespan: AppChatLogTimespanWriteSchema
});

const GetDashboardStatsArgsSchema = z.object({
  startTime: PersistedDateSchema,
  timezone: z.string().trim().min(1),
  granularity: AppChatLogDashboardGranularitySchema.default('day')
});

/**
 * 仅使用 MongoDB 4.4 原生支持的日期与算术算子，在固定偏移的虚拟 UTC 轴上计算周期起点，
 * 兼容 4.4 自托管环境（不使用 5.0+ 的 `$dateTrunc`），并与请求偏移分桶规则完全等价。
 */
const buildChartBucketTimestampExpr = ({
  dateExpr,
  timespan,
  offsetMilliseconds
}: {
  dateExpr: '$updateTime' | '$createTime';
  timespan: AppLogTimespanEnum;
  offsetMilliseconds: number;
}) => {
  const localDate = { $add: [dateExpr, offsetMilliseconds] };
  const localMs = { $toLong: localDate };
  const localDayStartMs = {
    $multiply: [{ $floor: { $divide: [localMs, DAY_MS] } }, DAY_MS]
  };

  if (timespan === AppLogTimespanEnum.day) {
    return { $subtract: [localDayStartMs, offsetMilliseconds] };
  }

  if (timespan === AppLogTimespanEnum.week) {
    // $isoDayOfWeek 在 UTC 下返回周一=1..周日=7，减 1 即相对周一的天数偏移。
    const dayOfWeekOffset = { $subtract: [{ $isoDayOfWeek: { date: localDate } }, 1] };
    const localWeekStartMs = {
      $subtract: [localDayStartMs, { $multiply: [dayOfWeekOffset, DAY_MS] }]
    };
    return { $subtract: [localWeekStartMs, offsetMilliseconds] };
  }

  if (timespan === AppLogTimespanEnum.month) {
    return {
      $subtract: [
        {
          $toLong: {
            $dateFromParts: {
              year: { $year: localDate },
              month: { $month: localDate },
              day: 1
            }
          }
        },
        offsetMilliseconds
      ]
    };
  }

  const quarterStartMonth = {
    $add: [
      { $multiply: [{ $floor: { $divide: [{ $subtract: [{ $month: localDate }, 1] }, 3] } }, 3] },
      1
    ]
  };
  return {
    $subtract: [
      {
        $toLong: {
          $dateFromParts: {
            year: { $year: localDate },
            month: quarterStartMonth,
            day: 1
          }
        }
      },
      offsetMilliseconds
    ]
  };
};

const buildDashboardDateExpr = ({
  timezone,
  granularity
}: {
  timezone: string;
  granularity: AppChatLogDashboardGranularity;
}) => {
  if (granularity === 'quarter') {
    const month = { $month: { date: '$createTime', timezone } };
    return {
      $dateToString: {
        format: '%Y-%m-%d',
        date: {
          $dateFromParts: {
            year: { $year: { date: '$createTime', timezone } },
            month: { $subtract: [month, { $mod: [{ $subtract: [month, 1] }, 3] }] },
            day: 1
          }
        },
        timezone: 'UTC'
      }
    };
  }
  return {
    $dateToString: {
      format: granularity === 'month' ? '%Y-%m-01' : '%Y-%m-%d',
      date: '$createTime',
      timezone
    }
  };
};

type AggregateUsersFacetRaw = {
  list: Array<{ userId: unknown; source: unknown; count: unknown }>;
  total: Array<{ count?: unknown }>;
};

const EMPTY_TOTAL_STATS: AppChatLogTotalStatsDTO = {
  totalUsers: 0,
  totalChats: 0,
  totalPoints: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0
};

/** AppChatLog 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口，路由至 `log` 数据源）。 */
export class MongoAppChatLogRepository
  extends MongoRepositoryBase<AppChatLogMongoDoc, typeof AppChatLogReadSchema>
  implements AppChatLogRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appChatLogMongoCollection,
      readSchema: AppChatLogReadSchema,
      runtime
    });
  }

  async recordChatRound({
    data,
    tx
  }: { data: RecordAppChatLogRoundWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = RecordAppChatLogRoundWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const windowStart = new Date(now.getTime() - APP_CHAT_LOG_MERGE_WINDOW_MS);
    const teamOid = this.oid(parsed.teamId);
    const appOid = this.oid(parsed.appId);

    const activeFilter: FilterQuery<AppChatLogMongoDoc> = {
      teamId: teamOid,
      appId: appOid,
      chatId: parsed.chatId,
      updateTime: { $gte: windowStart }
    };
    const incFields = {
      chatItemCount: 1,
      errorCount: parsed.errorCountDelta,
      totalPoints: parsed.totalPointsDelta,
      totalInputTokens: parsed.totalInputTokensDelta,
      totalOutputTokens: parsed.totalOutputTokensDelta,
      totalResponseTime: parsed.totalResponseTimeDelta
    };
    // 统计桶写入不强制 journal 落盘；事务内严禁传单语句 writeConcern（MongoDB 协议禁止）。
    const writeOpts =
      txOpts.session !== undefined ? txOpts : { writeConcern: { w: 1 as const, journal: false } };

    // 先尝试就地累加活跃窗口桶，命中时跳过历史首聊探测查询。
    const updateRes = await this.model.updateOne(
      activeFilter,
      {
        $inc: incFields,
        $set: { updateTime: now }
      },
      writeOpts
    );
    if ((updateRes.matchedCount ?? 0) > 0) {
      return;
    }

    const existingPrior = await this.model
      .findOne(
        {
          teamId: teamOid,
          appId: appOid,
          userId: parsed.userId,
          createTime: { $lt: now }
        },
        { _id: 1 },
        this.readOpts({ tx, forcePrimary: true })
      )
      .lean();

    const publishSourceDoc =
      parsed.publishSource !== undefined
        ? {
            type: parsed.publishSource.type,
            ...(parsed.publishSource.id !== undefined
              ? { id: this.oid(parsed.publishSource.id) }
              : {})
          }
        : { type: parsed.source };

    await this.withUniqueConflict(() =>
      this.model.updateOne(
        activeFilter,
        {
          $inc: incFields,
          $set: { updateTime: now },
          $setOnInsert: {
            _id: this.oid(createEntityId()),
            teamId: teamOid,
            appId: appOid,
            chatId: parsed.chatId,
            userId: parsed.userId,
            source: parsed.source,
            publishSource: publishSourceDoc,
            ...(parsed.sourceName !== undefined ? { sourceName: parsed.sourceName } : {}),
            createTime: now,
            goodFeedbackCount: 0,
            badFeedbackCount: 0,
            isFirstChat: existingPrior === null
          }
        },
        {
          ...writeOpts,
          upsert: true
        }
      )
    );
  }

  async incrementActiveBucketMetrics({
    data,
    tx
  }: { data: IncrementAppChatLogBucketWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = IncrementAppChatLogBucketWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const windowStart = new Date(now.getTime() - APP_CHAT_LOG_MERGE_WINDOW_MS);
    const writeOpts =
      txOpts.session !== undefined ? txOpts : { writeConcern: { w: 1 as const, journal: false } };

    const res = await this.model.updateOne(
      {
        teamId: this.oid(parsed.teamId),
        appId: this.oid(parsed.appId),
        chatId: parsed.chatId,
        updateTime: { $gte: windowStart }
      },
      {
        $inc: {
          chatItemCount: 1,
          errorCount: parsed.errorCountDelta,
          totalPoints: parsed.totalPointsDelta,
          totalInputTokens: parsed.totalInputTokensDelta,
          totalOutputTokens: parsed.totalOutputTokensDelta,
          totalResponseTime: parsed.totalResponseTimeDelta
        },
        $set: { updateTime: now }
      },
      writeOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async incrementLatestFeedback({
    data,
    tx
  }: { data: IncrementAppChatLogFeedbackWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = IncrementAppChatLogFeedbackWriteSchema.parse(data);
    if (parsed.goodFeedbackDelta === 0 && parsed.badFeedbackDelta === 0) {
      return false;
    }

    const updated = await this.model
      .findOneAndUpdate(
        {
          teamId: this.oid(parsed.teamId),
          appId: this.oid(parsed.appId),
          chatId: parsed.chatId
        },
        {
          $inc: {
            goodFeedbackCount: parsed.goodFeedbackDelta,
            badFeedbackCount: parsed.badFeedbackDelta
          }
        },
        {
          ...txOpts,
          sort: { createTime: -1, _id: -1 },
          returnDocument: 'after',
          projection: { _id: 1 }
        }
      )
      .lean();
    return updated !== null;
  }

  async deleteByApp({
    teamId,
    appId,
    tx
  }: { teamId: string; appId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid, appId: appOid }, txOpts);
  }

  async aggregateUsers({
    teamId,
    appId,
    dateStart,
    dateEnd,
    sources,
    userIdSearch,
    matchedUserIds,
    offset,
    limit,
    tx,
    useReadReplica
  }: AggregateAppChatLogUsersParams & DbReadOptions): Promise<AppChatLogUsersPageDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedRange = AggregateUsersArgsSchema.parse({ dateStart, dateEnd });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (
      teamOid === null ||
      appOid === null ||
      parsedRange.dateStart.getTime() > parsedRange.dateEnd.getTime() ||
      sources?.length === 0
    ) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_APP_CHAT_LOG_USERS_PAGE_LIMIT,
      maxLimit: MAX_APP_CHAT_LOG_USERS_PAGE_LIMIT
    });

    const andConditions: FilterQuery<AppChatLogMongoDoc>[] = [];
    if (sources !== undefined) {
      andConditions.push(buildChatPublishSourceFilter(sources));
    }

    const trimmedSearch = userIdSearch?.trim();
    const dedupedMatchedUserIds =
      matchedUserIds !== undefined ? dedupeNonEmptyStrings(matchedUserIds) : [];
    if (trimmedSearch !== undefined && trimmedSearch.length > 0) {
      const searchPattern = new RegExp(replaceRegChars(trimmedSearch), 'i');
      if (dedupedMatchedUserIds.length > 0) {
        andConditions.push({
          $or: [{ userId: searchPattern }, { userId: buildEqOrInFilter(dedupedMatchedUserIds) }]
        });
      } else {
        andConditions.push({ userId: searchPattern });
      }
    } else if (matchedUserIds !== undefined) {
      if (dedupedMatchedUserIds.length === 0) {
        return { list: [], total: 0 };
      }
      andConditions.push({ userId: buildEqOrInFilter(dedupedMatchedUserIds) });
    }

    const matchStage: FilterQuery<AppChatLogMongoDoc> = {
      teamId: teamOid,
      appId: appOid,
      updateTime: {
        $gte: parsedRange.dateStart,
        $lte: parsedRange.dateEnd
      },
      userId: { $type: 'string', $gt: '' },
      ...(andConditions.length > 0 ? { $and: andConditions } : {})
    };

    const [aggregateResult] = await this.model
      .aggregate<AggregateUsersFacetRaw>(
        [
          { $match: matchStage },
          {
            $group: {
              _id: {
                userId: '$userId',
                source: { $ifNull: ['$publishSource.type', '$source'] }
              },
              count: { $sum: 1 }
            }
          },
          {
            $facet: {
              list: [
                { $sort: { count: -1, '_id.userId': 1, '_id.source': 1 } },
                { $skip: safeOffset },
                { $limit: safeLimit },
                {
                  $project: {
                    _id: 0,
                    userId: '$_id.userId',
                    source: '$_id.source',
                    count: 1
                  }
                }
              ],
              total: [{ $count: 'count' }]
            }
          }
        ],
        { ...readOpts, allowDiskUse: true }
      )
      .exec();

    const list = this.parseList(aggregateResult?.list ?? [], AppChatLogUserStatReadSchema);
    const rawTotal = aggregateResult?.total?.[0]?.count;
    const total =
      typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal >= 0 ? rawTotal : 0;

    return { list, total };
  }

  async getTotalStats({
    teamId,
    appId,
    tx,
    useReadReplica
  }: { teamId: string; appId: string } & DbReadOptions): Promise<AppChatLogTotalStatsDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return { ...EMPTY_TOTAL_STATS };
    }

    const where = { teamId: teamOid, appId: appOid };
    const aggOpts = { ...readOpts, allowDiskUse: true };

    const [userStats, chatStats] = await this.runReadPair({
      tx,
      runFirst: () =>
        this.model
          .aggregate<{ totalUsers: number }>(
            [
              { $match: where },
              // 先按 userId 分组再过滤空值，让 MongoDB 下推索引边界并走 DISTINCT_SCAN 覆盖扫描，避免 distinct 16MB BSON 上限。
              { $group: { _id: '$userId' } },
              { $match: { _id: { $type: 'string', $gt: '' } } },
              { $count: 'totalUsers' }
            ],
            aggOpts
          )
          .exec(),
      runSecond: () =>
        this.model
          .aggregate<{
            totalChats: number;
            totalPoints: number;
            totalInputTokens: number;
            totalOutputTokens: number;
          }>(
            [
              { $match: where },
              {
                $group: {
                  _id: null,
                  totalChats: { $sum: { $ifNull: ['$chatItemCount', 0] } },
                  totalPoints: { $sum: { $ifNull: ['$totalPoints', 0] } },
                  totalInputTokens: { $sum: { $ifNull: ['$totalInputTokens', 0] } },
                  totalOutputTokens: { $sum: { $ifNull: ['$totalOutputTokens', 0] } }
                }
              }
            ],
            aggOpts
          )
          .exec()
    });

    const totalUsers = userStats[0]?.totalUsers ?? 0;
    const chatRow = chatStats[0];
    if (chatRow === undefined) {
      return this.parseRow(
        {
          ...EMPTY_TOTAL_STATS,
          totalUsers
        },
        AppChatLogTotalStatsReadSchema
      );
    }

    return this.parseRow(
      {
        totalUsers,
        totalChats: chatRow.totalChats,
        totalPoints: chatRow.totalPoints,
        totalInputTokens: chatRow.totalInputTokens,
        totalOutputTokens: chatRow.totalOutputTokens
      },
      AppChatLogTotalStatsReadSchema
    );
  }

  async getChartAggregates({
    teamId,
    appId,
    dateStart,
    dateEnd,
    sources,
    offsetMilliseconds,
    retentionOffsetMilliseconds,
    userTimespan,
    sourceTimespan,
    tx,
    useReadReplica
  }: GetAppChatLogChartAggregatesParams & DbReadOptions): Promise<AppChatLogChartAggregatesDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedArgs = GetChartAggregatesArgsSchema.parse({
      dateStart,
      dateEnd,
      offsetMilliseconds,
      retentionOffsetMilliseconds,
      userTimespan,
      sourceTimespan
    });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (
      teamOid === null ||
      appOid === null ||
      parsedArgs.dateStart.getTime() > parsedArgs.dateEnd.getTime() ||
      sources?.length === 0
    ) {
      return {
        dailyMetrics: [],
        userCounts: [],
        sourceCounts: [],
        retentionCounts: []
      };
    }

    const sourceFilter = sources !== undefined ? buildChatPublishSourceFilter(sources) : undefined;
    const baseMatch: FilterQuery<AppChatLogMongoDoc> = {
      teamId: teamOid,
      appId: appOid,
      ...(sourceFilter !== undefined ? { $and: [sourceFilter] } : {}),
      updateTime: {
        $gte: parsedArgs.dateStart,
        $lte: parsedArgs.dateEnd
      }
    };
    const normalizedSourceExpr = buildChatPublishSourceExpr();
    const aggregateOptions = { ...readOpts, allowDiskUse: true };

    const runDailyMetrics = () =>
      this.model
        .aggregate(
          [
            { $match: baseMatch },
            {
              $group: {
                _id: buildChartBucketTimestampExpr({
                  dateExpr: '$updateTime',
                  timespan: AppLogTimespanEnum.day,
                  offsetMilliseconds: parsedArgs.offsetMilliseconds
                }),
                chatCount: { $sum: 1 },
                chatItemCount: { $sum: { $ifNull: ['$chatItemCount', 0] } },
                errorCount: { $sum: { $ifNull: ['$errorCount', 0] } },
                totalPoints: { $sum: { $ifNull: ['$totalPoints', 0] } },
                totalInputTokens: { $sum: { $ifNull: ['$totalInputTokens', 0] } },
                totalOutputTokens: { $sum: { $ifNull: ['$totalOutputTokens', 0] } },
                goodFeedbackCount: { $sum: { $ifNull: ['$goodFeedbackCount', 0] } },
                badFeedbackCount: { $sum: { $ifNull: ['$badFeedbackCount', 0] } },
                totalResponseTime: { $sum: { $ifNull: ['$totalResponseTime', 0] } }
              }
            },
            {
              $project: {
                _id: 0,
                timestamp: '$_id',
                chatCount: 1,
                chatItemCount: 1,
                errorCount: 1,
                totalPoints: 1,
                totalInputTokens: 1,
                totalOutputTokens: 1,
                goodFeedbackCount: 1,
                badFeedbackCount: 1,
                totalResponseTime: 1
              }
            }
          ],
          aggregateOptions
        )
        .exec();

    const runUserCounts = () =>
      this.model
        .aggregate(
          [
            { $match: baseMatch },
            {
              $group: {
                _id: {
                  timestamp: buildChartBucketTimestampExpr({
                    dateExpr: '$updateTime',
                    timespan: parsedArgs.userTimespan,
                    offsetMilliseconds: parsedArgs.offsetMilliseconds
                  }),
                  userId: '$userId'
                },
                isNew: { $max: { $cond: ['$isFirstChat', 1, 0] } }
              }
            },
            { $match: { '_id.userId': { $type: 'string', $gt: '' } } },
            {
              $group: {
                _id: '$_id.timestamp',
                userCount: { $sum: 1 },
                newUserCount: { $sum: '$isNew' }
              }
            },
            {
              $project: {
                _id: 0,
                timestamp: '$_id',
                userCount: 1,
                newUserCount: 1
              }
            }
          ],
          aggregateOptions
        )
        .exec();

    const runSourceCounts = () =>
      this.model
        .aggregate(
          [
            { $match: baseMatch },
            {
              $group: {
                _id: {
                  timestamp: buildChartBucketTimestampExpr({
                    dateExpr: '$updateTime',
                    timespan: parsedArgs.sourceTimespan,
                    offsetMilliseconds: parsedArgs.offsetMilliseconds
                  }),
                  source: normalizedSourceExpr,
                  userId: '$userId'
                }
              }
            },
            { $match: { '_id.userId': { $type: 'string', $gt: '' } } },
            {
              $group: {
                _id: {
                  timestamp: '$_id.timestamp',
                  source: '$_id.source'
                },
                count: { $sum: 1 }
              }
            },
            {
              $project: {
                _id: 0,
                timestamp: '$_id.timestamp',
                source: '$_id.source',
                count: 1
              }
            }
          ],
          aggregateOptions
        )
        .exec();

    // 在 MongoDB 端单条聚合完成首聊与活跃匹配及按日计数（避免 $unionWith 在活跃事务中禁用，同时不在 Node 堆滞留用户明细）。
    const runRetentionCounts = () =>
      this.model
        .aggregate(
          [
            {
              $match: {
                teamId: teamOid,
                appId: appOid,
                ...(sourceFilter !== undefined ? { $and: [sourceFilter] } : {}),
                userId: { $type: 'string', $gt: '' },
                $or: [
                  { updateTime: { $gte: parsedArgs.dateStart, $lte: parsedArgs.dateEnd } },
                  {
                    isFirstChat: true,
                    createTime: { $gte: parsedArgs.dateStart, $lte: parsedArgs.dateEnd }
                  }
                ]
              }
            },
            {
              $project: {
                _id: 0,
                userId: 1,
                firstDay: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ['$isFirstChat', true] },
                        { $gte: ['$createTime', parsedArgs.dateStart] },
                        { $lte: ['$createTime', parsedArgs.dateEnd] }
                      ]
                    },
                    buildChartBucketTimestampExpr({
                      dateExpr: '$createTime',
                      timespan: AppLogTimespanEnum.day,
                      offsetMilliseconds: parsedArgs.offsetMilliseconds
                    }),
                    '$$REMOVE'
                  ]
                },
                activeDay: {
                  $cond: [
                    {
                      $and: [
                        { $gte: ['$updateTime', parsedArgs.dateStart] },
                        { $lte: ['$updateTime', parsedArgs.dateEnd] }
                      ]
                    },
                    buildChartBucketTimestampExpr({
                      dateExpr: '$updateTime',
                      timespan: AppLogTimespanEnum.day,
                      offsetMilliseconds: parsedArgs.offsetMilliseconds
                    }),
                    '$$REMOVE'
                  ]
                }
              }
            },
            {
              $group: {
                _id: '$userId',
                firstDays: { $addToSet: '$firstDay' },
                activeDays: { $addToSet: '$activeDay' }
              }
            },
            {
              $match: {
                'firstDays.0': { $exists: true },
                'activeDays.0': { $exists: true }
              }
            },
            { $unwind: '$firstDays' },
            {
              $match: {
                $expr: {
                  $in: [
                    { $add: ['$firstDays', parsedArgs.retentionOffsetMilliseconds] },
                    '$activeDays'
                  ]
                }
              }
            },
            {
              $group: {
                _id: '$firstDays',
                retainedCount: { $sum: 1 }
              }
            },
            {
              $project: {
                _id: 0,
                timestamp: '$_id',
                retainedCount: 1
              }
            }
          ],
          aggregateOptions
        )
        .exec();

    // 活跃事务内严禁同会话并发；无事务时嵌套 runReadPair 四路并发执行。
    const [[rawDailyMetrics, rawUserCounts], [rawSourceCounts, rawRetentionCounts]] =
      await this.runReadPair({
        tx,
        runFirst: () =>
          this.runReadPair({
            tx,
            runFirst: runDailyMetrics,
            runSecond: runUserCounts
          }),
        runSecond: () =>
          this.runReadPair({
            tx,
            runFirst: runSourceCounts,
            runSecond: runRetentionCounts
          })
      });

    return {
      dailyMetrics: this.parseList(rawDailyMetrics, AppChatLogDailyMetricReadSchema),
      userCounts: this.parseList(rawUserCounts, AppChatLogUserCountBucketReadSchema),
      sourceCounts: this.parseList(rawSourceCounts, AppChatLogSourceCountBucketReadSchema),
      retentionCounts: this.parseList(rawRetentionCounts, AppChatLogRetentionBucketReadSchema)
    };
  }

  async getDashboardChatFormStats({
    startTime,
    timezone,
    granularity,
    tx,
    useReadReplica
  }: GetAppChatLogDashboardStatsParams & DbReadOptions): Promise<AppChatLogDashboardBucketDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedArgs = GetDashboardStatsArgsSchema.parse({
      startTime,
      timezone,
      granularity
    });

    const rows = await this.model
      .aggregate(
        [
          {
            $match: {
              createTime: { $gte: parsedArgs.startTime }
            }
          },
          {
            $project: {
              localTime: buildDashboardDateExpr({
                timezone: parsedArgs.timezone,
                granularity: parsedArgs.granularity
              }),
              chatItemCount: 1,
              appId: 1,
              chatId: 1
            }
          },
          {
            $group: {
              _id: '$localTime',
              totalChatItemCount: { $sum: { $ifNull: ['$chatItemCount', 0] } },
              uniqueChats: {
                $addToSet: {
                  appId: '$appId',
                  chatId: '$chatId'
                }
              }
            }
          },
          {
            $project: {
              _id: 0,
              date: { $dateFromString: { dateString: '$_id' } },
              totalChatItemCount: 1,
              chatCount: { $size: '$uniqueChats' }
            }
          },
          { $sort: { date: 1 } }
        ],
        { ...readOpts, allowDiskUse: true }
      )
      .exec();

    return this.parseList(rows, AppChatLogDashboardBucketReadSchema);
  }
}
