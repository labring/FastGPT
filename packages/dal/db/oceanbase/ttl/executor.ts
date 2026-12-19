import { sql, type Kysely } from 'kysely';
import z from 'zod';
import type { RedisLeaseContext } from '../../../redis/caches/lease';
import { PersistedDateSchema } from '../../parse';
import type { DbDatasource, DbLogger } from '../../types';
import {
  DEFAULT_OCEANBASE_TTL_BATCH_PAUSE_MS,
  DEFAULT_OCEANBASE_TTL_BATCH_SIZE,
  DEFAULT_OCEANBASE_TTL_MAX_BATCHES_PER_RUN,
  DEFAULT_OCEANBASE_TTL_MAX_DURATION_MS,
  MAX_OCEANBASE_TTL_BATCH_SIZE,
  OceanBaseTtlError,
  validateOceanBaseTtlPolicy,
  type OceanBaseTtlChildTable,
  type OceanBaseTtlPolicy,
  type OceanBaseTtlRunDefaults,
  type OceanBaseTtlTableRunReport
} from './types';

const MS_PER_HOUR = 3_600_000;
const MAX_ERROR_CAUSE_DEPTH = 4;

const ServerUtcNowRowSchema = z.object({
  now_utc: PersistedDateSchema
});

const TtlCursorRowSchema = z.object({
  _ttl_id: z.string().min(1),
  _ttl_time: PersistedDateSchema
});

type TtlCursor = {
  time: Date;
  id: string;
};

type DynamicDb = Kysely<any>;

export type RunOceanBaseTtlPolicyOptions = {
  db: DynamicDb;
  policy: OceanBaseTtlPolicy;
  physicalDatasource: DbDatasource;
  /** 可选基准时间；缺省读取 OceanBase 服务端 `UTC_TIMESTAMP(3)` 防多节点时钟漂移。 */
  now?: Date;
  defaults?: OceanBaseTtlRunDefaults;
  lease?: Pick<RedisLeaseContext, 'signal' | 'assertValid'>;
  signal?: AbortSignal;
  logger?: Pick<DbLogger, 'info' | 'warn' | 'error'>;
};

const isOceanBaseTableNotFoundError = (error: unknown): boolean => {
  const visited = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== 'object' ||
      visited.has(current)
    ) {
      return false;
    }
    visited.add(current);

    if ('code' in current && current.code === 'ER_NO_SUCH_TABLE') {
      return true;
    }
    if ('errno' in current && current.errno === 1146) {
      return true;
    }
    current = 'cause' in current ? current.cause : undefined;
  }

  return false;
};

const assertValidRuntimeLimit = ({
  value,
  label,
  min,
  max,
  policy
}: {
  value: number;
  label: string;
  min: number;
  max?: number;
  policy: OceanBaseTtlPolicy;
}): number => {
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const rangeDesc = max !== undefined ? `[${min}, ${max}]` : `>= ${min}`;
    throw new OceanBaseTtlError({
      reason: 'invalid_policy',
      policyId: policy.id,
      table: policy.table,
      datasource: policy.datasource,
      message: `OceanBase TTL ${label} must be an integer ${rangeDesc}, received ${String(value)}`
    });
  }
  return value;
};

const sleepWithAbort = ({
  ms,
  signals
}: {
  ms: number;
  signals: readonly (AbortSignal | undefined)[];
}): Promise<boolean> => {
  if (ms <= 0) {
    return Promise.resolve(signals.some((signal) => signal?.aborted));
  }
  if (signals.some((signal) => signal?.aborted)) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    const activeSignals = signals.filter((signal): signal is AbortSignal => signal !== undefined);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      for (const signal of activeSignals) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (aborted: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(aborted);
    };

    const onAbort = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    timer.unref?.();

    for (const signal of activeSignals) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
};

const readPrimitiveColumnValue = (
  row: unknown,
  column: string
): string | number | bigint | null => {
  if (row === null || row === undefined || typeof row !== 'object' || !(column in row)) {
    return null;
  }
  const value = Reflect.get(row, column);
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  return null;
};

/** 读取 OceanBase 服务端 `UTC_TIMESTAMP(3)`，保证多实例过期判定共用同一权威时钟。 */
export const readOceanBaseServerUtcNow = async (db: DynamicDb): Promise<Date> => {
  const result = await sql`SELECT UTC_TIMESTAMP(3) AS now_utc`.execute(db);
  const parsed = ServerUtcNowRowSchema.safeParse(result.rows[0]);
  if (!parsed.success) {
    throw new OceanBaseTtlError({
      reason: 'execution_failed',
      message: 'Failed to read OceanBase server UTC_TIMESTAMP(3)',
      cause: parsed.error
    });
  }
  return parsed.data.now_utc;
};

const resolvePolicyCutoff = async ({
  db,
  policy,
  now
}: {
  db: DynamicDb;
  policy: OceanBaseTtlPolicy;
  now?: Date;
}): Promise<Date | null> => {
  const getReferenceTime = async (): Promise<Date> => {
    if (now !== undefined) {
      if (Number.isNaN(now.getTime())) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Invalid reference timestamp passed to OceanBase TTL policy "${policy.id}"`
        });
      }
      return now;
    }
    return readOceanBaseServerUtcNow(db);
  };

  switch (policy.retention.mode) {
    case 'deadline': {
      const referenceTime = await getReferenceTime();
      const graceMs = policy.retention.graceMs ?? 0;
      const cutoffMs = referenceTime.getTime() - graceMs;
      if (!Number.isFinite(cutoffMs)) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Computed invalid cutoff for OceanBase TTL policy "${policy.id}"`
        });
      }
      return new Date(cutoffMs);
    }
    case 'fixed_retention': {
      const referenceTime = await getReferenceTime();
      const cutoffMs = referenceTime.getTime() - policy.retention.retentionMs;
      if (!Number.isFinite(cutoffMs)) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Computed invalid cutoff for OceanBase TTL policy "${policy.id}"`
        });
      }
      return new Date(cutoffMs);
    }
    case 'dynamic_retention_hours': {
      const rawHours = await policy.retention.resolveRetentionHours();
      const effectiveHours =
        rawHours === undefined ? policy.retention.defaultRetentionHours : rawHours;

      // 显式返回 null/undefined/0 表示关闭 TTL 清理，直接短路避免触发无效查库与时钟读取。
      if (effectiveHours === null || effectiveHours === undefined || effectiveHours === 0) {
        return null;
      }
      if (
        typeof effectiveHours !== 'number' ||
        !Number.isFinite(effectiveHours) ||
        effectiveHours < 0
      ) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Dynamic retentionHours for OceanBase TTL policy "${policy.id}" must be null, undefined, or a finite number >= 0, received ${String(effectiveHours)}`
        });
      }

      const retentionMs = Math.round(effectiveHours * MS_PER_HOUR);
      if (!Number.isSafeInteger(retentionMs) || retentionMs < 0) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Dynamic retentionHours overflows safe millisecond range for OceanBase TTL policy "${policy.id}"`
        });
      }
      const referenceTime = await getReferenceTime();
      const cutoffMs = referenceTime.getTime() - retentionMs;
      if (!Number.isFinite(cutoffMs)) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Computed invalid cutoff for OceanBase TTL policy "${policy.id}"`
        });
      }
      return new Date(cutoffMs);
    }
  }
};

const selectExpiredBatch = async ({
  db,
  policy,
  idColumn,
  cutoff,
  cursor,
  batchSize
}: {
  db: DynamicDb;
  policy: OceanBaseTtlPolicy;
  idColumn: string;
  cutoff: Date;
  cursor?: TtlCursor;
  batchSize: number;
}): Promise<Array<{ id: string; time: Date }>> => {
  const tableRef = sql.table(policy.table);
  const idRef = sql.ref(idColumn);
  const timeRef = sql.ref(policy.timeColumn);

  // 续批查询显式附带 [cursor.time, cutoff] 闭区间下界，确保优化器命中 (time_col, id_col) 复合索引范围扫描。
  const query =
    cursor === undefined
      ? sql`SELECT ${idRef} AS \`_ttl_id\`, ${timeRef} AS \`_ttl_time\` FROM ${tableRef} WHERE ${timeRef} <= ${cutoff} ORDER BY ${timeRef} ASC, ${idRef} ASC LIMIT ${batchSize}`
      : sql`SELECT ${idRef} AS \`_ttl_id\`, ${timeRef} AS \`_ttl_time\` FROM ${tableRef} WHERE ${timeRef} >= ${cursor.time} AND ${timeRef} <= ${cutoff} AND (${timeRef} > ${cursor.time} OR ${idRef} > ${cursor.id}) ORDER BY ${timeRef} ASC, ${idRef} ASC LIMIT ${batchSize}`;

  const result = await query.execute(db);
  const parsedRows: Array<{ id: string; time: Date }> = [];

  for (const rawRow of result.rows) {
    const parsed = TtlCursorRowSchema.safeParse(rawRow);
    if (!parsed.success) {
      throw new OceanBaseTtlError({
        reason: 'execution_failed',
        policyId: policy.id,
        table: policy.table,
        datasource: policy.datasource,
        message: `Unexpected TTL cursor row shape while scanning "${policy.table}"`,
        cause: parsed.error
      });
    }
    parsedRows.push({
      id: parsed.data._ttl_id,
      time: parsed.data._ttl_time
    });
  }

  return parsedRows;
};

const deleteBatchWithChildren = async ({
  db,
  policy,
  idColumn,
  candidateIds,
  cutoff,
  childTables,
  lease
}: {
  db: DynamicDb;
  policy: OceanBaseTtlPolicy;
  idColumn: string;
  candidateIds: readonly string[];
  cutoff: Date;
  childTables: readonly OceanBaseTtlChildTable[];
  lease?: Pick<RedisLeaseContext, 'signal' | 'assertValid'>;
}): Promise<{ parentDeleted: number; childDeleted: number }> => {
  const parentSelectColumns = Array.from(
    new Set([idColumn, ...childTables.map((child) => child.parentColumn ?? idColumn)])
  );

  // 短事务内先加行锁并复核 timeColumn <= cutoff，防止误删并发续期父行及其关联子行。
  return db.transaction().execute(async (trx) => {
    lease?.assertValid();

    const lockedRows = await trx
      .selectFrom(policy.table)
      .select(parentSelectColumns)
      .where(idColumn, 'in', [...candidateIds])
      .where(policy.timeColumn, '<=', cutoff)
      .forUpdate()
      .execute();

    if (lockedRows.length === 0) {
      return { parentDeleted: 0, childDeleted: 0 };
    }

    const lockedIds: Array<string | number | bigint> = [];
    for (const row of lockedRows) {
      const value = readPrimitiveColumnValue(row, idColumn);
      if (value !== null) {
        lockedIds.push(value);
      }
    }
    if (lockedIds.length === 0) {
      return { parentDeleted: 0, childDeleted: 0 };
    }

    let childDeleted = 0;
    for (const child of childTables) {
      lease?.assertValid();
      const parentColumn = child.parentColumn ?? idColumn;
      const seenKeys = new Set<string | number | bigint>();
      for (const row of lockedRows) {
        const keyValue = readPrimitiveColumnValue(row, parentColumn);
        if (keyValue !== null) {
          seenKeys.add(keyValue);
        }
      }
      if (seenKeys.size === 0) {
        continue;
      }

      const childDeleteResult = await trx
        .deleteFrom(child.table)
        .where(child.foreignKeyColumn, 'in', Array.from(seenKeys))
        .executeTakeFirst();
      childDeleted += Number(childDeleteResult?.numDeletedRows ?? 0n);
    }

    lease?.assertValid();
    const parentDeleteResult = await trx
      .deleteFrom(policy.table)
      .where(idColumn, 'in', lockedIds)
      .executeTakeFirst();

    return {
      parentDeleted: Number(parentDeleteResult?.numDeletedRows ?? 0n),
      childDeleted
    };
  });
};

/**
 * 执行单张 OceanBase 表的 `(time_col, id_col)` 有界游标分批 TTL 清理。
 *
 * - 支持 `deadline`、`fixed_retention` 与 `dynamic_retention_hours` 三类保留策略；
 * - 删除条件始终二次校验 `time_col <= cutoff`，避免并发续期行在扫描与删除间隙被误删；
 * - 配置 `childTables` 时在单批短事务内先锁父表复核过期、再删子表、最后删父表。
 */
export const runOceanBaseTtlPolicy = async ({
  db,
  policy,
  physicalDatasource,
  now,
  defaults,
  lease,
  signal,
  logger
}: RunOceanBaseTtlPolicyOptions): Promise<OceanBaseTtlTableRunReport> => {
  validateOceanBaseTtlPolicy(policy);

  const startedAt = Date.now();
  const idColumn = policy.idColumn ?? '_id';
  const batchSize = assertValidRuntimeLimit({
    value: policy.batchSize ?? defaults?.batchSize ?? DEFAULT_OCEANBASE_TTL_BATCH_SIZE,
    label: 'batchSize',
    min: 1,
    max: MAX_OCEANBASE_TTL_BATCH_SIZE,
    policy
  });
  const maxBatchesPerRun = assertValidRuntimeLimit({
    value:
      policy.maxBatchesPerRun ??
      defaults?.maxBatchesPerRun ??
      DEFAULT_OCEANBASE_TTL_MAX_BATCHES_PER_RUN,
    label: 'maxBatchesPerRun',
    min: 1,
    policy
  });
  const maxDurationMs = assertValidRuntimeLimit({
    value: policy.maxDurationMs ?? defaults?.maxDurationMs ?? DEFAULT_OCEANBASE_TTL_MAX_DURATION_MS,
    label: 'maxDurationMs',
    min: 1,
    policy
  });
  const batchPauseMs = assertValidRuntimeLimit({
    value: policy.batchPauseMs ?? defaults?.batchPauseMs ?? DEFAULT_OCEANBASE_TTL_BATCH_PAUSE_MS,
    label: 'batchPauseMs',
    min: 0,
    policy
  });

  lease?.assertValid();
  const cutoff = await resolvePolicyCutoff({ db, policy, now });
  if (cutoff === null) {
    return {
      id: policy.id,
      table: policy.table,
      datasource: policy.datasource,
      physicalDatasource,
      status: 'skipped_disabled',
      cutoff: null,
      scannedRows: 0,
      deletedRows: 0,
      childDeletedRows: 0,
      batchesExecuted: 0,
      reachedBatchLimit: false,
      durationMs: Date.now() - startedAt
    };
  }

  let cursor: TtlCursor | undefined;
  let scannedRows = 0;
  let deletedRows = 0;
  let childDeletedRows = 0;
  let batchesExecuted = 0;
  let reachedBatchLimit = false;

  while (true) {
    lease?.assertValid();
    if (signal?.aborted) {
      reachedBatchLimit = true;
      break;
    }
    if (
      batchesExecuted >= maxBatchesPerRun ||
      (batchesExecuted > 0 && Date.now() - startedAt >= maxDurationMs)
    ) {
      reachedBatchLimit = true;
      break;
    }

    let rows: Array<{ id: string; time: Date }>;
    try {
      rows = await selectExpiredBatch({
        db,
        policy,
        idColumn,
        cutoff,
        cursor,
        batchSize
      });
    } catch (error) {
      if (batchesExecuted === 0 && isOceanBaseTableNotFoundError(error)) {
        logger?.warn('Skipping OceanBase TTL cleanup because table does not exist yet', {
          policyId: policy.id,
          table: policy.table,
          datasource: physicalDatasource
        });
        return {
          id: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          physicalDatasource,
          status: 'skipped_missing_table',
          cutoff,
          scannedRows: 0,
          deletedRows: 0,
          childDeletedRows: 0,
          batchesExecuted: 0,
          reachedBatchLimit: false,
          durationMs: Date.now() - startedAt
        };
      }
      throw error;
    }

    if (rows.length === 0) {
      break;
    }

    scannedRows += rows.length;
    const candidateIds = Array.from(new Set(rows.map((row) => row.id)));

    lease?.assertValid();
    if (candidateIds.length > 0) {
      if (policy.childTables !== undefined && policy.childTables.length > 0) {
        const deleted = await deleteBatchWithChildren({
          db,
          policy,
          idColumn,
          candidateIds,
          cutoff,
          childTables: policy.childTables,
          lease
        });
        deletedRows += deleted.parentDeleted;
        childDeletedRows += deleted.childDeleted;
      } else {
        const deleteResult = await db
          .deleteFrom(policy.table)
          .where(idColumn, 'in', candidateIds)
          .where(policy.timeColumn, '<=', cutoff)
          .executeTakeFirst();
        deletedRows += Number(deleteResult?.numDeletedRows ?? 0n);
      }
    }

    batchesExecuted += 1;
    const lastRow = rows[rows.length - 1];
    if (rows.length < batchSize || lastRow === undefined) {
      break;
    }

    const nextCursor: TtlCursor = { time: lastRow.time, id: lastRow.id };
    if (
      cursor !== undefined &&
      cursor.time.getTime() === nextCursor.time.getTime() &&
      cursor.id === nextCursor.id
    ) {
      reachedBatchLimit = true;
      break;
    }
    cursor = nextCursor;

    // 下一批前再次校验批数与时长预算，避免达上限后做无意义的限流等待。
    if (batchesExecuted >= maxBatchesPerRun || Date.now() - startedAt >= maxDurationMs) {
      reachedBatchLimit = true;
      break;
    }

    if (batchPauseMs > 0) {
      const aborted = await sleepWithAbort({
        ms: batchPauseMs,
        signals: [signal, lease?.signal]
      });
      if (aborted) {
        lease?.assertValid();
        reachedBatchLimit = true;
        break;
      }
    }
  }

  return {
    id: policy.id,
    table: policy.table,
    datasource: policy.datasource,
    physicalDatasource,
    status: reachedBatchLimit ? 'capped' : 'completed',
    cutoff,
    scannedRows,
    deletedRows,
    childDeletedRows,
    batchesExecuted,
    reachedBatchLimit,
    durationMs: Date.now() - startedAt
  };
};
