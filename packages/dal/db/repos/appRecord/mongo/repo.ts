import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase, unwrapMongoSession } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AppRecordDomainReadSchema,
  DEFAULT_RECENT_APP_RECORD_LIMIT,
  MAX_RECENT_APP_RECORD_LIMIT,
  RecentAppRecordReadSchema,
  UpsertAppRecordWriteSchema,
  type AppRecordDomainDTO,
  type AppRecordRepository,
  type RecentAppRecordDTO,
  type UpsertAppRecordWriteInput
} from '../repo.type';
import { appRecordMongoCollection, type AppRecordMongoDoc } from './schema';

const APP_RECORD_PROJECTION = {
  _id: 1,
  tmbId: 1,
  teamId: 1,
  appId: 1,
  lastUsedTime: 1
} as const;

const RECENT_APP_RECORD_PROJECTION = {
  _id: 1,
  appId: 1,
  lastUsedTime: 1
} as const;

/** AppRecord 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAppRecordRepository
  extends MongoRepositoryBase<AppRecordMongoDoc, typeof AppRecordDomainReadSchema>
  implements AppRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appRecordMongoCollection,
      readSchema: AppRecordDomainReadSchema,
      runtime
    });
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppRecordDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: this.oid(id) }, APP_RECORD_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(doc);
  }

  async findByMemberAndApp({
    tmbId,
    appId,
    tx,
    useReadReplica
  }: {
    tmbId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppRecordDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(tmbId) || !isValidEntityId(appId)) {
      return null;
    }

    const doc = await this.model
      .findOne({ tmbId: this.oid(tmbId), appId: this.oid(appId) }, APP_RECORD_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(doc);
  }

  async upsertUsage({
    data,
    tx
  }: {
    data: UpsertAppRecordWriteInput;
    tx?: DbSession;
  }): Promise<AppRecordDomainDTO> {
    const session = unwrapMongoSession(tx, this.datasource);
    const txOpts = session !== undefined ? { session } : {};
    const inActiveTransaction = session?.inTransaction() === true;
    const parsed = UpsertAppRecordWriteSchema.parse(data);
    const lastUsedTime = parsed.lastUsedTime ?? new Date();

    const executeUpsert = () =>
      this.model
        .findOneAndUpdate(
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
            upsert: true,
            returnDocument: 'after',
            projection: APP_RECORD_PROJECTION
          }
        )
        .lean();

    try {
      const doc = await executeUpsert();
      return this.parseRow(doc);
    } catch (error) {
      if (!isDbUniqueConflictError(error)) {
        throw error;
      }

      // 活跃事务内命中 E11000 会直接中止服务端事务，绝不复用已中止会话重试。
      if (inActiveTransaction) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }

      // 非活跃事务下并发首次 upsert 同 (tmbId, appId) 可能命中 E11000，重试一次落到既有行更新。
      try {
        const retriedDoc = await executeUpsert();
        return this.parseRow(retriedDoc);
      } catch (retryError) {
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
    if (!isValidEntityId(tmbId)) {
      return [];
    }

    const rawLimit =
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.trunc(limit)
        : DEFAULT_RECENT_APP_RECORD_LIMIT;
    const normalizedLimit = Math.min(MAX_RECENT_APP_RECORD_LIMIT, Math.max(1, rawLimit));

    const docs = await this.model
      .find({ tmbId: this.oid(tmbId) }, RECENT_APP_RECORD_PROJECTION, {
        ...readOpts,
        // 对齐存量索引 { tmbId: 1, lastUsedTime: -1 }，避免引入索引外排序键导致内存 SORT。
        sort: { lastUsedTime: -1 },
        limit: normalizedLimit
      })
      .lean();

    return this.parseList(docs, RecentAppRecordReadSchema);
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
    if (!isValidEntityId(tmbId) || !isValidEntityId(appId)) {
      return 0;
    }

    const res = await this.model.deleteOne(
      {
        tmbId: this.oid(tmbId),
        appId: this.oid(appId)
      },
      txOpts
    );
    return res.deletedCount ?? 0;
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
    if (!isValidEntityId(teamId)) {
      return 0;
    }

    const validAppIds = Array.from(new Set(appIds.filter(isValidEntityId).map(normalizeEntityId)));
    if (validAppIds.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      {
        teamId: this.oid(teamId),
        appId: { $in: this.oids(validAppIds) }
      },
      txOpts
    );
    return res.deletedCount ?? 0;
  }
}
