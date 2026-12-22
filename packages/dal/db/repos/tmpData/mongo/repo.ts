import type { FilterQuery } from 'mongoose';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  DbBoundedDeleteBudgetError,
  DbTransactionConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import {
  matchesUniqueConflictTarget,
  resolveUniqueIndexNamesForFields
} from '../../../mongo/errors';
import {
  assertValidTtlMs,
  PersistedDateSchema,
  clampQueryLimit,
  dedupeNonEmptyStrings
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateTmpDataWriteSchema,
  IncrementTmpDataAttemptsWriteSchema,
  TMP_DATA_DEFAULT_QUERY_LIMIT,
  TMP_DATA_MAX_QUERY_LIMIT,
  TmpDataDataMatchSchema,
  TmpDataReadSchema,
  UpdateTmpDataIfActiveWriteSchema,
  type CreateTmpDataWriteInput,
  type DeleteTmpDataByPrefixParams,
  type IncrementTmpDataAttemptsWriteInput,
  type TmpDataDTO,
  type TmpDataDataMatch,
  type TmpDataRepository,
  type TmpDataUpdateIfActiveResult,
  type UpdateTmpDataIfActiveWriteInput
} from '../repo.type';
import { tmpDataMongoCollection, type TmpDataMongoDoc } from './schema';

const TMP_DATA_PROJECTION = {
  _id: 1,
  dataId: 1,
  data: 1,
  expireAt: 1
} as const;

const TMP_DATA_DATA_ID_ONLY_PROJECTION = {
  _id: 0,
  dataId: 1
} as const;

const TMP_DATA_DELETE_PREFIX_PAGE_SIZE = 500;

const TmpDataDataIdRowSchema = z.object({
  dataId: z.string()
});

const TmpDataActiveProbeRowSchema = z.object({
  _id: z.unknown(),
  expireAt: PersistedDateSchema
});

const buildDataMatchFilter = (match?: TmpDataDataMatch): FilterQuery<TmpDataMongoDoc> => {
  if (!match) {
    return {};
  }

  const filter: Record<string, unknown> = {};
  for (const [field, condition] of Object.entries(match)) {
    const path = `data.${field}`;
    if (condition.op === 'exists') {
      filter[path] = { $exists: condition.exists };
    } else {
      filter[path] = { $eq: condition.value };
    }
  }
  return filter;
};

const buildSetAndUnsetPayload = ({
  data,
  expireAt
}: {
  data?: unknown;
  expireAt: Date;
}): {
  set: Record<string, unknown>;
  unset?: Record<string, 1>;
} => {
  if (data === undefined) {
    return {
      set: { expireAt },
      unset: { data: 1 }
    };
  }
  return {
    set: { data, expireAt }
  };
};

const buildInsertDocument = ({
  id,
  dataId,
  data,
  expireAt
}: {
  id: ReturnType<MongoRepositoryBase<TmpDataMongoDoc, typeof TmpDataReadSchema>['oid']>;
  dataId: string;
  data?: unknown;
  expireAt: Date;
}) => ({
  _id: id,
  dataId,
  ...(data !== undefined ? { data } : {}),
  expireAt
});

/** TmpData 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTmpDataRepository
  extends MongoRepositoryBase<TmpDataMongoDoc, typeof TmpDataReadSchema>
  implements TmpDataRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: tmpDataMongoCollection,
      readSchema: TmpDataReadSchema,
      runtime
    });
  }

  async create({
    data,
    tx
  }: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTmpDataWriteSchema.parse(data);
    assertValidTtlMs(parsed.ttlMs);
    const id = this.oid(parsed._id ?? createEntityId());
    const serverNow = await this.getServerTime();
    const expireAt = new Date(serverNow.getTime() + parsed.ttlMs);

    return this.createOne({
      doc: buildInsertDocument({
        id,
        dataId: parsed.dataId,
        data: parsed.data,
        expireAt
      }),
      txOpts
    });
  }

  async createIfInactive({
    data,
    tx
  }: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTmpDataWriteSchema.parse(data);
    assertValidTtlMs(parsed.ttlMs);
    const id = this.oid(parsed._id ?? createEntityId());
    const serverNow = await this.getServerTime();
    const expireAt = new Date(serverNow.getTime() + parsed.ttlMs);
    const { set, unset } = buildSetAndUnsetPayload({
      data: parsed.data,
      expireAt
    });
    const insertDoc = buildInsertDocument({
      id,
      dataId: parsed.dataId,
      data: parsed.data,
      expireAt
    });

    // 活跃副本集事务内严禁触发 E11000（会立即中止整个事务并导致后续操作报 NoSuchTransaction），改用先查再 CAS 覆盖。
    if (this.isInActiveTransaction(txOpts)) {
      const existing = await this.model
        .findOne({ dataId: parsed.dataId }, { _id: 1, expireAt: 1 }, txOpts)
        .lean();

      if (existing) {
        const parsedExisting = this.parseRow(existing, TmpDataActiveProbeRowSchema);
        if (parsedExisting.expireAt.getTime() > serverNow.getTime()) {
          return null;
        }

        const updated = await this.model
          .findOneAndUpdate(
            {
              dataId: parsed.dataId,
              expireAt: { $lte: serverNow }
            },
            unset ? { $set: set, $unset: unset } : { $set: set },
            {
              ...txOpts,
              returnDocument: 'after',
              projection: TMP_DATA_PROJECTION
            }
          )
          .lean();
        return this.parseNullable(updated);
      }

      try {
        return await this.createOne({
          doc: insertDoc,
          txOpts
        });
      } catch (error) {
        // 活跃事务内并发插入同 dataId 撞唯一索引后当前事务已被 Mongo 中止，转为可重试冲突交外层事务重跑。
        if (
          isDbUniqueConflictError(error) &&
          matchesUniqueConflictTarget({
            error,
            fields: ['dataId'],
            indexNames: resolveUniqueIndexNamesForFields(this.collection, ['dataId']),
            fallbackWhenUnknown: false
          })
        ) {
          throw new DbTransactionConflictError(error);
        }
        throw error;
      }
    }

    await this.model.deleteOne(
      {
        dataId: parsed.dataId,
        expireAt: { $lte: serverNow }
      },
      txOpts
    );

    try {
      return await this.createOne({
        doc: insertDoc,
        txOpts
      });
    } catch (error) {
      if (
        isDbUniqueConflictError(error) &&
        matchesUniqueConflictTarget({
          error,
          fields: ['dataId'],
          indexNames: resolveUniqueIndexNamesForFields(this.collection, ['dataId']),
          fallbackWhenUnknown: false
        })
      ) {
        return null;
      }
      throw error;
    }
  }

  async upsert({
    data,
    tx
  }: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTmpDataWriteSchema.parse(data);
    assertValidTtlMs(parsed.ttlMs);
    const serverNow = await this.getServerTime();
    const expireAt = new Date(serverNow.getTime() + parsed.ttlMs);
    const { set, unset } = buildSetAndUnsetPayload({
      data: parsed.data,
      expireAt
    });

    return this.upsertRow({
      uniqueKey: { dataId: parsed.dataId },
      set,
      unset,
      insertId: parsed._id ?? createEntityId(),
      projection: TMP_DATA_PROJECTION,
      txOpts
    });
  }

  async updateIfActive({
    data,
    tx
  }: {
    data: UpdateTmpDataIfActiveWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataUpdateIfActiveResult> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateTmpDataIfActiveWriteSchema.parse(data);
    assertValidTtlMs(parsed.ttlMs);
    const serverNow = await this.getServerTime();
    const expireAt = new Date(serverNow.getTime() + parsed.ttlMs);
    const { set, unset } = buildSetAndUnsetPayload({
      data: parsed.data,
      expireAt
    });

    const result = await this.model.updateOne(
      {
        dataId: parsed.dataId,
        expireAt: { $gt: serverNow }
      },
      unset ? { $set: set, $unset: unset } : { $set: set },
      txOpts
    );

    return {
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount
    };
  }

  async findActiveByDataId({
    dataId,
    match,
    tx,
    useReadReplica
  }: {
    dataId: string;
    match?: TmpDataDataMatch;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TmpDataDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (dataId.length === 0) {
      return null;
    }

    const parsedMatch = match ? TmpDataDataMatchSchema.parse(match) : undefined;
    const serverNow = await this.getServerTime();
    const doc = await this.model
      .findOne(
        {
          dataId,
          expireAt: { $gt: serverNow },
          ...buildDataMatchFilter(parsedMatch)
        },
        TMP_DATA_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseNullable(doc);
  }

  async findActiveDataIds({
    dataIds,
    limit,
    tx,
    useReadReplica
  }: {
    dataIds: string[];
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: TMP_DATA_DEFAULT_QUERY_LIMIT,
      maxLimit: TMP_DATA_MAX_QUERY_LIMIT
    });
    const serverNow = await this.getServerTime();
    const docs = await this.model
      .find(
        {
          dataId: buildEqOrInFilter(uniqueDataIds),
          expireAt: { $gt: serverNow }
        },
        TMP_DATA_DATA_ID_ONLY_PROJECTION,
        {
          ...readOpts,
          limit: safeLimit
        }
      )
      .lean();

    return this.parseList(docs, TmpDataDataIdRowSchema).map((row) => row.dataId);
  }

  async deleteActiveByDataId({
    dataId,
    match,
    tx
  }: {
    dataId: string;
    match?: TmpDataDataMatch;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (dataId.length === 0) {
      return 0;
    }

    const parsedMatch = match ? TmpDataDataMatchSchema.parse(match) : undefined;
    const serverNow = await this.getServerTime();

    return this.deleteOneCount(
      {
        dataId,
        expireAt: { $gt: serverNow },
        ...buildDataMatchFilter(parsedMatch)
      },
      txOpts
    );
  }

  async deleteByDataIdPrefix({
    prefix,
    maxRows,
    tx
  }: DeleteTmpDataByPrefixParams): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (maxRows !== undefined) {
      if (!this.isInActiveTransaction(txOpts)) {
        throw new RangeError('deleteByDataIdPrefix maxRows requires an active transaction (tx)');
      }
      if (!Number.isSafeInteger(maxRows) || maxRows < 1) {
        throw new RangeError(
          `deleteByDataIdPrefix maxRows must be a positive safe integer, got ${maxRows}`
        );
      }
    }
    if (prefix.length === 0) {
      return 0;
    }

    // 使用左锚定转义正则确保命中 dataId_1 唯一索引 IXSCAN，同时防止元字符注入。
    const prefixRegex = new RegExp(`^${replaceRegChars(prefix)}`);
    if (maxRows !== undefined) {
      const matched = await this.model
        .find({ dataId: { $regex: prefixRegex } }, { _id: 1 }, { ...txOpts, limit: maxRows + 1 })
        .lean();
      if (matched.length > maxRows) {
        throw new DbBoundedDeleteBudgetError({
          table: this.collection.name,
          maxRows
        });
      }
      const deletedCount = await this.deleteManyCount({ dataId: { $regex: prefixRegex } }, txOpts);
      if (deletedCount > maxRows) {
        throw new DbBoundedDeleteBudgetError({
          table: this.collection.name,
          maxRows
        });
      }
      return deletedCount;
    }
    if (this.isInActiveTransaction(txOpts)) {
      return this.deleteManyCount({ dataId: { $regex: prefixRegex } }, txOpts);
    }

    // 事务外回收全队前缀缓存时复用 deleteManyPage 固定页大小逐批删除（与 OceanBase 默认批大小 500 对齐），避免单条无上限 deleteMany。
    let totalDeleted = 0;
    for (;;) {
      const deleted = await this.deleteManyPage({
        filter: { dataId: { $regex: prefixRegex } },
        limit: TMP_DATA_DELETE_PREFIX_PAGE_SIZE,
        txOpts
      });
      if (deleted === 0) {
        return totalDeleted;
      }
      totalDeleted += deleted;
    }
  }

  async incrementActiveAttempts({
    data,
    tx
  }: {
    data: IncrementTmpDataAttemptsWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = IncrementTmpDataAttemptsWriteSchema.parse(data);
    const serverNow = await this.getServerTime();

    const doc = await this.model
      .findOneAndUpdate(
        {
          dataId: parsed.dataId,
          expireAt: { $gt: serverNow },
          'data.attempts': { $lt: parsed.maxAttempts }
        },
        {
          $inc: {
            'data.attempts': 1
          }
        },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: TMP_DATA_PROJECTION
        }
      )
      .lean();

    return this.parseNullable(doc);
  }
}
