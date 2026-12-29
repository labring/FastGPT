import type { AnyBulkWriteOperation, FilterQuery, UpdateQuery } from 'mongoose';
import z from 'zod';
import { createEntityId, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession } from '../../../types';
import {
  AIModelConfigPatchSchema,
  AIModelDefaultCheckReadSchema,
  AIModelDeprecationConfigReadSchema,
  AIModelDisplayNameReadSchema,
  AIModelDomainReadSchema,
  AIModelIdentifierReadSchema,
  AIModelIdentityReadSchema,
  AIModelIssueScanReadSchema,
  AIModelScopeFilterSchema,
  AIModelSortOrderReadSchema,
  AIModelStatusSummaryReadSchema,
  AIModelSummaryReadSchema,
  BulkSyncSystemAIModelOperationSchema,
  CreateAIModelWriteSchema,
  DeletedAIModelSummaryReadSchema,
  ModelDeprecationPreviousStatusReadSchema,
  ScheduledModelDeprecationWriteSchema,
  ScheduledSystemModelReadSchema,
  UpdateAIModelSortOrderItemWriteSchema,
  type AIModelConfigPatch,
  type AIModelDefaultCheckDTO,
  type AIModelDeprecationConfigDTO,
  type AIModelDisplayNameDTO,
  type AIModelDomainDTO,
  type AIModelIdentifierDTO,
  type AIModelIdentityDTO,
  type AIModelIssueScanDTO,
  type AIModelListSortBy,
  type AIModelRepository,
  type AIModelScopeFilter,
  type AIModelSortOrderDTO,
  type AIModelStatusSummaryDTO,
  type AIModelSummaryDTO,
  type BulkSyncSystemAIModelOperation,
  type CreateAIModelWriteInput,
  type DeletedAIModelSummaryDTO,
  type UpdateAIModelSortOrderItemWriteInput
} from '../repo.type';
import { aiModelMongoCollection, type AIModelMongoDoc } from './schema';

const AI_MODEL_FULL_PROJECTION = {
  _id: 1,
  model: 1,
  type: 1,
  provider: 1,
  name: 1,
  scope: 1,
  sortOrder: 1,
  tmbId: 1,
  teamId: 1,
  isActive: 1,
  isUpcomingDeprecation: 1,
  plannedDeprecationAt: 1,
  requestUrl: 1,
  requestAuth: 1,
  testMode: 1,
  pricing: 1,
  config: 1
} as const;

const AI_MODEL_DEFAULT_CHECK_PROJECTION = {
  _id: 1,
  name: 1,
  model: 1,
  type: 1,
  isActive: 1,
  'config.vision': 1
} as const;

const AI_MODEL_IDENTITY_PROJECTION = {
  _id: 1,
  model: 1,
  type: 1,
  isActive: 1,
  plannedDeprecationAt: 1,
  isUpcomingDeprecation: 1
} as const;

const AI_MODEL_SUMMARY_PROJECTION = {
  _id: 1,
  name: 1,
  model: 1,
  provider: 1
} as const;

const AI_MODEL_STATUS_SUMMARY_PROJECTION = {
  _id: 1,
  name: 1,
  model: 1,
  provider: 1,
  isActive: 1,
  plannedDeprecationAt: 1,
  isUpcomingDeprecation: 1
} as const;

const AI_MODEL_SORT_ORDER_PROJECTION = {
  _id: 1,
  sortOrder: 1
} as const;

const AI_MODEL_IDENTIFIER_PROJECTION = {
  _id: 1,
  model: 1
} as const;

const AI_MODEL_DISPLAY_NAME_PROJECTION = {
  _id: 1,
  name: 1
} as const;

const AI_MODEL_DEPRECATION_CONFIG_PROJECTION = {
  _id: 1,
  name: 1,
  scope: 1,
  isActive: 1,
  plannedDeprecationAt: 1,
  isUpcomingDeprecation: 1
} as const;

const isLiteralPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isPlainRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** 递归剔除普通对象中的 `undefined` 键（严格保留 `null`、`0`、`false`、`''`、`{}` 与数组），对齐旧版 Mongoose 落库语义。 */
const omitUndefinedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => omitUndefinedDeep(item));
  }
  if (!isLiteralPlainObject(value)) {
    return value;
  }
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      cleaned[key] = omitUndefinedDeep(entry);
    }
  }
  return cleaned;
};

const omitUndefinedRecord = (record: Record<string, unknown>): Record<string, unknown> => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry !== undefined) {
      cleaned[key] = omitUndefinedDeep(entry);
    }
  }
  return cleaned;
};

const buildMongoConfigUpdate = (
  patch: z.output<typeof AIModelConfigPatchSchema>
): UpdateQuery<AIModelMongoDoc> => {
  const cleanedSet = omitUndefinedRecord(patch.set);
  const unsetEntries = Array.from(new Set(patch.unset));
  return {
    ...(Object.keys(cleanedSet).length > 0 ? { $set: cleanedSet } : {}),
    ...(unsetEntries.length > 0
      ? {
          $unset: Object.fromEntries(unsetEntries.map((field) => [field, 1 as const]))
        }
      : {})
  };
};

/** AIModel 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAIModelRepository
  extends MongoRepositoryBase<AIModelMongoDoc, typeof AIModelDomainReadSchema>
  implements AIModelRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: aiModelMongoCollection,
      readSchema: AIModelDomainReadSchema,
      runtime
    });
  }

  private buildScopeFilter(
    scope: z.output<typeof AIModelScopeFilterSchema>
  ): FilterQuery<AIModelMongoDoc> {
    if (scope.scope === ModelScopeEnum.system) {
      return { scope: ModelScopeEnum.system, deleteTime: null };
    }
    return {
      scope: ModelScopeEnum.team,
      deleteTime: null,
      teamId: this.oid(scope.teamId),
      ...(scope.tmbId !== undefined ? { tmbId: this.oid(scope.tmbId) } : {})
    };
  }

  async listIssueScanModels(modelIds: readonly string[]): Promise<AIModelIssueScanDTO[]> {
    const readOpts = this.readOpts({ forcePrimary: true });
    const rows: AIModelIssueScanDTO[] = [];
    for (const chunk of this.chunkBatch(this.validUniqueOids(modelIds))) {
      const docs = await this.model
        .find(
          { _id: buildEqOrInFilter(chunk) },
          {
            _id: 1,
            type: 1,
            isActive: 1,
            isUpcomingDeprecation: 1,
            deleteTime: 1,
            scope: 1,
            teamId: 1
          },
          { ...readOpts, readConcern: { level: 'majority' } }
        )
        .lean();
      rows.push(...docs.map((doc) => this.parseRow(doc, AIModelIssueScanReadSchema)));
    }
    return rows;
  }

  async listDeletedSummaries({
    teamId,
    modelIds,
    tx
  }: Parameters<AIModelRepository['listDeletedSummaries']>[0]): Promise<
    DeletedAIModelSummaryDTO[]
  > {
    const readOpts = this.readOpts({ tx });
    const team = this.oid(EntityIdStringSchema.parse(teamId));
    const docs = await this.model
      .find(
        {
          ...(modelIds === undefined ? {} : { _id: { $in: this.validUniqueOids(modelIds) } }),
          deleteTime: { $ne: null },
          $or: [{ scope: ModelScopeEnum.system }, { scope: ModelScopeEnum.team, teamId: team }]
        },
        { _id: 1, name: 1, type: 1, scope: 1, provider: 1, deleteTime: 1 },
        readOpts
      )
      .lean();
    return docs.map((doc) => this.parseRow(doc, DeletedAIModelSummaryReadSchema));
  }

  private buildPersistableFields(
    parsed: z.output<typeof CreateAIModelWriteSchema>
  ): Record<string, unknown> {
    const doc: Record<string, unknown> = {
      model: parsed.model,
      type: parsed.type,
      provider: parsed.provider,
      name: parsed.name,
      scope: parsed.scope,
      config: omitUndefinedRecord(parsed.config)
    };
    if (parsed.sortOrder !== undefined) doc.sortOrder = parsed.sortOrder;
    // 区分缺省 undefined 与显式 null：导入合约允许系统模型显式落库 tmbId/teamId: null。
    if (parsed.tmbId !== undefined) {
      doc.tmbId = parsed.tmbId === null ? null : this.oid(parsed.tmbId);
    }
    if (parsed.teamId !== undefined) {
      doc.teamId = parsed.teamId === null ? null : this.oid(parsed.teamId);
    }
    if (parsed.isActive !== undefined) doc.isActive = parsed.isActive;
    if (parsed.plannedDeprecationAt !== undefined) {
      doc.plannedDeprecationAt = parsed.plannedDeprecationAt;
    }
    if (parsed.isUpcomingDeprecation !== undefined) {
      doc.isUpcomingDeprecation = parsed.isUpcomingDeprecation;
    }
    if (parsed.requestUrl !== undefined) doc.requestUrl = parsed.requestUrl;
    if (parsed.requestAuth !== undefined) doc.requestAuth = parsed.requestAuth;
    if (parsed.testMode !== undefined) doc.testMode = parsed.testMode;
    if (parsed.pricing !== undefined) doc.pricing = omitUndefinedDeep(parsed.pricing);
    return doc;
  }

  async listByScope({
    scope,
    sortBy = 'none',
    tx
  }: {
    scope: AIModelScopeFilter;
    sortBy?: AIModelListSortBy;
    tx?: DbSession;
  }): Promise<AIModelDomainDTO[]> {
    const readOpts = this.readOpts({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const filter = this.buildScopeFilter(parsedScope);
    const docs = await this.model
      .find(filter, AI_MODEL_FULL_PROJECTION, {
        ...readOpts,
        ...(sortBy === 'idDesc' ? { sort: { _id: -1 } } : {})
      })
      .lean();
    // 目录快照与配置导出均属权威读取，严禁 Warn & Skip 静默丢行，单行 Fail-Fast 暴露损坏文档。
    return docs.map((doc) => this.parseRow(doc));
  }

  async listSystemModelsForDefaultCheck({ tx }: { tx?: DbSession } = {}): Promise<
    AIModelDefaultCheckDTO[]
  > {
    const readOpts = this.readOpts({ tx });
    const docs = await this.model
      .find(
        { scope: ModelScopeEnum.system, deleteTime: null },
        AI_MODEL_DEFAULT_CHECK_PROJECTION,
        readOpts
      )
      .lean();
    return docs.map((doc) => this.parseRow(doc, AIModelDefaultCheckReadSchema));
  }

  async listSystemModelIdentities({ tx }: { tx?: DbSession } = {}): Promise<AIModelIdentityDTO[]> {
    const readOpts = this.readOpts({ tx });
    const docs = await this.model
      .find(
        { scope: ModelScopeEnum.system, deleteTime: null },
        AI_MODEL_IDENTITY_PROJECTION,
        readOpts
      )
      .lean();
    return docs.map((doc) => this.parseRow(doc, AIModelIdentityReadSchema));
  }

  async listSortOrdersInScope({
    scope,
    tx
  }: {
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelSortOrderDTO[]> {
    const readOpts = this.readOpts({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const docs = await this.model
      .find(this.buildScopeFilter(parsedScope), AI_MODEL_SORT_ORDER_PROJECTION, {
        ...readOpts,
        sort: { _id: -1 }
      })
      .lean();
    return docs.map((doc) => this.parseRow(doc, AIModelSortOrderReadSchema));
  }

  async listSummariesByIdsInScope({
    modelIds,
    scope,
    tx
  }: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelSummaryDTO[]> {
    const readOpts = this.readOpts({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const oids = this.validUniqueOids(modelIds);
    if (oids.length === 0) {
      return [];
    }

    const scopeFilter = this.buildScopeFilter(parsedScope);
    const rows: AIModelSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(oids)) {
      const docs = await this.model
        .find(
          { _id: buildEqOrInFilter(chunk), ...scopeFilter },
          AI_MODEL_SUMMARY_PROJECTION,
          readOpts
        )
        .lean();
      for (const doc of docs) {
        rows.push(this.parseRow(doc, AIModelSummaryReadSchema));
      }
    }
    return rows;
  }

  async listStatusSummariesByIdsInScope({
    modelIds,
    scope,
    tx
  }: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelStatusSummaryDTO[]> {
    const readOpts = this.readOpts({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const oids = this.validUniqueOids(modelIds);
    if (oids.length === 0) {
      return [];
    }

    const scopeFilter = this.buildScopeFilter(parsedScope);
    const rows: AIModelStatusSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(oids)) {
      const docs = await this.model
        .find(
          { _id: buildEqOrInFilter(chunk), ...scopeFilter },
          AI_MODEL_STATUS_SUMMARY_PROJECTION,
          readOpts
        )
        .lean();
      for (const doc of docs) {
        rows.push(this.parseRow(doc, AIModelStatusSummaryReadSchema));
      }
    }
    return rows;
  }

  async listSummariesByModelNamesInScope({
    models,
    scope,
    tx
  }: {
    models: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelSummaryDTO[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const uniqueModels = dedupeNonEmptyStrings(models);
    if (uniqueModels.length === 0) {
      return [];
    }

    const scopeFilter = this.buildScopeFilter(parsedScope);
    const rows: AIModelSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueModels)) {
      const docs = await this.model
        .find(
          { ...scopeFilter, model: buildEqOrInFilter(chunk) },
          AI_MODEL_SUMMARY_PROJECTION,
          readOpts
        )
        .lean();
      for (const doc of docs) {
        rows.push(this.parseRow(doc, AIModelSummaryReadSchema));
      }
    }
    return rows;
  }

  async listModelIdentifiersByIds({
    modelIds,
    tx,
    useReadReplica
  }: { modelIds: readonly string[] } & DbReadOptions): Promise<AIModelIdentifierDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(modelIds);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: AI_MODEL_IDENTIFIER_PROJECTION,
      readSchema: AIModelIdentifierReadSchema,
      readOpts
    });
  }

  async listDisplayNamesByIds({
    modelIds,
    tx,
    useReadReplica
  }: { modelIds: readonly string[] } & DbReadOptions): Promise<AIModelDisplayNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(modelIds);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: AI_MODEL_DISPLAY_NAME_PROJECTION,
      readSchema: AIModelDisplayNameReadSchema,
      readOpts
    });
  }

  async listSystemDeprecationConfigsByIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<AIModelDeprecationConfigDTO[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const oids = this.validUniqueOids(modelIds);
    if (oids.length === 0) {
      return [];
    }

    const rows: AIModelDeprecationConfigDTO[] = [];
    for (const chunk of this.chunkBatch(oids)) {
      const docs = await this.model
        .find(
          { _id: buildEqOrInFilter(chunk), scope: ModelScopeEnum.system, deleteTime: null },
          AI_MODEL_DEPRECATION_CONFIG_PROJECTION,
          readOpts
        )
        .lean();
      for (const doc of docs) {
        rows.push(this.parseRow(doc, AIModelDeprecationConfigReadSchema));
      }
    }
    return rows;
  }

  async *iterateScheduledSystemModels({
    after,
    through
  }: Parameters<NonNullable<AIModelRepository['iterateScheduledSystemModels']>>[0]) {
    const cursor = this.model
      .find(
        {
          scope: ModelScopeEnum.system,
          deleteTime: null,
          isActive: true,
          plannedDeprecationAt: {
            $type: 'date',
            ...(after && { $gt: after }),
            ...(through && { $lte: through })
          }
        },
        { _id: 1, name: 1, plannedDeprecationAt: 1, isUpcomingDeprecation: 1 },
        this.readOpts({ forcePrimary: true })
      )
      .lean()
      .cursor({ batchSize: 100 });
    yield* this.iterateRows(cursor, ScheduledSystemModelReadSchema);
  }

  async applyScheduledDeprecation({
    data,
    tx
  }: Parameters<NonNullable<AIModelRepository['applyScheduledDeprecation']>>[0]) {
    const txOpts = this.txOpts(tx);
    const { modelId, plannedDeprecationAt, action } =
      ScheduledModelDeprecationWriteSchema.parse(data);
    const warn = action === 'warn';
    const before = await this.model
      .findOneAndUpdate(
        {
          _id: this.oid(modelId),
          scope: ModelScopeEnum.system,
          deleteTime: null,
          isActive: true,
          plannedDeprecationAt,
          ...(warn && { isUpcomingDeprecation: { $ne: true } })
        },
        {
          $set: warn
            ? { isUpcomingDeprecation: true }
            : { isActive: false, isUpcomingDeprecation: false }
        },
        {
          ...txOpts,
          returnDocument: 'before',
          projection: { _id: 1, isActive: 1, isUpcomingDeprecation: 1 }
        }
      )
      .lean();
    return this.parseNullable(before, ModelDeprecationPreviousStatusReadSchema);
  }

  async findByIdInScope({
    modelId,
    scope,
    tx
  }: {
    modelId: string;
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelDomainDTO | null> {
    const readOpts = this.readOpts({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const oid = this.tryOid(modelId);
    if (oid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { _id: oid, ...this.buildScopeFilter(parsedScope) },
        AI_MODEL_FULL_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc);
  }

  async existsByModelNameInScope({
    scope,
    model,
    excludeModelId,
    tx
  }: {
    scope: AIModelScopeFilter;
    model: string;
    excludeModelId?: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const readOpts = this.readOpts({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const excludeOid = excludeModelId !== undefined ? this.tryOid(excludeModelId) : null;
    const filter: FilterQuery<AIModelMongoDoc> = {
      ...this.buildScopeFilter(parsedScope),
      model,
      ...(excludeOid !== null ? { _id: { $ne: excludeOid } } : {})
    };
    const doc = await this.model.findOne(filter, { _id: 1 }, readOpts).lean();
    return doc !== null;
  }

  async create({
    data,
    tx
  }: {
    data: CreateAIModelWriteInput;
    tx?: DbSession;
  }): Promise<AIModelDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateAIModelWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    return this.createOne({
      doc: {
        _id: this.oid(id),
        ...this.buildPersistableFields(parsed)
      },
      txOpts
    });
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateAIModelWriteInput[];
    tx?: DbSession;
  }): Promise<AIModelDomainDTO[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }
    const docs = items.map((item) => {
      const parsed = CreateAIModelWriteSchema.parse(item);
      const id = parsed._id ?? createEntityId();
      return {
        _id: this.oid(id),
        ...this.buildPersistableFields(parsed)
      };
    });
    return this.insertChunked({ docs, txOpts });
  }

  async updateConfigInScope({
    modelId,
    scope,
    patch,
    tx
  }: {
    modelId: string;
    scope: AIModelScopeFilter;
    patch: AIModelConfigPatch;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const parsedPatch = AIModelConfigPatchSchema.parse(patch);
    const oid = this.tryOid(modelId);
    if (oid === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const update = buildMongoConfigUpdate(parsedPatch);
    if (Object.keys(update).length === 0) {
      const exists = await this.model
        .findOne({ _id: oid, ...this.buildScopeFilter(parsedScope) }, { _id: 1 }, txOpts)
        .lean();
      return { matchedCount: exists !== null ? 1 : 0, modifiedCount: 0 };
    }
    const res = await this.withUniqueConflict(() =>
      this.model.updateOne({ _id: oid, ...this.buildScopeFilter(parsedScope) }, update, {
        ...txOpts,
        ignoreUndefined: true
      })
    );
    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
  }

  async updateActiveStatusByIdsInScope({
    modelIds,
    scope,
    isActive,
    tx
  }: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    isActive: boolean;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const oids = this.validUniqueOids(modelIds);
    if (oids.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const scopeFilter = this.buildScopeFilter(parsedScope);
    let matchedCount = 0;
    let modifiedCount = 0;
    for (const chunk of this.chunkBatch(oids)) {
      const res = await this.model.updateMany(
        { _id: buildEqOrInFilter(chunk), ...scopeFilter },
        { $set: { isActive } },
        txOpts
      );
      matchedCount += res.matchedCount ?? 0;
      modifiedCount += res.modifiedCount ?? 0;
    }
    return { matchedCount, modifiedCount };
  }

  async bulkUpdateSortOrdersInScope({
    scope,
    items,
    tx
  }: {
    scope: AIModelScopeFilter;
    items: readonly UpdateAIModelSortOrderItemWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const parsedItems = z.array(UpdateAIModelSortOrderItemWriteSchema).parse(items);
    if (parsedItems.length === 0) {
      return;
    }

    const scopeFilter = this.buildScopeFilter(parsedScope);
    for (const chunk of this.chunkBatch(parsedItems)) {
      const ops: AnyBulkWriteOperation<AIModelMongoDoc>[] = chunk.map(({ modelId, sortOrder }) => ({
        updateOne: {
          filter: { _id: this.oid(modelId), ...scopeFilter },
          update: { $set: { sortOrder } }
        }
      }));
      await this.model.bulkWrite(ops, { ...txOpts, ordered: true });
    }
  }

  async bulkSyncSystemModels({
    operations,
    tx
  }: {
    operations: readonly BulkSyncSystemAIModelOperation[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedOps = z.array(BulkSyncSystemAIModelOperationSchema).parse(operations);
    if (parsedOps.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(parsedOps)) {
      const bulkOps: AnyBulkWriteOperation<AIModelMongoDoc>[] = [];
      for (const operation of chunk) {
        if (operation.kind === 'updateExisting') {
          const update = buildMongoConfigUpdate(operation.patch);
          if (Object.keys(update).length === 0) {
            continue;
          }
          bulkOps.push({
            updateOne: {
              filter: {
                _id: this.oid(operation.modelId),
                scope: ModelScopeEnum.system,
                deleteTime: null
              },
              update,
              upsert: false
            }
          });
          continue;
        }

        const fields = this.buildPersistableFields({
          ...operation.data,
          scope: ModelScopeEnum.system
        });
        // 与 create/createMany 共用本进程单调实体 ID 序列，保证同一秒内 `_id DESC` 次序稳定。
        const insertId = this.oid(operation.data._id ?? createEntityId());
        bulkOps.push({
          updateOne: {
            filter: { scope: ModelScopeEnum.system, model: operation.data.model, deleteTime: null },
            update: {
              $set: fields,
              $setOnInsert: { _id: insertId }
            },
            upsert: true
          }
        });
      }

      if (bulkOps.length === 0) {
        continue;
      }

      await this.withUniqueConflict(() =>
        this.model.bulkWrite(bulkOps, {
          ...txOpts,
          ordered: true,
          ignoreUndefined: true
        })
      );
    }
  }

  async softDeleteByIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const oids = this.validUniqueOids(modelIds);
    if (oids.length === 0) {
      return 0;
    }

    const deleteTime = new Date();
    let deleted = 0;
    for (const chunk of this.chunkBatch(oids)) {
      const result = await this.model.updateMany(
        { _id: buildEqOrInFilter(chunk), deleteTime: null },
        {
          $set: {
            deleteTime,
            isActive: false,
            isUpcomingDeprecation: false,
            plannedDeprecationAt: null
          }
        },
        txOpts
      );
      deleted += result.modifiedCount;
    }
    return deleted;
  }
}
