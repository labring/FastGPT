import { DatasetCollectionTrainingPausedStatusSchema } from '@fastgpt/global/core/dataset/type';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DatasetTrainingPauseRepository } from '../repo.type';
import {
  DatasetTrainingPauseRowReadSchema,
  DatasetTrainingPauseStateSchema,
  DatasetTrainingPauseTeamRowSchema,
  DatasetTrainingPauseVersionSchema,
  type DatasetTrainingPause,
  type DatasetTrainingPauseState
} from '../repo.type';
import { datasetTrainingPauseMongoCollection, type DatasetTrainingPauseMongoDoc } from './schema';

const TEAM_TRAINING_PAUSE_PROJECTION = { status: 1, pausedAt: 1, version: 1 } as const;
const TEAM_TRAINING_PAUSE_STATE_PROJECTION = {
  status: 1,
  pausedAt: 1,
  version: 1,
  gateVersion: 1
} as const;
const TRAINING_PAUSE_TEAM_PROJECTION = { teamId: 1 } as const;

/** `dataset_training_pauses` 的 MongoDB 领域仓储实现（双引擎领域仓储 Mongo 侧）。 */
export class MongoDatasetTrainingPauseRepository
  extends MongoRepositoryBase<
    DatasetTrainingPauseMongoDoc,
    typeof DatasetTrainingPauseRowReadSchema
  >
  implements DatasetTrainingPauseRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetTrainingPauseMongoCollection,
      readSchema: DatasetTrainingPauseRowReadSchema,
      runtime
    });
  }

  async setTeamTrainingPause({
    teamId,
    status,
    pausedAt,
    tx
  }: Parameters<
    DatasetTrainingPauseRepository['setTeamTrainingPause']
  >[0]): Promise<DatasetTrainingPause | null> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const inActiveTx = this.isInActiveTransaction(txOpts);
    let attempts = 0;
    while (attempts < (inActiveTx ? 1 : 2)) {
      attempts += 1;
      try {
        const row = await this.model
          .findOneAndUpdate(
            { _id: teamOid },
            {
              $set: { teamId: teamOid, status: validStatus, pausedAt: validPausedAt },
              $inc: { version: 1 },
              $setOnInsert: { gateVersion: 0 }
            },
            {
              ...txOpts,
              upsert: true,
              returnDocument: 'after',
              projection: TEAM_TRAINING_PAUSE_PROJECTION
            }
          )
          .lean();
        return this.parseRow(row, DatasetTrainingPauseRowReadSchema);
      } catch (error) {
        if (isDbUniqueConflictError(error)) {
          if (inActiveTx) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent training pause upsert conflict inside transaction`
            );
          }
          continue;
        }
        throw error;
      }
    }
    throw new Error('Failed to upsert dataset training pause decision');
  }

  async clearTrainingPause({
    teamId,
    status,
    pausedAt,
    version,
    tx
  }: Parameters<DatasetTrainingPauseRepository['clearTrainingPause']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);
    const res = await this.model.updateOne(
      {
        _id: teamOid,
        status: validStatus,
        pausedAt: validPausedAt,
        version: validVersion
      },
      { $unset: { status: '', pausedAt: '' } },
      txOpts
    );
    return res.modifiedCount === 1;
  }

  async touchTeamTrainingPause({
    teamId,
    status,
    pausedAt,
    version,
    tx
  }: Parameters<DatasetTrainingPauseRepository['touchTeamTrainingPause']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);
    const res = await this.model.updateOne(
      {
        _id: teamOid,
        status: validStatus,
        pausedAt: validPausedAt,
        version: validVersion
      },
      { $inc: { gateVersion: 1 } },
      txOpts
    );
    return res.matchedCount === 1;
  }

  async findTeamTrainingPause({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['findTeamTrainingPause']>[0]): Promise<
    DatasetTrainingPause | undefined
  > {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return undefined;
    }
    const row = await this.model
      .findOne(
        {
          _id: teamOid,
          status: { $in: DatasetCollectionTrainingPausedStatusSchema.options }
        },
        TEAM_TRAINING_PAUSE_PROJECTION,
        readOpts
      )
      .lean();
    return row ? this.parseRow(row, DatasetTrainingPauseRowReadSchema) : undefined;
  }

  async findTeamTrainingPauseState({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['findTeamTrainingPauseState']>[0]): Promise<
    DatasetTrainingPauseState | undefined
  > {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return undefined;
    }
    const row = await this.model
      .findOne({ _id: teamOid }, TEAM_TRAINING_PAUSE_STATE_PROJECTION, readOpts)
      .lean();
    return row ? this.parseRow(row, DatasetTrainingPauseStateSchema) : undefined;
  }

  async *iterateTrainingPauseTeamIds() {
    const readOpts = this.readOpts({ forcePrimary: true });
    const cursor = this.model
      .find(
        { status: { $in: DatasetCollectionTrainingPausedStatusSchema.options } },
        TRAINING_PAUSE_TEAM_PROJECTION,
        readOpts
      )
      .sort({ status: 1, teamId: 1 })
      .lean()
      .cursor({ batchSize: 100 });
    for await (const row of this.iterateRows(cursor, DatasetTrainingPauseTeamRowSchema)) {
      yield row.teamId;
    }
  }

  async touchTeamTrainingPauseVersion({
    teamId,
    version,
    tx
  }: Parameters<
    DatasetTrainingPauseRepository['touchTeamTrainingPauseVersion']
  >[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);
    const res = await this.model.updateOne(
      { _id: teamOid, version: validVersion },
      { $inc: { gateVersion: 1 } },
      txOpts
    );
    return res.matchedCount === 1;
  }

  async deleteByTeam({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['deleteByTeam']>[0]): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }
    const res = await this.model.deleteOne({ _id: teamOid }, txOpts);
    return res.deletedCount ?? 0;
  }

  async lockTrainingGate({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['lockTrainingGate']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const paused = await this.model
      .findOne(
        {
          _id: teamOid,
          status: { $in: DatasetCollectionTrainingPausedStatusSchema.options }
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    if (paused) return false;

    const inActiveTx = this.isInActiveTransaction(txOpts);
    const activeStatuses = DatasetCollectionTrainingPausedStatusSchema.options;
    let attempts = 0;
    while (attempts < (inActiveTx ? 1 : 2)) {
      attempts += 1;
      try {
        await this.model.updateOne(
          // `status: null` 同时命中字段缺失与显式 null，与两端「非活跃状态即无决定」的读语义对齐。
          { _id: teamOid, status: null },
          {
            $inc: { gateVersion: 1 },
            $setOnInsert: { teamId: teamOid, version: 0 }
          },
          { ...txOpts, upsert: true }
        );
        return true;
      } catch (error) {
        if (isDbUniqueConflictError(error)) {
          if (inActiveTx) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent training gate upsert conflict inside transaction`
            );
          }
          const active = await this.model
            .findOne({ _id: teamOid, status: { $in: activeStatuses } }, { _id: 1 }, readOpts)
            .lean();
          if (active) return false;
          continue;
        }
        throw error;
      }
    }
    return false;
  }
}
