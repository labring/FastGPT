import { sql, type SqlBool } from 'kysely';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { DbConfigurationError } from '../../../errors';
import {
  decodeOceanBaseThreeStateJson,
  OceanBaseRepositoryBase,
  sqlOceanBaseBinary,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  utcTimestampOffsetExpr
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  SystemMigrationClaimedLeaseReadSchema,
  SystemMigrationStateReadSchema,
  SystemMigrationStateStatusOnlyReadSchema,
  type ActiveSystemMigrationRunInput,
  type ClaimSystemMigrationLeaseInput,
  type IsSystemMigrationSucceededInput,
  type MarkSystemMigrationFailedInput,
  type MarkSystemMigrationSucceededInput,
  type RenewSystemMigrationLeaseInput,
  type SaveSystemMigrationCheckpointInput,
  type SaveSystemMigrationStageProgressInput,
  type SystemMigrationClaimedLeaseDTO,
  type SystemMigrationStateDTO,
  type SystemMigrationStateEnsureEntry,
  type SystemMigrationStateRepository,
  type TouchSystemMigrationRunInput
} from '../repo.type';
import {
  SystemMigrationStateTableName,
  type SystemMigrationStateDatabase,
  type SystemMigrationStateOceanBaseRow
} from './table';

const exactIdMatch = (migrationId: string) =>
  sql<SqlBool>`${sql.ref('_id')} = ${sqlOceanBaseUtf8Bin(migrationId)} AND CAST(${sql.ref('_id')} AS BINARY) = ${sqlOceanBaseBinary(migrationId)}`;

const exactRunIdMatch = (runId: string) =>
  sql<SqlBool>`${sql.ref('run_id')} = ${sqlOceanBaseUtf8Bin(runId)} AND CAST(${sql.ref('run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`;

const ISO_DATE_STRING_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

const SYSTEM_MIGRATION_STATE_SELECT = [
  '_id',
  'status',
  'run_id',
  'heartbeat_at',
  'lease_expire_at',
  'checkpoint',
  'progress',
  'result',
  'last_error',
  'started_at',
  'last_started_at',
  'completed_at',
  'created_at',
  'updated_at',
  sql<unknown>`JSON_TYPE(checkpoint)`.as('checkpoint_json_type'),
  sql<unknown>`JSON_TYPE(progress)`.as('progress_json_type'),
  sql<unknown>`JSON_TYPE(result)`.as('result_json_type'),
  sql<unknown>`JSON_TYPE(last_error)`.as('last_error_json_type')
] as const;

type SystemMigrationStateSelectedRow = SystemMigrationStateOceanBaseRow & {
  checkpoint_json_type: unknown;
  progress_json_type: unknown;
  result_json_type: unknown;
  last_error_json_type: unknown;
};

/** 仅将 JSON 序列化产生的标准 ISO-8601 时间戳还原为 JS `Date`，保留非法字符串以便 Zod Fail-Fast 检出。 */
const hydrateJsonIsoDate = (value: unknown): unknown => {
  if (value instanceof Date || typeof value !== 'string') {
    return value;
  }
  if (!ISO_DATE_STRING_RE.test(value)) {
    return value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed;
};

const hydrateLastError = (parsed: unknown): unknown => {
  if (!isPlainRecord(parsed)) {
    return parsed;
  }
  return {
    ...parsed,
    ...(Object.hasOwn(parsed, 'createdAt')
      ? { createdAt: hydrateJsonIsoDate(parsed.createdAt) }
      : {})
  };
};

const hydrateProgress = (parsed: unknown): unknown => {
  if (!Array.isArray(parsed)) {
    return parsed;
  }
  return parsed.map((item) => {
    if (!isPlainRecord(item)) {
      return item;
    }
    return {
      ...item,
      ...(Object.hasOwn(item, 'updatedAt')
        ? { updatedAt: hydrateJsonIsoDate(item.updatedAt) }
        : {}),
      ...(Object.hasOwn(item, 'error') ? { error: hydrateLastError(item.error) } : {})
    };
  });
};

/** 系统升级任务状态 OceanBase（Kysely + mysql2）仓储实现。 */
export class OceanBaseSystemMigrationStateRepository
  extends OceanBaseRepositoryBase<
    SystemMigrationStateDatabase,
    typeof SystemMigrationStateTableName,
    typeof SystemMigrationStateReadSchema
  >
  implements SystemMigrationStateRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: SystemMigrationStateTableName,
      readSchema: SystemMigrationStateReadSchema,
      runtime
    });
  }

  private mapRow(row: SystemMigrationStateSelectedRow) {
    return {
      _id: row._id,
      status: row.status,
      runId: row.run_id,
      heartbeatAt: row.heartbeat_at,
      leaseExpireAt: row.lease_expire_at,
      checkpoint: decodeOceanBaseThreeStateJson(row.checkpoint, row.checkpoint_json_type),
      progress: hydrateProgress(
        decodeOceanBaseThreeStateJson(row.progress, row.progress_json_type)
      ),
      result: decodeOceanBaseThreeStateJson(row.result, row.result_json_type),
      lastError: hydrateLastError(
        decodeOceanBaseThreeStateJson(row.last_error, row.last_error_json_type)
      ),
      startedAt: row.started_at,
      lastStartedAt: row.last_started_at,
      completedAt: row.completed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async ensureStates({
    entries,
    tx
  }: {
    entries: readonly SystemMigrationStateEnsureEntry[];
    tx?: DbSession;
  }): Promise<void> {
    const executor = this.db(tx);
    if (entries.length === 0) {
      return;
    }

    const now = new Date();
    const rows = entries.map(({ id: migrationId, manual }) => ({
      _id: sqlOceanBaseUtf8Bin(migrationId),
      status: manual ? SystemMigrationStatusEnum.waiting : SystemMigrationStatusEnum.pending,
      created_at: now,
      updated_at: now
    }));

    // 使用 ON DUPLICATE KEY UPDATE 保持幂等且不覆盖既有状态，同时保留严格模式长度/类型校验（避免 INSERT IGNORE 静默截断）。
    for (const chunk of this.chunkBatch(rows)) {
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(SystemMigrationStateTableName)
            .values(chunk)
            .onDuplicateKeyUpdate({
              status: sql`${sql.ref('status')}`
            })
            .execute(),
        { table: SystemMigrationStateTableName }
      );
    }
  }

  async findByIds({
    migrationIds,
    tx
  }: {
    migrationIds: readonly string[];
    tx?: DbSession;
  }): Promise<SystemMigrationStateDTO[]> {
    const executor = this.readDb({ tx });
    const targetIds = dedupeNonEmptyStrings(migrationIds);
    if (targetIds.length === 0) {
      return [];
    }

    const results: SystemMigrationStateDTO[] = [];
    for (const chunk of this.chunkBatch(targetIds, 400)) {
      const rows = await executor
        .selectFrom(SystemMigrationStateTableName)
        .select(SYSTEM_MIGRATION_STATE_SELECT)
        .where(sql<SqlBool>`${sql.ref('_id')} IN (${sql.join(chunk.map(sqlOceanBaseUtf8Bin))})`)
        .where(
          sql<SqlBool>`CAST(${sql.ref('_id')} AS BINARY) IN (${sql.join(
            chunk.map(sqlOceanBaseBinary)
          )})`
        )
        .execute();
      for (const row of rows) {
        results.push(this.parseRow(this.mapRow(row)));
      }
    }
    return results;
  }

  async isSucceeded({
    migrationId,
    tx,
    useReadReplica
  }: IsSystemMigrationSucceededInput): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const row = await executor
      .selectFrom(SystemMigrationStateTableName)
      .select(['status'])
      .where(exactIdMatch(migrationId))
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return false;
    }

    const parsed = this.parseRow({ status: row.status }, SystemMigrationStateStatusOnlyReadSchema);
    return parsed.status === SystemMigrationStatusEnum.succeeded;
  }

  override getServerTime(): Promise<Date> {
    return super.getServerTime();
  }

  async claimLease({
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed = false,
    allowSucceeded = false,
    allowWaiting = false,
    tx
  }: ClaimSystemMigrationLeaseInput): Promise<SystemMigrationClaimedLeaseDTO | null> {
    const executor = this.db(tx);
    const leaseExpireAtExpr = utcTimestampOffsetExpr(leaseDurationMs, 'add');
    const expiredStatuses = allowFailed
      ? [SystemMigrationStatusEnum.running, SystemMigrationStatusEnum.failed]
      : [SystemMigrationStatusEnum.running];

    const updateRes = await executor
      .updateTable(SystemMigrationStateTableName)
      .set((eb) => ({
        status: SystemMigrationStatusEnum.running,
        run_id: sqlOceanBaseUtf8Bin(runId),
        started_at: sql<Date>`COALESCE(${eb.ref('started_at')}, UTC_TIMESTAMP(3))`,
        last_started_at: sql<Date>`UTC_TIMESTAMP(3)`,
        heartbeat_at: sql<Date>`UTC_TIMESTAMP(3)`,
        result: null,
        lease_expire_at: leaseExpireAtExpr,
        updated_at: sql<Date>`UTC_TIMESTAMP(3)`
      }))
      .where(exactIdMatch(migrationId))
      .where((eb) =>
        eb.or([
          eb('status', '=', SystemMigrationStatusEnum.pending),
          eb.and([
            eb('status', 'in', expiredStatuses),
            eb.or([
              eb('lease_expire_at', 'is', null),
              sql<SqlBool>`${eb.ref('lease_expire_at')} <= UTC_TIMESTAMP(3)`
            ])
          ]),
          ...(allowSucceeded ? [eb('status', '=', SystemMigrationStatusEnum.succeeded)] : []),
          ...(allowWaiting ? [eb('status', '=', SystemMigrationStatusEnum.waiting)] : [])
        ])
      )
      .executeTakeFirst();

    if (Number(updateRes?.numUpdatedRows ?? 0n) !== 1) {
      return null;
    }

    const row = await executor
      .selectFrom(SystemMigrationStateTableName)
      .select([
        '_id',
        'status',
        'run_id',
        'heartbeat_at',
        'lease_expire_at',
        'last_started_at',
        'checkpoint',
        'progress',
        sql<unknown>`JSON_TYPE(checkpoint)`.as('checkpoint_json_type'),
        sql<unknown>`JSON_TYPE(progress)`.as('progress_json_type')
      ])
      .where(exactIdMatch(migrationId))
      .where(exactRunIdMatch(runId))
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const rawProgress = decodeOceanBaseThreeStateJson(row.progress, row.progress_json_type);
    const projectedProgress = Array.isArray(rawProgress)
      ? rawProgress.map((item) =>
          isPlainRecord(item) ? { key: item.key, status: item.status } : item
        )
      : rawProgress;

    return this.parseNullable(
      {
        _id: row._id,
        status: row.status,
        runId: row.run_id,
        heartbeatAt: row.heartbeat_at,
        leaseExpireAt: row.lease_expire_at,
        lastStartedAt: row.last_started_at,
        checkpoint: decodeOceanBaseThreeStateJson(row.checkpoint, row.checkpoint_json_type),
        progress: projectedProgress
      },
      SystemMigrationClaimedLeaseReadSchema
    );
  }

  async renewLease({
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed = false,
    tx
  }: RenewSystemMigrationLeaseInput): Promise<boolean> {
    const executor = this.db(tx);
    const leaseExpireAtExpr = utcTimestampOffsetExpr(leaseDurationMs, 'add');
    const allowedStatuses = allowFailed
      ? [SystemMigrationStatusEnum.running, SystemMigrationStatusEnum.failed]
      : [SystemMigrationStatusEnum.running];

    const res = await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        heartbeat_at: sql<Date>`UTC_TIMESTAMP(3)`,
        lease_expire_at: leaseExpireAtExpr,
        updated_at: sql<Date>`UTC_TIMESTAMP(3)`
      })
      .where(exactIdMatch(migrationId))
      .where('status', 'in', allowedStatuses)
      .where(exactRunIdMatch(runId))
      .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      .executeTakeFirst();

    return Number(res?.numUpdatedRows ?? 0n) === 1;
  }

  async isLeaseActive({ migrationId, runId, tx }: ActiveSystemMigrationRunInput): Promise<boolean> {
    const executor = this.readDb({ tx });
    const row = await executor
      .selectFrom(SystemMigrationStateTableName)
      .select(['_id'])
      .where(exactIdMatch(migrationId))
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where(exactRunIdMatch(runId))
      .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async saveCheckpoint({
    migrationId,
    runId,
    checkpoint,
    tx
  }: SaveSystemMigrationCheckpointInput): Promise<boolean> {
    const executor = this.db(tx);
    const res = await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        checkpoint: sqlOceanBaseJson(checkpoint),
        updated_at: new Date()
      })
      .where(exactIdMatch(migrationId))
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where(exactRunIdMatch(runId))
      .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      .executeTakeFirst();

    return Number(res?.numUpdatedRows ?? 0n) === 1;
  }

  async touchActiveRun({
    migrationId,
    runId,
    now = new Date(),
    tx
  }: TouchSystemMigrationRunInput): Promise<boolean> {
    const executor = this.db(tx);
    const res = await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        updated_at: now
      })
      .where(exactIdMatch(migrationId))
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where(exactRunIdMatch(runId))
      .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      .executeTakeFirst();

    return Number(res?.numUpdatedRows ?? 0n) === 1;
  }

  async saveStageProgress({
    migrationId,
    runId,
    progress,
    tx
  }: SaveSystemMigrationStageProgressInput): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const updatedAt = new Date();
    const storedProgress = {
      ...progress,
      updatedAt
    };

    return writeTx.run(async (txExecutor, activeTx) => {
      const lockedRows = await this.selectForUpdate<
        Pick<SystemMigrationStateOceanBaseRow, '_id' | 'progress'> & {
          progress_json_type: unknown;
        }
      >({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(SystemMigrationStateTableName)
            .select(['_id', 'progress', sql<unknown>`JSON_TYPE(progress)`.as('progress_json_type')])
            .where(exactIdMatch(migrationId))
            .where('status', '=', SystemMigrationStatusEnum.running)
            .where(exactRunIdMatch(runId))
            .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      });

      const locked = lockedRows[0];
      if (locked === undefined) {
        return false;
      }

      const rawProgress = decodeOceanBaseThreeStateJson(locked.progress, locked.progress_json_type);
      let nextProgress: unknown[];
      if (rawProgress === undefined || rawProgress === null) {
        nextProgress = [storedProgress];
      } else if (Array.isArray(rawProgress)) {
        const existingIndex = rawProgress.findIndex(
          (item) => isPlainRecord(item) && item.key === progress.key
        );
        nextProgress =
          existingIndex >= 0
            ? rawProgress.map((item, idx) => (idx === existingIndex ? storedProgress : item))
            : [...rawProgress, storedProgress];
      } else {
        // 历史单对象/标量等异常形态：不静默覆盖原值，交由读出口暴露损坏并保留原快照。
        return false;
      }

      await txExecutor
        .updateTable(SystemMigrationStateTableName)
        .set({
          progress: sqlOceanBaseJson(nextProgress),
          updated_at: updatedAt
        })
        .where(exactIdMatch(migrationId))
        .execute();

      return true;
    });
  }

  async markSucceeded({
    migrationId,
    runId,
    result: migrationResult,
    tx
  }: MarkSystemMigrationSucceededInput): Promise<boolean> {
    const executor = this.db(tx);
    const completedAt = new Date();
    const hasResult = migrationResult !== undefined;

    const res = await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        status: SystemMigrationStatusEnum.succeeded,
        result: hasResult ? sqlOceanBaseJson(migrationResult) : null,
        completed_at: completedAt,
        updated_at: completedAt,
        lease_expire_at: null,
        run_id: null,
        last_error: null
      })
      .where(exactIdMatch(migrationId))
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where(exactRunIdMatch(runId))
      .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      .executeTakeFirst();

    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n) === 1;
  }

  async markFailed({
    migrationId,
    runId,
    stageKey,
    lastError,
    failedStageKeys = [],
    now = new Date(),
    tx
  }: MarkSystemMigrationFailedInput): Promise<boolean> {
    const executor = this.db(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'SystemMigrationStateRepository.markFailed requires an active transaction'
      );
    }

    const lockedRows = await this.selectForUpdate<
      Pick<SystemMigrationStateOceanBaseRow, '_id' | 'progress'> & {
        progress_json_type: unknown;
      }
    >({
      tx,
      skipLocked: false,
      buildQuery: (db) =>
        db
          .selectFrom(SystemMigrationStateTableName)
          .select(['_id', 'progress', sql<unknown>`JSON_TYPE(progress)`.as('progress_json_type')])
          .where(exactIdMatch(migrationId))
          .where('status', '=', SystemMigrationStatusEnum.running)
          .where(exactRunIdMatch(runId))
          .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
    });

    const locked = lockedRows[0];
    if (locked === undefined) {
      return false;
    }

    const failedStageKeySet = new Set(failedStageKeys);
    const rawProgress = decodeOceanBaseThreeStateJson(locked.progress, locked.progress_json_type);
    const nextProgressList: unknown[] | null = Array.isArray(rawProgress)
      ? [...rawProgress]
      : rawProgress === undefined || rawProgress === null
        ? []
        : null;
    let progressChanged = false;

    const updateExistingStage = (targetKey: string, includeError: boolean): boolean => {
      if (nextProgressList === null) {
        return false;
      }
      const idx = nextProgressList.findIndex(
        (item) => isPlainRecord(item) && item.key === targetKey
      );
      if (idx < 0) {
        return false;
      }
      const existingItem = nextProgressList[idx];
      if (!isPlainRecord(existingItem)) {
        return false;
      }
      nextProgressList[idx] = {
        ...existingItem,
        status: SystemMigrationStatusEnum.failed,
        ...(includeError ? { error: lastError } : {}),
        updatedAt: now
      };
      progressChanged = true;
      return true;
    };

    if (stageKey && !failedStageKeySet.has(stageKey)) {
      updateExistingStage(stageKey, true);
    }

    for (const failedStageKey of failedStageKeySet) {
      const includeError = failedStageKey === stageKey;
      if (!updateExistingStage(failedStageKey, includeError)) {
        if (nextProgressList === null) {
          // 异常非数组 progress 保持原值，不追加也不清空。
          continue;
        }
        nextProgressList.push({
          key: failedStageKey,
          status: SystemMigrationStatusEnum.failed,
          ...(includeError ? { error: lastError } : {}),
          updatedAt: now
        });
        progressChanged = true;
      }
    }

    await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        status: SystemMigrationStatusEnum.failed,
        last_error: sqlOceanBaseJson(lastError),
        ...(progressChanged && nextProgressList !== null
          ? { progress: sqlOceanBaseJson(nextProgressList) }
          : {}),
        updated_at: now
      })
      .where(exactIdMatch(migrationId))
      .execute();

    return true;
  }

  async resetFailed({
    migrationId,
    tx
  }: {
    migrationId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const res = await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        status: SystemMigrationStatusEnum.pending,
        updated_at: new Date(),
        run_id: null,
        heartbeat_at: null,
        lease_expire_at: null
      })
      .where(exactIdMatch(migrationId))
      .where('status', '=', SystemMigrationStatusEnum.failed)
      .executeTakeFirst();

    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n) === 1;
  }

  async enqueueManual({
    migrationId,
    tx
  }: {
    migrationId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const res = await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        status: SystemMigrationStatusEnum.pending,
        updated_at: sql<Date>`UTC_TIMESTAMP(3)`
      })
      .where(exactIdMatch(migrationId))
      .where('status', '=', SystemMigrationStatusEnum.waiting)
      .executeTakeFirst();

    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n) === 1;
  }
}
