import type { FilterQuery, UpdateQuery } from 'mongoose';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateSystemPluginToolWriteSchema,
  SystemPluginToolReadSchema,
  UpdateSystemPluginToolChildrenWriteSchema,
  UpsertSystemPluginToolOrdersWriteSchema,
  UpsertSystemPluginToolWriteSchema,
  encodeSystemPluginToolStatus,
  type CreateSystemPluginToolWriteInput,
  type SystemPluginToolCustomConfigDTO,
  type SystemPluginToolDTO,
  type SystemPluginToolRepository,
  type UpdateSystemPluginToolChildrenWriteInput,
  type UpsertSystemPluginToolOrdersWriteInput,
  type UpsertSystemPluginToolWriteInput
} from '../repo.type';
import { systemPluginToolMongoCollection, type SystemPluginToolMongoDoc } from './schema';

const SYSTEM_PLUGIN_TOOL_PROJECTION = {
  _id: 1,
  pluginId: 1,
  status: 1,
  originCost: 1,
  currentCost: 1,
  hasTokenFee: 1,
  pluginOrder: 1,
  systemKeyCost: 1,
  customConfig: 1,
  secretsVal: 1,
  inputListVal: 1,
  promoteTags: 1,
  hideTags: 1
} as const;

const SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE = 500;
const RESTORE_OFFLINE_PREFIX_CHUNK_SIZE = 100;

const escapeRegexLiteral = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const stripUndefinedCustomConfig = (
  customConfig: SystemPluginToolCustomConfigDTO
): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  if (customConfig.name !== undefined) result.name = customConfig.name;
  if (customConfig.avatar !== undefined) result.avatar = customConfig.avatar;
  if (customConfig.intro !== undefined) result.intro = customConfig.intro;
  if (customConfig.version !== undefined) result.version = customConfig.version;
  if (customConfig.tags !== undefined) result.tags = customConfig.tags;
  if (customConfig.associatedPluginId !== undefined) {
    result.associatedPluginId = customConfig.associatedPluginId;
  }
  if (customConfig.userGuide !== undefined) result.userGuide = customConfig.userGuide;
  if (customConfig.author !== undefined) result.author = customConfig.author;
  return result;
};

type SystemPluginToolUpdateSetDoc = {
  status?: number;
  originCost?: number;
  currentCost?: number;
  hasTokenFee?: boolean;
  systemKeyCost?: number;
  pluginOrder?: number;
  promoteTags?: string[] | null;
  hideTags?: string[] | null;
  secretsVal?: Record<string, unknown> | null;
  customConfig?: Record<string, unknown>;
};

const buildPatchSetDoc = (
  parsed: ReturnType<typeof UpsertSystemPluginToolWriteSchema.parse>
): SystemPluginToolUpdateSetDoc => {
  const setDoc: SystemPluginToolUpdateSetDoc = {};
  if (parsed.status !== undefined) {
    setDoc.status = encodeSystemPluginToolStatus(parsed.status);
  }
  if (parsed.originCost !== undefined) {
    setDoc.originCost = parsed.originCost;
  }
  if (parsed.currentCost !== undefined) {
    setDoc.currentCost = parsed.currentCost;
  }
  if (parsed.hasTokenFee !== undefined) {
    setDoc.hasTokenFee = parsed.hasTokenFee;
  }
  if (parsed.systemKeyCost !== undefined) {
    setDoc.systemKeyCost = parsed.systemKeyCost;
  }
  if (parsed.pluginOrder !== undefined) {
    setDoc.pluginOrder = parsed.pluginOrder;
  }
  if (parsed.promoteTags !== undefined) {
    setDoc.promoteTags = parsed.promoteTags;
  }
  if (parsed.hideTags !== undefined) {
    setDoc.hideTags = parsed.hideTags;
  }
  if (parsed.secretsVal !== undefined) {
    setDoc.secretsVal = parsed.secretsVal;
  }
  if (parsed.customConfig !== undefined) {
    setDoc.customConfig = stripUndefinedCustomConfig(parsed.customConfig);
  }
  return setDoc;
};

const buildDefaultSetOnInsertDoc = (
  excludedFields: ReadonlySet<string>
): Record<string, unknown> => {
  const defaults: Record<string, unknown> = {};
  if (!excludedFields.has('status')) {
    defaults.status = encodeSystemPluginToolStatus(PluginStatusEnum.Normal);
  }
  if (!excludedFields.has('originCost')) {
    defaults.originCost = 0;
  }
  if (!excludedFields.has('currentCost')) {
    defaults.currentCost = 0;
  }
  if (!excludedFields.has('hasTokenFee')) {
    defaults.hasTokenFee = false;
  }
  if (!excludedFields.has('systemKeyCost')) {
    defaults.systemKeyCost = 0;
  }
  return defaults;
};

/** SystemPluginTool 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoSystemPluginToolRepository
  extends MongoRepositoryBase<SystemPluginToolMongoDoc, typeof SystemPluginToolReadSchema>
  implements SystemPluginToolRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: systemPluginToolMongoCollection,
      readSchema: SystemPluginToolReadSchema,
      runtime
    });
  }

  async findByPluginId({
    pluginId,
    tx,
    useReadReplica
  }: { pluginId: string } & DbReadOptions): Promise<SystemPluginToolDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (pluginId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne({ pluginId }, SYSTEM_PLUGIN_TOOL_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async findByPluginIds({
    pluginIds,
    tx,
    useReadReplica
  }: { pluginIds: readonly string[] } & DbReadOptions): Promise<SystemPluginToolDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueIds = dedupeNonEmptyStrings(pluginIds);
    if (uniqueIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: uniqueIds,
      buildFilter: (pluginIdFilter) => ({ pluginId: pluginIdFilter }),
      projection: SYSTEM_PLUGIN_TOOL_PROJECTION,
      readOpts
    });
  }

  async listAll({ tx, useReadReplica }: DbReadOptions = {}): Promise<SystemPluginToolDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.findAllByIdCursor({
      projection: SYSTEM_PLUGIN_TOOL_PROJECTION,
      defaultBatchSize: SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE,
      maxBatchSize: SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE,
      readOpts
    });
  }

  async findMinPluginOrder({ tx, useReadReplica }: DbReadOptions = {}): Promise<number | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const finiteOrderCondition: FilterQuery<SystemPluginToolMongoDoc> = {
      pluginOrder: {
        $type: 'number',
        $gt: Number.NEGATIVE_INFINITY,
        $lt: Number.POSITIVE_INFINITY
      }
    };

    const [minNumericDoc, nonNumericDoc] = await this.runMongoReadPair({
      readOpts,
      runFirst: () =>
        this.model
          .findOne(
            finiteOrderCondition,
            { _id: 1, pluginOrder: 1 },
            { ...readOpts, sort: { pluginOrder: 1 } }
          )
          .lean(),
      runSecond: () =>
        this.model.findOne({ $nor: [finiteOrderCondition] }, { _id: 1 }, readOpts).lean()
    });

    const minNumeric =
      typeof minNumericDoc?.pluginOrder === 'number' && Number.isFinite(minNumericDoc.pluginOrder)
        ? minNumericDoc.pluginOrder
        : null;
    const hasMissingOrder = nonNumericDoc !== null;

    if (minNumeric === null && !hasMissingOrder) {
      return null;
    }
    if (minNumeric === null) {
      return 0;
    }
    return hasMissingOrder ? Math.min(minNumeric, 0) : minNumeric;
  }

  async create({
    data,
    tx
  }: { data: CreateSystemPluginToolWriteInput } & DbWriteOptions): Promise<SystemPluginToolDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateSystemPluginToolWriteSchema.parse(data);

    const doc: Omit<SystemPluginToolMongoDoc, '_id'> = {
      pluginId: parsed.pluginId,
      status: encodeSystemPluginToolStatus(parsed.status),
      originCost: parsed.originCost,
      currentCost: parsed.currentCost,
      hasTokenFee: parsed.hasTokenFee,
      systemKeyCost: parsed.systemKeyCost,
      ...(parsed.pluginOrder !== undefined ? { pluginOrder: parsed.pluginOrder } : {}),
      ...(parsed.promoteTags !== undefined ? { promoteTags: parsed.promoteTags } : {}),
      ...(parsed.hideTags !== undefined ? { hideTags: parsed.hideTags } : {}),
      ...(parsed.secretsVal !== undefined ? { secretsVal: parsed.secretsVal } : {}),
      ...(parsed.customConfig !== undefined
        ? { customConfig: stripUndefinedCustomConfig(parsed.customConfig) }
        : {})
    };

    return this.createOne({ doc, txOpts });
  }

  async updateByPluginId({
    pluginId,
    data,
    tx
  }: {
    pluginId: string;
    data: UpsertSystemPluginToolWriteInput;
  } & DbWriteOptions): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const setDoc = buildPatchSetDoc(parsed);
    if (Object.keys(setDoc).length === 0) {
      const existing = await this.model.findOne({ pluginId }, { _id: 1 }, txOpts).lean();
      return { matchedCount: existing !== null ? 1 : 0, modifiedCount: 0 };
    }

    const res = await this.model.updateOne({ pluginId }, { $set: setDoc }, txOpts);
    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
  }

  async upsertByPluginId({
    pluginId,
    data,
    tx
  }: {
    pluginId: string;
    data: UpsertSystemPluginToolWriteInput;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return;
    }

    const setDoc = buildPatchSetDoc(parsed);
    const setKeys = new Set(Object.keys(setDoc));
    const setOnInsertDoc = buildDefaultSetOnInsertDoc(setKeys);

    const updateDoc: UpdateQuery<SystemPluginToolMongoDoc> = {
      ...(setKeys.size > 0 ? { $set: setDoc } : {}),
      ...(Object.keys(setOnInsertDoc).length > 0 ? { $setOnInsert: setOnInsertDoc } : {})
    };

    await this.withUniqueConflict(() =>
      this.model.updateOne({ pluginId }, updateDoc, { ...txOpts, upsert: true })
    );
  }

  async updateChildrenByParentPrefix({
    parentPluginId,
    data,
    tx
  }: {
    parentPluginId: string;
    data: UpdateSystemPluginToolChildrenWriteInput;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateSystemPluginToolChildrenWriteSchema.parse(data);
    if (parentPluginId.length === 0) {
      return 0;
    }

    const setDoc: { status?: number; secretsVal?: Record<string, unknown> | null } = {};
    if (parsed.status !== undefined) {
      setDoc.status = encodeSystemPluginToolStatus(parsed.status);
    }
    if (parsed.secretsVal !== undefined) {
      setDoc.secretsVal = parsed.secretsVal;
    }
    if (Object.keys(setDoc).length === 0) {
      return 0;
    }

    const res = await this.model.updateMany(
      { pluginId: { $regex: `^${escapeRegexLiteral(parentPluginId)}/` } },
      { $set: setDoc },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async upsertPluginOrders({
    data,
    tx
  }: { data: UpsertSystemPluginToolOrdersWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertSystemPluginToolOrdersWriteSchema.parse(data);
    if (parsed.plugins.length === 0) {
      return;
    }

    const dedupedByPluginId = new Map<string, number>();
    for (const plugin of parsed.plugins) {
      dedupedByPluginId.set(plugin.pluginId, plugin.pluginOrder);
    }

    const defaultInsertFields = buildDefaultSetOnInsertDoc(new Set(['pluginOrder']));

    await this.bulkUpsertChunked({
      operations: Array.from(dedupedByPluginId.entries()).map(([pluginId, pluginOrder]) => ({
        filter: { pluginId },
        update: {
          $set: { pluginOrder },
          $setOnInsert: defaultInsertFields
        }
      })),
      uniqueKeyFields: ['pluginId'],
      retryMode: 'all',
      txOpts
    });
  }

  async removeTagFromAll({ tagId, tx }: { tagId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (tagId.length === 0) {
      return 0;
    }

    // 历史脏行 customConfig.tags 可能缺失、为 null 或非数组；用 $type: 'array' 守卫避免 Mongo $pull 报错 16837。
    const res = await this.model.updateMany(
      {
        $and: [{ 'customConfig.tags': { $type: 'array' } }, { 'customConfig.tags': tagId }]
      },
      {
        $pull: {
          'customConfig.tags': tagId
        }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async clearAssociatedPluginIds({
    associatedPluginIds,
    tx
  }: { associatedPluginIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const uniqueIds = dedupeNonEmptyStrings(associatedPluginIds);
    if (uniqueIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const res = await this.model.updateMany(
        { 'customConfig.associatedPluginId': buildEqOrInFilter(chunk) },
        { $unset: { 'customConfig.associatedPluginId': '' } },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async restoreOfflineByPluginPrefixes({
    pluginPrefixes,
    tx
  }: { pluginPrefixes: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const uniquePrefixes = dedupeNonEmptyStrings(pluginPrefixes);
    if (uniquePrefixes.length === 0) {
      return 0;
    }

    const offlineCode = encodeSystemPluginToolStatus(PluginStatusEnum.Offline);
    const normalCode = encodeSystemPluginToolStatus(PluginStatusEnum.Normal);

    let modified = 0;
    for (const chunk of this.chunkBatch(uniquePrefixes, RESTORE_OFFLINE_PREFIX_CHUNK_SIZE)) {
      const res = await this.model.updateMany(
        {
          status: offlineCode,
          $or: [
            { pluginId: buildEqOrInFilter(chunk) },
            ...chunk.map((prefix) => ({
              pluginId: { $regex: `^${escapeRegexLiteral(prefix)}/` }
            }))
          ]
        },
        {
          $set: { status: normalCode }
        },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }
}
