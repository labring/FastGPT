import type { FilterQuery, PipelineStage } from 'mongoose';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  MAX_SANDBOX_OPS_KEYWORD_LENGTH,
  SANDBOX_EVENT_RETENTION_DAYS,
  SandboxErrorCategoryValues
} from '@fastgpt/global/core/ai/sandbox/constants';
import {
  SandboxErrorCategoryReadSchema,
  SandboxErrorCategoryWriteSchema,
  SandboxEventLevelWriteSchema,
  SandboxEventOperationWriteSchema,
  type SandboxErrorCategory
} from '@fastgpt/global/core/ai/sandbox/type';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import { clampQueryLimit, dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateSandboxEventWriteSchema,
  DEFAULT_SANDBOX_EVENT_PAGE_SIZE,
  DEFAULT_SANDBOX_EVENT_RECENT_LIMIT,
  MAX_SANDBOX_EVENT_RECENT_LIMIT,
  SandboxEventReadSchema,
  type CreateSandboxEventWriteInput,
  type FindRecentSandboxEventsBySandboxIdInput,
  type FindSandboxOpsEventsPageInput,
  type SandboxEventCategoryCountDTO,
  type SandboxEventDTO,
  type SandboxEventRepository
} from '../repo.type';
import { sandboxEventMongoCollection, type SandboxEventMongoDoc } from './schema';

const SANDBOX_EVENT_RETENTION_MS = SANDBOX_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const SANDBOX_EVENT_PROJECTION = {
  _id: 1,
  createdAt: 1,
  expireAt: 1,
  level: 1,
  operation: 1,
  phase: 1,
  previousStatus: 1,
  errorCategory: 1,
  upstreamStatus: 1,
  upstreamCode: 1,
  message: 1,
  sandboxId: 1,
  instanceId: 1,
  claimName: 1,
  sourceType: 1,
  sourceId: 1,
  teamId: 1,
  userId: 1,
  durationMs: 1,
  stages: 1,
  traceId: 1
} as const;

const SandboxEventCategoryGroupRowSchema = z.object({
  _id: SandboxErrorCategoryReadSchema,
  count: z.number().int().nonnegative()
});

const KNOWN_SPECIFIC_ERROR_CATEGORIES = SandboxErrorCategoryValues.filter(
  (category) => category !== 'unknown'
);

const buildErrorCategoryFilter = (
  errorCategory: SandboxErrorCategory
): FilterQuery<SandboxEventMongoDoc>['errorCategory'] => {
  // 读契约会将字面 unknown、缺失值以及未来版本写入的未知分类统一归并至 unknown，筛选须覆盖同集合。
  if (errorCategory === 'unknown') {
    return { $nin: KNOWN_SPECIFIC_ERROR_CATEGORIES };
  }
  return errorCategory;
};

const sortCategoryCounts = (
  counts: ReadonlyMap<SandboxErrorCategory, number>
): SandboxEventCategoryCountDTO[] =>
  Array.from(counts.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

/** Agent Sandbox 异常事件仓储的 MongoDB 策略实现（路由至 `log` 数据源，未配置独立日志库时透明复用主连接池）。 */
export class MongoSandboxEventRepository
  extends MongoRepositoryBase<SandboxEventMongoDoc, typeof SandboxEventReadSchema>
  implements SandboxEventRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: sandboxEventMongoCollection,
      readSchema: SandboxEventReadSchema,
      runtime
    });
  }

  async create({
    data,
    tx
  }: { data: CreateSandboxEventWriteInput } & DbWriteOptions): Promise<SandboxEventDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateSandboxEventWriteSchema.parse(data);
    const createdAt = parsed.createdAt ?? new Date();
    const expireAt = parsed.expireAt ?? new Date(createdAt.getTime() + SANDBOX_EVENT_RETENTION_MS);

    const doc: Record<string, unknown> = {
      _id: this.oid(createEntityId()),
      createdAt,
      expireAt,
      level: parsed.level,
      operation: parsed.operation,
      errorCategory: parsed.errorCategory,
      message: parsed.message,
      ...(parsed.phase !== undefined ? { phase: parsed.phase } : {}),
      ...(parsed.previousStatus !== undefined ? { previousStatus: parsed.previousStatus } : {}),
      ...(parsed.upstreamStatus !== undefined ? { upstreamStatus: parsed.upstreamStatus } : {}),
      ...(parsed.upstreamCode !== undefined ? { upstreamCode: parsed.upstreamCode } : {}),
      ...(parsed.sandboxId !== undefined ? { sandboxId: parsed.sandboxId } : {}),
      ...(parsed.instanceId !== undefined ? { instanceId: parsed.instanceId } : {}),
      ...(parsed.claimName !== undefined ? { claimName: parsed.claimName } : {}),
      ...(parsed.sourceType !== undefined ? { sourceType: parsed.sourceType } : {}),
      ...(parsed.sourceId !== undefined ? { sourceId: parsed.sourceId } : {}),
      ...(parsed.teamId !== undefined ? { teamId: parsed.teamId } : {}),
      ...(parsed.userId !== undefined ? { userId: parsed.userId } : {}),
      ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
      ...(parsed.stages !== undefined && Object.keys(parsed.stages).length > 0
        ? { stages: parsed.stages }
        : {}),
      ...(parsed.traceId !== undefined ? { traceId: parsed.traceId } : {})
    };

    return this.createOne({ doc, txOpts });
  }

  async countRecent({
    since,
    tx,
    useReadReplica
  }: { since: Date } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    const validSince = PersistedDateSchema.parse(since);
    return this.model.countDocuments({ createdAt: { $gte: validSince } }, readOpts);
  }

  async findOpsEventsPage({
    since,
    level,
    operation,
    errorCategory,
    teamId,
    sandboxId,
    keyword,
    matchedUserIds,
    offset,
    pageSize,
    tx,
    useReadReplica
  }: FindSandboxOpsEventsPageInput & DbReadOptions): Promise<{
    total: number;
    list: SandboxEventDTO[];
    summaryByCategory: SandboxEventCategoryCountDTO[];
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    const validSince = PersistedDateSchema.parse(since);

    // 除 errorCategory 外的其余筛选条件同时作用于分页与分类汇总条，确保选中单个分类后其余分类计数不归零。
    const baseFilter: FilterQuery<SandboxEventMongoDoc> = {
      createdAt: { $gte: validSince }
    };
    if (level !== undefined) {
      baseFilter.level = SandboxEventLevelWriteSchema.parse(level);
    }
    if (operation !== undefined) {
      baseFilter.operation = SandboxEventOperationWriteSchema.parse(operation);
    }
    const trimmedTeamId = teamId?.trim();
    if (trimmedTeamId !== undefined && trimmedTeamId.length > 0) {
      baseFilter.teamId = trimmedTeamId;
    }
    const trimmedSandboxId = sandboxId?.trim();
    if (trimmedSandboxId !== undefined && trimmedSandboxId.length > 0) {
      baseFilter.sandboxId = trimmedSandboxId;
    }
    const trimmedKeyword = keyword?.trim().slice(0, MAX_SANDBOX_OPS_KEYWORD_LENGTH);
    const normalizedMatchedUserIds = matchedUserIds ? dedupeNonEmptyStrings(matchedUserIds) : [];
    const keywordBranches: FilterQuery<SandboxEventMongoDoc>[] = [];
    if (trimmedKeyword !== undefined && trimmedKeyword.length > 0) {
      const regex = new RegExp(replaceRegChars(trimmedKeyword), 'i');
      keywordBranches.push({ sandboxId: regex }, { sourceId: regex }, { message: regex });
    }
    if (normalizedMatchedUserIds.length > 0) {
      keywordBranches.push({ userId: buildEqOrInFilter(normalizedMatchedUserIds) });
    }
    if (keywordBranches.length > 0) {
      baseFilter.$or = keywordBranches;
    }

    const pageFilter: FilterQuery<SandboxEventMongoDoc> =
      errorCategory !== undefined
        ? {
            ...baseFilter,
            errorCategory: buildErrorCategoryFilter(
              SandboxErrorCategoryWriteSchema.parse(errorCategory)
            )
          }
        : baseFilter;

    const categoryPipeline: PipelineStage[] = [
      { $match: baseFilter },
      {
        $group: {
          _id: '$errorCategory',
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
          projection: SANDBOX_EVENT_PROJECTION,
          sort: { createdAt: -1, _id: -1 },
          offset,
          limit: pageSize,
          defaultLimit: DEFAULT_SANDBOX_EVENT_PAGE_SIZE,
          maxLimit: PaginationPageSizeLimit,
          allowDiskUse: true,
          readOpts
        }),
      runSecond: () => this.model.aggregate(categoryPipeline, readOpts)
    });

    const categoryCountMap = new Map<SandboxErrorCategory, number>();
    for (const rawRow of rawCategoryRows) {
      const row = SandboxEventCategoryGroupRowSchema.parse(rawRow);
      categoryCountMap.set(row._id, (categoryCountMap.get(row._id) ?? 0) + row.count);
    }

    return {
      total: pageResult.total,
      list: pageResult.list,
      summaryByCategory: sortCategoryCounts(categoryCountMap)
    };
  }

  async findRecentBySandboxId({
    sandboxId,
    limit,
    tx,
    useReadReplica
  }: FindRecentSandboxEventsBySandboxIdInput & DbReadOptions): Promise<SandboxEventDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    const trimmedSandboxId = sandboxId.trim();
    if (trimmedSandboxId.length === 0) {
      return [];
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_SANDBOX_EVENT_RECENT_LIMIT,
      maxLimit: MAX_SANDBOX_EVENT_RECENT_LIMIT
    });

    const docs = await this.model
      .find(
        {
          sandboxId: trimmedSandboxId
        },
        SANDBOX_EVENT_PROJECTION,
        {
          ...readOpts,
          sort: { createdAt: -1, _id: -1 },
          limit: safeLimit
        }
      )
      .lean();

    return this.parseList(docs);
  }
}
