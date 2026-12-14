import type { DbRuntime } from '../../runtime';
import { getOceanBaseExecutor } from '../base';
import {
  evaluateScopeLedgerState,
  readScopeLedgerRowsIfExists,
  resolveActiveOceanBaseRuntime,
  resolvePhysicalDatasources,
  selectMigrationsForPhysicalDatasource,
  type MigrationsLedgerDatabase
} from './ledger';
import {
  OceanBaseMigrationScopeSchema,
  validateOceanBaseDdlMigrations,
  type OceanBaseDdlMigration,
  type OceanBaseMigrationDatasourceInspectReport,
  type OceanBaseMigrationInspectReport,
  type OceanBaseMigrationScope
} from './types';

export type InspectOceanBaseDdlMigrationsOptions = {
  scope: OceanBaseMigrationScope;
  migrations: readonly OceanBaseDdlMigration[];
  runtime?: DbRuntime;
};

/**
 * 严格只读巡检 OceanBase DDL 迁移账本状态（零写操作、不建表、不持写锁、零 Redis 依赖）。
 *
 * - 账本表尚未创建（`ER_NO_SUCH_TABLE` / `1146`）时安全返回 `ledgerExists: false`（`upToDate: false`）并将全部迁移列为 `pending`；
 * - 复用公共账本状态判定，对所有已存在的已知 ID（含已回滚记录）优先校验历史 SHA-256，发现漂移即归入 `checksumMismatches`（`healthy: false`）；
 * - `upToDate` 为 `true` 当且仅当 `ledgerExists && healthy && pending.length === 0 && rolledBack.length === 0`。
 */
export const inspectOceanBaseDdlMigrations = async ({
  scope,
  migrations,
  runtime: explicitRuntime
}: InspectOceanBaseDdlMigrationsOptions): Promise<OceanBaseMigrationInspectReport> => {
  const parsedScope = OceanBaseMigrationScopeSchema.parse(scope);
  validateOceanBaseDdlMigrations(migrations);

  const runtime = resolveActiveOceanBaseRuntime(explicitRuntime);
  const logger = runtime.getLogger();
  const physicalDatasources = resolvePhysicalDatasources(runtime);
  const datasources: OceanBaseMigrationDatasourceInspectReport[] = [];

  for (const physicalDatasource of physicalDatasources) {
    const scopedMigrations = selectMigrationsForPhysicalDatasource({
      migrations,
      runtime,
      physicalDatasource
    });
    const db = getOceanBaseExecutor<MigrationsLedgerDatabase>({
      datasource: physicalDatasource,
      // 巡检直接读取主写池，确保返回权威账本视图而非滞后只读副本。
      useReadReplica: false,
      runtime
    });

    const { ledgerExists, rows: ledgerRows } = await readScopeLedgerRowsIfExists({
      db,
      scope: parsedScope,
      logger
    });
    const evaluation = evaluateScopeLedgerState({
      migrations: scopedMigrations,
      ledgerRows
    });

    const healthy = evaluation.checksumMismatches.length === 0;
    const upToDate =
      ledgerExists &&
      healthy &&
      evaluation.pending.length === 0 &&
      evaluation.rolledBack.length === 0;

    datasources.push({
      datasource: physicalDatasource,
      ledgerExists,
      healthy,
      upToDate,
      applied: evaluation.applied,
      pending: evaluation.pending,
      rolledBack: evaluation.rolledBack,
      checksumMismatches: evaluation.checksumMismatches,
      unknownFuture: evaluation.unknownFuture
    });
  }

  const healthy = datasources.every((ds) => ds.healthy);
  const upToDate = datasources.every((ds) => ds.upToDate);

  return {
    scope: parsedScope,
    logMode: runtime.logMode,
    healthy,
    upToDate,
    datasources
  };
};
