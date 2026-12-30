import type { FilterQuery, mongo, PipelineStage, ProjectionType, Types } from 'mongoose';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  EntityIdStringSchema
} from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  applyKeysetCursor,
  buildEqOrInFilter,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  normalizeMongoNumericFields
} from '../../../mongo/query';
import { clampQueryLimit, clampQueryOffset, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  BulkIncrementUsagePointsWriteSchema,
  ClaimTrainingUsageWriteSchema,
  CreateTeamUsageWriteSchema,
  DEFAULT_USAGE_EXPORT_BATCH_LIMIT,
  DEFAULT_USAGE_PAGE_LIMIT,
  IncrementUsagePointsWriteSchema,
  MAX_USAGE_EXPORT_BATCH_LIMIT,
  MAX_USAGE_PAGE_LIMIT,
  UsageDashboardGranularitySchema,
  UsageDomainReadSchema,
  UsageExportRowReadSchema,
  UsageOwnerReadSchema,
  UsagePointsBucketReadSchema,
  UsageSourceSchema,
  UsageTimezoneSchema,
  type BulkIncrementUsagePointsWriteInput,
  type ClaimTrainingUsageWriteInput,
  type CreateTeamUsageWriteInput,
  type CreateUsageBatchWriteInput,
  CreateUsageBatchWriteSchema,
  type IncrementUsagePointsWriteInput,
  type UsageDashboardGranularity,
  type UsageDomainDTO,
  type UsageExportRowDTO,
  type UsagePointsBucketDTO,
  type UsageRepository,
  type UsageScopeKeyDTO,
  type UsageSource,
  type UsageCategoryFilter,
  type UsageTeamQueryFilter
} from '../repo.type';
import { usageMongoCollection, type UsageMongoDoc } from './schema';

const USAGE_HEADER_PROJECTION: ProjectionType<UsageMongoDoc> = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  usageCategory: 1,
  usageScene: 1,
  totalTokens: 1,
  source: 1,
  appName: 1,
  totalPoints: 1,
  time: 1,
  relatedObjectType: 1,
  relatedObjectId: 1,
  relatedObjectName: 1,
  sourceChannel: 1,
  appId: 1,
  skillId: 1,
  datasetId: 1
};
const USAGE_LIST_PROJECTION: ProjectionType<UsageMongoDoc> = {
  ...USAGE_HEADER_PROJECTION,
  list: 1
};

const USAGE_EXPORT_PROJECTION: ProjectionType<UsageMongoDoc> = {
  _id: 1,
  tmbId: 1,
  usageCategory: 1,
  usageScene: 1,
  totalTokens: 1,
  source: 1,
  appName: 1,
  time: 1,
  sourceChannel: 1,
  relatedObjectType: 1,
  relatedObjectId: 1,
  relatedObjectName: 1,
  appId: 1,
  skillId: 1,
  datasetId: 1,
  totalPoints: 1
};

const USAGE_OWNER_PROJECTION: ProjectionType<UsageMongoDoc> = {
  _id: 1,
  teamId: 1,
  usageCategory: 1,
  usageScene: 1
};

const LEGACY_USAGE_LIST_NUMERIC_FIELDS = [
  'amount',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'charsLength',
  'duration',
  'pages',
  'count',
  'tokens'
] as const;

const UsageExportCursorRawSchema = z.object({ _id: EntityIdSchema }).transform((doc) => doc._id);

const AggregateTeamDashboardArgsSchema = z.object({
  timezone: UsageTimezoneSchema.default('UTC'),
  granularity: UsageDashboardGranularitySchema.default('day')
});

const AggregateAdminCostArgsSchema = z.object({
  startTime: PersistedDateSchema,
  sources: z.array(UsageSourceSchema).optional(),
  timezone: UsageTimezoneSchema.default('UTC'),
  granularity: UsageDashboardGranularitySchema.default('day')
});

const normalizeRawUsageDoc = (raw: unknown): unknown => {
  const numericNormalized = normalizeMongoNumericFields(raw, ['totalPoints', 'totalTokens']);
  if (!isPlainRecord(numericNormalized) || !Array.isArray(numericNormalized.list)) {
    return numericNormalized;
  }

  let listChanged = false;
  const normalizedList = numericNormalized.list.map((entry) => {
    const nextEntry = normalizeMongoNumericFields(entry, LEGACY_USAGE_LIST_NUMERIC_FIELDS);
    if (nextEntry !== entry) {
      listChanged = true;
    }
    return nextEntry;
  });

  return listChanged ? { ...numericNormalized, list: normalizedList } : numericNormalized;
};

const buildBucketDateExpr = ({
  timezone,
  granularity
}: {
  timezone: string;
  granularity: UsageDashboardGranularity;
}) => {
  if (granularity === 'quarter') {
    const month = { $month: { date: '$time', timezone } };
    return {
      $dateToString: {
        format: '%Y-%m-%d',
        date: {
          $dateFromParts: {
            year: { $year: { date: '$time', timezone } },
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
      date: '$time',
      timezone
    }
  };
};

type UsagePointsIncrementOperation = {
  filter: mongo.Filter<mongo.Document>;
  update: mongo.UpdateFilter<mongo.Document>;
};

export class UsageMongoRepository
  extends MongoRepositoryBase<UsageMongoDoc, typeof UsageDomainReadSchema>
  implements UsageRepository
{
  private readonly categoryFilter?: UsageCategoryFilter;

  constructor({
    runtime,
    categoryFilter
  }: { runtime?: DbRuntime; categoryFilter?: UsageCategoryFilter } = {}) {
    super({
      collection: usageMongoCollection,
      readSchema: UsageDomainReadSchema,
      runtime
    });
    this.categoryFilter = categoryFilter;
  }

  /** 复用运行时和集合，避免并发请求改写共享仓储的筛选条件。 */
  withCategoryFilter(categoryFilter: UsageCategoryFilter) {
    return new UsageMongoRepository({ runtime: this.runtime, categoryFilter });
  }

  private buildIncrementPointsOperation(
    input: BulkIncrementUsagePointsWriteInput
  ): UsagePointsIncrementOperation {
    const parsed = BulkIncrementUsagePointsWriteSchema.parse(input);
    const incFields: Record<string, number> = {
      totalPoints: parsed.totalPointsDelta
    };
    if (parsed.totalTokensDelta !== undefined) incFields.totalTokens = parsed.totalTokensDelta;
    if (parsed.bumpVersion) {
      incFields.__v = 1;
    }

    // 保留基线原生 `$inc` 原子更新语义（非数值字段维持 MongoDB 原生 TypeMismatch 错误，不隐式强转）。
    const update: mongo.UpdateFilter<mongo.Document> = {
      $inc: incFields,
      ...(parsed.occurredAt
        ? { $max: { time: parsed.occurredAt } }
        : parsed.touchTime
          ? { $currentDate: { time: true } }
          : {})
    };

    return {
      filter: {
        _id: this.oid(parsed.usageId),
        ...(parsed.teamId !== undefined ? { teamId: this.oid(parsed.teamId) } : {})
      },
      update
    };
  }

  /**
   * 构造团队用量列表、导出与趋势聚合共用的单一过滤谓词；
   * 遇到非法租户/成员 ID、`scope.kind === 'none'`、显式空 `sources: []` 或空区间时返回 `null` 短路。
   */
  private buildTeamFilter({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName
  }: UsageTeamQueryFilter): FilterQuery<UsageMongoDoc> | null {
    const validDateStart = PersistedDateSchema.parse(dateStart);
    const validDateEnd = PersistedDateSchema.parse(dateEnd);
    const parsedSources =
      sources !== undefined ? z.array(UsageSourceSchema).parse(sources) : undefined;

    const teamOid = this.tryOid(teamId);
    if (teamOid === null || validDateStart.getTime() > validDateEnd.getTime()) {
      return null;
    }

    let tmbFilter: Types.ObjectId | { $in: Types.ObjectId[] } | undefined;
    if (scope.kind === 'none') {
      return null;
    }
    if (scope.kind === 'self') {
      const tmbOid = this.tryOid(scope.tmbId);
      if (tmbOid === null) {
        return null;
      }
      tmbFilter = tmbOid;
    } else if (scope.kind === 'members') {
      const memberOids = this.validUniqueOids(scope.ids);
      if (memberOids.length === 0) {
        return null;
      }
      tmbFilter = buildEqOrInFilter(memberOids);
    }

    let sourceFilter: UsageSource | { $in: UsageSource[] } | undefined;
    if (parsedSources !== undefined) {
      const uniqueSources = Array.from(new Set(parsedSources));
      if (uniqueSources.length === 0) {
        return null;
      }
      sourceFilter = buildEqOrInFilter(uniqueSources);
    }

    // 保留基线默认筛选语义：未指定来源或应用名时要求字段存在（匹配复合索引前缀且排除缺键文档）。
    const filter: FilterQuery<UsageMongoDoc> = {
      teamId: teamOid,
      ...(tmbFilter !== undefined ? { tmbId: tmbFilter } : {}),
      source: sourceFilter !== undefined ? sourceFilter : { $exists: true },
      time: {
        $gte: validDateStart,
        $lte: validDateEnd
      },
      appName:
        projectName !== undefined && projectName.length > 0
          ? { $regex: new RegExp(replaceRegChars(projectName), 'i') }
          : { $exists: true }
    };

    if (this.categoryFilter) {
      const {
        category,
        scenes,
        sourceChannel,
        legacySources,
        legacyNames = [],
        excludedNames = []
      } = this.categoryFilter;
      const current = {
        usageCategory: category ?? { $exists: true },
        ...(sourceChannel ? { sourceChannel } : {}),
        ...(scenes.length ? { usageScene: { $in: scenes } } : {})
      };
      const legacy = { usageCategory: { $exists: false } };
      const choices: FilterQuery<UsageMongoDoc>[] = [current];
      if (legacyNames.length)
        choices.push({ ...legacy, appId: null, skillId: null, appName: { $in: legacyNames } });
      if (legacySources.length) {
        const conditions: FilterQuery<UsageMongoDoc>[] = [];
        if (excludedNames.length)
          conditions.push({
            $or: [
              { appId: { $ne: null } },
              { skillId: { $ne: null } },
              { appName: { $nin: excludedNames } }
            ]
          });
        if (category && legacySources.includes('fastgpt'))
          conditions.push({ $or: [{ source: { $ne: 'fastgpt' } }, { appId: { $ne: null } }] });
        choices.push({
          ...legacy,
          source: { $in: legacySources },
          ...(conditions.length ? { $and: conditions } : {})
        });
      }
      filter.$or = choices;
    }
    return filter;
  }

  private async aggregatePointsByBucket({
    match,
    timezone,
    granularity,
    readOpts
  }: {
    match: FilterQuery<UsageMongoDoc>;
    timezone: string;
    granularity: UsageDashboardGranularity;
    readOpts: ReturnType<UsageMongoRepository['readOpts']>;
  }): Promise<UsagePointsBucketDTO[]> {
    const pipeline: PipelineStage[] = [
      { $match: match },
      {
        $project: {
          localTime: buildBucketDateExpr({ timezone, granularity }),
          totalPoints: 1
        }
      },
      {
        $group: {
          _id: '$localTime',
          totalPoints: { $sum: '$totalPoints' }
        }
      },
      {
        $project: {
          _id: 0,
          date: { $dateFromString: { dateString: '$_id' } },
          totalPoints: 1
        }
      },
      { $sort: { date: 1 } }
    ];

    const rows = await this.model
      .aggregate(pipeline, {
        ...readOpts,
        allowDiskUse: true
      })
      .exec();

    return this.parseList(
      rows.map((row) => normalizeMongoNumericFields(row, ['totalPoints'])),
      UsagePointsBucketReadSchema
    );
  }

  private buildDocument(parsed: z.infer<typeof CreateUsageBatchWriteSchema>) {
    return {
      ...(parsed._id !== undefined ? { _id: this.oid(parsed._id) } : {}),
      ...(parsed.teamId ? { teamId: this.oid(parsed.teamId) } : {}),
      ...(parsed.tmbId ? { tmbId: this.oid(parsed.tmbId) } : {}),
      ...(parsed.source ? { source: parsed.source } : {}),
      appName: parsed.appName,
      ...(parsed.totalPoints !== undefined ? { totalPoints: parsed.totalPoints } : {}),
      ...(parsed.totalTokens !== undefined ? { totalTokens: parsed.totalTokens } : {}),
      ...(parsed.usageCategory ? { usageCategory: parsed.usageCategory } : {}),
      ...(parsed.usageScene ? { usageScene: parsed.usageScene } : {}),
      ...(parsed.sourceChannel ? { sourceChannel: parsed.sourceChannel } : {}),
      ...(parsed.time ? { time: parsed.time, createdAt: parsed.time } : {}),
      ...(parsed.appId ? { appId: this.oid(parsed.appId) } : {}),
      ...(parsed.skillId ? { skillId: this.oid(parsed.skillId) } : {}),
      ...(parsed.datasetId ? { datasetId: this.oid(parsed.datasetId) } : {}),
      ...(parsed.relatedObjectType ? { relatedObjectType: parsed.relatedObjectType } : {}),
      ...(parsed.relatedObjectId ? { relatedObjectId: parsed.relatedObjectId } : {}),
      ...(parsed.relatedObjectName ? { relatedObjectName: parsed.relatedObjectName } : {}),
      ...(parsed.trainingCollectionId
        ? { trainingCollectionId: this.oid(parsed.trainingCollectionId) }
        : {})
    };
  }

  async create({
    data,
    tx
  }: { data: CreateTeamUsageWriteInput } & DbWriteOptions): Promise<UsageDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTeamUsageWriteSchema.parse(data);
    const doc = this.buildDocument(parsed);
    if (parsed.time !== undefined) {
      const [created] = await this.withUniqueConflict(() =>
        this.model.create([doc], { ...txOpts, timestamps: false })
      );
      return this.parseRow(normalizeRawUsageDoc(created.toObject()));
    }

    return this.createOne({
      doc,
      txOpts,
      transformRaw: normalizeRawUsageDoc
    });
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateUsageBatchWriteInput[] } & DbWriteOptions): Promise<string[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const docsToInsert = items.map((item) => {
      const parsed = CreateUsageBatchWriteSchema.parse(item);
      const id = this.oid(parsed._id ?? createEntityId());
      const docTime = parsed.time ?? now;

      return {
        _id: id,
        ...this.buildDocument(parsed),
        time: docTime,
        createdAt: docTime,
        list: [],
        __v: 0
      };
    });

    await this.insertChunkedCount({
      docs: docsToInsert,
      txOpts
    });

    return docsToInsert.map((doc) => doc._id.toHexString());
  }

  async claimTrainingBill({
    teamId,
    usageId,
    datasetId,
    trainingCollectionId,
    tx
  }: ClaimTrainingUsageWriteInput & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = ClaimTrainingUsageWriteSchema.parse({
      teamId,
      usageId,
      datasetId,
      trainingCollectionId
    });
    const datasetOid = this.oid(parsed.datasetId);

    // 账单已被认领或已产生非零积分时不能再次用于新轮次；严格保持基线字段存在性与数值零匹配条件。
    const result = await this.model.collection.updateOne(
      {
        _id: this.oid(parsed.usageId),
        teamId: this.oid(parsed.teamId),
        source: UsageSourceEnum.training,
        totalPoints: 0,
        trainingCollectionId: { $exists: false },
        $or: [{ datasetId: datasetOid }, { datasetId: { $exists: false } }]
      },
      {
        $set: {
          trainingCollectionId: this.oid(parsed.trainingCollectionId)
        },
        $currentDate: {
          time: true
        }
      },
      txOpts
    );

    return result.matchedCount > 0;
  }

  async incrementPoints({
    teamId,
    usageId,
    totalPointsDelta,
    bumpVersion,
    touchTime,
    tx
  }: IncrementUsagePointsWriteInput & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = IncrementUsagePointsWriteSchema.parse({
      teamId,
      usageId,
      totalPointsDelta,
      bumpVersion,
      touchTime
    });
    const { filter, update } = this.buildIncrementPointsOperation(parsed);

    const result = await this.model.collection.updateOne(filter, update, txOpts);
    return result.matchedCount > 0;
  }

  async bulkIncrementPoints({
    items,
    tx
  }: { items: readonly BulkIncrementUsagePointsWriteInput[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return 0;
    }

    const operations: mongo.AnyBulkWriteOperation<mongo.Document>[] = items.map((item) => ({
      updateOne: this.buildIncrementPointsOperation(item)
    }));
    const ordered = this.isInActiveTransaction(txOpts);
    let matchedCount = 0;

    for (const chunk of this.chunkBatch(operations, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
      const result = await this.model.collection.bulkWrite(chunk, {
        ...txOpts,
        ordered
      });
      matchedCount += result.matchedCount;
    }

    return matchedCount;
  }

  async listOwnersByIds({
    usageIds,
    tx,
    useReadReplica
  }: { usageIds: readonly string[] } & DbReadOptions): Promise<UsageScopeKeyDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueUsageOids = this.validUniqueOids(usageIds);
    if (uniqueUsageOids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: uniqueUsageOids,
      buildFilter: (usageIdFilter) => ({ _id: usageIdFilter, teamId: { $exists: true } }),
      projection: USAGE_OWNER_PROJECTION,
      readSchema: UsageOwnerReadSchema,
      readOpts
    });

    return rows.map((row) => ({
      teamId: row.teamId,
      ...(row.usageCategory ? { usageCategory: row.usageCategory } : {}),
      ...(row.usageScene ? { usageScene: row.usageScene } : {}),
      usageId: row._id
    }));
  }

  async hasPlatformTitle({ usageId, tx, useReadReplica }: { usageId: string } & DbReadOptions) {
    const opts = this.readOpts({ tx, useReadReplica });
    const id = this.tryOid(usageId);
    if (!id) return false;
    const row = await this.model
      .findOne({ _id: id }, { teamId: 1, usageCategory: 1, usageScene: 1 }, opts)
      .lean();
    return (
      row?.usageCategory === 'platform' &&
      row.usageScene === 'chatTitle' &&
      row.teamId === undefined
    );
  }

  async findTeamUsage({
    teamId,
    usageId,
    tx,
    useReadReplica
  }: { teamId: string; usageId: string } & DbReadOptions) {
    const opts = this.readOpts({ tx, useReadReplica });
    const team = this.tryOid(teamId),
      id = this.tryOid(usageId);
    if (!team || !id) return null;
    const row = await this.model
      .findOne({ _id: id, teamId: team }, USAGE_LIST_PROJECTION, opts)
      .lean();
    return row ? this.parseRow(normalizeRawUsageDoc(row)) : null;
  }

  async findTeamPage({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName,
    summaryOnly,
    offset,
    limit,
    tx,
    useReadReplica
  }: UsageTeamQueryFilter & {
    summaryOnly?: boolean;
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: UsageDomainDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildTeamFilter({
      teamId,
      scope,
      dateStart,
      dateEnd,
      sources,
      projectName
    });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_USAGE_PAGE_LIMIT,
      maxLimit: MAX_USAGE_PAGE_LIMIT
    });

    const [total, docs] = await this.runMongoReadPair({
      readOpts,
      runFirst: () => this.model.countDocuments(filter, readOpts),
      runSecond: () =>
        this.model
          .find(filter, summaryOnly ? USAGE_HEADER_PROJECTION : USAGE_LIST_PROJECTION, {
            ...readOpts,
            sort: { _id: -1 },
            skip: safeOffset,
            limit: safeLimit
          })
          .lean()
    });

    return {
      total,
      list: this.parseList(docs.map(normalizeRawUsageDoc))
    };
  }

  async findTeamExportPage({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName,
    cursor,
    limit,
    tx,
    useReadReplica
  }: UsageTeamQueryFilter & {
    cursor?: string;
    limit?: number;
  } & DbReadOptions): Promise<{ items: UsageExportRowDTO[]; nextCursor?: string }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validCursor = cursor !== undefined ? EntityIdStringSchema.parse(cursor) : undefined;
    const filter = this.buildTeamFilter({
      teamId,
      scope,
      dateStart,
      dateEnd,
      sources,
      projectName
    });
    if (filter === null) {
      return { items: [] };
    }

    const keysetFilter = applyKeysetCursor({
      filter,
      cursor: validCursor !== undefined ? { id: validCursor } : undefined,
      direction: 'desc'
    });

    return this.findKeysetPage({
      filter: keysetFilter,
      projection: USAGE_EXPORT_PROJECTION,
      sort: { _id: -1 },
      limit,
      defaultLimit: DEFAULT_USAGE_EXPORT_BATCH_LIMIT,
      maxLimit: MAX_USAGE_EXPORT_BATCH_LIMIT,
      cursorSchema: UsageExportCursorRawSchema,
      transformRaw: (rawDoc) => normalizeMongoNumericFields(rawDoc, ['totalPoints', 'totalTokens']),
      readSchema: UsageExportRowReadSchema,
      readOpts
    });
  }

  async aggregateTeamDashboardPoints({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName,
    timezone,
    granularity,
    tx,
    useReadReplica
  }: UsageTeamQueryFilter & {
    timezone?: string;
    granularity?: UsageDashboardGranularity;
  } & DbReadOptions): Promise<UsagePointsBucketDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedArgs = AggregateTeamDashboardArgsSchema.parse({ timezone, granularity });
    const filter = this.buildTeamFilter({
      teamId,
      scope,
      dateStart,
      dateEnd,
      sources,
      projectName
    });
    if (filter === null) {
      return [];
    }

    return this.aggregatePointsByBucket({
      match: filter,
      timezone: parsedArgs.timezone,
      granularity: parsedArgs.granularity,
      readOpts
    });
  }

  async aggregateAdminCostPoints({
    startTime,
    sources,
    timezone,
    granularity,
    tx,
    useReadReplica
  }: {
    startTime: Date;
    sources?: readonly UsageSource[];
    timezone?: string;
    granularity?: UsageDashboardGranularity;
  } & DbReadOptions): Promise<UsagePointsBucketDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedArgs = AggregateAdminCostArgsSchema.parse({
      startTime,
      sources,
      timezone,
      granularity
    });

    let sourceFilter: UsageSource | { $in: UsageSource[] } | undefined;
    if (parsedArgs.sources !== undefined) {
      const uniqueSources = Array.from(new Set(parsedArgs.sources));
      if (uniqueSources.length === 0) {
        return [];
      }
      sourceFilter = buildEqOrInFilter(uniqueSources);
    }

    const match: FilterQuery<UsageMongoDoc> = {
      ...(sourceFilter !== undefined ? { source: sourceFilter } : {}),
      usageCategory: { $ne: 'platform' },
      time: { $gte: parsedArgs.startTime }
    };

    return this.aggregatePointsByBucket({
      match,
      timezone: parsedArgs.timezone,
      granularity: parsedArgs.granularity,
      readOpts
    });
  }
}
