import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AppLogKeysRecordReadSchema,
  UpsertAppLogKeysWriteSchema,
  type AppLogKeysRecordDTO,
  type AppLogKeysRepository,
  type UpsertAppLogKeysWriteInput
} from '../repo.type';
import { appLogKeysMongoCollection, type AppLogKeysMongoDoc } from './schema';

const APP_LOG_KEYS_PROJECTION = {
  _id: 0,
  teamId: 1,
  appId: 1,
  logKeys: 1
} as const;

/** AppLogKeys 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAppLogKeysRepository
  extends MongoRepositoryBase<AppLogKeysMongoDoc, typeof AppLogKeysRecordReadSchema>
  implements AppLogKeysRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appLogKeysMongoCollection,
      readSchema: AppLogKeysRecordReadSchema,
      runtime
    });
  }

  async findByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppLogKeysRecordDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(teamId) || !isValidEntityId(appId)) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: this.oid(teamId),
          appId: this.oid(appId)
        },
        APP_LOG_KEYS_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseNullable(doc);
  }

  async upsert({ data, tx }: { data: UpsertAppLogKeysWriteInput; tx?: DbSession }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertAppLogKeysWriteSchema.parse(data);

    try {
      await this.model.updateOne(
        {
          teamId: this.oid(parsed.teamId),
          appId: this.oid(parsed.appId)
        },
        {
          $set: {
            logKeys: parsed.logKeys
          },
          $setOnInsert: {
            _id: this.oid(createEntityId()),
            teamId: this.oid(parsed.teamId),
            appId: this.oid(parsed.appId)
          }
        },
        {
          ...txOpts,
          upsert: true
        }
      );
    } catch (error) {
      // 当前 Mongo 集合仅 `_id_` 为唯一索引，命中唯一冲突（含活跃事务内 `_id_` 冲突）时绝不复用已中止事务重试，统一映射为 DbUniqueConflictError。
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async deleteByTeamAndApp({
    teamId,
    appId,
    tx
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (!isValidEntityId(teamId) || !isValidEntityId(appId)) {
      return 0;
    }

    const res = await this.model.deleteMany(
      {
        teamId: this.oid(teamId),
        appId: this.oid(appId)
      },
      txOpts
    );
    return res.deletedCount ?? 0;
  }
}
