import type z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { DbError } from '../../errors';
import type { DbDatasource } from '../../types';

export const DEFAULT_OCEANBASE_TTL_BATCH_SIZE = 500;
export const MAX_OCEANBASE_TTL_BATCH_SIZE = 5_000;
export const DEFAULT_OCEANBASE_TTL_MAX_BATCHES_PER_RUN = 50;
export const DEFAULT_OCEANBASE_TTL_MAX_DURATION_MS = 120_000;
export const DEFAULT_OCEANBASE_TTL_BATCH_PAUSE_MS = 0;
export const DEFAULT_OCEANBASE_TTL_LEASE_TTL_MS = 60_000;

const SAFE_SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const VALID_TTL_POLICY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 允许的 OceanBase TTL 清理作用域（开源主仓 `core` 与商业版 `pro` 使用独立 Redis 租约锁空间）。 */
export const OceanBaseTtlScopeSchema = strictEnum(['core', 'pro'], {
  reason: 'OceanBase TTL 清理作用域决定 Redis 租约锁命名空间与归属隔离，非法值必须 fail-fast 拒绝'
});
export type OceanBaseTtlScope = z.infer<typeof OceanBaseTtlScopeSchema>;

export type OceanBaseTtlErrorReason =
  | 'invalid_policy'
  | 'lease_unavailable'
  | 'lease_lost'
  | 'execution_failed';

/** OceanBase TTL 分批清理框架结构化异常（保留原始 `cause` 并附带策略定位信息）。 */
export class OceanBaseTtlError extends DbError {
  readonly reason: OceanBaseTtlErrorReason;
  readonly scope?: OceanBaseTtlScope;
  readonly datasource?: DbDatasource;
  readonly policyId?: string;
  readonly table?: string;

  constructor({
    message,
    reason,
    scope,
    datasource,
    policyId,
    table,
    cause
  }: {
    message: string;
    reason: OceanBaseTtlErrorReason;
    scope?: OceanBaseTtlScope;
    datasource?: DbDatasource;
    policyId?: string;
    table?: string;
    cause?: unknown;
  }) {
    super({ message, code: 'DB_OPERATION_FAILED', cause });
    this.reason = reason;
    this.scope = scope;
    this.datasource = datasource;
    this.policyId = policyId;
    this.table = table;
  }
}

/** ER 拆表关联子表清理声明（与过期父行在同一短事务内先锁父表复核过期、再删子表、最后删父表）。 */
export type OceanBaseTtlChildTable = {
  readonly table: string;
  readonly foreignKeyColumn: string;
  /** 父表关联列名，缺省复用策略 `idColumn`（默认 `'_id'`）。 */
  readonly parentColumn?: string;
};

/**
 * 过期判定策略（判别联合）：
 * - `deadline`：时间列本身存储到期截止时间（如 `expired_time` / `purge_at`），命中 `timeColumn <= now - graceMs`；
 * - `fixed_retention`：时间列存储创建/事件时间，命中 `timeColumn <= now - retentionMs`；
 * - `dynamic_retention_hours`：每轮运行动态读取保留小时数（返回 `null`/`undefined`/`0` 时跳过清理）。
 */
export type OceanBaseTtlRetentionPolicy =
  | {
      readonly mode: 'deadline';
      readonly graceMs?: number;
    }
  | {
      readonly mode: 'fixed_retention';
      readonly retentionMs: number;
    }
  | {
      readonly mode: 'dynamic_retention_hours';
      readonly resolveRetentionHours: () =>
        | number
        | null
        | undefined
        | Promise<number | null | undefined>;
      readonly defaultRetentionHours?: number;
    };

/** 单张 OceanBase 表的声明式 TTL 分批清理策略。 */
export type OceanBaseTtlPolicy = {
  readonly id: string;
  readonly table: string;
  readonly datasource: DbDatasource;
  readonly timeColumn: string;
  /** 主键/决胜游标列名（默认 `'_id'`）。 */
  readonly idColumn?: string;
  readonly retention: OceanBaseTtlRetentionPolicy;
  readonly childTables?: readonly OceanBaseTtlChildTable[];
  readonly batchSize?: number;
  readonly maxBatchesPerRun?: number;
  readonly maxDurationMs?: number;
  readonly batchPauseMs?: number;
  readonly description?: string;
};

export type OceanBaseTtlRunDefaults = {
  readonly batchSize?: number;
  readonly maxBatchesPerRun?: number;
  readonly maxDurationMs?: number;
  readonly batchPauseMs?: number;
};

export type OceanBaseTtlExecutionLimits = {
  batchSize: number;
  maxBatchesPerRun: number;
  maxDurationMs: number;
  batchPauseMs: number;
};

export type OceanBaseTtlTableRunStatus =
  | 'completed'
  | 'capped'
  | 'skipped_disabled'
  | 'skipped_missing_table'
  | 'failed';

export type OceanBaseTtlTableRunReport = {
  id: string;
  table: string;
  datasource: DbDatasource;
  physicalDatasource: DbDatasource;
  status: OceanBaseTtlTableRunStatus;
  cutoff: Date | null;
  scannedRows: number;
  deletedRows: number;
  childDeletedRows: number;
  batchesExecuted: number;
  reachedBatchLimit: boolean;
  durationMs: number;
  errorMessage?: string;
};

export type OceanBaseTtlDatasourceRunReport = {
  datasource: DbDatasource;
  skippedLeaseUnavailable: boolean;
  tables: OceanBaseTtlTableRunReport[];
  totalDeletedRows: number;
  totalChildDeletedRows: number;
  durationMs: number;
};

export type OceanBaseTtlRunReport = {
  scope: OceanBaseTtlScope;
  logMode: 'shared' | 'separate';
  datasources: OceanBaseTtlDatasourceRunReport[];
  totalDeletedRows: number;
  totalChildDeletedRows: number;
};

const assertSafeSqlIdentifier = ({
  value,
  label,
  policy
}: {
  value: string;
  label: string;
  policy: Pick<OceanBaseTtlPolicy, 'id' | 'table' | 'datasource'>;
}): void => {
  if (!SAFE_SQL_IDENTIFIER_RE.test(value)) {
    throw new OceanBaseTtlError({
      reason: 'invalid_policy',
      policyId: policy.id,
      table: policy.table,
      datasource: policy.datasource,
      message: `Invalid SQL identifier for ${label} ("${value}") in OceanBase TTL policy "${policy.id}"`
    });
  }
};

const assertSafeIntegerRange = ({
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
  policy: Pick<OceanBaseTtlPolicy, 'id' | 'table' | 'datasource'>;
}): void => {
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const rangeDesc = max !== undefined ? `[${min}, ${max}]` : `>= ${min}`;
    throw new OceanBaseTtlError({
      reason: 'invalid_policy',
      policyId: policy.id,
      table: policy.table,
      datasource: policy.datasource,
      message: `OceanBase TTL policy "${policy.id}" requires ${label} to be an integer ${rangeDesc}, received ${String(value)}`
    });
  }
};

/** 归并策略配置、运行默认值与框架默认常量，并共用同一套整数范围校验。 */
export const resolveOceanBaseTtlExecutionLimits = ({
  policy,
  defaults
}: {
  policy: Pick<
    OceanBaseTtlPolicy,
    | 'id'
    | 'table'
    | 'datasource'
    | 'batchSize'
    | 'maxBatchesPerRun'
    | 'maxDurationMs'
    | 'batchPauseMs'
  >;
  defaults?: OceanBaseTtlRunDefaults;
}): OceanBaseTtlExecutionLimits => {
  const batchSize = policy.batchSize ?? defaults?.batchSize ?? DEFAULT_OCEANBASE_TTL_BATCH_SIZE;
  const maxBatchesPerRun =
    policy.maxBatchesPerRun ??
    defaults?.maxBatchesPerRun ??
    DEFAULT_OCEANBASE_TTL_MAX_BATCHES_PER_RUN;
  const maxDurationMs =
    policy.maxDurationMs ?? defaults?.maxDurationMs ?? DEFAULT_OCEANBASE_TTL_MAX_DURATION_MS;
  const batchPauseMs =
    policy.batchPauseMs ?? defaults?.batchPauseMs ?? DEFAULT_OCEANBASE_TTL_BATCH_PAUSE_MS;

  assertSafeIntegerRange({
    value: batchSize,
    label: 'batchSize',
    min: 1,
    max: MAX_OCEANBASE_TTL_BATCH_SIZE,
    policy
  });
  assertSafeIntegerRange({
    value: maxBatchesPerRun,
    label: 'maxBatchesPerRun',
    min: 1,
    policy
  });
  assertSafeIntegerRange({
    value: maxDurationMs,
    label: 'maxDurationMs',
    min: 1,
    policy
  });
  assertSafeIntegerRange({
    value: batchPauseMs,
    label: 'batchPauseMs',
    min: 0,
    policy
  });

  return {
    batchSize,
    maxBatchesPerRun,
    maxDurationMs,
    batchPauseMs
  };
};

const cloneAndFreezePolicy = (policy: OceanBaseTtlPolicy): OceanBaseTtlPolicy => {
  const frozenRetention: OceanBaseTtlRetentionPolicy = Object.freeze({ ...policy.retention });
  const frozenChildren =
    policy.childTables !== undefined
      ? Object.freeze(policy.childTables.map((child) => Object.freeze({ ...child })))
      : undefined;

  return Object.freeze({
    ...policy,
    retention: frozenRetention,
    ...(frozenChildren !== undefined ? { childTables: frozenChildren } : {})
  });
};

/** 校验单条 OceanBase TTL 策略的标识符安全性、数据源、子表关系与批处理上下界。 */
export const validateOceanBaseTtlPolicy = (policy: OceanBaseTtlPolicy): void => {
  if (!VALID_TTL_POLICY_ID_RE.test(policy.id)) {
    throw new OceanBaseTtlError({
      reason: 'invalid_policy',
      policyId: policy.id,
      table: policy.table,
      datasource: policy.datasource,
      message: `Invalid OceanBase TTL policy id "${policy.id}"`
    });
  }
  if (policy.datasource !== 'main' && policy.datasource !== 'log') {
    throw new OceanBaseTtlError({
      reason: 'invalid_policy',
      policyId: policy.id,
      table: policy.table,
      message: `Unsupported OceanBase TTL policy datasource "${String(policy.datasource)}" in policy "${policy.id}"`
    });
  }

  assertSafeSqlIdentifier({ value: policy.table, label: 'table', policy });
  assertSafeSqlIdentifier({ value: policy.timeColumn, label: 'timeColumn', policy });
  const idColumn = policy.idColumn ?? '_id';
  assertSafeSqlIdentifier({ value: idColumn, label: 'idColumn', policy });

  if (policy.childTables !== undefined) {
    const seenChildTables = new Set<string>();
    for (const child of policy.childTables) {
      assertSafeSqlIdentifier({ value: child.table, label: 'childTable.table', policy });
      assertSafeSqlIdentifier({
        value: child.foreignKeyColumn,
        label: 'childTable.foreignKeyColumn',
        policy
      });
      if (child.parentColumn !== undefined) {
        assertSafeSqlIdentifier({
          value: child.parentColumn,
          label: 'childTable.parentColumn',
          policy
        });
      }
      if (child.table === policy.table) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `OceanBase TTL policy "${policy.id}" cannot list its own table "${policy.table}" as a child table`
        });
      }
      if (seenChildTables.has(child.table)) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `OceanBase TTL policy "${policy.id}" declares duplicate child table "${child.table}"`
        });
      }
      seenChildTables.add(child.table);
    }
  }

  switch (policy.retention.mode) {
    case 'deadline': {
      if (policy.retention.graceMs !== undefined) {
        assertSafeIntegerRange({
          value: policy.retention.graceMs,
          label: 'retention.graceMs',
          min: 0,
          policy
        });
      }
      break;
    }
    case 'fixed_retention': {
      assertSafeIntegerRange({
        value: policy.retention.retentionMs,
        label: 'retention.retentionMs',
        min: 1,
        policy
      });
      break;
    }
    case 'dynamic_retention_hours': {
      if (typeof policy.retention.resolveRetentionHours !== 'function') {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `OceanBase TTL policy "${policy.id}" requires retention.resolveRetentionHours to be a function`
        });
      }
      if (policy.retention.defaultRetentionHours !== undefined) {
        const hours = policy.retention.defaultRetentionHours;
        if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0) {
          throw new OceanBaseTtlError({
            reason: 'invalid_policy',
            policyId: policy.id,
            table: policy.table,
            datasource: policy.datasource,
            message: `OceanBase TTL policy "${policy.id}" requires retention.defaultRetentionHours to be a finite number >= 0, received ${String(hours)}`
          });
        }
      }
      break;
    }
    default: {
      throw new OceanBaseTtlError({
        reason: 'invalid_policy',
        policyId: policy.id,
        table: policy.table,
        datasource: policy.datasource,
        message: `Unsupported OceanBase TTL retention mode in policy "${policy.id}"`
      });
    }
  }

  resolveOceanBaseTtlExecutionLimits({ policy });
};

/** 校验策略列表中每条策略合法且 `id` 全局唯一。 */
export const validateOceanBaseTtlPolicies = (policies: readonly OceanBaseTtlPolicy[]): void => {
  const seenIds = new Set<string>();
  for (const policy of policies) {
    validateOceanBaseTtlPolicy(policy);
    if (seenIds.has(policy.id)) {
      throw new OceanBaseTtlError({
        reason: 'invalid_policy',
        policyId: policy.id,
        table: policy.table,
        datasource: policy.datasource,
        message: `Duplicate OceanBase TTL policy id "${policy.id}"`
      });
    }
    seenIds.add(policy.id);
  }
};

/**
 * 构建 OceanBase TTL 后台清理的 Redis Lease 逻辑键（`LeaseCache` 自动加 `lock:` 前缀，
 * 物理键即 `lock:ob-ttl-cleanup:<scope>:<datasource>`）。
 */
export const buildOceanBaseTtlLeaseKey = ({
  scope,
  datasource
}: {
  scope: OceanBaseTtlScope;
  datasource: DbDatasource;
}): string => `ob-ttl-cleanup:${scope}:${datasource}`;

/**
 * 声明式 OceanBase TTL 策略注册表：
 * - 统一收口策略校验、唯一 `id` 防重与不可变快照读取；
 * - 供 `core` 与 `pro` 分别声明各自作用域的 TTL 表清单，零数据库或 Redis 导入副作用。
 */
export class OceanBaseTtlRegistry {
  private readonly policies = new Map<string, OceanBaseTtlPolicy>();

  constructor(initialPolicies: readonly OceanBaseTtlPolicy[] = []) {
    this.registerMany(initialPolicies);
  }

  get size(): number {
    return this.policies.size;
  }

  register(policy: OceanBaseTtlPolicy): this {
    validateOceanBaseTtlPolicy(policy);
    if (this.policies.has(policy.id)) {
      throw new OceanBaseTtlError({
        reason: 'invalid_policy',
        policyId: policy.id,
        table: policy.table,
        datasource: policy.datasource,
        message: `Duplicate OceanBase TTL policy id "${policy.id}"`
      });
    }
    this.policies.set(policy.id, cloneAndFreezePolicy(policy));
    return this;
  }

  registerMany(policies: readonly OceanBaseTtlPolicy[]): this {
    // 先全量校验再批量写入，保证冲突或非法条目不会留下半注册状态。
    validateOceanBaseTtlPolicies(policies);
    for (const policy of policies) {
      if (this.policies.has(policy.id)) {
        throw new OceanBaseTtlError({
          reason: 'invalid_policy',
          policyId: policy.id,
          table: policy.table,
          datasource: policy.datasource,
          message: `Duplicate OceanBase TTL policy id "${policy.id}"`
        });
      }
    }
    for (const policy of policies) {
      this.policies.set(policy.id, cloneAndFreezePolicy(policy));
    }
    return this;
  }

  get(id: string): OceanBaseTtlPolicy | undefined {
    return this.policies.get(id);
  }

  has(id: string): boolean {
    return this.policies.has(id);
  }

  list(filter?: { datasource?: DbDatasource }): OceanBaseTtlPolicy[] {
    const all = Array.from(this.policies.values());
    if (filter?.datasource === undefined) {
      return all;
    }
    return all.filter((policy) => policy.datasource === filter.datasource);
  }

  snapshot(): readonly OceanBaseTtlPolicy[] {
    return Object.freeze(Array.from(this.policies.values()));
  }
}

export const createOceanBaseTtlRegistry = (
  initialPolicies: readonly OceanBaseTtlPolicy[] = []
): OceanBaseTtlRegistry => new OceanBaseTtlRegistry(initialPolicies);
