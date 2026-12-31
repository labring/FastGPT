import type { FilterQuery, PipelineStage } from 'mongoose';
import z from 'zod';
import {
  MAX_OPS_EVENT_KEYWORD_LENGTH,
  OPS_EVENT_RETENTION_DAYS
} from '@fastgpt/global/common/opsEvent/constants';
import {
  OpsEventDomainSchema,
  OpsEventLevelWriteSchema,
  type OpsEventDomain,
  type OpsEventLevel
} from '@fastgpt/global/common/opsEvent/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  OpsQueueErrorCategoryValues,
  type OpsQueueErrorCategory,
  type OpsQueueEventOperation
} from '@fastgpt/global/common/opsQueue/constants';
import {
  OpsQueueErrorCategoryReadSchema,
  OpsQueueErrorCategoryWriteSchema,
  OpsQueueEventOperationWriteSchema
} from '@fastgpt/global/common/opsQueue/type';
import { SandboxErrorCategoryValues } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  SandboxErrorCategoryReadSchema,
  SandboxErrorCategoryWriteSchema,
  SandboxEventOperationWriteSchema
} from '@fastgpt/global/core/ai/sandbox/type';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import type { MongoReadOpts } from '../../../mongo/session';
import {
  clampQueryLimit,
  dedupeNonEmptyStrings,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateOpsEventWriteSchema,
  CreateQueueOpsEventWriteSchema,
  DEFAULT_OPS_EVENT_PAGE_SIZE,
  DEFAULT_OPS_EVENT_RECENT_LIMIT,
  MAX_OPS_EVENT_RECENT_LIMIT,
  OpsEventReadSchema,
  QueueOpsEventReadSchema,
  type CreateOpsEventWriteInput,
  type CreateQueueOpsEventWriteInput,
  type FindOpsEventsPageInput,
  type FindQueueOpsEventsPageInput,
  type ListRecentOpsEventsByResourceInput,
  type OpsEventByDomainDTO,
  type OpsEventDomainCategoryMap,
  type OpsEventDomainOperationMap,
  type OpsEventDTO,
  type OpsEventRepository,
  type QueueOpsEventCategoryCountDTO,
  type QueueOpsEventDetailWriteSchema,
  type QueueOpsEventDTO,
  type SandboxOpsEventDetailWriteSchema
} from '../repo.type';
import { opsEventMongoCollection, type OpsEventMongoDoc } from './schema';

const OPS_EVENT_RETENTION_MS = OPS_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const OPS_EVENT_PROJECTION = {
  _id: 1,
  schemaVersion: 1,
  domain: 1,
  createdAt: 1,
  expireAt: 1,
  level: 1,
  operation: 1,
  category: 1,
  resourceType: 1,
  resourceId: 1,
  sourceType: 1,
  sourceId: 1,
  teamId: 1,
  userId: 1,
  message: 1,
  traceId: 1,
  detail: 1
} as const;

const KNOWN_SPECIFIC_SANDBOX_ERROR_CATEGORIES = SandboxErrorCategoryValues.filter(
  (category) => category !== 'unknown'
);

const KNOWN_SPECIFIC_QUEUE_ERROR_CATEGORIES = OpsQueueErrorCategoryValues.filter(
  (category) => category !== 'unknown'
);

const SandboxEventCategoryGroupRowSchema = z.object({
  _id: SandboxErrorCategoryReadSchema,
  count: z.number().int().nonnegative()
});

const QueueEventCategoryGroupRowSchema = z.object({
  _id: OpsQueueErrorCategoryReadSchema,
  count: z.number().int().nonnegative()
});

type OpsEventQueryCodec<TOp extends string, TCat extends string> = {
  parseOperationFilter: (operation: TOp) => string;
  buildCategoryFilter: (category: TCat) => FilterQuery<OpsEventMongoDoc>['category'];
  parseCategoryGroupRow: (rawRow: unknown) => {
    category: TCat;
    count: number;
  };
};

const OPS_EVENT_DOMAIN_QUERY_CODECS: {
  [K in OpsEventDomain]: OpsEventQueryCodec<
    OpsEventDomainOperationMap[K],
    OpsEventDomainCategoryMap[K]
  >;
} = {
  sandbox: {
    parseOperationFilter: (operation) => SandboxEventOperationWriteSchema.parse(operation),
    buildCategoryFilter: (category) => {
      const validCategory = SandboxErrorCategoryWriteSchema.parse(category);
      // 读契约会将字面 unknown、缺失值以及未来版本写入的未知分类统一归并至 unknown，筛选须覆盖同集合。
      if (validCategory === 'unknown') {
        return { $nin: KNOWN_SPECIFIC_SANDBOX_ERROR_CATEGORIES };
      }
      return validCategory;
    },
    parseCategoryGroupRow: (rawRow) => {
      const row = SandboxEventCategoryGroupRowSchema.parse(rawRow);
      return {
        category: row._id,
        count: row.count
      };
    }
  }
};

const QUEUE_EVENT_QUERY_CODEC: OpsEventQueryCodec<OpsQueueEventOperation, OpsQueueErrorCategory> = {
  parseOperationFilter: (operation) => OpsQueueEventOperationWriteSchema.parse(operation),
  buildCategoryFilter: (category) => {
    const validCategory = OpsQueueErrorCategoryWriteSchema.parse(category);
    if (validCategory === 'unknown') {
      return { $nin: KNOWN_SPECIFIC_QUEUE_ERROR_CATEGORIES };
    }
    return validCategory;
  },
  parseCategoryGroupRow: (rawRow) => {
    const row = QueueEventCategoryGroupRowSchema.parse(rawRow);
    return {
      category: row._id,
      count: row.count
    };
  }
};

const normalizeWriteSandboxDetail = (
  detail: z.output<typeof SandboxOpsEventDetailWriteSchema>
): Record<string, unknown> => {
  const stages =
    detail.stages !== undefined && Object.keys(detail.stages).length > 0
      ? detail.stages
      : undefined;
  return omitUndefinedFields({
    phase: detail.phase,
    previousStatus: detail.previousStatus,
    upstreamStatus: detail.upstreamStatus,
    upstreamCode: detail.upstreamCode,
    instanceId: detail.instanceId,
    claimName: detail.claimName,
    durationMs: detail.durationMs,
    stages
  });
};

const normalizeWriteQueueDetail = (
  detail: z.output<typeof QueueOpsEventDetailWriteSchema>
): Record<string, unknown> =>
  omitUndefinedFields({
    jobId: detail.jobId,
    jobName: detail.jobName,
    attemptsMade: detail.attemptsMade,
    maxAttempts: detail.maxAttempts,
    removeOnFail: detail.removeOnFail,
    durationMs: detail.durationMs,
    errorCode: detail.errorCode,
    targetSummary: detail.targetSummary
  });

const sortCategoryCounts = <TCat extends string>(
  counts: ReadonlyMap<TCat, number>
): Array<{ category: TCat; count: number }> =>
  Array.from(counts.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

type ParsedEventBaseFields = {
  domain: OpsEventDomain | 'queue';
  createdAt?: Date;
  expireAt?: Date;
  level: string;
  operation: string;
  category: string;
  message: string;
  resourceType?: string;
  resourceId?: string;
  sourceType?: string;
  sourceId?: string;
  teamId?: string;
  userId?: string;
  traceId?: string;
};

/** 通用运维异常事件仓储的 MongoDB 策略实现（路由至 `log` 数据源，未配置独立日志库时透明复用主连接池）。 */
export class MongoOpsEventRepository
  extends MongoRepositoryBase<OpsEventMongoDoc, typeof OpsEventReadSchema>
  implements OpsEventRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: opsEventMongoCollection,
      readSchema: OpsEventReadSchema,
      runtime
    });
  }

  private buildEventDoc(
    parsed: ParsedEventBaseFields,
    detail: Record<string, unknown>
  ): Record<string, unknown> {
    const createdAt = parsed.createdAt ?? new Date();
    const expireAt = parsed.expireAt ?? new Date(createdAt.getTime() + OPS_EVENT_RETENTION_MS);

    return {
      _id: this.oid(createEntityId()),
      schemaVersion: 1,
      domain: parsed.domain,
      createdAt,
      expireAt,
      level: parsed.level,
      operation: parsed.operation,
      category: parsed.category,
      message: parsed.message,
      ...(parsed.resourceType !== undefined ? { resourceType: parsed.resourceType } : {}),
      ...(parsed.resourceId !== undefined ? { resourceId: parsed.resourceId } : {}),
      ...(parsed.sourceType !== undefined ? { sourceType: parsed.sourceType } : {}),
      ...(parsed.sourceId !== undefined ? { sourceId: parsed.sourceId } : {}),
      ...(parsed.teamId !== undefined ? { teamId: parsed.teamId } : {}),
      ...(parsed.userId !== undefined ? { userId: parsed.userId } : {}),
      ...(parsed.traceId !== undefined ? { traceId: parsed.traceId } : {}),
      detail
    };
  }

  private async countRecentByDomain({
    domain,
    since,
    readOpts
  }: {
    domain: OpsEventDomain | 'queue';
    since: Date;
    readOpts: MongoReadOpts;
  }): Promise<number> {
    const validSince = PersistedDateSchema.parse(since);
    return this.model.countDocuments(
      {
        domain,
        createdAt: { $gte: validSince }
      },
      readOpts
    );
  }

  private async findPageByDomain<
    TOp extends string,
    TCat extends string,
    TSchema extends z.ZodTypeAny
  >({
    domain,
    codec,
    readSchema,
    readOpts,
    since,
    level,
    operation,
    category,
    teamId,
    resourceId,
    keyword,
    matchedUserIds,
    offset,
    pageSize
  }: {
    domain: OpsEventDomain | 'queue';
    codec: OpsEventQueryCodec<TOp, TCat>;
    readSchema: TSchema;
    readOpts: MongoReadOpts;
    since: Date;
    level?: OpsEventLevel;
    operation?: TOp;
    category?: TCat;
    teamId?: string;
    resourceId?: string;
    keyword?: string;
    matchedUserIds?: readonly string[];
    offset: number;
    pageSize: number;
  }): Promise<{
    total: number;
    list: z.output<TSchema>[];
    summaryByCategory: Array<{ category: TCat; count: number }>;
  }> {
    const validSince = PersistedDateSchema.parse(since);

    // 除 category 外的其余筛选条件同时作用于分页与分类汇总条，确保选中单个分类后其余分类计数不归零。
    const baseFilter: FilterQuery<OpsEventMongoDoc> = {
      domain,
      createdAt: { $gte: validSince }
    };
    if (level !== undefined) {
      baseFilter.level = OpsEventLevelWriteSchema.parse(level);
    }
    if (operation !== undefined) {
      baseFilter.operation = codec.parseOperationFilter(operation);
    }
    const trimmedTeamId = teamId?.trim();
    if (trimmedTeamId !== undefined && trimmedTeamId.length > 0) {
      baseFilter.teamId = trimmedTeamId;
    }
    const trimmedResourceId = resourceId?.trim();
    if (trimmedResourceId !== undefined && trimmedResourceId.length > 0) {
      baseFilter.resourceId = trimmedResourceId;
    }
    const trimmedKeyword = keyword?.trim().slice(0, MAX_OPS_EVENT_KEYWORD_LENGTH);
    const normalizedMatchedUserIds = matchedUserIds ? dedupeNonEmptyStrings(matchedUserIds) : [];
    const keywordBranches: FilterQuery<OpsEventMongoDoc>[] = [];
    if (trimmedKeyword !== undefined && trimmedKeyword.length > 0) {
      const regex = new RegExp(replaceRegChars(trimmedKeyword), 'i');
      keywordBranches.push({ resourceId: regex }, { sourceId: regex }, { message: regex });
    }
    if (normalizedMatchedUserIds.length > 0) {
      keywordBranches.push({ userId: buildEqOrInFilter(normalizedMatchedUserIds) });
    }
    if (keywordBranches.length > 0) {
      baseFilter.$or = keywordBranches;
    }

    const pageFilter: FilterQuery<OpsEventMongoDoc> =
      category !== undefined
        ? {
            ...baseFilter,
            category: codec.buildCategoryFilter(category)
          }
        : baseFilter;

    const categoryPipeline: PipelineStage[] = [
      { $match: baseFilter },
      {
        $group: {
          _id: '$category',
          count: { $sum: 1 }
        }
      }
    ];

    // 使用 runMongoReadPair 并发执行分页与分类计数（不把列表塞进 $facet 防 16MB BSON 上限，活跃事务内自动串行）。
    const [pageResult, rawCategoryRows] = await this.runMongoReadPair({
      readOpts,
      runFirst: () =>
        this.findOffsetPage({
          filter: pageFilter,
          projection: OPS_EVENT_PROJECTION,
          sort: { createdAt: -1, _id: -1 },
          offset,
          limit: pageSize,
          defaultLimit: DEFAULT_OPS_EVENT_PAGE_SIZE,
          maxLimit: PaginationPageSizeLimit,
          allowDiskUse: true,
          readSchema,
          readOpts
        }),
      runSecond: () => this.model.aggregate(categoryPipeline, readOpts)
    });

    const categoryCountMap = new Map<TCat, number>();
    for (const rawRow of rawCategoryRows) {
      const row = codec.parseCategoryGroupRow(rawRow);
      categoryCountMap.set(row.category, (categoryCountMap.get(row.category) ?? 0) + row.count);
    }

    return {
      total: pageResult.total,
      list: pageResult.list,
      summaryByCategory: sortCategoryCounts(categoryCountMap)
    };
  }

  async create({
    data,
    tx
  }: { data: CreateOpsEventWriteInput } & DbWriteOptions): Promise<OpsEventDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateOpsEventWriteSchema.parse(data);
    const doc = this.buildEventDoc(parsed, normalizeWriteSandboxDetail(parsed.detail));
    return this.createOne({ doc, txOpts });
  }

  async countRecent({
    domain,
    since,
    tx,
    useReadReplica
  }: { domain: OpsEventDomain; since: Date } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    const validDomain = OpsEventDomainSchema.parse(domain);
    return this.countRecentByDomain({ domain: validDomain, since, readOpts });
  }

  async findPage<D extends OpsEventDomain = OpsEventDomain>({
    domain,
    since,
    level,
    operation,
    category,
    teamId,
    resourceId,
    keyword,
    matchedUserIds,
    offset,
    pageSize,
    tx,
    useReadReplica
  }: FindOpsEventsPageInput<D> & DbReadOptions): Promise<{
    total: number;
    list: OpsEventByDomainDTO<D>[];
    summaryByCategory: Array<{ category: OpsEventDomainCategoryMap[D]; count: number }>;
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    const validDomain = OpsEventDomainSchema.parse(domain);
    const result = await this.findPageByDomain({
      since,
      level,
      operation,
      category,
      teamId,
      resourceId,
      keyword,
      matchedUserIds,
      offset,
      pageSize,
      domain: validDomain,
      codec: OPS_EVENT_DOMAIN_QUERY_CODECS[domain],
      readSchema: OpsEventReadSchema,
      readOpts
    });

    return {
      total: result.total,
      list: result.list.filter((row): row is OpsEventByDomainDTO<D> => row.domain === domain),
      summaryByCategory: result.summaryByCategory
    };
  }

  async listRecentByResource<D extends OpsEventDomain = OpsEventDomain>({
    domain,
    resourceId,
    limit,
    tx,
    useReadReplica
  }: ListRecentOpsEventsByResourceInput<D> & DbReadOptions): Promise<OpsEventByDomainDTO<D>[]> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    const validDomain = OpsEventDomainSchema.parse(domain);
    const trimmedResourceId = resourceId.trim();
    if (trimmedResourceId.length === 0) {
      return [];
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_OPS_EVENT_RECENT_LIMIT,
      maxLimit: MAX_OPS_EVENT_RECENT_LIMIT
    });

    const docs = await this.model
      .find(
        {
          domain: validDomain,
          resourceId: trimmedResourceId
        },
        OPS_EVENT_PROJECTION,
        {
          ...readOpts,
          sort: { createdAt: -1, _id: -1 },
          limit: safeLimit
        }
      )
      .lean();

    return this.parseList(docs).filter(
      (row): row is OpsEventByDomainDTO<D> => row.domain === domain
    );
  }

  /* ==================== Queue 域可选扩展（Type 2，仅 MongoDB 实现） ==================== */

  async createQueueEvent({
    data,
    tx
  }: { data: CreateQueueOpsEventWriteInput } & DbWriteOptions): Promise<QueueOpsEventDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateQueueOpsEventWriteSchema.parse(data);
    const doc = this.buildEventDoc(parsed, normalizeWriteQueueDetail(parsed.detail));
    const [created] = await this.withUniqueConflict(() => this.model.create([doc], txOpts));
    return this.parseRow(created.toObject(), QueueOpsEventReadSchema);
  }

  async countRecentQueueEvents({
    since,
    tx,
    useReadReplica
  }: { since: Date } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    return this.countRecentByDomain({ domain: 'queue', since, readOpts });
  }

  async findQueueEventsPage({
    since,
    level,
    operation,
    category,
    resourceId,
    keyword,
    offset,
    pageSize,
    tx,
    useReadReplica
  }: FindQueueOpsEventsPageInput & DbReadOptions): Promise<{
    total: number;
    list: QueueOpsEventDTO[];
    summaryByCategory: QueueOpsEventCategoryCountDTO[];
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    return this.findPageByDomain({
      since,
      level,
      operation,
      category,
      resourceId,
      keyword,
      offset,
      pageSize,
      domain: 'queue',
      codec: QUEUE_EVENT_QUERY_CODEC,
      readSchema: QueueOpsEventReadSchema,
      readOpts
    });
  }
}
