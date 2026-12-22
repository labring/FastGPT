import { sql, type Kysely } from 'kysely';
import z from 'zod';
import type { RedisLeaseContext } from '../../../redis/caches/lease';
import {
  DbConfigurationError,
  DbError,
  DbTransactionOutcomeUnknownError,
  hasDbErrorCode,
  isDbTransactionOutcomeUnknownError
} from '../../errors';
import { getDbRuntime, type DbRuntime } from '../../runtime';
import { runInTransaction } from '../../transaction';
import type { DbDatasource, DbLogger } from '../../types';
import { getOceanBaseExecutor, parseOceanBaseUtcDate, queryOceanBaseServerTime } from '../base';
import { isOceanBaseCommitNetworkUnknownError } from '../runtime';
import {
  OceanBaseTtlError,
  resolveOceanBaseTtlExecutionLimits,
  validateOceanBaseTtlPolicy,
  type OceanBaseTtlChildTable,
  type OceanBaseTtlPolicy,
  type OceanBaseTtlRunDefaults,
  type OceanBaseTtlTableRunReport
} from './types';

const MS_PER_HOUR = 3_600_000;

/** 内部批处理中止哨兵：用于在事务内触发干净回滚且不被 `runInTransaction` 误判为可重试冲突。 */
class OceanBaseTtlBatchAbortedError extends Error {
  constructor() {
    super('OceanBase TTL batch aborted before completion');
    this.name = 'OceanBaseTtlBatchAbortedError';
  }
}

export type OceanBaseTtlBatchProgress = {
  cutoff: Date;
  scannedRows: number;
  deletedRows: number;
  childDeletedRows: number;
  batchesExecuted: number;
};

const OceanBaseUtcDateSchema = z.unknown().transform((raw, ctx): Date => {
  const parsed = parseOceanBaseUtcDate(raw);
  if (parsed === null) {
    ctx.addIssue({
      code: 'custom',
      message: 'Expected valid OceanBase Date or UTC timestamp string'
    });
    return z.NEVER;
  }
  return parsed;
});

const TtlCursorRowSchema = z.object({
  _ttl_id: z.string().min(1),
  _ttl_time: OceanBaseUtcDateSchema
});

type TtlCursor = {
  time: Date;
  id: string;
};

type DynamicDb = Kysely<any>;

export type RunOceanBaseTtlPolicyOptions = {
  policy: OceanBaseTtlPolicy;
  physicalDatasource: DbDatasource;
  /** 可选显式运行时（缺省使用全局 OceanBase DbRuntime）；扫描、服务端时钟与级联事务统一由此派生，消除跨库误删。 */
  runtime?: DbRuntime;
  /** 可选基准时间；缺省读取 OceanBase 服务端 `UTC_TIMESTAMP(3)` 防多节点时钟漂移。 */
  now?: Date;
  defaults?: OceanBaseTtlRunDefaults;
  lease?: Pick<RedisLeaseContext, 'signal' | 'assertValid'>;
  signal?: AbortSignal;
  logger?: Pick<DbLogger, 'info' | 'warn' | 'error'>;
  /** 每批确认提交后的进度回调（失败、中止或提交结果未知的批次绝不触发）。 */
  onBatchCommitted?: (progress: OceanBaseTtlBatchProgress) => void;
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

/**
 * 将非事务只读 `SELECT` 命中的 OceanBase `4012`（`ob_query_timeout`）显式包装为确定的 `DB_TIMEOUT`，
 * 保留原始 `cause` 供脱敏日志提取 `dbErrno`，同时避免被误判为事务提交结果未知（`6225` 不改判）。
 */
const wrapReadOnlyQueryTimeout = ({
  error,
  message
}: {
  error: unknown;
  message: string;
}): DbError | undefined => {
  if (
    !(error instanceof DbTransactionOutcomeUnknownError) &&
    hasDbErrorCode(error, 4012) &&
    !hasDbErrorCode(error, 6225)
  ) {
    return new DbError({ code: 'DB_TIMEOUT', message, cause: error });
  }
  return undefined;
};

/** 读取 OceanBase 服务端 `UTC_TIMESTAMP(3)`，保证多实例过期判定共用同一权威时钟。 */
export const readOceanBaseServerUtcNow = async (db: DynamicDb): Promise<Date> => {
  try {
    return await queryOceanBaseServerTime(db);
  } catch (error) {
    const timeoutError = wrapReadOnlyQueryTimeout({
      error,
      message: 'OceanBase TTL read-only UTC_TIMESTAMP(3) query timed out'
    });
    if (timeoutError !== undefined) {
      throw timeoutError;
    }
    if (error instanceof DbError && error.code === 'DB_OPERATION_FAILED') {
      throw new OceanBaseTtlError({
        reason: 'execution_failed',
        message: 'Failed to read OceanBase server UTC_TIMESTAMP(3)',
        cause: error
      });
    }
    throw error;
  }
};

const resolvePolicyCutoff = async ({
  db,
  policy,
  now,
  assertCanContinue
}: {
  db: DynamicDb;
  policy: OceanBaseTtlPolicy;
  now?: Date;
  assertCanContinue: () => void;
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

  const buildValidCutoffDate = ({
    cutoffMs,
    policy: targetPolicy
  }: {
    cutoffMs: number;
    policy: OceanBaseTtlPolicy;
  }): Date => {
    const cutoff = new Date(cutoffMs);
    const utcYear = cutoff.getUTCFullYear();
    // OceanBase/MySQL `DATETIME(3)` 合法年份区间为 [1000, 9999]。
    if (
      !Number.isFinite(cutoffMs) ||
      Number.isNaN(cutoff.getTime()) ||
      utcYear < 1000 ||
      utcYear > 9999
    ) {
      throw new OceanBaseTtlError({
        reason: 'invalid_policy',
        policyId: targetPolicy.id,
        table: targetPolicy.table,
        datasource: targetPolicy.datasource,
        message: `Computed invalid cutoff for OceanBase TTL policy "${targetPolicy.id}" (UTC year must be within [1000, 9999])`
      });
    }
    return cutoff;
  };

  switch (policy.retention.mode) {
    case 'deadline': {
      const referenceTime = await getReferenceTime();
      const graceMs = policy.retention.graceMs ?? 0;
      return buildValidCutoffDate({ cutoffMs: referenceTime.getTime() - graceMs, policy });
    }
    case 'fixed_retention': {
      const referenceTime = await getReferenceTime();
      return buildValidCutoffDate({
        cutoffMs: referenceTime.getTime() - policy.retention.retentionMs,
        policy
      });
    }
    case 'dynamic_retention_hours': {
      const rawHours = await policy.retention.resolveRetentionHours();
      assertCanContinue();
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
      if (!Number.isSafeInteger(retentionMs) || retentionMs < 1) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Dynamic retentionHours must produce a safe integer retentionMs >= 1 for OceanBase TTL policy "${policy.id}"`
        });
      }
      const referenceTime = await getReferenceTime();
      return buildValidCutoffDate({ cutoffMs: referenceTime.getTime() - retentionMs, policy });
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

  let result: Awaited<ReturnType<typeof query.execute>>;
  try {
    result = await query.execute(db);
  } catch (error) {
    const timeoutError = wrapReadOnlyQueryTimeout({
      error,
      message: `OceanBase TTL read-only batch select timed out for table "${policy.table}"`
    });
    if (timeoutError !== undefined) {
      throw timeoutError;
    }
    throw error;
  }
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
  policy,
  physicalDatasource,
  runtime,
  idColumn,
  candidateIds,
  cutoff,
  batchSize,
  childTables,
  assertBatchCanContinue
}: {
  policy: OceanBaseTtlPolicy;
  physicalDatasource: DbDatasource;
  runtime: DbRuntime;
  idColumn: string;
  candidateIds: readonly string[];
  cutoff: Date;
  batchSize: number;
  childTables: readonly OceanBaseTtlChildTable[];
  assertBatchCanContinue: () => void;
}): Promise<{ parentDeleted: number; childDeleted: number; hasMoreChildren: boolean }> => {
  const parentSelectColumns = Array.from(
    new Set([idColumn, ...childTables.map((child) => child.parentColumn ?? idColumn)])
  );

  // 通过 DAL 事务入口执行短事务：确定回滚冲突自动重试，提交结果未知原样上抛且不重放；
  // 事务内先加行锁并复核 timeColumn <= cutoff，按 batchSize 预算分批删除子行，仅当全部子表清空后才删父行。
  return runInTransaction(
    async (tx) => {
      assertBatchCanContinue();
      const trx = getOceanBaseExecutor({
        datasource: physicalDatasource,
        tx,
        runtime
      });

      const lockedRows = await trx
        .selectFrom(policy.table)
        .select(parentSelectColumns)
        .where(idColumn, 'in', [...candidateIds])
        .where(policy.timeColumn, '<=', cutoff)
        .orderBy(idColumn, 'asc')
        .forUpdate()
        .execute();

      // 锁读返回后立即复核取消信号、预算与租约，触发中止时抛非冲突错误整批回滚。
      assertBatchCanContinue();

      if (lockedRows.length === 0) {
        return { parentDeleted: 0, childDeleted: 0, hasMoreChildren: false };
      }

      // 统一以携带有效主键的父行集合作为子表与父表删除的权威来源，防止异常行导致只删子表不删父表。
      const validLockedRows: Array<{ row: unknown; id: string | number | bigint }> = [];
      for (const row of lockedRows) {
        const idValue = readPrimitiveColumnValue(row, idColumn);
        if (idValue !== null) {
          validLockedRows.push({ row, id: idValue });
        }
      }
      if (validLockedRows.length === 0) {
        return { parentDeleted: 0, childDeleted: 0, hasMoreChildren: false };
      }

      const lockedIds = validLockedRows.map((entry) => entry.id);
      let remainingChildBudget = batchSize;
      let childDeleted = 0;
      let hasMoreChildren = false;

      for (const child of childTables) {
        assertBatchCanContinue();
        const parentColumn = child.parentColumn ?? idColumn;
        const seenKeys = new Set<string | number | bigint>();
        for (const { row } of validLockedRows) {
          const keyValue = readPrimitiveColumnValue(row, parentColumn);
          if (keyValue !== null) {
            seenKeys.add(keyValue);
          }
        }
        if (seenKeys.size === 0) {
          continue;
        }

        const fkValues = Array.from(seenKeys);
        const childTableRef = sql.table(child.table);
        const fkColumnRef = sql.ref(child.foreignKeyColumn);
        const hasRemainingChildRows = async (): Promise<boolean> => {
          const probe =
            await sql`SELECT 1 AS \`_ttl_exists\` FROM ${childTableRef} WHERE ${fkColumnRef} IN (${sql.join(fkValues)}) LIMIT 1`.execute(
              trx
            );
          return probe.rows.length > 0;
        };

        // 本事务子行删除预算已耗尽时，仅探查后续子表是否仍有残留，避免越界删除或误删仍有子行的父行。
        if (remainingChildBudget <= 0) {
          if (await hasRemainingChildRows()) {
            hasMoreChildren = true;
            break;
          }
          continue;
        }

        const deleteLimit = remainingChildBudget;
        const childDeleteResult =
          await sql`DELETE FROM ${childTableRef} WHERE ${fkColumnRef} IN (${sql.join(fkValues)}) LIMIT ${deleteLimit}`.execute(
            trx
          );
        const deletedCount = Number(childDeleteResult.numAffectedRows ?? 0n);
        childDeleted += deletedCount;
        remainingChildBudget = Math.max(0, remainingChildBudget - deletedCount);

        // 命中 LIMIT 上限时补做 LIMIT 1 探查；仅当无剩余子行时才放行删除父行（恰满 batchSize 时可同事务收尾）。
        if (deletedCount >= deleteLimit && (await hasRemainingChildRows())) {
          hasMoreChildren = true;
          break;
        }
      }

      // 子表循环结束后统一复核取消、时间预算与租约，确保 hasMoreChildren 提前返回与删除父行两条路径都会在提交前触发回滚。
      assertBatchCanContinue();

      if (hasMoreChildren) {
        return {
          parentDeleted: 0,
          childDeleted,
          hasMoreChildren: true
        };
      }

      const parentDeleteResult = await trx
        .deleteFrom(policy.table)
        .where(idColumn, 'in', lockedIds)
        .executeTakeFirst();

      return {
        parentDeleted: Number(parentDeleteResult?.numDeletedRows ?? 0n),
        childDeleted,
        hasMoreChildren: false
      };
    },
    {
      dialect: 'oceanbase',
      datasource: physicalDatasource,
      runtime
    }
  );
};

/**
 * 执行单张 OceanBase 表的 `(time_col, id_col)` 有界游标分批 TTL 清理。
 *
 * - 支持 `deadline`、`fixed_retention` 与 `dynamic_retention_hours` 三类保留策略；
 * - 删除条件始终二次校验 `time_col <= cutoff`，避免并发续期行在扫描与删除间隙被误删；
 * - 配置 `childTables` 时在短事务内先锁父表复核过期，并按 `batchSize` 预算跨批提交子行删除，仅当全部子表清空后才删除父行。
 */
export const runOceanBaseTtlPolicy = async ({
  policy,
  physicalDatasource,
  runtime,
  now,
  defaults,
  lease,
  signal,
  logger,
  onBatchCommitted
}: RunOceanBaseTtlPolicyOptions): Promise<OceanBaseTtlTableRunReport> => {
  validateOceanBaseTtlPolicy(policy);

  // 扫描、服务端时钟与级联事务统一绑定同一 DbRuntime，消除双来源入参导致的跨库误删。
  const activeRuntime = runtime ?? getDbRuntime('oceanbase');
  activeRuntime.assertOpen('run OceanBase TTL policy');
  if (activeRuntime.dialect !== 'oceanbase') {
    throw new DbConfigurationError(
      `Cannot run OceanBase TTL policy when DbRuntime is configured for dialect "${activeRuntime.dialect}"`
    );
  }
  const db = getOceanBaseExecutor({
    datasource: physicalDatasource,
    useReadReplica: false,
    runtime: activeRuntime
  });

  const startedAt = Date.now();
  const idColumn = policy.idColumn ?? '_id';
  const { batchSize, maxBatchesPerRun, maxDurationMs, batchPauseMs } =
    resolveOceanBaseTtlExecutionLimits({ policy, defaults });

  const isBudgetOrSignalStopped = (): boolean =>
    Boolean(signal?.aborted) || Date.now() - startedAt >= maxDurationMs;
  const assertBatchCanContinue = (): void => {
    lease?.assertValid();
    if (isBudgetOrSignalStopped()) {
      throw new OceanBaseTtlBatchAbortedError();
    }
  };
  const buildCappedEmptyReport = (cutoff: Date | null): OceanBaseTtlTableRunReport => ({
    id: policy.id,
    table: policy.table,
    datasource: policy.datasource,
    physicalDatasource,
    status: 'capped',
    cutoff,
    scannedRows: 0,
    deletedRows: 0,
    childDeletedRows: 0,
    batchesExecuted: 0,
    reachedBatchLimit: true,
    durationMs: Date.now() - startedAt
  });

  lease?.assertValid();
  if (isBudgetOrSignalStopped()) {
    return buildCappedEmptyReport(null);
  }

  let cutoff: Date | null;
  try {
    cutoff = await resolvePolicyCutoff({
      db,
      policy,
      now,
      assertCanContinue: assertBatchCanContinue
    });
  } catch (error) {
    if (error instanceof OceanBaseTtlBatchAbortedError) {
      return buildCappedEmptyReport(null);
    }
    throw error;
  }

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

  lease?.assertValid();
  if (isBudgetOrSignalStopped()) {
    return buildCappedEmptyReport(cutoff);
  }

  let cursor: TtlCursor | undefined;
  let scannedRows = 0;
  let deletedRows = 0;
  let childDeletedRows = 0;
  let batchesExecuted = 0;
  let reachedBatchLimit = false;

  while (true) {
    lease?.assertValid();
    if (isBudgetOrSignalStopped() || batchesExecuted >= maxBatchesPerRun) {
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
      if (
        batchesExecuted === 0 &&
        (hasDbErrorCode(error, 'ER_NO_SUCH_TABLE') || hasDbErrorCode(error, 1146))
      ) {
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

    // 扫描返回后立即复核租约、取消信号与预算，避免在途取消后继续发出物理 DELETE。
    lease?.assertValid();
    if (isBudgetOrSignalStopped()) {
      reachedBatchLimit = true;
      break;
    }

    if (rows.length === 0) {
      break;
    }

    const candidateIds = Array.from(new Set(rows.map((row) => row.id)));
    let batchScannedCounted = false;

    const toOutcomeUnknownIfAmbiguous = (
      error: unknown,
      { includeNetworkDisconnect = false }: { includeNetworkDisconnect?: boolean } = {}
    ): unknown =>
      isDbTransactionOutcomeUnknownError(error) ||
      (includeNetworkDisconnect && isOceanBaseCommitNetworkUnknownError(error))
        ? error instanceof DbTransactionOutcomeUnknownError
          ? error
          : new DbTransactionOutcomeUnknownError(error)
        : error;

    const recordCommittedBatch = ({
      parentDeleted,
      childDeleted
    }: {
      parentDeleted: number;
      childDeleted: number;
    }): void => {
      // 仅在当前批确认提交成功后累加进度并通知上层；同一组候选父行分多批清子表时只计一次 scannedRows。
      if (!batchScannedCounted) {
        scannedRows += rows.length;
        batchScannedCounted = true;
      }
      deletedRows += parentDeleted;
      childDeletedRows += childDeleted;
      batchesExecuted += 1;
      onBatchCommitted?.({
        cutoff,
        scannedRows,
        deletedRows,
        childDeletedRows,
        batchesExecuted
      });
    };

    const waitBeforeNextBatch = async (): Promise<boolean> => {
      // 下一批前再次校验批数、取消信号与剩余预算；剩余时间不足一次限流等待时直接收尾，避免空等占租约。
      const remainingMs = maxDurationMs - (Date.now() - startedAt);
      if (
        batchesExecuted >= maxBatchesPerRun ||
        Boolean(signal?.aborted) ||
        remainingMs <= 0 ||
        (batchPauseMs > 0 && remainingMs <= batchPauseMs)
      ) {
        return false;
      }

      if (batchPauseMs > 0) {
        const aborted = await sleepWithAbort({
          ms: batchPauseMs,
          signals: [signal, lease?.signal]
        });
        lease?.assertValid();
        if (aborted || isBudgetOrSignalStopped()) {
          return false;
        }
      }
      return true;
    };

    if (
      candidateIds.length > 0 &&
      policy.childTables !== undefined &&
      policy.childTables.length > 0
    ) {
      let abortedOrCapped = false;
      for (;;) {
        let deleted: { parentDeleted: number; childDeleted: number; hasMoreChildren: boolean };
        try {
          deleted = await deleteBatchWithChildren({
            policy,
            physicalDatasource,
            runtime: activeRuntime,
            idColumn,
            candidateIds,
            cutoff,
            batchSize,
            childTables: policy.childTables,
            assertBatchCanContinue
          });
        } catch (error) {
          if (error instanceof OceanBaseTtlBatchAbortedError) {
            abortedOrCapped = true;
            break;
          }
          // 级联事务提交前的断连会触发服务端回滚，此处仅透传 COMMIT 阶段或 4012/6225 的未知结果。
          throw toOutcomeUnknownIfAmbiguous(error);
        }

        recordCommittedBatch({
          parentDeleted: deleted.parentDeleted,
          childDeleted: deleted.childDeleted
        });

        if (!deleted.hasMoreChildren) {
          break;
        }
        // 防御性兜底：若仍报告有剩余子行却未取得任何删除进展，立即收尾为 capped 防止空转。
        if (deleted.childDeleted === 0 && deleted.parentDeleted === 0) {
          abortedOrCapped = true;
          break;
        }
        if (!(await waitBeforeNextBatch())) {
          abortedOrCapped = true;
          break;
        }
      }

      if (abortedOrCapped) {
        reachedBatchLimit = true;
        break;
      }
    } else {
      let batchParentDeleted = 0;
      if (candidateIds.length > 0) {
        try {
          const deleteResult = await db
            .deleteFrom(policy.table)
            .where(idColumn, 'in', candidateIds)
            .where(policy.timeColumn, '<=', cutoff)
            .executeTakeFirst();
          batchParentDeleted = Number(deleteResult?.numDeletedRows ?? 0n);
        } catch (error) {
          // 单表 DELETE 为自动提交写入，应答阶段断连/超时与显式 COMMIT 同属结果未知，严禁误判失败或继续后表。
          throw toOutcomeUnknownIfAmbiguous(error, { includeNetworkDisconnect: true });
        }
      }
      recordCommittedBatch({ parentDeleted: batchParentDeleted, childDeleted: 0 });
    }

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

    if (!(await waitBeforeNextBatch())) {
      reachedBatchLimit = true;
      break;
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
