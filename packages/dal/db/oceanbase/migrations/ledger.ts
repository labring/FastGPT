import type { Kysely } from 'kysely';
import { DbConfigurationError } from '../../errors';
import { parseRepoRow } from '../../parse';
import { getDbRuntime, type DbRuntime } from '../../runtime';
import type { DbDatasource, DbLogger } from '../../types';
import {
  computeOceanBaseMigrationChecksum,
  OCEANBASE_MIGRATIONS_TABLE_NAME,
  OceanBaseMigrationError,
  OceanBaseMigrationLedgerRowSchema,
  type OceanBaseDdlMigration,
  type OceanBaseMigrationAppliedEntry,
  type OceanBaseMigrationChecksumMismatch,
  type OceanBaseMigrationLedgerRow,
  type OceanBaseMigrationPendingEntry,
  type OceanBaseMigrationRolledBackEntry,
  type OceanBaseMigrationScope,
  type OceanBaseMigrationUnknownFutureEntry
} from './types';

export type MigrationsLedgerDatabase = {
  [OCEANBASE_MIGRATIONS_TABLE_NAME]: OceanBaseMigrationLedgerRow;
};

export type ScopeLedgerEvaluation = {
  applied: OceanBaseMigrationAppliedEntry[];
  pending: OceanBaseMigrationPendingEntry[];
  rolledBack: OceanBaseMigrationRolledBackEntry[];
  checksumMismatches: OceanBaseMigrationChecksumMismatch[];
  unknownFuture: OceanBaseMigrationUnknownFutureEntry[];
  checksumById: Map<string, string>;
  ledgerById: Map<string, OceanBaseMigrationLedgerRow>;
};

const isOceanBaseTableNotFoundError = (error: unknown, depth = 0): boolean => {
  if (depth > 3 || error === null || error === undefined || typeof error !== 'object') {
    return false;
  }
  if ('code' in error && error.code === 'ER_NO_SUCH_TABLE') {
    return true;
  }
  if ('errno' in error && error.errno === 1146) {
    return true;
  }
  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return isOceanBaseTableNotFoundError(error.cause, depth + 1);
  }
  return false;
};

export const resolveActiveOceanBaseRuntime = (explicitRuntime?: DbRuntime): DbRuntime => {
  const runtime = explicitRuntime ?? getDbRuntime('oceanbase');
  runtime.assertOpen('run OceanBase DDL migrations');
  if (runtime.dialect !== 'oceanbase') {
    throw new DbConfigurationError(
      `Cannot run OceanBase DDL migrations when DbRuntime is configured for dialect "${runtime.dialect}"`
    );
  }
  return runtime;
};

export const resolvePhysicalDatasources = (runtime: DbRuntime): readonly DbDatasource[] =>
  runtime.hasSeparateLogDatabase() ? ['main', 'log'] : ['main'];

export const selectMigrationsForPhysicalDatasource = ({
  migrations,
  runtime,
  physicalDatasource
}: {
  migrations: readonly OceanBaseDdlMigration[];
  runtime: DbRuntime;
  physicalDatasource: DbDatasource;
}): readonly OceanBaseDdlMigration[] => {
  if (!runtime.hasSeparateLogDatabase()) {
    return migrations;
  }
  return migrations.filter((migration) => migration.datasource === physicalDatasource);
};

export const readScopeLedgerRows = async ({
  db,
  scope,
  logger
}: {
  db: Kysely<MigrationsLedgerDatabase>;
  scope: OceanBaseMigrationScope;
  logger: DbLogger;
}): Promise<OceanBaseMigrationLedgerRow[]> => {
  const rawRows = await db
    .selectFrom(OCEANBASE_MIGRATIONS_TABLE_NAME)
    .select(['scope', 'id', 'checksum', 'applied_at', 'rolled_back_at'])
    .where('scope', '=', scope)
    .orderBy('id', 'asc')
    .execute();

  // 账本表属于权威控制面元数据，严禁 Warn & Skip 静默丢行；单行损坏立即 Fail-Fast。
  return rawRows.map((row) =>
    parseRepoRow({
      table: OCEANBASE_MIGRATIONS_TABLE_NAME,
      schema: OceanBaseMigrationLedgerRowSchema,
      row,
      logger
    })
  );
};

/** 严格只读读取作用域账本行；若账本表尚未建立（`ER_NO_SUCH_TABLE` / `1146`）返回空集而不触发建表。 */
export const readScopeLedgerRowsIfExists = async ({
  db,
  scope,
  logger
}: {
  db: Kysely<MigrationsLedgerDatabase>;
  scope: OceanBaseMigrationScope;
  logger: DbLogger;
}): Promise<{ ledgerExists: boolean; rows: OceanBaseMigrationLedgerRow[] }> => {
  try {
    const rows = await readScopeLedgerRows({ db, scope, logger });
    return { ledgerExists: true, rows };
  } catch (error) {
    if (isOceanBaseTableNotFoundError(error)) {
      return { ledgerExists: false, rows: [] };
    }
    throw error;
  }
};

/**
 * 巡检与执行共用的单一账本状态判定：
 * - 对所有已存在于账本中的已知迁移 ID（无论当前生效还是已回滚），**优先比较历史 SHA-256 校验和**；
 *   回滚只改变生效状态，严禁篡改历史 ID 的 `up` SQL 后借重放覆盖原校验和；
 * - 校验和通过后再区分 `rolledBack`（待重放）与 `applied`（已生效）；
 * - 账本中存在但当前注册表未知的生效记录归入 `unknownFuture`（向前兼容二进制回滚）。
 */
export const evaluateScopeLedgerState = ({
  migrations,
  ledgerRows
}: {
  migrations: readonly OceanBaseDdlMigration[];
  ledgerRows: readonly OceanBaseMigrationLedgerRow[];
}): ScopeLedgerEvaluation => {
  const ledgerById = new Map(ledgerRows.map((row) => [row.id, row]));
  const knownById = new Map(migrations.map((migration) => [migration.id, migration]));
  const checksumById = new Map<string, string>();

  const applied: OceanBaseMigrationAppliedEntry[] = [];
  const pending: OceanBaseMigrationPendingEntry[] = [];
  const rolledBack: OceanBaseMigrationRolledBackEntry[] = [];
  const checksumMismatches: OceanBaseMigrationChecksumMismatch[] = [];
  const unknownFuture: OceanBaseMigrationUnknownFutureEntry[] = [];

  for (const migration of migrations) {
    const expectedChecksum = computeOceanBaseMigrationChecksum(migration);
    checksumById.set(migration.id, expectedChecksum);
    const row = ledgerById.get(migration.id);

    if (row === undefined) {
      pending.push({
        id: migration.id,
        datasource: migration.datasource,
        description: migration.description,
        checksum: expectedChecksum
      });
      continue;
    }

    if (row.checksum !== expectedChecksum) {
      checksumMismatches.push({
        id: migration.id,
        datasource: migration.datasource,
        expectedChecksum,
        actualChecksum: row.checksum,
        appliedAt: row.applied_at
      });
      continue;
    }

    if (row.rolled_back_at !== null) {
      rolledBack.push({
        id: migration.id,
        datasource: migration.datasource,
        description: migration.description,
        checksum: row.checksum,
        appliedAt: row.applied_at,
        rolledBackAt: row.rolled_back_at
      });
      continue;
    }

    applied.push({
      id: migration.id,
      datasource: migration.datasource,
      description: migration.description,
      checksum: row.checksum,
      appliedAt: row.applied_at
    });
  }

  for (const row of ledgerRows) {
    if (!knownById.has(row.id) && row.rolled_back_at === null) {
      unknownFuture.push({
        id: row.id,
        checksum: row.checksum,
        appliedAt: row.applied_at
      });
    }
  }

  return {
    applied,
    pending,
    rolledBack,
    checksumMismatches,
    unknownFuture,
    checksumById,
    ledgerById
  };
};

export const assertNoLedgerChecksumMismatches = ({
  scope,
  datasource,
  checksumMismatches
}: {
  scope: OceanBaseMigrationScope;
  datasource: DbDatasource;
  checksumMismatches: readonly OceanBaseMigrationChecksumMismatch[];
}): void => {
  const firstMismatch = checksumMismatches[0];
  if (firstMismatch !== undefined) {
    throw new OceanBaseMigrationError({
      reason: 'checksum_mismatch',
      scope,
      datasource,
      migrationId: firstMismatch.id,
      message: `OceanBase DDL migration "${firstMismatch.id}" checksum mismatch (expected=${firstMismatch.expectedChecksum}, actual=${firstMismatch.actualChecksum})`
    });
  }
};

export const readSingleLedgerRow = async ({
  db,
  scope,
  id,
  logger
}: {
  db: Kysely<MigrationsLedgerDatabase>;
  scope: OceanBaseMigrationScope;
  id: string;
  logger: DbLogger;
}): Promise<OceanBaseMigrationLedgerRow | undefined> => {
  const raw = await db
    .selectFrom(OCEANBASE_MIGRATIONS_TABLE_NAME)
    .select(['scope', 'id', 'checksum', 'applied_at', 'rolled_back_at'])
    .where('scope', '=', scope)
    .where('id', '=', id)
    .executeTakeFirst();

  if (raw === undefined) {
    return undefined;
  }

  return parseRepoRow({
    table: OCEANBASE_MIGRATIONS_TABLE_NAME,
    schema: OceanBaseMigrationLedgerRowSchema,
    row: raw,
    logger
  });
};
