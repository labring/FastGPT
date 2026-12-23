import { sql, type Kysely } from 'kysely';
import {
  LeaseCache,
  RedisLeaseLostError,
  RedisLeaseUnavailableError,
  type RedisLeaseContext,
  type WithLeaseOptions
} from '../../../redis/caches/lease';
import { isDbUniqueConflictError } from '../../errors';
import type { DbRuntime } from '../../runtime';
import type { DbDatasource, DbLogger } from '../../types';
import { getOceanBaseExecutor } from '../base';
import {
  assertNoLedgerChecksumMismatches,
  evaluateScopeLedgerState,
  readScopeLedgerRows,
  readScopeLedgerRowsIfExists,
  readSingleLedgerRow,
  resolveActiveOceanBaseRuntime,
  resolvePhysicalDatasources,
  selectMigrationsForPhysicalDatasource,
  type MigrationsLedgerDatabase
} from './ledger';
import {
  buildOceanBaseDdlMigrationLeaseKey,
  computeOceanBaseMigrationChecksum,
  normalizeOceanBaseMigrationSql,
  OCEANBASE_MIGRATIONS_LEDGER_DDL,
  OCEANBASE_MIGRATIONS_TABLE_NAME,
  OceanBaseMigrationError,
  OceanBaseMigrationScopeSchema,
  validateOceanBaseDdlMigrations,
  type OceanBaseDdlMigration,
  type OceanBaseMigrationDatasourceRunReport,
  type OceanBaseMigrationRollbackReport,
  type OceanBaseMigrationRunReport,
  type OceanBaseMigrationScope
} from './types';

export type OceanBaseMigrationLeaseRunner = {
  withLease: <T>(options: WithLeaseOptions<T>) => Promise<T>;
};

export type OceanBaseMigrationLockOptions = {
  /** 可选租约运行器（默认复用基于已配置 RedisRuntime 的 `LeaseCache`）。 */
  leaseCache?: OceanBaseMigrationLeaseRunner;
  /** 单次租约 TTL（毫秒，默认 30s）。 */
  leaseTtlMs?: number;
  /** 租约自动续约间隔（毫秒，默认按 `Math.max(1, Math.floor(leaseTtlMs / 6))` 推导，必须严格小于 `leaseTtlMs / 3`）。 */
  leaseRenewIntervalMs?: number;
  /** 多副本 Pod 并发启动等待其他节点释放锁的上限（毫秒，默认 120s）。 */
  lockWaitTimeoutMs?: number;
  /** 抢锁退避基础重试间隔（毫秒，默认 500ms）。 */
  lockRetryIntervalMs?: number;
  /** 可选外部中止信号（等待抢锁期间及时退出）。 */
  signal?: AbortSignal;
};

export type RunOceanBaseDdlMigrationsOptions = OceanBaseMigrationLockOptions & {
  scope: OceanBaseMigrationScope;
  migrations: readonly OceanBaseDdlMigration[];
  runtime?: DbRuntime;
  logger?: DbLogger;
};

export type RollbackOceanBaseDdlMigrationsOptions = OceanBaseMigrationLockOptions & {
  scope: OceanBaseMigrationScope;
  migrations: readonly OceanBaseDdlMigration[];
  /** 回滚目标逻辑数据源（默认 `'main'`；`shared` 模式下与 `'log'` 同落主库，按逻辑数据源过滤候选）。 */
  datasource?: DbDatasource;
  /** 按逆序回滚的最近已应用迁移步数（默认 `1`，与 `toMigrationId` 互斥）。 */
  steps?: number;
  /** 回滚到指定已应用迁移（不含该迁移本身，严格逆序回滚其后的全部已应用已知迁移）。 */
  toMigrationId?: string;
  runtime?: DbRuntime;
  logger?: DbLogger;
};

const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_LOCK_RETRY_INTERVAL_MS = 500;

const ALTER_ADD_COLUMN_RE =
  /^ALTER\s+TABLE\s+`([A-Za-z0-9_]+)`\s+ADD\s+COLUMN\s+`([A-Za-z0-9_]+)`\s+([A-Za-z0-9_]+(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)\s+(NULL|NOT\s+NULL)\s*;?$/i;
const ALTER_ADD_INDEX_RE =
  /^ALTER\s+TABLE\s+`([A-Za-z0-9_]+)`\s+ADD\s+(UNIQUE\s+)?(?:KEY|INDEX)\s+`([A-Za-z0-9_]+)`\s*\(([^)]+)\)\s*;?$/i;
const BACKTICK_IDENT_RE = /^`([A-Za-z0-9_]+)`$/;

const hasOceanBaseMysqlError = (
  error: unknown,
  targetCode: string,
  targetErrno: number,
  depth = 0
): boolean => {
  if (depth > 3 || error === null || error === undefined || typeof error !== 'object') {
    return false;
  }
  if ('code' in error && error.code === targetCode) {
    return true;
  }
  if ('errno' in error && error.errno === targetErrno) {
    return true;
  }
  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return hasOceanBaseMysqlError(error.cause, targetCode, targetErrno, depth + 1);
  }
  return false;
};

const normalizeColumnTypeSignature = (raw: string): string => {
  const trimmed = raw.trim().toLowerCase();
  const match = /^([a-z0-9_]+(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)/.exec(trimmed);
  return (match?.[1] ?? trimmed).replace(/\s+/g, '');
};

const parseIdempotentAlterAddColumn = (
  statement: string
): {
  tableName: string;
  columnName: string;
  columnType: string;
  isNullable: 'YES' | 'NO';
} | null => {
  const match = ALTER_ADD_COLUMN_RE.exec(statement.trim());
  if (!match) {
    return null;
  }
  const [, tableName, columnName, rawType, rawNullability] = match;
  if (!tableName || !columnName || !rawType || !rawNullability) {
    return null;
  }
  return {
    tableName,
    columnName,
    columnType: normalizeColumnTypeSignature(rawType),
    isNullable: rawNullability.toUpperCase().startsWith('NOT') ? 'NO' : 'YES'
  };
};

const parseIdempotentAlterAddIndex = (
  statement: string
): { tableName: string; unique: boolean; indexName: string; columns: string[] } | null => {
  const match = ALTER_ADD_INDEX_RE.exec(statement.trim());
  if (!match) {
    return null;
  }
  const [, tableName, rawUnique, indexName, rawColumns] = match;
  if (!tableName || !indexName || !rawColumns) {
    return null;
  }
  const columns: string[] = [];
  for (const part of rawColumns.split(',')) {
    const colMatch = BACKTICK_IDENT_RE.exec(part.trim());
    if (!colMatch?.[1]) {
      return null;
    }
    columns.push(colMatch[1]);
  }
  if (columns.length === 0) {
    return null;
  }
  return {
    tableName,
    unique: Boolean(rawUnique),
    indexName,
    columns
  };
};

const verifyExistingColumnMatches = async ({
  db,
  tableName,
  columnName,
  columnType,
  isNullable
}: {
  db: Kysely<MigrationsLedgerDatabase>;
  tableName: string;
  columnName: string;
  columnType: string;
  isNullable: 'YES' | 'NO';
}): Promise<boolean> => {
  const res = await sql<{
    COLUMN_TYPE?: string;
    column_type?: string;
    IS_NULLABLE?: string;
    is_nullable?: string;
  }>`SELECT COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName} AND COLUMN_NAME = ${columnName} LIMIT 1`.execute(
    db
  );
  const row = res.rows[0];
  if (!row) {
    return false;
  }
  const actualType = row.COLUMN_TYPE ?? row.column_type;
  const actualNullable = (row.IS_NULLABLE ?? row.is_nullable)?.trim().toUpperCase();
  return (
    typeof actualType === 'string' &&
    normalizeColumnTypeSignature(actualType) === columnType &&
    actualNullable === isNullable
  );
};

const verifyExistingIndexMatches = async ({
  db,
  tableName,
  indexName,
  unique,
  columns
}: {
  db: Kysely<MigrationsLedgerDatabase>;
  tableName: string;
  indexName: string;
  unique: boolean;
  columns: readonly string[];
}): Promise<boolean> => {
  const res = await sql<{
    NON_UNIQUE?: number | string;
    non_unique?: number | string;
    COLUMN_NAME?: string;
    column_name?: string;
  }>`SELECT NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName} AND INDEX_NAME = ${indexName} ORDER BY SEQ_IN_INDEX ASC`.execute(
    db
  );
  if (res.rows.length !== columns.length) {
    return false;
  }
  const expectedNonUnique = unique ? 0 : 1;
  return res.rows.every((row, index) => {
    const rawNonUnique = row.NON_UNIQUE ?? row.non_unique;
    const actualColumn = row.COLUMN_NAME ?? row.column_name;
    return Number(rawNonUnique) === expectedNonUnique && actualColumn === columns[index];
  });
};

/**
 * 执行单条正向迁移 DDL；针对可中断续跑的增量 `ALTER TABLE ADD COLUMN / ADD KEY`，
 * 在遇到 1060 (`ER_DUP_FIELDNAME`) 或 1061 (`ER_DUP_KEYNAME`) 时通过 `information_schema`
 * 校验已有列/索引定义与目标完全一致才按幂等跳过，否则 fail-closed 抛错。
 */
const executeIdempotentUpStatement = async ({
  db,
  statement,
  scope,
  datasource,
  migrationId,
  logger
}: {
  db: Kysely<MigrationsLedgerDatabase>;
  statement: string;
  scope: OceanBaseMigrationScope;
  datasource: DbDatasource;
  migrationId: string;
  logger: DbLogger;
}): Promise<void> => {
  try {
    await sql.raw(statement).execute(db);
  } catch (error) {
    if (hasOceanBaseMysqlError(error, 'ER_DUP_FIELDNAME', 1060)) {
      const parsedColumn = parseIdempotentAlterAddColumn(statement);
      if (parsedColumn !== null) {
        let matched = false;
        try {
          matched = await verifyExistingColumnMatches({ db, ...parsedColumn });
        } catch {
          matched = false;
        }
        if (matched) {
          logger.info(
            'OceanBase DDL migration column already exists with matching definition; skipping idempotently',
            {
              scope,
              datasource,
              migrationId,
              table: parsedColumn.tableName,
              column: parsedColumn.columnName
            }
          );
          return;
        }
      }
    }

    if (hasOceanBaseMysqlError(error, 'ER_DUP_KEYNAME', 1061)) {
      const parsedIndex = parseIdempotentAlterAddIndex(statement);
      if (parsedIndex !== null) {
        let matched = false;
        try {
          matched = await verifyExistingIndexMatches({ db, ...parsedIndex });
        } catch {
          matched = false;
        }
        if (matched) {
          logger.info(
            'OceanBase DDL migration index already exists with matching definition; skipping idempotently',
            {
              scope,
              datasource,
              migrationId,
              table: parsedIndex.tableName,
              index: parsedIndex.indexName
            }
          );
          return;
        }
      }
    }

    throw new OceanBaseMigrationError({
      reason: 'execution_failed',
      scope,
      datasource,
      migrationId,
      message: `Failed to execute OceanBase DDL migration "${migrationId}" on "${datasource}"`,
      cause: error
    });
  }
};

type ParsedOceanBaseMigrationLockOptions = {
  ttlMs: number;
  renewIntervalMs: number;
  waitTimeoutMs: number;
  retryIntervalMs: number;
};

const parsePositiveMs = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      message: `${name} must be a positive safe integer`
    });
  }
  return value;
};

const parseOceanBaseMigrationLockOptions = ({
  scope,
  datasource,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  leaseRenewIntervalMs,
  lockWaitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS,
  lockRetryIntervalMs = DEFAULT_LOCK_RETRY_INTERVAL_MS
}: Pick<
  OceanBaseMigrationLockOptions,
  'leaseTtlMs' | 'leaseRenewIntervalMs' | 'lockWaitTimeoutMs' | 'lockRetryIntervalMs'
> & {
  scope: OceanBaseMigrationScope;
  datasource?: DbDatasource;
}): ParsedOceanBaseMigrationLockOptions => {
  const ttlMs = parsePositiveMs(leaseTtlMs, 'leaseTtlMs');
  const renewIntervalMs = parsePositiveMs(
    leaseRenewIntervalMs ?? Math.max(1, Math.floor(ttlMs / 6)),
    'leaseRenewIntervalMs'
  );
  // 遵循工程租约约束：心跳续约间隔必须严格小于 TTL 的 1/3，确保至少保留两轮以上续租容错窗口。
  if (renewIntervalMs * 3 >= ttlMs) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      scope,
      ...(datasource !== undefined ? { datasource } : {}),
      message: 'leaseRenewIntervalMs must be strictly smaller than one third of leaseTtlMs'
    });
  }
  const waitTimeoutMs = parsePositiveMs(lockWaitTimeoutMs, 'lockWaitTimeoutMs');
  const retryIntervalMs = parsePositiveMs(lockRetryIntervalMs, 'lockRetryIntervalMs');
  return { ttlMs, renewIntervalMs, waitTimeoutMs, retryIntervalMs };
};

const waitAbortable = (delayMs: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('OceanBase DDL migration lock wait aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('OceanBase DDL migration lock wait aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const ensureMigrationsLedgerTable = async ({
  db,
  scope,
  datasource
}: {
  db: Kysely<MigrationsLedgerDatabase>;
  scope: OceanBaseMigrationScope;
  datasource: DbDatasource;
}): Promise<void> => {
  try {
    await sql.raw(OCEANBASE_MIGRATIONS_LEDGER_DDL).execute(db);
  } catch (error) {
    throw new OceanBaseMigrationError({
      reason: 'execution_failed',
      scope,
      datasource,
      message: `Failed to ensure OceanBase DDL migrations ledger table on "${datasource}"`,
      cause: error
    });
  }
};

/**
 * 通过 Redis `LeaseCache` 独占执行指定物理库的 DDL 迁移临界区。
 *
 * 多副本 Pod 同时启动时，未抢到锁的节点仅针对 `RedisLeaseUnavailableError` 在 `lockWaitTimeoutMs`
 * 内退避重试，待持锁节点完成后立刻获得锁并确认账本已就绪；即使延迟返回成功租约，在进入业务回调前
 * 仍统一复核外部取消信号与等待 deadline（命中则释放锁且绝不执行 DDL）；Redis 故障或中途失租立即 fail-fast。
 */
const withOceanBaseMigrationLease = async <T>({
  scope,
  datasource,
  leaseCache,
  logger,
  parsedLockOptions,
  signal,
  fn
}: {
  scope: OceanBaseMigrationScope;
  datasource: DbDatasource;
  leaseCache?: OceanBaseMigrationLeaseRunner;
  logger: DbLogger;
  parsedLockOptions: ParsedOceanBaseMigrationLockOptions;
  signal?: AbortSignal;
  fn: (context: RedisLeaseContext) => Promise<T>;
}): Promise<T> => {
  const { ttlMs, renewIntervalMs, waitTimeoutMs, retryIntervalMs } = parsedLockOptions;
  const runner: OceanBaseMigrationLeaseRunner = leaseCache ?? new LeaseCache({ logger });
  const key = buildOceanBaseDdlMigrationLeaseKey({ scope, datasource });
  const label = `oceanbase-ddl-migration:${scope}:${datasource}`;
  const deadline = Date.now() + waitTimeoutMs;
  let waitAttempt = 0;

  const assertWaitBudget = (cause?: unknown): void => {
    if (signal?.aborted) {
      throw new OceanBaseMigrationError({
        reason: 'lease_unavailable',
        scope,
        datasource,
        message: `Aborted while waiting for OceanBase DDL migration lease (${scope}:${datasource})`,
        cause: signal.reason ?? cause
      });
    }
    if (Date.now() >= deadline) {
      throw new OceanBaseMigrationError({
        reason: 'lease_unavailable',
        scope,
        datasource,
        message: `Timed out after ${waitTimeoutMs}ms waiting for OceanBase DDL migration lease (${scope}:${datasource})`,
        ...(cause !== undefined ? { cause } : {})
      });
    }
  };

  while (true) {
    assertWaitBudget();

    let entered = false;
    try {
      return await runner.withLease({
        key,
        label,
        ttlMs,
        renewIntervalMs,
        fn: async (leaseContext) => {
          // 取得租约响应晚于取消信号或等待 deadline 时绝不进入 DDL 临界区，交由 withLease finally 立即释放租约。
          assertWaitBudget();
          leaseContext.assertValid();
          entered = true;
          return fn(leaseContext);
        }
      });
    } catch (error) {
      if (error instanceof RedisLeaseLostError) {
        throw new OceanBaseMigrationError({
          reason: 'lease_lost',
          scope,
          datasource,
          message: `Lost Redis lease while executing OceanBase DDL migrations (${scope}:${datasource})`,
          cause: error
        });
      }

      // 仅重试抢锁竞争；业务回调内部抛出的同名异常、等待中止/超时或 Redis 底层故障一律直接上抛。
      if (entered || !(error instanceof RedisLeaseUnavailableError)) {
        throw error;
      }

      assertWaitBudget(error);
      const remainingMs = deadline - Date.now();
      const jitter = Math.floor(Math.random() * Math.min(retryIntervalMs, 250));
      const sleepMs = Math.max(1, Math.min(retryIntervalMs + jitter, remainingMs));
      waitAttempt += 1;
      // 首次等待以 info 提示运维，后续退避轮询降至 debug，避免长 DDL 期间刷屏日志。
      if (waitAttempt === 1) {
        logger.info('OceanBase DDL migration lease is held by another node; waiting to retry', {
          scope,
          datasource,
          attempt: waitAttempt,
          sleepMs
        });
      } else {
        logger.debug?.('OceanBase DDL migration lease is held by another node; waiting to retry', {
          scope,
          datasource,
          attempt: waitAttempt,
          sleepMs
        });
      }
      try {
        await waitAbortable(sleepMs, signal);
      } catch (abortError) {
        throw new OceanBaseMigrationError({
          reason: 'lease_unavailable',
          scope,
          datasource,
          message: `Aborted while waiting for OceanBase DDL migration lease (${scope}:${datasource})`,
          cause: abortError
        });
      }
    }
  }
};

/**
 * 阻塞执行指定作用域（`core` / `pro`）的 OceanBase 版本化 DDL 迁移。
 *
 * - 在 `logMode === 'separate'` 下执行任何新 DDL 前先只读预检全部目标库（`main` + `log`）的历史校验和，
 *   防止独立日志库漂移时主库已被提前变更；
 * - 为每个物理目标库（`main` 及 `logMode === 'separate'` 时的独立 `log` 库）建账本 `_fg_migrations`；
 * - 通过 Redis `LeaseCache`（`lock:ob-ddl-migration:<scope>:<datasource>`）串行互斥，
 *   持租约后复核权威校验和（覆盖已生效与已回滚的全部已知 ID），并在每条 DDL 与每次写账本前执行 `assertValid()`；
 * - 跳过账本中未知的未来版本 ID（保障应用二进制回滚时的向前/向下兼容）。
 */
export const runOceanBaseDdlMigrations = async ({
  scope,
  migrations,
  runtime: explicitRuntime,
  logger: explicitLogger,
  leaseCache,
  leaseTtlMs,
  leaseRenewIntervalMs,
  lockWaitTimeoutMs,
  lockRetryIntervalMs,
  signal
}: RunOceanBaseDdlMigrationsOptions): Promise<OceanBaseMigrationRunReport> => {
  const parsedScope = OceanBaseMigrationScopeSchema.parse(scope);
  validateOceanBaseDdlMigrations(migrations);
  const parsedLockOptions = parseOceanBaseMigrationLockOptions({
    scope: parsedScope,
    leaseTtlMs,
    leaseRenewIntervalMs,
    lockWaitTimeoutMs,
    lockRetryIntervalMs
  });

  const runtime = resolveActiveOceanBaseRuntime(explicitRuntime);
  const logger = explicitLogger ?? runtime.getLogger();
  const physicalDatasources = resolvePhysicalDatasources(runtime);
  const datasourcePlan = physicalDatasources.map((physicalDatasource) => ({
    physicalDatasource,
    scopedMigrations: selectMigrationsForPhysicalDatasource({
      migrations,
      runtime,
      physicalDatasource
    })
  }));

  // 独立日志库模式下先对全部物理目标库执行只读历史校验和预检，阻断任何目标库漂移时主库被先行提交 DDL。
  if (datasourcePlan.length > 1) {
    for (const { physicalDatasource, scopedMigrations } of datasourcePlan) {
      if (signal?.aborted) {
        throw new OceanBaseMigrationError({
          reason: 'lease_unavailable',
          scope: parsedScope,
          datasource: physicalDatasource,
          message: `Aborted while pre-checking OceanBase DDL migrations (${parsedScope}:${physicalDatasource})`,
          cause: signal.reason
        });
      }
      const db = getOceanBaseExecutor<MigrationsLedgerDatabase>({
        datasource: physicalDatasource,
        useReadReplica: false,
        runtime
      });
      const { rows } = await readScopeLedgerRowsIfExists({
        db,
        scope: parsedScope,
        logger
      });
      const preflight = evaluateScopeLedgerState({
        migrations: scopedMigrations,
        ledgerRows: rows
      });
      assertNoLedgerChecksumMismatches({
        scope: parsedScope,
        datasource: physicalDatasource,
        checksumMismatches: preflight.checksumMismatches
      });
    }
  }

  const datasourceReports: OceanBaseMigrationDatasourceRunReport[] = [];

  for (const { physicalDatasource, scopedMigrations } of datasourcePlan) {
    const dsReport = await withOceanBaseMigrationLease({
      scope: parsedScope,
      datasource: physicalDatasource,
      leaseCache,
      logger,
      parsedLockOptions,
      signal,
      fn: async (lease) => {
        const db = getOceanBaseExecutor<MigrationsLedgerDatabase>({
          datasource: physicalDatasource,
          useReadReplica: false,
          runtime
        });

        // 1. 先确保当前物理库的账本表就绪（进入回调前已由租约入口完成首次 assertValid）。
        await ensureMigrationsLedgerTable({
          db,
          scope: parsedScope,
          datasource: physicalDatasource
        });

        // 2. 持租约读取权威账本状态，统一复核所有已知 ID（含已回滚记录）的历史校验和与未知未来版本 ID。
        lease.assertValid();
        const ledgerRows = await readScopeLedgerRows({ db, scope: parsedScope, logger });
        const evaluation = evaluateScopeLedgerState({
          migrations: scopedMigrations,
          ledgerRows
        });

        const skippedUnknownFutureIds: string[] = [];
        for (const unknown of evaluation.unknownFuture) {
          skippedUnknownFutureIds.push(unknown.id);
          logger.warn(
            'Skipping unknown future OceanBase DDL migration recorded in ledger (forward-compatible downgrade)',
            {
              scope: parsedScope,
              datasource: physicalDatasource,
              migrationId: unknown.id
            }
          );
        }

        assertNoLedgerChecksumMismatches({
          scope: parsedScope,
          datasource: physicalDatasource,
          checksumMismatches: evaluation.checksumMismatches
        });

        // 3. 逐条执行待应用或已回滚后需重新应用的迁移；每条 DDL 与写账本前强校租约。
        const applied: string[] = [];
        const reapplied: string[] = [];
        const skippedApplied: string[] = [];

        for (const migration of scopedMigrations) {
          const expectedChecksum =
            evaluation.checksumById.get(migration.id) ??
            computeOceanBaseMigrationChecksum(migration);
          const existing = evaluation.ledgerById.get(migration.id);
          if (existing !== undefined && existing.rolled_back_at === null) {
            skippedApplied.push(migration.id);
            continue;
          }

          for (const rawStatement of migration.up) {
            lease.assertValid();
            const statement = normalizeOceanBaseMigrationSql(rawStatement);
            await executeIdempotentUpStatement({
              db,
              statement,
              scope: parsedScope,
              datasource: physicalDatasource,
              migrationId: migration.id,
              logger
            });
          }

          lease.assertValid();
          const appliedAt = new Date();
          if (existing === undefined) {
            try {
              await db
                .insertInto(OCEANBASE_MIGRATIONS_TABLE_NAME)
                .values({
                  scope: parsedScope,
                  id: migration.id,
                  checksum: expectedChecksum,
                  applied_at: appliedAt,
                  rolled_back_at: null
                })
                .execute();
              applied.push(migration.id);
            } catch (error) {
              if (!isDbUniqueConflictError(error)) {
                throw new OceanBaseMigrationError({
                  reason: 'execution_failed',
                  scope: parsedScope,
                  datasource: physicalDatasource,
                  migrationId: migration.id,
                  message: `Failed to record OceanBase DDL migration "${migration.id}" in ledger`,
                  cause: error
                });
              }

              // 极端网络分区导致并发写入撞主键时回读权威行：同校验和已生效按幂等跳过，漂移则立即阻断。
              const concurrent = await readSingleLedgerRow({
                db,
                scope: parsedScope,
                id: migration.id,
                logger
              });
              if (
                concurrent !== undefined &&
                concurrent.rolled_back_at === null &&
                concurrent.checksum === expectedChecksum
              ) {
                skippedApplied.push(migration.id);
                continue;
              } else {
                throw new OceanBaseMigrationError({
                  reason: 'checksum_mismatch',
                  scope: parsedScope,
                  datasource: physicalDatasource,
                  migrationId: migration.id,
                  message: `Concurrent ledger write conflict for OceanBase DDL migration "${migration.id}"`,
                  cause: error
                });
              }
            }
          } else {
            let numUpdatedRows: bigint;
            try {
              // 重放已回滚迁移时严禁覆盖历史 checksum，仅在原校验和一致的前提下恢复生效态。
              const updateResult = await db
                .updateTable(OCEANBASE_MIGRATIONS_TABLE_NAME)
                .set({
                  applied_at: appliedAt,
                  rolled_back_at: null
                })
                .where('scope', '=', parsedScope)
                .where('id', '=', migration.id)
                .where('checksum', '=', expectedChecksum)
                .where('rolled_back_at', 'is not', null)
                .executeTakeFirst();
              numUpdatedRows = updateResult.numUpdatedRows ?? 0n;
            } catch (error) {
              throw new OceanBaseMigrationError({
                reason: 'execution_failed',
                scope: parsedScope,
                datasource: physicalDatasource,
                migrationId: migration.id,
                message: `Failed to record reapplied OceanBase DDL migration "${migration.id}" in ledger`,
                cause: error
              });
            }

            if (numUpdatedRows === 0n) {
              const concurrent = await readSingleLedgerRow({
                db,
                scope: parsedScope,
                id: migration.id,
                logger
              });
              if (
                concurrent !== undefined &&
                concurrent.rolled_back_at === null &&
                concurrent.checksum === expectedChecksum
              ) {
                skippedApplied.push(migration.id);
                continue;
              } else {
                throw new OceanBaseMigrationError({
                  reason: 'checksum_mismatch',
                  scope: parsedScope,
                  datasource: physicalDatasource,
                  migrationId: migration.id,
                  message: `Unexpected ledger state while reapplying OceanBase DDL migration "${migration.id}"`
                });
              }
            } else {
              reapplied.push(migration.id);
            }
          }

          logger.info('Applied OceanBase DDL migration', {
            scope: parsedScope,
            datasource: physicalDatasource,
            migrationId: migration.id,
            reapplied: existing !== undefined
          });
        }

        return {
          datasource: physicalDatasource,
          applied,
          reapplied,
          skippedApplied,
          skippedUnknownFutureIds
        };
      }
    });

    datasourceReports.push(dsReport);
  }

  return {
    scope: parsedScope,
    logMode: runtime.logMode,
    datasources: datasourceReports
  };
};

/**
 * 显式按逆序执行向下兼容的 OceanBase DDL 回滚。
 *
 * - 支持按 `steps`（默认 `1`）或回滚至指定已应用 `toMigrationId`（保留该迁移，回滚其后全部已知已应用迁移）；
 * - 执行任何回滚 DDL 前先全量校验目标迁移 `down` 声明与全部已知 ID（含已回滚记录）的历史 SHA-256 一致性；
 * - 跳过账本中未知的未来版本 ID（绝不删除或误改未知未来迁移记录），并在回滚完成后写入 `rolled_back_at`。
 */
export const rollbackOceanBaseDdlMigrations = async ({
  scope,
  migrations,
  datasource = 'main',
  steps,
  toMigrationId,
  runtime: explicitRuntime,
  logger: explicitLogger,
  leaseCache,
  leaseTtlMs,
  leaseRenewIntervalMs,
  lockWaitTimeoutMs,
  lockRetryIntervalMs,
  signal
}: RollbackOceanBaseDdlMigrationsOptions): Promise<OceanBaseMigrationRollbackReport> => {
  const parsedScope = OceanBaseMigrationScopeSchema.parse(scope);
  validateOceanBaseDdlMigrations(migrations);
  const parsedLockOptions = parseOceanBaseMigrationLockOptions({
    scope: parsedScope,
    datasource,
    leaseTtlMs,
    leaseRenewIntervalMs,
    lockWaitTimeoutMs,
    lockRetryIntervalMs
  });

  if (steps !== undefined && toMigrationId !== undefined) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      scope: parsedScope,
      datasource,
      message: 'rollbackOceanBaseDdlMigrations accepts either steps or toMigrationId, not both'
    });
  }
  const effectiveSteps = steps === undefined && toMigrationId === undefined ? 1 : steps;
  if (
    effectiveSteps !== undefined &&
    (!Number.isSafeInteger(effectiveSteps) || effectiveSteps <= 0)
  ) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      scope: parsedScope,
      datasource,
      message: 'rollback steps must be a positive safe integer'
    });
  }

  const runtime = resolveActiveOceanBaseRuntime(explicitRuntime);
  const logger = explicitLogger ?? runtime.getLogger();
  const physicalDatasource = runtime.resolveEffectiveDatasource(datasource);
  const physicalKnownMigrations = selectMigrationsForPhysicalDatasource({
    migrations,
    runtime,
    physicalDatasource
  });
  const targetLogicalMigrations = physicalKnownMigrations.filter(
    (migration) => migration.datasource === datasource
  );

  if (
    toMigrationId !== undefined &&
    !targetLogicalMigrations.some((migration) => migration.id === toMigrationId)
  ) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      scope: parsedScope,
      datasource,
      migrationId: toMigrationId,
      message: `Target rollback migration "${toMigrationId}" does not exist in "${parsedScope}:${datasource}" registry`
    });
  }

  return withOceanBaseMigrationLease({
    scope: parsedScope,
    datasource: physicalDatasource,
    leaseCache,
    logger,
    parsedLockOptions,
    signal,
    fn: async (lease) => {
      const db = getOceanBaseExecutor<MigrationsLedgerDatabase>({
        datasource: physicalDatasource,
        useReadReplica: false,
        runtime
      });

      // 进入回调前已由租约入口完成首次 assertValid，先确保账本表就绪。
      await ensureMigrationsLedgerTable({
        db,
        scope: parsedScope,
        datasource: physicalDatasource
      });

      lease.assertValid();
      const ledgerRows = await readScopeLedgerRows({ db, scope: parsedScope, logger });
      const evaluation = evaluateScopeLedgerState({
        migrations: physicalKnownMigrations,
        ledgerRows
      });

      const skippedUnknownFutureIds: string[] = [];
      for (const unknown of evaluation.unknownFuture) {
        skippedUnknownFutureIds.push(unknown.id);
        logger.warn('Skipping unknown future OceanBase DDL migration during rollback', {
          scope: parsedScope,
          datasource: physicalDatasource,
          migrationId: unknown.id
        });
      }

      // 预检同物理库全部已知迁移（含已回滚记录）的历史校验和，避免在账本漂移时执行回滚。
      assertNoLedgerChecksumMismatches({
        scope: parsedScope,
        datasource: physicalDatasource,
        checksumMismatches: evaluation.checksumMismatches
      });

      if (toMigrationId !== undefined) {
        const anchorRow = evaluation.ledgerById.get(toMigrationId);
        if (anchorRow === undefined || anchorRow.rolled_back_at !== null) {
          throw new OceanBaseMigrationError({
            reason: 'invalid_migration',
            scope: parsedScope,
            datasource: physicalDatasource,
            migrationId: toMigrationId,
            message: `Target rollback anchor "${toMigrationId}" is not currently applied`
          });
        }
      }

      const activeKnownDescending = targetLogicalMigrations
        .filter((migration) => {
          const row = evaluation.ledgerById.get(migration.id);
          return row !== undefined && row.rolled_back_at === null;
        })
        .reverse();

      const candidates =
        toMigrationId !== undefined
          ? activeKnownDescending.filter((migration) => migration.id > toMigrationId)
          : activeKnownDescending.slice(0, effectiveSteps);

      // 回滚前全量校验候选迁移均声明了非空 down 语句，防止执行一半卡在无 down 迁移上。
      for (const candidate of candidates) {
        if (candidate.down === undefined || candidate.down.length === 0) {
          throw new OceanBaseMigrationError({
            reason: 'rollback_unavailable',
            scope: parsedScope,
            datasource: physicalDatasource,
            migrationId: candidate.id,
            message: `OceanBase DDL migration "${candidate.id}" does not define rollback (down) statements`
          });
        }
      }

      const rolledBack: string[] = [];
      for (const candidate of candidates) {
        const downStatements = candidate.down ?? [];
        for (const rawStatement of downStatements) {
          lease.assertValid();
          const statement = normalizeOceanBaseMigrationSql(rawStatement);
          try {
            await sql.raw(statement).execute(db);
          } catch (error) {
            throw new OceanBaseMigrationError({
              reason: 'execution_failed',
              scope: parsedScope,
              datasource: physicalDatasource,
              migrationId: candidate.id,
              message: `Failed to rollback OceanBase DDL migration "${candidate.id}" on "${physicalDatasource}"`,
              cause: error
            });
          }
        }

        lease.assertValid();
        let numUpdatedRows: bigint;
        try {
          const updateResult = await db
            .updateTable(OCEANBASE_MIGRATIONS_TABLE_NAME)
            .set({ rolled_back_at: new Date() })
            .where('scope', '=', parsedScope)
            .where('id', '=', candidate.id)
            .where('rolled_back_at', 'is', null)
            .executeTakeFirst();
          numUpdatedRows = updateResult.numUpdatedRows ?? 0n;
        } catch (error) {
          throw new OceanBaseMigrationError({
            reason: 'execution_failed',
            scope: parsedScope,
            datasource: physicalDatasource,
            migrationId: candidate.id,
            message: `Failed to record rolled back OceanBase DDL migration "${candidate.id}" in ledger`,
            cause: error
          });
        }

        if (numUpdatedRows === 0n) {
          const concurrent = await readSingleLedgerRow({
            db,
            scope: parsedScope,
            id: candidate.id,
            logger
          });
          if (concurrent !== undefined && concurrent.rolled_back_at !== null) {
            continue;
          }
          throw new OceanBaseMigrationError({
            reason: 'execution_failed',
            scope: parsedScope,
            datasource: physicalDatasource,
            migrationId: candidate.id,
            message: `Unexpected ledger state while rolling back OceanBase DDL migration "${candidate.id}"`
          });
        }

        rolledBack.push(candidate.id);
        logger.info('Rolled back OceanBase DDL migration', {
          scope: parsedScope,
          datasource: physicalDatasource,
          migrationId: candidate.id
        });
      }

      return {
        scope: parsedScope,
        datasource,
        physicalDatasource,
        rolledBack,
        skippedUnknownFutureIds
      };
    }
  });
};
