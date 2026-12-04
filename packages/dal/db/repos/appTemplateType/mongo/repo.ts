import type { Types } from 'mongoose';
import type { DbRuntime } from '../../../runtime';
import { MongoRepositoryBase } from '../../../mongo/base';
import { clampQueryLimit } from '../../../parse';
import {
  AppTemplateTypeReadSchema,
  MAX_APP_TEMPLATE_TYPE_LIST_LIMIT,
  UpdateAppTemplateTypeOrdersWriteSchema,
  UpsertAppTemplateTypeWriteSchema,
  type AppTemplateTypeRecord,
  type AppTemplateTypeRepository,
  type UpdateAppTemplateTypeOrdersInput,
  type UpsertAppTemplateTypeInput
} from '../repo.type';
import { appTemplateTypeMongoCollection, type AppTemplateTypeDoc } from './schema';

const APP_TEMPLATE_TYPE_PROJECTION = {
  _id: 1,
  typeId: 1,
  typeName: 1,
  typeOrder: 1
} as const;

export class MongoAppTemplateTypeRepository
  extends MongoRepositoryBase<AppTemplateTypeDoc, typeof AppTemplateTypeReadSchema>
  implements AppTemplateTypeRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appTemplateTypeMongoCollection,
      readSchema: AppTemplateTypeReadSchema,
      runtime
    });
  }

  private fetchDocsBatch({
    lastId,
    readOpts,
    batchSize
  }: {
    lastId?: Types.ObjectId;
    readOpts: ReturnType<MongoAppTemplateTypeRepository['readOpts']>;
    batchSize: number;
  }) {
    return this.model
      .find(lastId ? { _id: { $gt: lastId } } : {}, APP_TEMPLATE_TYPE_PROJECTION, readOpts)
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();
  }

  async list(
    input?: Parameters<AppTemplateTypeRepository['list']>[0]
  ): Promise<AppTemplateTypeRecord[]> {
    const readOpts = this.readOpts({
      tx: input?.tx,
      useReadReplica: input?.useReadReplica
    });
    const batchSize = clampQueryLimit(input?.batchSize, {
      defaultLimit: MAX_APP_TEMPLATE_TYPE_LIST_LIMIT,
      maxLimit: MAX_APP_TEMPLATE_TYPE_LIST_LIMIT
    });
    const collected: Awaited<
      ReturnType<MongoAppTemplateTypeRepository['fetchDocsBatch']>
    >[number][] = [];
    let lastId: Types.ObjectId | undefined;

    while (true) {
      const docs = await this.fetchDocsBatch({ lastId, readOpts, batchSize });
      if (docs.length === 0) {
        break;
      }
      collected.push(...docs);
      if (docs.length < batchSize) {
        break;
      }
      lastId = docs[docs.length - 1]?._id;
      if (!lastId) {
        break;
      }
    }

    collected.sort((a, b) => {
      const aOrder =
        typeof a.typeOrder === 'number' && Number.isFinite(a.typeOrder)
          ? a.typeOrder
          : Number.NEGATIVE_INFINITY;
      const bOrder =
        typeof b.typeOrder === 'number' && Number.isFinite(b.typeOrder)
          ? b.typeOrder
          : Number.NEGATIVE_INFINITY;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return String(a._id).localeCompare(String(b._id));
    });
    return this.parseList(collected);
  }

  async findByTypeId(
    input: Parameters<AppTemplateTypeRepository['findByTypeId']>[0]
  ): Promise<AppTemplateTypeRecord | null> {
    const readOpts = this.readOpts({
      tx: input.tx,
      useReadReplica: input.useReadReplica
    });
    const doc = await this.model
      .findOne({ typeId: input.typeId }, APP_TEMPLATE_TYPE_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async upsert(input: UpsertAppTemplateTypeInput): Promise<AppTemplateTypeRecord> {
    const txOpts = this.txOpts(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpsertAppTemplateTypeWriteSchema.parse(payload);

    // 未显式传 typeOrder 时仅在首次插入初始化为 0，避免系统启动初始化覆盖管理员排序
    const setFields: { typeName: string; typeOrder?: number } = {
      typeName: parsed.typeName,
      ...(parsed.typeOrder !== undefined ? { typeOrder: parsed.typeOrder } : {})
    };
    const setOnInsertFields: { typeOrder?: number } =
      parsed.typeOrder === undefined ? { typeOrder: 0 } : {};

    return this.upsertRow({
      uniqueKey: { typeId: parsed.typeId },
      set: setFields,
      setOnInsert: setOnInsertFields,
      projection: APP_TEMPLATE_TYPE_PROJECTION,
      txOpts
    });
  }

  async updateOrders(input: UpdateAppTemplateTypeOrdersInput): Promise<void> {
    const txOpts = this.txOpts(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpdateAppTemplateTypeOrdersWriteSchema.parse(payload);
    if (parsed.types.length === 0) {
      return;
    }

    const ordered = this.isInActiveTransaction(txOpts);
    for (const chunk of this.chunkBatch(parsed.types)) {
      await this.model.bulkWrite(
        chunk.map((item) => ({
          updateOne: {
            filter: { typeId: item.typeId },
            update: { $set: { typeOrder: item.typeOrder } }
          }
        })),
        { ...txOpts, ordered }
      );
    }
  }

  async deleteByTypeId(
    input: Parameters<AppTemplateTypeRepository['deleteByTypeId']>[0]
  ): Promise<number> {
    const txOpts = this.txOpts(input.tx);
    return this.deleteOneCount({ typeId: input.typeId }, txOpts);
  }
}
