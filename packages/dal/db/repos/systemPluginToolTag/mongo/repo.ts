import z from 'zod';
import type { AnyBulkWriteOperation } from 'mongoose';
import { MongoRepositoryBase } from '../../../mongo/base';
import { extractMongoBsonNumber, normalizeMongoNumericFields } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateSystemPluginToolTagWriteSchema,
  SystemPluginToolTagReadSchema,
  UpdateSystemPluginToolTagNameWriteSchema,
  UpdateSystemPluginToolTagOrdersWriteSchema,
  UpsertSystemPluginToolTagsWriteSchema,
  type CreateSystemPluginToolTagWriteInput,
  type SystemPluginToolTagDTO,
  type SystemPluginToolTagRepository,
  type UpdateSystemPluginToolTagNameWriteInput,
  type UpdateSystemPluginToolTagOrdersWriteInput,
  type UpsertSystemPluginToolTagsWriteInput
} from '../repo.type';
import { systemPluginToolTagMongoCollection, type SystemPluginToolTagMongoDoc } from './schema';

const SYSTEM_PLUGIN_TOOL_TAG_PROJECTION = {
  _id: 1,
  tagId: 1,
  tagName: 1,
  tagOrder: 1,
  isSystem: 1
} as const;

const TAG_ORDER_LIST_BATCH_SIZE = 500;
const SYSTEM_PLUGIN_TOOL_TAG_NUMERIC_FIELDS = ['tagOrder'] as const;

const MongoSystemPluginToolTagReadSchema = z.preprocess(
  (doc) => normalizeMongoNumericFields(doc, SYSTEM_PLUGIN_TOOL_TAG_NUMERIC_FIELDS),
  SystemPluginToolTagReadSchema
);

/** SystemPluginToolTag 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoSystemPluginToolTagRepository
  extends MongoRepositoryBase<
    SystemPluginToolTagMongoDoc,
    typeof MongoSystemPluginToolTagReadSchema
  >
  implements SystemPluginToolTagRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: systemPluginToolTagMongoCollection,
      readSchema: MongoSystemPluginToolTagReadSchema,
      runtime
    });
  }

  async listAll({ tx, useReadReplica }: DbReadOptions = {}): Promise<SystemPluginToolTagDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    // 沿 _id 游标全量读取并在 ReadSchema 归约后再按 (tagOrder, _id) 排序，避免历史 null/缺省 tagOrder 与 BSON 排序错位。
    const rows = await this.findAllByIdCursor({
      projection: SYSTEM_PLUGIN_TOOL_TAG_PROJECTION,
      defaultBatchSize: TAG_ORDER_LIST_BATCH_SIZE,
      maxBatchSize: TAG_ORDER_LIST_BATCH_SIZE,
      readOpts
    });

    return rows.sort((a, b) => {
      if (a.tagOrder !== b.tagOrder) {
        return a.tagOrder - b.tagOrder;
      }
      if (a._id === b._id) {
        return 0;
      }
      return a._id < b._id ? -1 : 1;
    });
  }

  async findMinTagOrder({ tx, useReadReplica }: DbReadOptions = {}): Promise<number | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });

    // 与 ReadSchema 中 tagOrder 缺省/null 归约为 0 及 BSON 数值归一对称：
    // 经 tagOrder_1 索引限定在可表示为有限 JS double 的范围，跳过 NaN/Infinity/溢出 Decimal128。
    const [minNumericDoc, nullOrderDoc] = await this.runMongoReadPair({
      readOpts,
      runFirst: () =>
        this.model
          .findOne(
            {
              tagOrder: {
                $type: 'number',
                $gte: -Number.MAX_VALUE,
                $lte: Number.MAX_VALUE
              }
            },
            { _id: 1, tagOrder: 1 },
            { ...readOpts, sort: { tagOrder: 1 } }
          )
          .lean(),
      runSecond: () => this.model.findOne({ tagOrder: null }, { _id: 1 }, readOpts).lean()
    });

    const normalizedMinOrder = extractMongoBsonNumber(minNumericDoc?.tagOrder);
    const minNumeric =
      typeof normalizedMinOrder === 'number' && Number.isFinite(normalizedMinOrder)
        ? normalizedMinOrder === 0
          ? 0
          : normalizedMinOrder
        : null;
    const hasDefaultZero = nullOrderDoc !== null;

    if (minNumeric === null && !hasDefaultZero) {
      return null;
    }
    if (minNumeric === null) {
      return 0;
    }
    return hasDefaultZero ? Math.min(minNumeric, 0) : minNumeric;
  }

  async create({
    data,
    tx
  }: {
    data: CreateSystemPluginToolTagWriteInput;
  } & DbWriteOptions): Promise<SystemPluginToolTagDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateSystemPluginToolTagWriteSchema.parse(data);

    return this.createOne({
      doc: {
        tagId: parsed.tagId,
        tagName: parsed.tagName,
        tagOrder: parsed.tagOrder,
        isSystem: parsed.isSystem
      },
      txOpts
    });
  }

  async updateNameByTagId({
    tagId,
    data,
    tx
  }: {
    tagId: string;
    data: UpdateSystemPluginToolTagNameWriteInput;
  } & DbWriteOptions): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateSystemPluginToolTagNameWriteSchema.parse(data);
    if (tagId.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const res = await this.model.updateOne(
      { tagId },
      { $set: { tagName: parsed.tagName } },
      txOpts
    );
    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
  }

  async updateOrders({
    data,
    tx
  }: { data: UpdateSystemPluginToolTagOrdersWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateSystemPluginToolTagOrdersWriteSchema.parse(data);
    if (parsed.tags.length === 0) {
      return;
    }

    // 保留同 tagId 最后一次排序值并顺序分片写入，确保与原逐条更新语义完全等价。
    const dedupedByTagId = new Map<string, number>();
    for (const tag of parsed.tags) {
      dedupedByTagId.set(tag.tagId, tag.tagOrder);
    }

    const items = Array.from(dedupedByTagId.entries());
    for (const chunk of this.chunkBatch(items)) {
      const operations: AnyBulkWriteOperation<SystemPluginToolTagMongoDoc>[] = chunk.map(
        ([tagId, tagOrder]) => ({
          updateOne: {
            filter: { tagId },
            update: { $set: { tagOrder } }
          }
        })
      );
      await this.model.bulkWrite(operations, { ...txOpts, ordered: true });
    }
  }

  async upsertMany({
    data,
    tx
  }: { data: UpsertSystemPluginToolTagsWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertSystemPluginToolTagsWriteSchema.parse(data);
    if (parsed.tags.length === 0) {
      return;
    }

    const dedupedByTagId = new Map<string, (typeof parsed.tags)[number]>();
    for (const tag of parsed.tags) {
      dedupedByTagId.set(tag.tagId, tag);
    }

    await this.bulkUpsertChunked({
      operations: Array.from(dedupedByTagId.values()).map((tag) => ({
        filter: { tagId: tag.tagId },
        update: {
          $set: {
            tagName: tag.tagName,
            tagOrder: tag.tagOrder,
            isSystem: tag.isSystem
          }
        }
      })),
      uniqueKeyFields: ['tagId'],
      retryMode: 'all',
      uniqueConflictConstraint: 'tagId',
      txOpts
    });
  }

  async deleteByTagId({ tagId, tx }: { tagId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (tagId.length === 0) {
      return 0;
    }
    return this.deleteOneCount({ tagId }, txOpts);
  }
}
