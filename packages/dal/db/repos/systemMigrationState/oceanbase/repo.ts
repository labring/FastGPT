import { sql, type Kysely, type SqlBool } from 'kysely';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { DbConfigurationError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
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

const ISO_DATE_STRING_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

/** 兼容 mysql2 已解析对象与驱动/桩返回的 JSON 文本双态，避免双重 `JSON.parse` 误转标量字符串。 */
const parseJsonColumn = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  if (
    !trimmed.startsWith('{') &&
    !trimmed.startsWith('[') &&
    trimmed !== 'null' &&
    trimmed !== 'true' &&
    trimmed !== 'false'
  ) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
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

const hydrateLastError = (raw: unknown): unknown => {
  const parsed = parseJsonColumn(raw);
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

const hydrateProgress = (raw: unknown): unknown => {
  const parsed = parseJsonColumn(raw);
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

const toValidMicroseconds = (leaseDurationMs: number): number => {
  if (!Number.isFinite(leaseDurationMs)) {
    throw new RangeError(`leaseDurationMs must be a finite number, got ${String(leaseDurationMs)}`);
  }
  return Math.trunc(leaseDurationMs) * 1000;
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

  private mapRow(row: SystemMigrationStateOceanBaseRow) {
    return {
      _id: row._id,
      status: row.status,
      runId: row.run_id,
      heartbeatAt: row.heartbeat_at,
      leaseExpireAt: row.lease_expire_at,
      checkpoint: parseJsonColumn(row.checkpoint),
      progress: hydrateProgress(row.progress),
      result: parseJsonColumn(row.result),
      lastError: hydrateLastError(row.last_error),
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
    const _executor = this.db(tx);
    if (entries.length === 0) {
      return;
    }

    const now = new Date();
    const rows = entries.map(({ id: migrationId, manual }) => ({
      _id: migrationId,
      status: manual ? SystemMigrationStatusEnum.waiting : SystemMigrationStatusEnum.pending,
      created_at: now,
      updated_at: now
    }));

    await this.insertChunked({
      rows,
      ignore: true,
      tx
    });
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
    for (const chunk of this.chunkBatch(targetIds)) {
      const rows = await executor
        .selectFrom(SystemMigrationStateTableName)
        .selectAll()
        .where('_id', 'in', chunk)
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
      .where('_id', '=', migrationId)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return false;
    }

    const parsed = this.parseRow({ status: row.status }, SystemMigrationStateStatusOnlyReadSchema);
    return parsed.status === SystemMigrationStatusEnum.succeeded;
  }

  async getServerTime(): Promise<Date> {
    const executor = this.readDb();
    const res = await sql<{ now: unknown }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(executor);
    return PersistedDateSchema.parse(res.rows[0]?.now);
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
    const durationUs = toValidMicroseconds(leaseDurationMs);
    const expiredStatuses = allowFailed
      ? [SystemMigrationStatusEnum.running, SystemMigrationStatusEnum.failed]
      : [SystemMigrationStatusEnum.running];

    const updateRes = await executor
      .updateTable(SystemMigrationStateTableName)
      .set((eb) => ({
        status: SystemMigrationStatusEnum.running,
        run_id: runId,
        started_at: sql<Date>`COALESCE(${eb.ref('started_at')}, UTC_TIMESTAMP(3))`,
        last_started_at: sql<Date>`UTC_TIMESTAMP(3)`,
        heartbeat_at: sql<Date>`UTC_TIMESTAMP(3)`,
        result: null,
        lease_expire_at: sql<Date>`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${durationUs} MICROSECOND)`,
        updated_at: sql<Date>`UTC_TIMESTAMP(3)`
      }))
      .where('_id', '=', migrationId)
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
        'progress'
      ])
      .where('_id', '=', migrationId)
      .where('run_id', '=', runId)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const rawProgress = parseJsonColumn(row.progress);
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
        checkpoint: parseJsonColumn(row.checkpoint),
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
    const durationUs = toValidMicroseconds(leaseDurationMs);
    const allowedStatuses = allowFailed
      ? [SystemMigrationStatusEnum.running, SystemMigrationStatusEnum.failed]
      : [SystemMigrationStatusEnum.running];

    const res = await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        heartbeat_at: sql<Date>`UTC_TIMESTAMP(3)`,
        lease_expire_at: sql<Date>`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${durationUs} MICROSECOND)`,
        updated_at: sql<Date>`UTC_TIMESTAMP(3)`
      })
      .where('_id', '=', migrationId)
      .where('status', 'in', allowedStatuses)
      .where('run_id', '=', runId)
      .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      .executeTakeFirst();

    return Number(res?.numUpdatedRows ?? 0n) === 1;
  }

  async isLeaseActive({ migrationId, runId, tx }: ActiveSystemMigrationRunInput): Promise<boolean> {
    const executor = this.readDb({ tx });
    const row = await executor
      .selectFrom(SystemMigrationStateTableName)
      .select(['_id'])
      .where('_id', '=', migrationId)
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where('run_id', '=', runId)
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
        checkpoint: JSON.stringify(checkpoint),
        updated_at: new Date()
      })
      .where('_id', '=', migrationId)
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where('run_id', '=', runId)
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
      .where('_id', '=', migrationId)
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where('run_id', '=', runId)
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
    const initialExecutor = this.db(tx);
    const updatedAt = new Date();
    const storedProgress = {
      ...progress,
      updatedAt
    };

    const executeUpdate = async (
      activeTx: DbSession,
      boundExecutor?: Kysely<SystemMigrationStateDatabase>
    ): Promise<boolean> => {
      const txExecutor = boundExecutor ?? this.db(activeTx);
      const lockedRows = await this.selectForUpdate<
        Pick<SystemMigrationStateOceanBaseRow, '_id' | 'progress'>
      >({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(SystemMigrationStateTableName)
            .select(['_id', 'progress'])
            .where('_id', '=', migrationId)
            .where('status', '=', SystemMigrationStatusEnum.running)
            .where('run_id', '=', runId)
            .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
      });

      const locked = lockedRows[0];
      if (locked === undefined) {
        return false;
      }

      const rawProgress = parseJsonColumn(locked.progress);
      const nextProgress = (() => {
        if (!Array.isArray(rawProgress)) {
          return [storedProgress];
        }
        const existingIndex = rawProgress.findIndex(
          (item) => isPlainRecord(item) && item.key === progress.key
        );
        if (existingIndex >= 0) {
          return rawProgress.map((item, idx) => (idx === existingIndex ? storedProgress : item));
        }
        return [...rawProgress, storedProgress];
      })();

      await txExecutor
        .updateTable(SystemMigrationStateTableName)
        .set({
          progress: JSON.stringify(nextProgress),
          updated_at: updatedAt
        })
        .where('_id', '=', migrationId)
        .execute();

      return true;
    };

    if (tx !== undefined) {
      return executeUpdate(tx, initialExecutor);
    }

    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }
    return runInTransaction((activeTx) => executeUpdate(activeTx), {
      dialect: 'oceanbase',
      datasource: this.datasource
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
        result: hasResult ? JSON.stringify(migrationResult) : null,
        completed_at: completedAt,
        updated_at: completedAt,
        lease_expire_at: null,
        run_id: null,
        last_error: null
      })
      .where('_id', '=', migrationId)
      .where('status', '=', SystemMigrationStatusEnum.running)
      .where('run_id', '=', runId)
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
      Pick<SystemMigrationStateOceanBaseRow, '_id' | 'progress'>
    >({
      tx,
      skipLocked: false,
      buildQuery: (db) =>
        db
          .selectFrom(SystemMigrationStateTableName)
          .select(['_id', 'progress'])
          .where('_id', '=', migrationId)
          .where('status', '=', SystemMigrationStatusEnum.running)
          .where('run_id', '=', runId)
          .where(sql<SqlBool>`${sql.ref('lease_expire_at')} > UTC_TIMESTAMP(3)`)
    });

    const locked = lockedRows[0];
    if (locked === undefined) {
      return false;
    }

    const failedStageKeySet = new Set(failedStageKeys);
    const rawProgress = parseJsonColumn(locked.progress);
    const isArrayProgress = Array.isArray(rawProgress);
    const nextProgressList: unknown[] = isArrayProgress ? [...rawProgress] : [];

    const updateExistingStage = (targetKey: string, includeError: boolean): boolean => {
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
      return true;
    };

    if (stageKey && !failedStageKeySet.has(stageKey)) {
      updateExistingStage(stageKey, true);
    }

    let appended = false;
    for (const failedStageKey of failedStageKeySet) {
      const includeError = failedStageKey === stageKey;
      if (!updateExistingStage(failedStageKey, includeError)) {
        appended = true;
        nextProgressList.push({
          key: failedStageKey,
          status: SystemMigrationStatusEnum.failed,
          ...(includeError ? { error: lastError } : {}),
          updatedAt: now
        });
      }
    }

    const serializedProgress =
      isArrayProgress || appended ? JSON.stringify(nextProgressList) : null;

    await executor
      .updateTable(SystemMigrationStateTableName)
      .set({
        status: SystemMigrationStatusEnum.failed,
        last_error: JSON.stringify(lastError),
        progress: serializedProgress,
        updated_at: now
      })
      .where('_id', '=', migrationId)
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
      .where('_id', '=', migrationId)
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
      .where('_id', '=', migrationId)
      .where('status', '=', SystemMigrationStatusEnum.waiting)
      .executeTakeFirst();

    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n) === 1;
  }
}
