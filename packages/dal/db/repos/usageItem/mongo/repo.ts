import { type AnyBulkWriteOperation, type FilterQuery, type ProjectionType } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { MongoRepositoryBase } from '../../../mongo/base';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../mongo/query';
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
  model: 1
};

const USAGE_ITEM_TRAINING_KEY_PROJECTION: ProjectionType<UsageItemMongoDoc> = {
  _id: 0,
  itemType: 1,
  modelId: 1
};

type UsageItemIncrementOperation = {
  filter: FilterQuery<UsageItemMongoDoc>;
  update: Record<string, unknown>[];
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
    const filter: FilterQuery<UsageItemMongoDoc> = {
      teamId: this.oid(parsed.teamId),
      usageId: this.oid(parsed.usageId),
      itemType: parsed.itemType,
      ...(parsed.modelId !== undefined ? { modelId: parsed.modelId } : {})
    };

    const setStage: Record<string, unknown> = {
      // 兼容历史缺失或显式 null 数值字段，防止累加写入命中 MongoDB Error 14。
      amount: { $add: [{ $ifNull: ['$amount', 0] }, parsed.amountDelta] }
    };

    if (parsed.upsertName !== undefined) {
      setStage.name = { $ifNull: ['$name', { $literal: parsed.upsertName }] };
      setStage.time = { $ifNull: ['$time', '$$NOW'] };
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
        teamId: this.oid(parsed.teamId),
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

    return this.parseList(docs, UsageItemTrainingKeyReadSchema);
  }

  async incrementOne({
    data,
    tx
  }: { data: IncrementUsageItemWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const { filter, update, upsert } = this.buildIncrementOperation(data);

    await this.withUniqueConflict(() =>
      this.model.updateOne(filter, update, {
        ...txOpts,
        upsert
      })
    );
  }

  async bulkIncrement({
    items,
    tx
  }: { items: readonly IncrementUsageItemWriteInput[] } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return;
    }

    const operations: AnyBulkWriteOperation<UsageItemMongoDoc>[] = items.map((item) => ({
      updateOne: this.buildIncrementOperation(item)
    }));
    const ordered = this.isInActiveTransaction(txOpts);

    for (const chunk of this.chunkBatch(operations, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
      await this.withUniqueConflict(() =>
        this.model.bulkWrite(chunk, {
          ...txOpts,
          ordered
        })
      );
    }
  }
}
