import type { mongo, ProjectionType } from 'mongoose';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { MongoRepositoryBase } from '../../../mongo/base';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE, normalizeMongoNumericFields } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateUsageItemWriteSchema,
  IncrementUsageItemWriteSchema,
  UsageItemDomainReadSchema,
  UsageItemTrainingKeyReadSchema,
  type CreateUsageItemWriteInput,
  type IncrementUsageItemWriteInput,
  type UsageItemDomainDTO,
  type UsageItemRepository,
  type UsageItemTrainingKeyDTO
} from '../repo.type';
import { usageItemMongoCollection, type UsageItemMongoDoc } from './schema';

const USAGE_ITEM_FULL_PROJECTION: ProjectionType<UsageItemMongoDoc> = {
  _id: 1,
  teamId: 1,
  usageId: 1,
  name: 1,
  amount: 1,
  itemType: 1,
  time: 1,
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 1,
  cacheReadTokens: 1,
  cacheCreationTokens: 1,
  charsLength: 1,
  duration: 1,
  pages: 1,
  count: 1,
  modelId: 1,
  relatedObjectType: 1,
  relatedObjectId: 1,
  multipleModels: 1,
  model: 1
};

const USAGE_ITEM_TRAINING_KEY_PROJECTION: ProjectionType<UsageItemMongoDoc> = {
  _id: 0,
  usageId: 1,
  itemType: 1,
  modelId: 1
};

const USAGE_ITEM_NUMERIC_FIELDS = [
  'amount',
  'itemType',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'charsLength',
  'duration',
  'pages',
  'count'
] as const;

type UsageItemIncrementOperation = {
  filter: mongo.Filter<mongo.Document>;
  update: mongo.Document[];
  upsert: boolean;
};

export class UsageItemMongoRepository
  extends MongoRepositoryBase<UsageItemMongoDoc, typeof UsageItemDomainReadSchema>
  implements UsageItemRepository
{
  constructor({ runtime }: { runtime?: DbRuntime } = {}) {
    super({
      collection: usageItemMongoCollection,
      readSchema: UsageItemDomainReadSchema,
      runtime
    });
  }

  private buildIncrementOperation(
    input: IncrementUsageItemWriteInput
  ): UsageItemIncrementOperation {
    const parsed = IncrementUsageItemWriteSchema.parse(input);
    const upsert = parsed.upsertName !== undefined;
    const hasEntityModelId = parsed.modelId !== undefined && isValidEntityId(parsed.modelId);
    const filter: mongo.Filter<mongo.Document> = {
      teamId: this.oid(parsed.teamId),
      usageId: this.oid(parsed.usageId),
      itemType: parsed.itemType,
      ...(parsed.summaryId ? { _id: this.oid(parsed.summaryId) } : {}),
      ...(parsed.relatedObjectType
        ? { relatedObjectType: parsed.relatedObjectType, relatedObjectId: parsed.relatedObjectId }
        : {}),
      ...(parsed.modelId !== undefined
        ? hasEntityModelId
          ? {
              // 与读端 OptionalUsageModelIdReadSchema 及写入端保持同一模型键等价规则：
              // 24-hex ID 同时匹配存量大小写字符串（\A...\z 精确锚定，不匹配尾换行）与早期 BSON ObjectId，
              // 避免 upsert 拆行；非 ID 模型名走精确等值匹配。通过原生 collection 执行避免 Mongoose 将 ObjectId 强转为字符串。
              $or: [
                { modelId: { $regex: `\\A${parsed.modelId}\\z`, $options: 'i' } },
                { modelId: this.oid(parsed.modelId) }
              ]
            }
          : { modelId: parsed.modelId }
        : {})
    };

    const setStage: Record<string, unknown> = {
      // 兼容历史缺失或显式 null 数值字段，防止累加写入命中 MongoDB Error 14。
      amount: { $add: [{ $ifNull: ['$amount', 0] }, parsed.amountDelta] }
    };

    if (hasEntityModelId && parsed.modelId !== undefined) {
      // $or 非等值谓词不会被 MongoDB 自动回填到 upsert 新文档；
      // 仅在插入时补足规范小写 ID，命中存量行只更新计量字段，保留原始类型与大小写。
      setStage.modelId = { $ifNull: ['$modelId', { $literal: parsed.modelId }] };
    }

    // 同一原子更新内读取旧模型。多模型为终态，后续乱序增量不能还原为单一模型。
    if (parsed.multipleModels || parsed.summaryModelId !== undefined) {
      const mixed = parsed.multipleModels ?? {
        $or: [
          { $eq: ['$multipleModels', true] },
          {
            $ne: [
              { $ifNull: ['$modelId', { $literal: parsed.summaryModelId }] },
              { $literal: parsed.summaryModelId }
            ]
          }
        ]
      };
      setStage.multipleModels = { $cond: [mixed, true, '$$REMOVE'] };
      setStage.modelId = {
        $cond: [mixed, '$$REMOVE', { $literal: parsed.summaryModelId ?? null }]
      };
      setStage.model = { $cond: [mixed, '$$REMOVE', '$model'] };
    }

    if (parsed.upsertName !== undefined) {
      setStage.name = { $ifNull: ['$name', { $literal: parsed.upsertName }] };
      setStage.time = { $ifNull: ['$time', parsed.occurredAt ?? '$$NOW'] };
    }
    if (parsed.totalTokensDelta !== undefined) {
      setStage.totalTokens = { $add: [{ $ifNull: ['$totalTokens', 0] }, parsed.totalTokensDelta] };
    }
    if (parsed.inputTokensDelta !== undefined) {
      setStage.inputTokens = { $add: [{ $ifNull: ['$inputTokens', 0] }, parsed.inputTokensDelta] };
    }
    if (parsed.outputTokensDelta !== undefined) {
      setStage.outputTokens = {
        $add: [{ $ifNull: ['$outputTokens', 0] }, parsed.outputTokensDelta]
      };
    }

    const usedCacheReadTokens = getUsedCacheTokens(parsed.cacheReadTokensDelta);
    if (usedCacheReadTokens !== undefined) {
      setStage.cacheReadTokens = {
        $add: [{ $ifNull: ['$cacheReadTokens', 0] }, usedCacheReadTokens]
      };
    }

    const usedCacheCreationTokens = getUsedCacheTokens(parsed.cacheCreationTokensDelta);
    if (usedCacheCreationTokens !== undefined) {
      setStage.cacheCreationTokens = {
        $add: [{ $ifNull: ['$cacheCreationTokens', 0] }, usedCacheCreationTokens]
      };
    }

    if (parsed.charsLengthDelta !== undefined) {
      setStage.charsLength = { $add: [{ $ifNull: ['$charsLength', 0] }, parsed.charsLengthDelta] };
    }
    if (parsed.durationDelta !== undefined) {
      setStage.duration = { $add: [{ $ifNull: ['$duration', 0] }, parsed.durationDelta] };
    }
    if (parsed.pagesDelta !== undefined) {
      setStage.pages = { $add: [{ $ifNull: ['$pages', 0] }, parsed.pagesDelta] };
    }
    if (parsed.countDelta !== undefined) {
      setStage.count = { $add: [{ $ifNull: ['$count', 0] }, parsed.countDelta] };
    }

    return {
      filter,
      update: [{ $set: setStage }],
      upsert
    };
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateUsageItemWriteInput[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return 0;
    }

    const now = new Date();
    const docsToInsert = items.map((item) => {
      const parsed = CreateUsageItemWriteSchema.parse(item);
      const cacheReadTokens = getUsedCacheTokens(parsed.cacheReadTokens);
      const cacheCreationTokens = getUsedCacheTokens(parsed.cacheCreationTokens);

      return {
        _id: this.oid(parsed._id ?? createEntityId()),
        ...(parsed.teamId ? { teamId: this.oid(parsed.teamId) } : {}),
        ...(parsed.relatedObjectType
          ? { relatedObjectType: parsed.relatedObjectType, relatedObjectId: parsed.relatedObjectId }
          : {}),
        ...(parsed.multipleModels ? { multipleModels: true } : {}),
        usageId: this.oid(parsed.usageId),
        name: parsed.name,
        amount: parsed.amount,
        time: parsed.time ?? now,
        ...(parsed.itemType !== undefined ? { itemType: parsed.itemType } : {}),
        ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
        ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
        ...(parsed.totalTokens !== undefined ? { totalTokens: parsed.totalTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
        ...(parsed.charsLength !== undefined ? { charsLength: parsed.charsLength } : {}),
        ...(parsed.duration !== undefined ? { duration: parsed.duration } : {}),
        ...(parsed.pages !== undefined ? { pages: parsed.pages } : {}),
        ...(parsed.count !== undefined ? { count: parsed.count } : {}),
        ...(parsed.modelId !== undefined ? { modelId: parsed.modelId } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {})
      };
    });

    return this.insertChunkedCount({
      docs: docsToInsert,
      txOpts
    });
  }

  async listByUsageIds({
    teamId,
    usageIds,
    tx,
    useReadReplica
  }: { teamId: string; usageIds: readonly string[] } & DbReadOptions): Promise<
    UsageItemDomainDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const usageOids = this.validUniqueOids(usageIds);
    if (usageOids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: usageOids,
      buildFilter: (usageIdFilter) => ({
        teamId: teamOid,
        usageId: usageIdFilter
      }),
      projection: USAGE_ITEM_FULL_PROJECTION,
      transformRaw: (doc) => normalizeMongoNumericFields(doc, USAGE_ITEM_NUMERIC_FIELDS),
      readOpts
    });

    // `usageId` 索引为 hashed，在应用侧按时间序 `_id` 稳定排序以避免 Mongo 内存 `SORT`。
    rows.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
    return rows;
  }

  async listTrainingKeysByUsageIds({
    teamId,
    usageIds,
    tx,
    useReadReplica
  }: Parameters<UsageItemRepository['listTrainingKeysByUsageIds']>[0]): Promise<
    UsageItemTrainingKeyDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];

    return this.findManyByInChunks({
      values: this.validUniqueOids(usageIds),
      buildFilter: (usageId) => ({ teamId: teamOid, usageId }),
      projection: USAGE_ITEM_TRAINING_KEY_PROJECTION,
      transformRaw: (doc) => normalizeMongoNumericFields(doc, ['itemType']),
      readSchema: UsageItemTrainingKeyReadSchema,
      readOpts
    });
  }

  async incrementOne({
    data,
    tx
  }: { data: IncrementUsageItemWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const { filter, update, upsert } = this.buildIncrementOperation(data);

    await this.withUniqueConflict(() =>
      this.model.collection.updateOne(filter, update, {
        ...txOpts,
        upsert
      })
    );
  }

  async bulkIncrement({
    items,
    tx
  }: { items: readonly IncrementUsageItemWriteInput[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return 0;
    }

    const operations: mongo.AnyBulkWriteOperation<mongo.Document>[] = items.map((item) => ({
      updateOne: this.buildIncrementOperation(item)
    }));
    const ordered = this.isInActiveTransaction(txOpts);

    let count = 0;
    for (const chunk of this.chunkBatch(operations, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
      const result = await this.withUniqueConflict(() =>
        this.model.collection.bulkWrite(chunk, {
          ...txOpts,
          ordered
        })
      );
      count += result.matchedCount + result.upsertedCount;
    }
    return count;
  }
}
