import type { mongo, ProjectionType } from 'mongoose';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { DbTransactionConflictError } from '../../../errors';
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
  type UsageItemInsertedDTO,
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
  model: 1,
  dedupeKey: 1
};

const USAGE_ITEM_TRAINING_KEY_PROJECTION: ProjectionType<UsageItemMongoDoc> = {
  _id: 0,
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

    if (parsed.upsertName !== undefined) {
      setStage.name = { $ifNull: ['$name', { $literal: parsed.upsertName }] };
      setStage.time = { $ifNull: ['$time', parsed.occurredAt ?? '$$NOW'] };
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

    if (parsed.charsLengthDelta) {
      setStage.charsLength = { $add: [{ $ifNull: ['$charsLength', 0] }, parsed.charsLengthDelta] };
    }
    if (parsed.durationDelta) {
      setStage.duration = { $add: [{ $ifNull: ['$duration', 0] }, parsed.durationDelta] };
    }
    if (parsed.pagesDelta) {
      setStage.pages = { $add: [{ $ifNull: ['$pages', 0] }, parsed.pagesDelta] };
    }
    if (parsed.countDelta) {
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
  }: { items: readonly CreateUsageItemWriteInput[] } & DbWriteOptions): Promise<
    UsageItemInsertedDTO[]
  > {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    type PreparedUsageItem = {
      doc: UsageItemMongoDoc;
      inserted: UsageItemInsertedDTO;
    };
    const plainItems: PreparedUsageItem[] = [];
    const dedupeItems: PreparedUsageItem[] = [];
    const seenDedupeKeys = new Set<string>();

    items.forEach((item, inputIndex) => {
      const parsed = CreateUsageItemWriteSchema.parse(item);
      // 同批次内相同 dedupeKey 先去重（首条胜出），避免单批内重复结算或触发额外冲突。
      if (parsed.dedupeKey !== undefined) {
        if (seenDedupeKeys.has(parsed.dedupeKey)) {
          return;
        }
        seenDedupeKeys.add(parsed.dedupeKey);
      }

      const id = parsed._id ?? createEntityId();
      const time = parsed.time ?? now;
      const cacheReadTokens = getUsedCacheTokens(parsed.cacheReadTokens);
      const cacheCreationTokens = getUsedCacheTokens(parsed.cacheCreationTokens);

      const doc: UsageItemMongoDoc = {
        _id: this.oid(id),
        teamId: this.oid(parsed.teamId),
        usageId: this.oid(parsed.usageId),
        name: parsed.name,
        amount: parsed.amount,
        time,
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
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.dedupeKey !== undefined ? { dedupeKey: parsed.dedupeKey } : {})
      };

      const prepared: PreparedUsageItem = {
        doc,
        inserted: {
          _id: id,
          teamId: parsed.teamId,
          usageId: parsed.usageId,
          amount: parsed.amount,
          time,
          ...(parsed.dedupeKey !== undefined ? { dedupeKey: parsed.dedupeKey } : {}),
          inputIndex
        }
      };

      if (parsed.dedupeKey !== undefined) {
        dedupeItems.push(prepared);
      } else {
        plainItems.push(prepared);
      }
    });

    const insertedRows: UsageItemInsertedDTO[] = [];

    if (plainItems.length > 0) {
      await this.insertChunkedCount({
        docs: plainItems.map((entry) => entry.doc),
        txOpts
      });
      for (const entry of plainItems) {
        insertedRows.push(entry.inserted);
      }
    }

    if (dedupeItems.length > 0) {
      const activeTx = this.isInActiveTransaction(txOpts);
      const collectUpsertedEntries = (
        chunk: readonly PreparedUsageItem[],
        upsertedIds: unknown
      ) => {
        if (!upsertedIds || typeof upsertedIds !== 'object') {
          return;
        }
        for (const indexKey of Object.keys(upsertedIds)) {
          const idx = Number(indexKey);
          if (!Number.isInteger(idx) || idx < 0 || idx >= chunk.length) {
            continue;
          }
          const entry = chunk[idx];
          if (entry !== undefined) {
            insertedRows.push(entry.inserted);
          }
        }
      };

      // 对携带 dedupeKey 的明细使用 `$setOnInsert` 幂等 upsert：
      // 1) 已存在的 dedupeKey 命中 filter 返回 matchedCount=1/upsertedCount=0，不抛 E11000 也不中止 MongoDB 多文档事务；
      // 2) 精确通过 `upsertedIds` 识别本次实际新插子集，防止上游对已落盘重复项二次累加账单或双扣余额；
      // 3) 仅在两个并发事务同时插入全新相同 dedupeKey 触发 E11000 时映射为 DbTransactionConflictError 由事务重试安全收敛。
      for (const chunk of this.chunkBatch(dedupeItems, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
        const operations: mongo.AnyBulkWriteOperation<mongo.Document>[] = chunk.map((entry) => ({
          updateOne: {
            // 显式附带 $type: 'string' 以满足局部唯一索引 fg_usage_item_dedupe_u 的 partialFilterExpression，避免每次 upsert 退化为 COLLSCAN。
            filter: { dedupeKey: { $eq: entry.doc.dedupeKey, $type: 'string' } },
            update: { $setOnInsert: entry.doc },
            upsert: true
          }
        }));
        try {
          const result = await this.model.collection.bulkWrite(operations, {
            ...txOpts,
            ordered: activeTx
          });
          collectUpsertedEntries(chunk, result.upsertedIds);
        } catch (error) {
          if (this.isPureBulkUniqueConflictOnFields({ error, fields: ['dedupeKey'] })) {
            if (activeTx) {
              throw new DbTransactionConflictError(
                error,
                'Concurrent usage_items dedupeKey conflict inside transaction'
              );
            }
            const bulkResult =
              typeof error === 'object' && error !== null && 'result' in error
                ? (error as { result?: { upsertedIds?: unknown } }).result
                : undefined;
            collectUpsertedEntries(chunk, bulkResult?.upsertedIds);
            continue;
          }
          await this.withUniqueConflict(() => Promise.reject(error));
        }
      }
    }

    insertedRows.sort((a, b) => a.inputIndex - b.inputIndex);
    return insertedRows;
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

  async listTrainingKeysByUsageId({
    teamId,
    usageId,
    tx,
    useReadReplica
  }: { teamId: string; usageId: string } & DbReadOptions): Promise<UsageItemTrainingKeyDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const usageOid = this.tryOid(usageId);
    if (teamOid === null || usageOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid, usageId: usageOid }, USAGE_ITEM_TRAINING_KEY_PROJECTION, readOpts)
      .lean();

    return this.parseList(
      docs.map((doc) => normalizeMongoNumericFields(doc, ['itemType'])),
      UsageItemTrainingKeyReadSchema
    );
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
