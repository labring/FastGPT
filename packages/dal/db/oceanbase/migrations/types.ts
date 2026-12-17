import { createHash } from 'node:crypto';
import z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { DbError } from '../../errors';
import { PersistedDateSchema } from '../../parse';
import type { DbDatasource } from '../../types';

/** OceanBase 版本化 DDL 迁移账本表名（每物理库独立一张，供 core 与 pro 通过 `scope` 共用）。 */
export const OCEANBASE_MIGRATIONS_TABLE_NAME = '_fg_migrations';

/**
 * OceanBase `_fg_migrations` 账本建表 DDL（100% 幂等，`utf8mb4_bin` 区分大小写，托管索引以 `fg_` 命名）。
 */
export const OCEANBASE_MIGRATIONS_LEDGER_DDL = `CREATE TABLE IF NOT EXISTS \`_fg_migrations\` (
  \`scope\` VARCHAR(32) NOT NULL,
  \`id\` VARCHAR(128) NOT NULL,
  \`checksum\` CHAR(64) NOT NULL,
  \`applied_at\` DATETIME(3) NOT NULL,
  \`rolled_back_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`scope\`, \`id\`),
  KEY \`fg_migrations_scope_applied\` (\`scope\`, \`applied_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/** 允许的迁移作用域（开源主仓 `core` 与商业版 `pro` 共享物理库账本但互不干扰）。 */
export const OceanBaseMigrationScopeSchema = strictEnum(['core', 'pro'], {
  reason: 'OceanBase DDL 迁移作用域决定账本分区与 Redis 租约锁键，非法值必须 fail-fast 拒绝'
});
export type OceanBaseMigrationScope = z.infer<typeof OceanBaseMigrationScopeSchema>;

/** 单条版本化 OceanBase DDL 迁移声明。 */
export type OceanBaseDdlMigration = {
  /** 严格递增排序的迁移标识（推荐 `YYYYMMDD_NNNN_<slug>`），同 scope 下跨数据源全局唯一且不可复用。 */
  readonly id: string;
  /** 逻辑数据源归属：`shared` 日志模式下 `main` 与 `log` 同落主库，`separate` 模式下分落各自物理库。 */
  readonly datasource: DbDatasource;
  /** 简短说明（用于日志与只读 inspect 报告）。 */
  readonly description: string;
  /** 正向幂等 DDL 语句序列（每条执行前都会通过 Redis Lease `assertValid()` 校验持有权）。 */
  readonly up: readonly string[];
  /** 可选向下兼容回滚 DDL 语句序列（仅显式执行回滚时按逆序执行）。 */
  readonly down?: readonly string[];
};

export type OceanBaseMigrationErrorReason =
  | 'invalid_migration'
  | 'checksum_mismatch'
  | 'lease_unavailable'
  | 'lease_lost'
  | 'rollback_unavailable'
  | 'execution_failed';

/** OceanBase DDL 迁移器结构化异常（保留原始 `cause` 并附带精确归因与定位元信息）。 */
export class OceanBaseMigrationError extends DbError {
  readonly reason: OceanBaseMigrationErrorReason;
  readonly scope?: OceanBaseMigrationScope;
  readonly datasource?: DbDatasource;
  readonly migrationId?: string;

  constructor({
    message,
    reason,
    scope,
    datasource,
    migrationId,
    cause
  }: {
    message: string;
    reason: OceanBaseMigrationErrorReason;
    scope?: OceanBaseMigrationScope;
    datasource?: DbDatasource;
    migrationId?: string;
    cause?: unknown;
  }) {
    super({ message, code: 'DB_OPERATION_FAILED', cause });
    this.reason = reason;
    this.scope = scope;
    this.datasource = datasource;
    this.migrationId = migrationId;
  }
}

export const OceanBaseMigrationLedgerRowSchema = z.object({
  scope: z.string().min(1),
  id: z.string().min(1),
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
  applied_at: PersistedDateSchema,
  rolled_back_at: PersistedDateSchema.nullable()
});

export type OceanBaseMigrationLedgerRow = z.infer<typeof OceanBaseMigrationLedgerRowSchema>;

export type OceanBaseMigrationDatasourceRunReport = {
  datasource: DbDatasource;
  applied: string[];
  reapplied: string[];
  skippedApplied: string[];
  skippedUnknownFutureIds: string[];
};

export type OceanBaseMigrationRunReport = {
  scope: OceanBaseMigrationScope;
  logMode: 'shared' | 'separate';
  datasources: OceanBaseMigrationDatasourceRunReport[];
};

export type OceanBaseMigrationRollbackReport = {
  scope: OceanBaseMigrationScope;
  datasource: DbDatasource;
  physicalDatasource: DbDatasource;
  rolledBack: string[];
  skippedUnknownFutureIds: string[];
};

export type OceanBaseMigrationAppliedEntry = {
  id: string;
  datasource: DbDatasource;
  description: string;
  checksum: string;
  appliedAt: Date;
};

export type OceanBaseMigrationPendingEntry = {
  id: string;
  datasource: DbDatasource;
  description: string;
  checksum: string;
};

export type OceanBaseMigrationRolledBackEntry = {
  id: string;
  datasource: DbDatasource;
  description: string;
  checksum: string;
  appliedAt: Date;
  rolledBackAt: Date;
};

export type OceanBaseMigrationChecksumMismatch = {
  id: string;
  datasource: DbDatasource;
  expectedChecksum: string;
  actualChecksum: string;
  appliedAt: Date;
};

export type OceanBaseMigrationUnknownFutureEntry = {
  id: string;
  checksum: string;
  appliedAt: Date;
};

export type OceanBaseMigrationDatasourceInspectReport = {
  datasource: DbDatasource;
  ledgerExists: boolean;
  healthy: boolean;
  /** 为 `true` 当且仅当账本表已存在（`ledgerExists`）、零校验和漂移（`healthy`）且无待执行或已回滚迁移。 */
  upToDate: boolean;
  applied: OceanBaseMigrationAppliedEntry[];
  pending: OceanBaseMigrationPendingEntry[];
  rolledBack: OceanBaseMigrationRolledBackEntry[];
  checksumMismatches: OceanBaseMigrationChecksumMismatch[];
  unknownFuture: OceanBaseMigrationUnknownFutureEntry[];
};

export type OceanBaseMigrationInspectReport = {
  scope: OceanBaseMigrationScope;
  logMode: 'shared' | 'separate';
  healthy: boolean;
  /** 所有目标物理库均满足 `ledgerExists && healthy && pending.length === 0 && rolledBack.length === 0` 时为 `true`。 */
  upToDate: boolean;
  datasources: OceanBaseMigrationDatasourceInspectReport[];
};

const VALID_MIGRATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 统一规范化单条 DDL 文本（统一换行并去除首尾空白），避免跨平台换行符引起 SHA-256 误漂移。 */
export const normalizeOceanBaseMigrationSql = (statement: string): string =>
  statement.replaceAll('\r\n', '\n').trim();

/** 计算单条迁移 `up` SQL 序列的 SHA-256 校验和（64 位小写十六进制）。 */
export const computeOceanBaseMigrationChecksum = (
  migration: Pick<OceanBaseDdlMigration, 'up'>
): string => {
  const normalizedStatements = migration.up.map(normalizeOceanBaseMigrationSql);
  return createHash('sha256').update(JSON.stringify(normalizedStatements), 'utf8').digest('hex');
};

/**
 * 构建 OceanBase DDL 迁移的 Redis Lease 逻辑键（`LeaseCache` 自动加 `lock:` 前缀，
 * 物理键即 `lock:ob-ddl-migration:<scope>:<datasource>`）。
 */
export const buildOceanBaseDdlMigrationLeaseKey = ({
  scope,
  datasource
}: {
  scope: OceanBaseMigrationScope;
  datasource: DbDatasource;
}): string => `ob-ddl-migration:${scope}:${datasource}`;

/**
 * 在执行或静态守卫阶段校验迁移注册表完整性：
 * - `id` 合法、同 scope 跨数据源全局唯一（保障 `logMode === 'shared'` 同库不撞主键）且按字典序严格递增；
 * - `up` 非空且每条 SQL 去空白后非空；声明 `down` 时同样要求非空语句。
 */
export const validateOceanBaseDdlMigrations = (
  migrations: readonly OceanBaseDdlMigration[]
): void => {
  const seenIds = new Set<string>();
  let previousId: string | undefined;

  for (const migration of migrations) {
    if (!VALID_MIGRATION_ID_RE.test(migration.id)) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        datasource: migration.datasource,
        message: `Invalid OceanBase DDL migration id "${migration.id}"`
      });
    }
    if (seenIds.has(migration.id)) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        datasource: migration.datasource,
        message: `Duplicate OceanBase DDL migration id "${migration.id}"`
      });
    }
    if (previousId !== undefined && migration.id <= previousId) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        datasource: migration.datasource,
        message: `OceanBase DDL migrations must be strictly sorted by id ascending ("${migration.id}" after "${previousId}")`
      });
    }
    if (migration.datasource !== 'main' && migration.datasource !== 'log') {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        message: `Unsupported OceanBase DDL migration datasource "${String(migration.datasource)}"`
      });
    }
    if (migration.up.length === 0) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        datasource: migration.datasource,
        message: `OceanBase DDL migration "${migration.id}" must declare at least one up statement`
      });
    }
    for (const statement of migration.up) {
      if (normalizeOceanBaseMigrationSql(statement).length === 0) {
        throw new OceanBaseMigrationError({
          reason: 'invalid_migration',
          migrationId: migration.id,
          datasource: migration.datasource,
          message: `OceanBase DDL migration "${migration.id}" contains an empty up statement`
        });
      }
    }
    if (migration.down !== undefined) {
      for (const statement of migration.down) {
        if (normalizeOceanBaseMigrationSql(statement).length === 0) {
          throw new OceanBaseMigrationError({
            reason: 'invalid_migration',
            migrationId: migration.id,
            datasource: migration.datasource,
            message: `OceanBase DDL migration "${migration.id}" contains an empty down statement`
          });
        }
      }
    }

    seenIds.add(migration.id);
    previousId = migration.id;
  }
};
