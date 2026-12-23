import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { isMongoUniqueConflictOnFields } from '../../../mongo/errors';
import { buildEqOrInFilter } from '../../../mongo/query';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  DEFAULT_RECENT_APP_RECORD_LIMIT,
  MAX_RECENT_APP_RECORD_LIMIT,
  RecentAppRecordReadSchema,
  UpsertAppRecordWriteSchema,
  type AppRecordRepository,
  type RecentAppRecordDTO,
  type UpsertAppRecordWriteInput
} from '../repo.type';
import { appRecordMongoCollection, type AppRecordMongoDoc } from './schema';

const RECENT_APP_RECORD_PROJECTION = {
  _id: 0,
  appId: 1
} as const;

/** 区分业务复合唯一键 `(tmbId, appId)` 并发竞争与主键 `_id_` 冲突，避免将重复 `_id` 误判为可重试冲突。 */
const isAppRecordUniqueConflict = (error: unknown): boolean =>
  isMongoUniqueConflictOnFields({ error, fields: ['tmbId', 'appId'] });

/** AppRecord 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAppRecordRepository
  extends MongoRepositoryBase<AppRecordMongoDoc, typeof RecentAppRecordReadSchema>
  implements AppRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appRecordMongoCollection,
      readSchema: RecentAppRecordReadSchema,
      runtime
    });
  }

  async upsertUsage({
    data,
    tx
  }: {
    data: UpsertAppRecordWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    const parsed = UpsertAppRecordWriteSchema.parse(data);
    const lastUsedTime = parsed.lastUsedTime ?? new Date();

    const executeUpsert = () =>
      this.model.updateOne(
        {
          tmbId: this.oid(parsed.tmbId),
          appId: this.oid(parsed.appId)
        },
        {
          $set: {
            teamId: this.oid(parsed.teamId),
            lastUsedTime
          },
          $setOnInsert: {
            _id: this.oid(createEntityId()),
            tmbId: this.oid(parsed.tmbId),
            appId: this.oid(parsed.appId)
          }
        },
        {
          ...txOpts,
          upsert: true
        }
      );

    try {
      await executeUpsert();
    } catch (error) {
      if (!isDbUniqueConflictError(error)) {
        throw error;
      }

      const isCompositeKeyConflict = isAppRecordUniqueConflict(error);

      // 活跃事务内命中 E11000 会直接中止服务端事务，绝不复用已中止会话重试；
      // 若为业务复合唯一键 `(tmbId, appId)` 竞争，映射为 DbTransactionConflictError 供外层开启新快照重试。
      if (inActiveTransaction) {
        if (isCompositeKeyConflict) {
          throw new DbTransactionConflictError(
            error,
            'AppRecord concurrent upsert conflict inside transaction'
          );
        }
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }

      if (!isCompositeKeyConflict) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }

      // 非活跃事务（含普通 ClientSession）下并发首次 upsert 同 (tmbId, appId) 命中 E11000 时重试一次落到既有行更新。
      try {
        await executeUpsert();
      } catch (retryError) {
        if (isAppRecordUniqueConflict(retryError)) {
          throw new DbTransactionConflictError(
            retryError,
            'AppRecord concurrent upsert conflict after retry'
          );
        }
        if (isDbUniqueConflictError(retryError)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: retryError });
        }
        throw retryError;
      }
    }
  }

  async findRecentByMember({
    tmbId,
    limit,
    tx,
    useReadReplica
  }: {
    tmbId: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<RecentAppRecordDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const tmbOid = this.tryOid(tmbId);
    if (tmbOid === null) {
      return [];
    }

    const normalizedLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_RECENT_APP_RECORD_LIMIT,
      maxLimit: MAX_RECENT_APP_RECORD_LIMIT
    });

    const docs = await this.model
      .find({ tmbId: tmbOid }, RECENT_APP_RECORD_PROJECTION, {
        ...readOpts,
        // 对齐存量索引 { tmbId: 1, lastUsedTime: -1 }，避免引入索引外排序键导致内存 SORT。
        sort: { lastUsedTime: -1 },
        limit: normalizedLimit
      })
      .lean();

    return this.parseList(docs, RecentAppRecordReadSchema);
  }

  async countByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const validAppOids = this.validUniqueOids(appIds);
    if (validAppOids.length === 0) {
      return 0;
    }

    let total = 0;
    for (const chunk of this.chunkBatch(validAppOids)) {
      total += await this.model.countDocuments(
        { teamId: teamOid, appId: buildEqOrInFilter(chunk) },
        readOpts
      );
    }
    return total;
  }

  async deleteByMemberAndApp({
    tmbId,
    appId,
    tx
  }: {
    tmbId: string;
    appId: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const tmbOid = this.tryOid(tmbId);
    const appOid = this.tryOid(appId);
    if (tmbOid === null || appOid === null) {
      return 0;
    }

    return this.deleteOneCount({ tmbId: tmbOid, appId: appOid }, txOpts);
  }

  async deleteByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const validAppOids = this.validUniqueOids(appIds);
    if (validAppOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: validAppOids,
      txOpts,
      buildFilter: (appIdFilter) => ({
        teamId: teamOid,
        appId: appIdFilter
      })
    });
  }
}
