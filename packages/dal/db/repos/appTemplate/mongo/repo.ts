import type { Types } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { DbRuntime } from '../../../runtime';
import { MongoRepositoryBase } from '../../../mongo/base';
import { clampQueryLimit } from '../../../parse';
import {
  AppTemplateIdReadSchema,
  AppTemplateMetaReadSchema,
  AppTemplateReadSchema,
  CreateAppTemplateWriteSchema,
  MAX_APP_TEMPLATE_LIST_LIMIT,
  UpdateAppTemplateOrdersWriteSchema,
  UpdateQuickAppTemplatesWriteSchema,
  UpsertAppTemplateWriteSchema,
  type AppTemplateMetaRecord,
  type AppTemplateRecord,
  type AppTemplateRepository,
  type AppTemplateUnsettableField,
  type CreateAppTemplateInput,
  type UpdateAppTemplateOrdersInput,
  type UpdateQuickAppTemplatesInput,
  type UpsertAppTemplateInput
} from '../repo.type';
import { appTemplateMongoCollection, type AppTemplateDoc } from './schema';

const APP_TEMPLATE_FULL_PROJECTION = {
  _id: 1,
  templateId: 1,
  name: 1,
  intro: 1,
  avatar: 1,
  author: 1,
  tags: 1,
  type: 1,
  isActive: 1,
  isPromoted: 1,
  promoteTags: 1,
  hideTags: 1,
  recommendText: 1,
  userGuide: 1,
  isQuickTemplate: 1,
  order: 1,
  workflow: 1,
  experienceUrl: 1
} as const;

const APP_TEMPLATE_META_PROJECTION = {
  _id: 1,
  templateId: 1,
  name: 1,
  avatar: 1
} as const;

const APP_TEMPLATE_ID_PROJECTION = {
  _id: 1,
  templateId: 1
} as const;

const buildUnsetMap = (
  unsetFields?: readonly AppTemplateUnsettableField[]
): Partial<Record<AppTemplateUnsettableField, 1>> => {
  const unsetMap: Partial<Record<AppTemplateUnsettableField, 1>> = {};
  for (const field of unsetFields ?? []) {
    unsetMap[field] = 1;
  }
  return unsetMap;
};

export class MongoAppTemplateRepository
  extends MongoRepositoryBase<AppTemplateDoc, typeof AppTemplateReadSchema>
  implements AppTemplateRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appTemplateMongoCollection,
      readSchema: AppTemplateReadSchema,
      runtime
    });
  }

  private fetchDocsBatch({
    lastId,
    projection,
    readOpts,
    batchSize
  }: {
    lastId?: Types.ObjectId;
    projection: Record<string, 0 | 1>;
    readOpts: ReturnType<MongoAppTemplateRepository['readOpts']>;
    batchSize: number;
  }) {
    return this.model
      .find(lastId ? { _id: { $gt: lastId } } : {}, projection, readOpts)
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();
  }

  private async fetchAllDocsBatched({
    projection,
    readOpts,
    requestedBatchSize
  }: {
    projection: Record<string, 0 | 1>;
    readOpts: ReturnType<MongoAppTemplateRepository['readOpts']>;
    requestedBatchSize?: number;
  }) {
    const batchSize = clampQueryLimit(requestedBatchSize, {
      defaultLimit: MAX_APP_TEMPLATE_LIST_LIMIT,
      maxLimit: MAX_APP_TEMPLATE_LIST_LIMIT
    });
    const collected: Awaited<ReturnType<MongoAppTemplateRepository['fetchDocsBatch']>>[number][] =
      [];
    let lastId: Types.ObjectId | undefined;

    while (true) {
      const docs = await this.fetchDocsBatch({
        lastId,
        projection,
        readOpts,
        batchSize
      });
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

    return collected;
  }

  async listAll(
    input?: Parameters<AppTemplateRepository['listAll']>[0]
  ): Promise<AppTemplateRecord[]> {
    const readOpts = this.readOpts({
      tx: input?.tx,
      useReadReplica: input?.useReadReplica,
      forcePrimary: true
    });
    const docs = await this.fetchAllDocsBatched({
      projection: APP_TEMPLATE_FULL_PROJECTION,
      readOpts,
      requestedBatchSize: input?.batchSize
    });
    docs.sort((a, b) => {
      const aOrder =
        typeof a.order === 'number' && Number.isFinite(a.order)
          ? a.order
          : Number.NEGATIVE_INFINITY;
      const bOrder =
        typeof b.order === 'number' && Number.isFinite(b.order)
          ? b.order
          : Number.NEGATIVE_INFINITY;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return String(a._id).localeCompare(String(b._id));
    });
    return this.parseList(docs);
  }

  async listTemplateIds(
    input?: Parameters<AppTemplateRepository['listTemplateIds']>[0]
  ): Promise<string[]> {
    const readOpts = this.readOpts({
      tx: input?.tx,
      useReadReplica: input?.useReadReplica
    });
    const docs = await this.fetchAllDocsBatched({
      projection: APP_TEMPLATE_ID_PROJECTION,
      readOpts,
      requestedBatchSize: input?.batchSize
    });
    return this.parseList(docs, AppTemplateIdReadSchema).map((row) => row.templateId);
  }

  async findByTemplateId(
    input: Parameters<AppTemplateRepository['findByTemplateId']>[0]
  ): Promise<AppTemplateRecord | null> {
    const readOpts = this.readOpts({
      tx: input.tx,
      useReadReplica: input.useReadReplica
    });
    const doc = await this.model
      .findOne({ templateId: input.templateId }, APP_TEMPLATE_FULL_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async findMetaByTemplateId(
    input: Parameters<AppTemplateRepository['findMetaByTemplateId']>[0]
  ): Promise<AppTemplateMetaRecord | null> {
    const readOpts = this.readOpts({
      tx: input.tx,
      useReadReplica: input.useReadReplica
    });
    const doc = await this.model
      .findOne({ templateId: input.templateId }, APP_TEMPLATE_META_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AppTemplateMetaReadSchema);
  }

  async create(input: CreateAppTemplateInput): Promise<AppTemplateRecord> {
    const txOpts = this.txOpts(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = CreateAppTemplateWriteSchema.parse(payload);

    // 显式保留 tags 未传入时的缺省语义，同时保证 order 默认 -1 与旧 Schema 对齐
    const doc: Omit<AppTemplateDoc, '_id'> = {
      templateId: parsed.templateId,
      name: parsed.name,
      type: parsed.type,
      workflow: parsed.workflow,
      order: parsed.order ?? -1,
      ...(parsed.intro !== undefined ? { intro: parsed.intro } : {}),
      ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
      ...(parsed.tags !== undefined ? { tags: parsed.tags } : {}),
      ...(parsed.author !== undefined ? { author: parsed.author } : {}),
      ...(parsed.isActive !== undefined ? { isActive: parsed.isActive } : {}),
      ...(parsed.isPromoted !== undefined ? { isPromoted: parsed.isPromoted } : {}),
      ...(parsed.promoteTags !== undefined ? { promoteTags: parsed.promoteTags } : {}),
      ...(parsed.hideTags !== undefined ? { hideTags: parsed.hideTags } : {}),
      ...(parsed.recommendText !== undefined ? { recommendText: parsed.recommendText } : {}),
      ...(parsed.experienceUrl !== undefined ? { experienceUrl: parsed.experienceUrl } : {}),
      ...(parsed.userGuide !== undefined ? { userGuide: parsed.userGuide } : {}),
      ...(parsed.isQuickTemplate !== undefined ? { isQuickTemplate: parsed.isQuickTemplate } : {})
    };

    return this.createOne({ doc, txOpts });
  }

  async upsertByTemplateId(input: UpsertAppTemplateInput): Promise<AppTemplateMetaRecord | null> {
    const txOpts = this.txOpts(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpsertAppTemplateWriteSchema.parse(payload);

    const unsetMap = buildUnsetMap(parsed.unsetFields);
    const hasUnset = (field: AppTemplateUnsettableField) => Object.hasOwn(unsetMap, field);

    const setFields: Omit<Partial<AppTemplateDoc>, '_id' | 'templateId'> = {};
    if (!hasUnset('name') && parsed.name !== undefined) setFields.name = parsed.name;
    if (!hasUnset('intro') && parsed.intro !== undefined) setFields.intro = parsed.intro;
    if (!hasUnset('avatar') && parsed.avatar !== undefined) setFields.avatar = parsed.avatar;
    if (!hasUnset('tags') && parsed.tags !== undefined) setFields.tags = parsed.tags;
    if (!hasUnset('type') && parsed.type !== undefined) setFields.type = parsed.type;
    if (!hasUnset('author') && parsed.author !== undefined) setFields.author = parsed.author;
    if (parsed.isActive !== undefined) setFields.isActive = parsed.isActive;
    if (parsed.isPromoted !== undefined) setFields.isPromoted = parsed.isPromoted;
    if (parsed.promoteTags !== undefined) setFields.promoteTags = parsed.promoteTags;
    if (parsed.hideTags !== undefined) setFields.hideTags = parsed.hideTags;
    if (parsed.recommendText !== undefined) setFields.recommendText = parsed.recommendText;
    if (parsed.experienceUrl !== undefined) setFields.experienceUrl = parsed.experienceUrl;
    if (!hasUnset('userGuide')) {
      if (parsed.userGuide === null) {
        unsetMap.userGuide = 1;
      } else if (parsed.userGuide !== undefined) {
        setFields.userGuide = parsed.userGuide;
      }
    }
    if (parsed.isQuickTemplate !== undefined) setFields.isQuickTemplate = parsed.isQuickTemplate;
    if (parsed.order !== undefined) setFields.order = parsed.order;
    if (!hasUnset('workflow') && parsed.workflow !== undefined) {
      setFields.workflow = parsed.workflow;
    }

    // 返回更新前快照（returnDocument: 'before'），使服务层能在同一原子操作中取回旧头像以安排 S3 TTL 回收
    const previousDoc = await this.withUniqueConflict(() =>
      this.model
        .findOneAndUpdate(
          { templateId: parsed.templateId },
          {
            ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
            ...(Object.keys(unsetMap).length > 0 ? { $unset: unsetMap } : {}),
            $setOnInsert: { _id: this.oid(createEntityId()) }
          },
          {
            ...txOpts,
            upsert: true,
            returnDocument: 'before',
            projection: APP_TEMPLATE_META_PROJECTION
          }
        )
        .lean()
    );

    return this.parseNullable(previousDoc, AppTemplateMetaReadSchema);
  }

  async updateOrders(input: UpdateAppTemplateOrdersInput): Promise<void> {
    const txOpts = this.txOpts(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpdateAppTemplateOrdersWriteSchema.parse(payload);
    if (parsed.items.length === 0) {
      return;
    }

    const ordered = this.isInActiveTransaction(txOpts);
    for (const chunk of this.chunkBatch(parsed.items)) {
      await this.model.bulkWrite(
        chunk.map((item) => {
          const unsetMap = buildUnsetMap(item.unsetFields);
          return {
            updateOne: {
              filter: { templateId: item.templateId },
              update: {
                $set: { order: item.order },
                ...(Object.keys(unsetMap).length > 0 ? { $unset: unsetMap } : {}),
                $setOnInsert: { _id: this.oid(createEntityId()) }
              },
              upsert: true
            }
          };
        }),
        { ...txOpts, ordered }
      );
    }
  }

  async updateQuickTemplateFlags(input: UpdateQuickAppTemplatesInput): Promise<void> {
    const txOpts = this.txOpts(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpdateQuickAppTemplatesWriteSchema.parse(payload);
    if (parsed.updates.length === 0) {
      return;
    }

    const ordered = this.isInActiveTransaction(txOpts);
    for (const chunk of this.chunkBatch(parsed.updates)) {
      await this.model.bulkWrite(
        chunk.map((item) => {
          const unsetMap = buildUnsetMap(item.unsetFields);
          return {
            updateOne: {
              filter: { templateId: item.templateId },
              update: {
                $set: { isQuickTemplate: item.isQuickTemplate },
                ...(Object.keys(unsetMap).length > 0 ? { $unset: unsetMap } : {}),
                ...(item.upsert ? { $setOnInsert: { _id: this.oid(createEntityId()) } } : {})
              },
              upsert: Boolean(item.upsert)
            }
          };
        }),
        { ...txOpts, ordered }
      );
    }
  }

  async deleteByTemplateId(
    input: Parameters<AppTemplateRepository['deleteByTemplateId']>[0]
  ): Promise<AppTemplateMetaRecord | null> {
    const txOpts = this.txOpts(input.tx);
    const deletedDoc = await this.model
      .findOneAndDelete(
        { templateId: input.templateId },
        {
          ...txOpts,
          projection: APP_TEMPLATE_META_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(deletedDoc, AppTemplateMetaReadSchema);
  }

  async deleteByTag(input: Parameters<AppTemplateRepository['deleteByTag']>[0]): Promise<number> {
    const txOpts = this.txOpts(input.tx);
    return this.deleteManyCount({ tags: input.tag }, txOpts);
  }
}
