import { sql } from 'kysely';
import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  DatasetCollectionTrainingPausedStatusSchema,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../errors';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbRuntime } from '../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../types';
import { OceanBaseRepositoryBase, parseOceanBaseIntegerColumn } from '../base';
import {
  DatasetTrainingPauseTableName,
  type DatasetTrainingPauseDatabase,
  type DatasetTrainingPauseOceanBaseRow
} from './table';

/** 团队训练暂停决定版本号（每次登记/替换单调递增）。 */
export const DatasetTrainingPauseVersionSchema = z.number().int().nonnegative();

/** 团队额度暂停训练决策：按团队持久化单条带版本的决定，供分页、恢复与 Worker 共同校验。 */
export const DatasetTrainingPauseSchema = z.object({
  status: DatasetCollectionTrainingPausedStatusSchema,
  pausedAt: PersistedDateSchema,
  version: DatasetTrainingPauseVersionSchema
});
export type DatasetTrainingPause = z.infer<typeof DatasetTrainingPauseSchema>;

/** 团队暂停决定完整状态（含清除后保留的版本与门禁版本，供恢复版本绑定与团队清理）。 */
export const DatasetTrainingPauseStateSchema = z
  .object({
    status: optionalNullToUndefined(DatasetCollectionTrainingPausedStatusSchema),
    pausedAt: optionalNullToUndefined(PersistedDateSchema),
    version: DatasetTrainingPauseVersionSchema,
    gateVersion: DatasetTrainingPauseVersionSchema
  })
  .transform(({ version, gateVersion, ...optional }) => ({
    version,
    gateVersion,
    ...omitUndefinedFields(optional)
  }));
export type DatasetTrainingPauseState = z.infer<typeof DatasetTrainingPauseStateSchema>;

/** 团队暂停恢复扫描窄读模型。 */
export const DatasetTrainingPauseTeamRowSchema = z.object({
  teamId: EntityIdSchema
});

/** 暂停决定身份（精确匹配每轮决定，防止旧分页或旧恢复跨过终止/替换）。 */
export type DatasetTrainingPauseIdentity = {
  teamId: string;
  status: DatasetCollectionTrainingPausedStatus;
  pausedAt: Date;
  version: number;
};

/** OceanBase 专用团队训练暂停决定协调仓储契约（不创建 MongoDB 集合或索引）。 */
export type DatasetTrainingPauseRepository = {
  /**
   * 原子登记/替换团队训练暂停决定：按团队 upsert 单条带版本的决定记录（`version` 单调递增）。
   * 返回新决定 `{ status, pausedAt, version }`；非法团队 ID 返回 null。
   */
  setTeamTrainingPause: (
    params: {
      teamId: string;
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<DatasetTrainingPause | null>;
  /**
   * 按决定精确身份（`status + pausedAt + version`）清除暂停决定；仅命中并清除本轮决定时返回 true。
   * 决定已被替换或已清除返回 false；非法团队 ID 返回 false。
   */
  clearTrainingPause: (params: DatasetTrainingPauseIdentity & DbWriteOptions) => Promise<boolean>;
  /**
   * 按决定精确身份条件写团队决定记录（递增门禁版本），用于分页/Worker 提交与恢复/替换终止在同一记录上争用。
   * 仅当本轮决定仍有效时返回 true；非法团队 ID 返回 false。
   */
  touchTeamTrainingPause: (
    params: DatasetTrainingPauseIdentity & DbWriteOptions
  ) => Promise<boolean>;
  /** 主库读取团队当前仍有效的暂停决定；无决定或非法 ID 返回 undefined。 */
  findTeamTrainingPause: (
    params: { teamId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetTrainingPause | undefined>;
  /**
   * 主库读取团队暂停决定完整状态（含清除后保留的 `version` / `gateVersion`）；无记录或非法 ID 返回 undefined。
   */
  findTeamTrainingPauseState: (
    params: { teamId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetTrainingPauseState | undefined>;
  /** 主库游标扫描仍持有暂停决定的不同团队 ID，供中断恢复（按 status + teamId 升序）。 */
  iterateTrainingPauseTeamIds: () => AsyncGenerator<string>;
  /**
   * 按团队记录版本号条件写（递增 `gateVersion`），供恢复批次在同一事务内与并发新暂停/替换争用同一决定记录。
   * 仅当记录存在且 `version === expectedVersion` 时返回 true；非法团队 ID 返回 false。
   */
  touchTeamTrainingPauseVersion: (
    params: {
      teamId: string;
      version: number;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /**
   * Worker 提交前暂停门禁写锁：确认团队当前无活跃暂停决定后，在同一事务内条件 upsert/递增团队决定记录的 `gateVersion`。
   * 存在活跃暂停或非法团队 ID 返回 false。
   */
  lockTrainingGate: (params: { teamId: string } & DbWriteOptions) => Promise<boolean>;
  /** 按团队主键幂等删除暂停决定记录（含仅保留版本的已清除记录）；返回删除行数，非法团队 ID 返回 0。 */
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};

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

/** `dataset_training_pauses` 内部协调表的 OceanBase（Kysely + mysql2）实现。 */
export class OceanBaseDatasetTrainingPauseRepository
  extends OceanBaseRepositoryBase<
    DatasetTrainingPauseDatabase,
    typeof DatasetTrainingPauseTableName,
    typeof DatasetTrainingPauseSchema
  >
  implements DatasetTrainingPauseRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetTrainingPauseTableName,
      readSchema: DatasetTrainingPauseSchema,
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
      DatasetTrainingPauseSchema
    );
  }

  private mapState(row: DatasetTrainingPauseSelectedRow): DatasetTrainingPauseState {
    return this.parseRow(
      {
        status: row.status,
        pausedAt: row.paused_at,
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

/** 创建 OceanBase 专用团队训练暂停决定协调仓储实例。 */
export const createOceanBaseDatasetTrainingPauseRepository = (
  runtime?: DbRuntime
): DatasetTrainingPauseRepository => new OceanBaseDatasetTrainingPauseRepository(runtime);
