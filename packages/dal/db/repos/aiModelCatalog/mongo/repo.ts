import type { FilterQuery } from 'mongoose';
import type z from 'zod';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession } from '../../../types';
import {
  AIModelCatalogDefaultsReadSchema,
  AIModelCatalogDomainReadSchema,
  AIModelCatalogRevisionReadSchema,
  AIModelCatalogScopeSchema,
  UpsertSystemDefaultModelIdsWriteSchema,
  type AIModelCatalogDomainDTO,
  type AIModelCatalogRepository,
  type AIModelCatalogScope,
  type UpsertSystemDefaultModelIdsWriteInput
} from '../repo.type';
import { aiModelCatalogMongoCollection, type AIModelCatalogMongoDoc } from './schema';

const AI_MODEL_CATALOG_FULL_PROJECTION = {
  _id: 1,
  scope: 1,
  teamId: 1,
  defaultModelIds: 1,
  catalogRevision: 1
} as const;

const AI_MODEL_CATALOG_REVISION_PROJECTION = {
  _id: 1,
  catalogRevision: 1
} as const;

const AI_MODEL_CATALOG_DEFAULTS_PROJECTION = {
  _id: 1,
  defaultModelIds: 1
} as const;

const CATALOG_REVISION_READ_MAX_TIME_MS = 10_000;

/** 剔除默认槽位中值为 `undefined` 的键，避免 MongoDB 将未配置槽位落库为 `null`。 */
const sanitizeDefaultModelIds = (defaults: ModelDefaultIds): ModelDefaultIds =>
  Object.fromEntries(
    Object.entries(defaults).filter(([, value]) => value !== undefined)
  ) as ModelDefaultIds;

/** AIModelCatalog 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAIModelCatalogRepository
  extends MongoRepositoryBase<AIModelCatalogMongoDoc, typeof AIModelCatalogDomainReadSchema>
  implements AIModelCatalogRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: aiModelCatalogMongoCollection,
      readSchema: AIModelCatalogDomainReadSchema,
      runtime
    });
  }

  private buildScopeFilter(
    scope: z.output<typeof AIModelCatalogScopeSchema>
  ): FilterQuery<AIModelCatalogMongoDoc> {
    if (scope.scope === ModelScopeEnum.system) {
      return { scope: ModelScopeEnum.system };
    }
    return {
      scope: ModelScopeEnum.team,
      teamId: this.oid(scope.teamId)
    };
  }

  async incrementRevision({
    scope,
    tx
  }: {
    scope: AIModelCatalogScope;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const filter = this.buildScopeFilter(parsedScope);
    const uniqueKeyFields =
      parsedScope.scope === ModelScopeEnum.system ? ['scope'] : ['scope', 'teamId'];
    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await this.model.updateOne(
          filter,
          {
            $inc: { catalogRevision: 1 },
            $setOnInsert: { defaultModelIds: {} }
          },
          { ...txOpts, upsert: true }
        );
        return;
      } catch (error) {
        if (this.isUniqueConflictOnFields({ error, fields: uniqueKeyFields })) {
          // 活跃事务命中 E11000 后服务端已中止该事务，必须转抛可重试事务冲突交由外层 runInTransaction 重开事务。
          if (inActiveTx) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent catalogRevision upsert conflict inside transaction`
            );
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent catalogRevision upsert exceeded retry attempts`
          );
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
        }
        throw error;
      }
    }
  }

  async readRevision({
    scope,
    tx
  }: {
    scope: AIModelCatalogScope;
    tx?: DbSession;
  }): Promise<number> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const filter = this.buildScopeFilter(parsedScope);
    const inActiveTx = this.isInActiveTransaction(readOpts);

    const doc = await this.model
      .findOne(filter, AI_MODEL_CATALOG_REVISION_PROJECTION, {
        ...readOpts,
        // 活跃事务内禁止叠加单命令 readConcern / maxTimeMS；非事务走主库线性化读屏障。
        ...(!inActiveTx
          ? {
              readConcern: { level: 'linearizable' as const },
              maxTimeMS: CATALOG_REVISION_READ_MAX_TIME_MS
            }
          : {})
      })
      .lean();
    if (doc === null) {
      return 0;
    }
    return this.parseRow(doc, AIModelCatalogRevisionReadSchema).catalogRevision;
  }

  async findByScope({
    scope,
    tx
  }: {
    scope: AIModelCatalogScope;
    tx?: DbSession;
  }): Promise<AIModelCatalogDomainDTO | null> {
    const readOpts = this.readOpts({ tx });
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const filter = this.buildScopeFilter(parsedScope);
    const doc = await this.model.findOne(filter, AI_MODEL_CATALOG_FULL_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async findSystemDefaultModelIds({
    tx,
    useReadReplica
  }: DbReadOptions = {}): Promise<ModelDefaultIds> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const doc = await this.model
      .findOne({ scope: ModelScopeEnum.system }, AI_MODEL_CATALOG_DEFAULTS_PROJECTION, readOpts)
      .lean();
    if (doc === null) {
      return {};
    }
    return this.parseRow(doc, AIModelCatalogDefaultsReadSchema).defaultModelIds;
  }

  async upsertSystemDefaultModelIds({
    defaultModelIds,
    tx
  }: {
    defaultModelIds: UpsertSystemDefaultModelIdsWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedDefaults = sanitizeDefaultModelIds(
      UpsertSystemDefaultModelIdsWriteSchema.parse(defaultModelIds)
    );
    await this.upsertRow({
      uniqueKey: { scope: ModelScopeEnum.system },
      set: { defaultModelIds: parsedDefaults },
      projection: AI_MODEL_CATALOG_DEFAULTS_PROJECTION,
      readSchema: AIModelCatalogDefaultsReadSchema,
      txOpts
    });
  }
}
