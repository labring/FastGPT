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
  AcknowledgeChannelCleanupSchema,
  AIModelCatalogDefaultsReadSchema,
  AIModelCatalogDomainReadSchema,
  AIModelCatalogPendingChannelCleanupsReadSchema,
  AIModelCatalogRevisionReadSchema,
  AIModelCatalogScopeReadSchema,
  AIModelCatalogScopeSchema,
  PendingChannelCleanupSchema,
  PendingModelIssueScanSchema,
  UpsertSystemDefaultModelIdsWriteSchema,
  type AcknowledgeChannelCleanup,
  type AIModelCatalogDomainDTO,
  type AIModelCatalogRepository,
  type AIModelCatalogScope,
  type PendingChannelCleanup,
  type PendingModelIssueScan,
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

/**
 * 写保护表达式：仅允许 `pendingChannelCleanups` 为合法 `PendingChannelCleanup[]` 数组时执行合并，
 * 严禁将 `null`、单对象、标量或含损坏元素的数组静默视为空数组覆盖。
 */
const VALID_PENDING_CHANNEL_CLEANUPS_EXPR = {
  $cond: {
    if: { $isArray: '$pendingChannelCleanups' },
    then: {
      $allElementsTrue: {
        $map: {
          input: '$pendingChannelCleanups',
          as: 'item',
          in: {
            $cond: {
              if: {
                $and: [
                  { $eq: [{ $type: '$$item' }, 'object'] },
                  { $eq: [{ $type: '$$item.groupId' }, 'string'] },
                  { $isNumber: '$$item.createdAt' }
                ]
              },
              then: {
                $and: [
                  { $gt: [{ $strLenCP: { $trim: { input: '$$item.groupId' } } }, 0] },
                  { $gt: ['$$item.createdAt', 0] },
                  { $lte: ['$$item.createdAt', Number.MAX_SAFE_INTEGER] },
                  { $eq: [{ $trunc: ['$$item.createdAt', 0] }, '$$item.createdAt'] }
                ]
              },
              else: false
            }
          }
        }
      }
    },
    else: false
  }
};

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
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const filter = this.buildScopeFilter(parsedScope);
    const uniqueKeyFields =
      parsedScope.scope === ModelScopeEnum.system ? ['scope'] : ['scope', 'teamId'];
    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const doc = await this.model
          .findOneAndUpdate(
            filter,
            {
              $inc: { catalogRevision: 1 },
              $setOnInsert: { defaultModelIds: {} }
            },
            {
              ...txOpts,
              upsert: true,
              returnDocument: 'after',
              projection: AI_MODEL_CATALOG_REVISION_PROJECTION
            }
          )
          .lean();
        return this.parseRow(doc, AIModelCatalogRevisionReadSchema).catalogRevision;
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
    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} catalog revision update failed`
    );
  }

  async appendPendingIssueScan({
    scope,
    batch,
    tx
  }: Parameters<AIModelCatalogRepository['appendPendingIssueScan']>[0]): Promise<void> {
    const txOpts = this.txOpts(tx);
    const filter = this.buildScopeFilter(AIModelCatalogScopeSchema.parse(scope));
    await this.model.updateOne(
      filter,
      { $push: { pendingIssueScans: PendingModelIssueScanSchema.parse(batch) } },
      txOpts
    );
  }

  async listPendingIssueScans(scope: AIModelCatalogScope): Promise<PendingModelIssueScan[]> {
    const readOpts = this.readOpts({ forcePrimary: true });
    const filter = this.buildScopeFilter(AIModelCatalogScopeSchema.parse(scope));
    const catalog = await this.model
      .findOne(
        filter,
        { pendingIssueScans: 1 },
        {
          ...readOpts,
          readConcern: { level: 'majority' }
        }
      )
      .lean();
    return (catalog?.pendingIssueScans ?? []).map((batch) =>
      PendingModelIssueScanSchema.parse(batch)
    );
  }

  async acknowledgeIssueScans({
    scope,
    revisions
  }: Parameters<AIModelCatalogRepository['acknowledgeIssueScans']>[0]): Promise<void> {
    const txOpts = this.txOpts();
    const filter = this.buildScopeFilter(AIModelCatalogScopeSchema.parse(scope));
    await this.model.updateOne(
      { ...filter, 'pendingIssueScans.revision': { $in: revisions } },
      [
        {
          $set: {
            pendingIssueScans: {
              $let: {
                vars: {
                  remaining: {
                    $filter: {
                      input: '$pendingIssueScans',
                      as: 'batch',
                      cond: { $not: [{ $in: ['$$batch.revision', revisions] }] }
                    }
                  }
                },
                in: { $cond: [{ $size: '$$remaining' }, '$$remaining', '$$REMOVE'] }
              }
            }
          }
        }
      ],
      { ...txOpts, writeConcern: { w: 'majority' } }
    );
  }

  async *iterateScopesWithPendingIssueScans(): AsyncGenerator<AIModelCatalogScope> {
    const readOpts = this.readOpts({ forcePrimary: true });
    const cursor = this.model
      .find(
        {
          scope: { $in: [ModelScopeEnum.system, ModelScopeEnum.team] },
          pendingIssueScans: { $exists: true }
        },
        { scope: 1, teamId: 1 },
        { ...readOpts, readConcern: { level: 'majority' } }
      )
      .lean()
      .cursor({ batchSize: 100 });
    try {
      for await (const { scope, teamId } of cursor) {
        if (scope === ModelScopeEnum.system) {
          yield { scope };
        } else if (teamId) {
          yield { scope, teamId: String(teamId) };
        }
      }
    } finally {
      await cursor.close();
    }
  }

  async appendPendingChannelCleanups({
    scope,
    entries,
    tx
  }: {
    scope: AIModelCatalogScope;
    entries: readonly PendingChannelCleanup[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const mergedByGroupId = new Map<string, number>();
    for (const rawEntry of entries) {
      const parsedEntry = PendingChannelCleanupSchema.parse(rawEntry);
      const prevCreatedAt = mergedByGroupId.get(parsedEntry.groupId);
      if (prevCreatedAt === undefined || parsedEntry.createdAt > prevCreatedAt) {
        mergedByGroupId.set(parsedEntry.groupId, parsedEntry.createdAt);
      }
    }
    if (mergedByGroupId.size === 0) {
      return;
    }

    const dedupedEntries: PendingChannelCleanup[] = Array.from(
      mergedByGroupId.entries(),
      ([groupId, createdAt]) => ({ groupId, createdAt })
    );
    const incomingGroupIds = dedupedEntries.map((item) => item.groupId);
    const filter = this.buildScopeFilter(parsedScope);
    const uniqueKeyFields =
      parsedScope.scope === ModelScopeEnum.system ? ['scope'] : ['scope', 'teamId'];
    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    const readOptsForCheck = this.readOpts({ tx, forcePrimary: true });

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        // 1. 非 upsert 写保护更新：仅在字段缺省或为合法 PendingChannelCleanup[] 数组时合并，绝不覆写损坏文档。
        const updateResult = await this.model.updateOne(
          {
            ...filter,
            $or: [
              { pendingChannelCleanups: { $exists: false } },
              { $expr: VALID_PENDING_CHANNEL_CLEANUPS_EXPR }
            ]
          },
          [
            {
              $set: {
                defaultModelIds: { $ifNull: ['$defaultModelIds', {}] },
                catalogRevision: { $ifNull: ['$catalogRevision', 0] },
                pendingChannelCleanups: {
                  $let: {
                    vars: {
                      existing: { $ifNull: ['$pendingChannelCleanups', []] },
                      incoming: { $literal: dedupedEntries },
                      incomingIds: { $literal: incomingGroupIds }
                    },
                    in: {
                      $concatArrays: [
                        {
                          $filter: {
                            input: '$$existing',
                            as: 'item',
                            cond: {
                              $not: [{ $in: ['$$item.groupId', '$$incomingIds'] }]
                            }
                          }
                        },
                        {
                          $map: {
                            input: '$$incoming',
                            as: 'inc',
                            in: {
                              $let: {
                                vars: {
                                  matched: {
                                    $filter: {
                                      input: '$$existing',
                                      as: 'ex',
                                      cond: { $eq: ['$$ex.groupId', '$$inc.groupId'] }
                                    }
                                  }
                                },
                                in: {
                                  groupId: '$$inc.groupId',
                                  createdAt: {
                                    $max: [
                                      '$$inc.createdAt',
                                      { $ifNull: [{ $max: '$$matched.createdAt' }, 0] }
                                    ]
                                  }
                                }
                              }
                            }
                          }
                        }
                      ]
                    }
                  }
                }
              }
            }
          ],
          {
            ...txOpts,
            ...(!inActiveTx ? { writeConcern: { w: 'majority' as const } } : {})
          }
        );
        if (updateResult.matchedCount > 0) {
          return;
        }

        // 2. 未命中时复核文档是否已存在：若存在则必然是 pendingChannelCleanups 结构损坏，立即抛 DbRecordCorruptedError。
        const existingDoc = await this.model
          .findOne(
            filter,
            { _id: 1, pendingChannelCleanups: 1 },
            {
              ...readOptsForCheck,
              ...(!inActiveTx ? { readConcern: { level: 'majority' as const } } : {})
            }
          )
          .lean();
        if (existingDoc !== null) {
          this.parseRow(existingDoc, AIModelCatalogPendingChannelCleanupsReadSchema);
          // 并发写入刚刚把文档修复或改写为合法结构：下一轮重试走路径 1 合并。
          if (!inActiveTx && attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            undefined,
            `${this.tableName} pendingChannelCleanups concurrent state change`
          );
        }

        // 3. 文档确实不存在时原子插入（受唯一索引保护，永不覆写已存在文档）。
        await this.model.collection.insertOne(
          {
            ...filter,
            defaultModelIds: {},
            catalogRevision: 0,
            pendingChannelCleanups: dedupedEntries
          },
          {
            ...txOpts,
            ...(!inActiveTx ? { writeConcern: { w: 'majority' as const } } : {})
          }
        );
        return;
      } catch (error) {
        if (this.isUniqueConflictOnFields({ error, fields: uniqueKeyFields })) {
          // 无事务主库复核：若并发竞态落库的文档已损坏，立即抛 DbRecordCorruptedError，绝不误走瞬态重试。
          const racedDoc = await this.model
            .findOne(
              filter,
              { _id: 1, pendingChannelCleanups: 1 },
              {
                ...this.readOpts({ forcePrimary: true }),
                readConcern: { level: 'majority' }
              }
            )
            .lean();
          if (racedDoc !== null) {
            this.parseRow(racedDoc, AIModelCatalogPendingChannelCleanupsReadSchema);
          }

          // 活跃事务命中 E11000 后服务端已中止该事务，必须转抛可重试事务冲突交由外层 runInTransaction 重开事务。
          if (inActiveTx) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent pendingChannelCleanups upsert conflict inside transaction`
            );
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent pendingChannelCleanups upsert exceeded retry attempts`
          );
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
        }
        throw error;
      }
    }
    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} pendingChannelCleanups update failed`
    );
  }

  async listPendingChannelCleanups(scope: AIModelCatalogScope): Promise<PendingChannelCleanup[]> {
    const readOpts = this.readOpts({ forcePrimary: true });
    const filter = this.buildScopeFilter(AIModelCatalogScopeSchema.parse(scope));
    const catalog = await this.model
      .findOne(
        filter,
        { _id: 1, pendingChannelCleanups: 1 },
        {
          ...readOpts,
          readConcern: { level: 'majority' }
        }
      )
      .lean();
    if (catalog === null) {
      return [];
    }
    return this.parseRow(catalog, AIModelCatalogPendingChannelCleanupsReadSchema)
      .pendingChannelCleanups;
  }

  async getPendingChannelCleanup({
    scope,
    groupId
  }: {
    scope: AIModelCatalogScope;
    groupId: string;
  }): Promise<PendingChannelCleanup | null> {
    const readOpts = this.readOpts({ forcePrimary: true });
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const normalizedGroupId = groupId.trim();
    if (normalizedGroupId.length === 0) {
      return null;
    }

    const filter = this.buildScopeFilter(parsedScope);
    const doc = await this.model
      .findOne(
        {
          ...filter,
          pendingChannelCleanups: {
            $type: 'array',
            $elemMatch: { groupId: normalizedGroupId }
          }
        },
        {
          _id: 1,
          pendingChannelCleanups: { $elemMatch: { groupId: normalizedGroupId } }
        },
        {
          ...readOpts,
          readConcern: { level: 'majority' }
        }
      )
      .lean();
    if (doc === null) {
      return null;
    }
    const parsed = this.parseRow(doc, AIModelCatalogPendingChannelCleanupsReadSchema);
    return parsed.pendingChannelCleanups[0] ?? null;
  }

  async acknowledgeChannelCleanups({
    scope,
    entries,
    tx
  }: {
    scope: AIModelCatalogScope;
    entries: readonly AcknowledgeChannelCleanup[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const mergedByGroupId = new Map<string, number>();
    for (const rawEntry of entries) {
      const parsedEntry = AcknowledgeChannelCleanupSchema.parse(rawEntry);
      const prevMax = mergedByGroupId.get(parsedEntry.groupId);
      if (prevMax === undefined || parsedEntry.maxCreatedAt > prevMax) {
        mergedByGroupId.set(parsedEntry.groupId, parsedEntry.maxCreatedAt);
      }
    }
    if (mergedByGroupId.size === 0) {
      return;
    }

    const dedupedAcks: AcknowledgeChannelCleanup[] = Array.from(
      mergedByGroupId.entries(),
      ([groupId, maxCreatedAt]) => ({ groupId, maxCreatedAt })
    );
    const ackGroupIds = dedupedAcks.map((item) => item.groupId);
    const filter = this.buildScopeFilter(parsedScope);
    const inActiveTx = this.isInActiveTransaction(txOpts);
    await this.model.updateOne(
      {
        ...filter,
        pendingChannelCleanups: {
          $type: 'array',
          $elemMatch: { groupId: { $in: ackGroupIds } }
        }
      },
      [
        {
          $set: {
            pendingChannelCleanups: {
              $let: {
                vars: {
                  remaining: {
                    $filter: {
                      input: {
                        $cond: [
                          { $isArray: '$pendingChannelCleanups' },
                          '$pendingChannelCleanups',
                          []
                        ]
                      },
                      as: 'item',
                      cond: {
                        $not: [
                          {
                            $anyElementTrue: {
                              $map: {
                                input: { $literal: dedupedAcks },
                                as: 'ack',
                                in: {
                                  $and: [
                                    { $eq: ['$$item.groupId', '$$ack.groupId'] },
                                    { $lte: ['$$item.createdAt', '$$ack.maxCreatedAt'] }
                                  ]
                                }
                              }
                            }
                          }
                        ]
                      }
                    }
                  }
                },
                in: { $cond: [{ $size: '$$remaining' }, '$$remaining', '$$REMOVE'] }
              }
            }
          }
        }
      ],
      {
        ...txOpts,
        ...(!inActiveTx ? { writeConcern: { w: 'majority' as const } } : {})
      }
    );
  }

  async *iterateScopesWithPendingChannelCleanups(): AsyncGenerator<AIModelCatalogScope> {
    const readOpts = this.readOpts({ forcePrimary: true });
    const cursor = this.model
      .find(
        {
          scope: { $in: [ModelScopeEnum.system, ModelScopeEnum.team] },
          pendingChannelCleanups: { $exists: true }
        },
        { scope: 1, teamId: 1 },
        { ...readOpts, readConcern: { level: 'majority' } }
      )
      .lean()
      .cursor({ batchSize: 100 });
    try {
      for await (const doc of cursor) {
        const parsed = AIModelCatalogScopeReadSchema.safeParse(doc);
        if (parsed.success) {
          yield parsed.data;
        }
      }
    } finally {
      await cursor.close();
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
