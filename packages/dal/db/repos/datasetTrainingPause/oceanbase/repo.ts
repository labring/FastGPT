import { sql } from 'kysely';
import { DatasetCollectionTrainingPausedStatusSchema } from '@fastgpt/global/core/dataset/type';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase, parseOceanBaseIntegerColumn } from '../../../oceanbase/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import {
  DatasetTrainingPauseRowReadSchema,
  DatasetTrainingPauseStateSchema,
  DatasetTrainingPauseTeamRowSchema,
  DatasetTrainingPauseVersionSchema,
  type DatasetTrainingPause,
  type DatasetTrainingPauseRepository,
  type DatasetTrainingPauseState
} from '../repo.type';
import {
  DatasetTrainingPauseTableName,
  type DatasetTrainingPauseDatabase,
  type DatasetTrainingPauseOceanBaseRow
} from './table';

const PAUSE_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'status',
  'paused_at',
  'version',
  'gate_version'
] as const;
const PAUSE_TEAM_SCAN_BATCH_SIZE = 100;

type DatasetTrainingPauseSelectedRow = Pick<
  DatasetTrainingPauseOceanBaseRow,
  (typeof PAUSE_SELECT_COLUMNS)[number]
>;

/** `dataset_training_pauses` 领域仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseDatasetTrainingPauseRepository
  extends OceanBaseRepositoryBase<
    DatasetTrainingPauseDatabase,
    typeof DatasetTrainingPauseTableName,
    typeof DatasetTrainingPauseRowReadSchema
  >
  implements DatasetTrainingPauseRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetTrainingPauseTableName,
      readSchema: DatasetTrainingPauseRowReadSchema,
      runtime
    });
  }

  private mapActiveDecision(row: DatasetTrainingPauseSelectedRow): DatasetTrainingPause {
    return this.parseRow(
      {
        status: row.status,
        pausedAt: row.paused_at,
        version: parseOceanBaseIntegerColumn(row.version)
      },
      DatasetTrainingPauseRowReadSchema
    );
  }

  private mapState(row: DatasetTrainingPauseSelectedRow): DatasetTrainingPauseState {
    return this.parseRow(
      {
        ...(row.status !== null ? { status: row.status } : {}),
        ...(row.paused_at !== null ? { pausedAt: row.paused_at } : {}),
        version: parseOceanBaseIntegerColumn(row.version),
        gateVersion: parseOceanBaseIntegerColumn(row.gate_version)
      },
      DatasetTrainingPauseStateSchema
    );
  }

  async setTeamTrainingPause({
    teamId,
    status,
    pausedAt,
    tx
  }: Parameters<
    DatasetTrainingPauseRepository['setTeamTrainingPause']
  >[0]): Promise<DatasetTrainingPause | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);

    return writeTx.run(async (exec) => {
      try {
        await this.withUniqueConflict(
          () =>
            exec
              .insertInto(DatasetTrainingPauseTableName)
              .values({
                _id: normalizedTeamId,
                team_id: normalizedTeamId,
                status: validStatus,
                paused_at: validPausedAt,
                version: 1,
                gate_version: 0
              })
              .onDuplicateKeyUpdate({
                status: validStatus,
                paused_at: validPausedAt,
                version: sql`\`version\` + 1`
              })
              .executeTakeFirst(),
          { table: DatasetTrainingPauseTableName }
        );
      } catch (error) {
        if (isDbUniqueConflictError(error)) {
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent training pause upsert conflict`
          );
        }
        throw error;
      }

      const row = await exec
        .selectFrom(DatasetTrainingPauseTableName)
        .select(PAUSE_SELECT_COLUMNS)
        .where('_id', '=', normalizedTeamId)
        .executeTakeFirst();
      if (row === undefined) {
        throw new Error('Failed to read dataset training pause decision after upsert');
      }
      return this.mapActiveDecision(row);
    });
  }

  async clearTrainingPause({
    teamId,
    status,
    pausedAt,
    version,
    tx
  }: Parameters<DatasetTrainingPauseRepository['clearTrainingPause']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);

    const res = await executor
      .updateTable(DatasetTrainingPauseTableName)
      .set({ status: null, paused_at: null })
      .where('_id', '=', normalizedTeamId)
      .where('status', '=', validStatus)
      .where('paused_at', '=', validPausedAt)
      .where('version', '=', validVersion)
      .executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n) === 1;
  }

  async touchTeamTrainingPause({
    teamId,
    status,
    pausedAt,
    version,
    tx
  }: Parameters<DatasetTrainingPauseRepository['touchTeamTrainingPause']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);

    const res = await executor
      .updateTable(DatasetTrainingPauseTableName)
      .set({ gate_version: sql`\`gate_version\` + 1` })
      .where('_id', '=', normalizedTeamId)
      .where('status', '=', validStatus)
      .where('paused_at', '=', validPausedAt)
      .where('version', '=', validVersion)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async touchTeamTrainingPauseVersion({
    teamId,
    version,
    tx
  }: Parameters<
    DatasetTrainingPauseRepository['touchTeamTrainingPauseVersion']
  >[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);

    const res = await executor
      .updateTable(DatasetTrainingPauseTableName)
      .set({ gate_version: sql`\`gate_version\` + 1` })
      .where('_id', '=', normalizedTeamId)
      .where('version', '=', validVersion)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async findTeamTrainingPause({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['findTeamTrainingPause']>[0]): Promise<
    DatasetTrainingPause | undefined
  > {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return undefined;
    }
    const row = await executor
      .selectFrom(DatasetTrainingPauseTableName)
      .select(PAUSE_SELECT_COLUMNS)
      .where('_id', '=', normalizedTeamId)
      .where('status', 'in', DatasetCollectionTrainingPausedStatusSchema.options)
      .executeTakeFirst();
    return row !== undefined ? this.mapActiveDecision(row) : undefined;
  }

  async findTeamTrainingPauseState({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['findTeamTrainingPauseState']>[0]): Promise<
    DatasetTrainingPauseState | undefined
  > {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return undefined;
    }
    const row = await executor
      .selectFrom(DatasetTrainingPauseTableName)
      .select(PAUSE_SELECT_COLUMNS)
      .where('_id', '=', normalizedTeamId)
      .executeTakeFirst();
    return row !== undefined ? this.mapState(row) : undefined;
  }

  async *iterateTrainingPauseTeamIds(): AsyncGenerator<string> {
    const executor = this.readDb();
    let cursor: { status: string; teamId: string } | undefined;
    const pausedStatuses = [...DatasetCollectionTrainingPausedStatusSchema.options];

    for (;;) {
      let query = executor
        .selectFrom(DatasetTrainingPauseTableName)
        .select(['status', 'team_id'])
        .where('status', 'in', pausedStatuses);
      if (cursor !== undefined) {
        const current = cursor;
        query = query.where((eb) =>
          eb.or([
            eb('status', '>', current.status),
            eb.and([eb('status', '=', current.status), eb('team_id', '>', current.teamId)])
          ])
        );
      }
      const rows = await query
        .orderBy('status', 'asc')
        .orderBy('team_id', 'asc')
        .limit(PAUSE_TEAM_SCAN_BATCH_SIZE)
        .execute();
      if (rows.length === 0) {
        break;
      }
      const validRows = this.parseList(
        rows.map((row) => ({ _id: row.team_id, teamId: row.team_id })),
        DatasetTrainingPauseTeamRowSchema
      );
      for (const row of validRows) {
        yield row.teamId;
      }
      // 游标始终基于原始末行推进，避免异常行被 parseList 跳过后造成跨页死循环或漏扫。
      const tail = rows[rows.length - 1];
      if (rows.length < PAUSE_TEAM_SCAN_BATCH_SIZE || tail === undefined || tail.status === null) {
        break;
      }
      cursor = { status: tail.status, teamId: tail.team_id };
    }
  }

  async lockTrainingGate({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['lockTrainingGate']>[0]): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(DatasetTrainingPauseTableName)
        .select(['_id', 'status'])
        .where('_id', '=', normalizedTeamId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing !== undefined) {
        if (existing.status !== null) {
          return false;
        }
        const res = await exec
          .updateTable(DatasetTrainingPauseTableName)
          .set({ gate_version: sql`\`gate_version\` + 1` })
          .where('_id', '=', normalizedTeamId)
          .where('status', 'is', null)
          .executeTakeFirst();
        return Number(res.numUpdatedRows ?? 0n) === 1;
      }

      try {
        await this.withUniqueConflict(
          () =>
            exec
              .insertInto(DatasetTrainingPauseTableName)
              .values({
                _id: normalizedTeamId,
                team_id: normalizedTeamId,
                status: null,
                paused_at: null,
                version: 0,
                gate_version: 1
              })
              .executeTakeFirst(),
          { table: DatasetTrainingPauseTableName }
        );
        return true;
      } catch (error) {
        if (isDbUniqueConflictError(error)) {
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent training gate upsert conflict`
          );
        }
        throw error;
      }
    });
  }

  async deleteByTeam({
    teamId,
    tx
  }: Parameters<DatasetTrainingPauseRepository['deleteByTeam']>[0]): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }
    const res = await executor
      .deleteFrom(DatasetTrainingPauseTableName)
      .where('_id', '=', normalizedTeamId)
      .executeTakeFirst();
    return Number(res.numDeletedRows ?? 0n);
  }
}
