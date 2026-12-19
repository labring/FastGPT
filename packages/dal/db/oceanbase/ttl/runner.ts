import {
  LeaseCache,
  RedisLeaseLostError,
  RedisLeaseUnavailableError,
  type WithLeaseOptions
} from '../../../redis/caches/lease';
import {
  buildSafeDbErrorLogFields,
  DbConfigurationError,
  DbTransactionOutcomeUnknownError,
  type SafeDbErrorLogFields
} from '../../errors';
import { getConfiguredDbRuntime, getDbRuntime, type DbRuntime } from '../../runtime';
import type { DbDatasource, DbLogger } from '../../types';
import { runOceanBaseTtlPolicy, type OceanBaseTtlBatchProgress } from './executor';
import {
  buildOceanBaseTtlLeaseKey,
  DEFAULT_OCEANBASE_TTL_LEASE_TTL_MS,
  OceanBaseTtlError,
  OceanBaseTtlRegistry,
  OceanBaseTtlScopeSchema,
  validateOceanBaseTtlPolicies,
  type OceanBaseTtlDatasourceRunReport,
  type OceanBaseTtlPolicy,
  type OceanBaseTtlRunDefaults,
  type OceanBaseTtlRunReport,
  type OceanBaseTtlScope,
  type OceanBaseTtlTableRunReport
} from './types';

export type OceanBaseTtlLeaseRunner = {
  withLease: <T>(options: WithLeaseOptions<T>) => Promise<T>;
};

export type OceanBaseTtlLockOptions = {
  /** 可选分布式租约运行器（默认复用基于已配置 RedisRuntime 的 `LeaseCache`）。 */
  leaseCache?: OceanBaseTtlLeaseRunner;
  /** 单次租约 TTL（毫秒，默认 60s）。 */
  leaseTtlMs?: number;
  /** 租约自动续约间隔（毫秒，默认 `Math.max(1, Math.floor(leaseTtlMs / 6))`，必须严格小于 `leaseTtlMs / 3`）。 */
  leaseRenewIntervalMs?: number;
  /** 可选外部中止信号（用于优雅停机及时终止批次循环）。 */
  signal?: AbortSignal;
};

export type RunOceanBaseTtlCleanupOptions = OceanBaseTtlLockOptions & {
  scope: OceanBaseTtlScope;
  policies: readonly OceanBaseTtlPolicy[] | OceanBaseTtlRegistry;
  runtime?: DbRuntime;
  logger?: DbLogger;
  defaults?: OceanBaseTtlRunDefaults;
  /** 可选基准时间；缺省由执行器逐表读取 OceanBase 服务端 `UTC_TIMESTAMP(3)`。 */
  now?: Date;
};

export type OceanBaseTtlSchedulerOptions = Omit<RunOceanBaseTtlCleanupOptions, 'signal'> & {
  onError?: (error: unknown) => void;
  /** 可选跳过判定（如进程进入优雅停机排水态 `isProcessDraining` 时拒绝新触发）。 */
  shouldSkip?: () => boolean;
};

export type OceanBaseTtlScheduler = {
  trigger: () => Promise<OceanBaseTtlRunReport | undefined>;
  stop: () => void;
  /** 等待当前在途清理批次完全收尾并释放租约（停机钩子调用，绝不 reject）。 */
  waitForIdle: () => Promise<void>;
  isRunning: () => boolean;
};

const parsePositiveMs = ({
  value,
  label,
  scope
}: {
  value: number;
  label: string;
  scope: OceanBaseTtlScope;
}): number => {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OceanBaseTtlError({
      reason: 'invalid_policy',
      scope,
      message: `${label} must be a positive safe integer, received ${String(value)}`
    });
  }
  return value;
};

const parseLeaseOptions = ({
  scope,
  leaseTtlMs = DEFAULT_OCEANBASE_TTL_LEASE_TTL_MS,
  leaseRenewIntervalMs
}: {
  scope: OceanBaseTtlScope;
  leaseTtlMs?: number;
  leaseRenewIntervalMs?: number;
}): { ttlMs: number; renewIntervalMs: number } => {
  const ttlMs = parsePositiveMs({ value: leaseTtlMs, label: 'leaseTtlMs', scope });
  const renewIntervalMs = parsePositiveMs({
    value: leaseRenewIntervalMs ?? Math.max(1, Math.floor(ttlMs / 6)),
    label: 'leaseRenewIntervalMs',
    scope
  });

  // 遵循工程租约约束：心跳续约间隔必须严格小于 TTL 的 1/3，确保至少保留两轮以上续租容错窗口。
  if (renewIntervalMs * 3 >= ttlMs) {
    throw new OceanBaseTtlError({
      reason: 'invalid_policy',
      scope,
      message: 'leaseRenewIntervalMs must be strictly smaller than one third of leaseTtlMs'
    });
  }

  return { ttlMs, renewIntervalMs };
};

const resolvePoliciesSnapshot = (
  policies: readonly OceanBaseTtlPolicy[] | OceanBaseTtlRegistry
): readonly OceanBaseTtlPolicy[] => {
  if (policies instanceof OceanBaseTtlRegistry) {
    return policies.snapshot();
  }
  validateOceanBaseTtlPolicies(policies);
  return policies;
};

const resolveActiveOceanBaseRuntime = (explicitRuntime?: DbRuntime): DbRuntime => {
  const runtime = explicitRuntime ?? getDbRuntime('oceanbase');
  runtime.assertOpen('run OceanBase TTL cleanup');
  if (runtime.dialect !== 'oceanbase') {
    throw new DbConfigurationError(
      `Cannot run OceanBase TTL cleanup when DbRuntime is configured for dialect "${runtime.dialect}"`
    );
  }
  return runtime;
};

const buildSafeTtlErrorLogFields = (
  error: unknown
): SafeDbErrorLogFields & { errorReason?: OceanBaseTtlError['reason'] } => {
  const base = buildSafeDbErrorLogFields(error);
  if (error instanceof OceanBaseTtlError) {
    return {
      ...base,
      errorReason: error.reason
    };
  }
  return base;
};

/**
 * 分布式互斥执行指定作用域（`core` / `pro`）的 OceanBase TTL 分批清理：
 *
 * - `logMode === 'shared'` 下主库与日志库策略均落 `main` 物理库并共用 `ob-ttl-cleanup:<scope>:main` 租约；
 * - `logMode === 'separate'` 下按物理库分片执行并独立持锁（`main` / `log`）；
 * - 空策略列表直接短路返回，零 Redis 与数据库开销；
 * - 未抢到锁视为其他副本正在清理并安全跳过；执行途中失租立即中止当前库剩余表并上抛 `OceanBaseTtlError('lease_lost')`；
 * - 单表数据或查询故障按表隔离记录并继续处理后续表。
 */
export const runOceanBaseTtlCleanup = async ({
  scope,
  policies,
  runtime: explicitRuntime,
  logger: explicitLogger,
  leaseCache,
  leaseTtlMs,
  leaseRenewIntervalMs,
  defaults,
  now,
  signal
}: RunOceanBaseTtlCleanupOptions): Promise<OceanBaseTtlRunReport> => {
  const parsedScope = OceanBaseTtlScopeSchema.parse(scope);
  const policyList = resolvePoliciesSnapshot(policies);
  const { ttlMs, renewIntervalMs } = parseLeaseOptions({
    scope: parsedScope,
    leaseTtlMs,
    leaseRenewIntervalMs
  });

  const runtime = resolveActiveOceanBaseRuntime(explicitRuntime);
  const logger = explicitLogger ?? runtime.getLogger();
  const physicalDatasources: readonly DbDatasource[] = runtime.hasSeparateLogDatabase()
    ? ['main', 'log']
    : ['main'];
  const leaseRunner: OceanBaseTtlLeaseRunner = leaseCache ?? new LeaseCache({ logger });

  const datasourceReports: OceanBaseTtlDatasourceRunReport[] = [];
  let totalDeletedRows = 0;
  let totalChildDeletedRows = 0;

  for (const physicalDatasource of physicalDatasources) {
    if (signal?.aborted) {
      break;
    }
    const startedAt = Date.now();
    const scopedPolicies = runtime.hasSeparateLogDatabase()
      ? policyList.filter((policy) => policy.datasource === physicalDatasource)
      : policyList;

    // 空注册表快速短路：WP 2.3a 默认未挂接业务表时不触碰 Redis 租约与数据库连接池。
    if (scopedPolicies.length === 0) {
      datasourceReports.push({
        datasource: physicalDatasource,
        skippedLeaseUnavailable: false,
        tables: [],
        totalDeletedRows: 0,
        totalChildDeletedRows: 0,
        durationMs: Date.now() - startedAt
      });
      continue;
    }

    const leaseKey = buildOceanBaseTtlLeaseKey({
      scope: parsedScope,
      datasource: physicalDatasource
    });
    const label = `oceanbase-ttl-cleanup:${parsedScope}:${physicalDatasource}`;
    let entered = false;

    let report: OceanBaseTtlDatasourceRunReport;
    try {
      report = await leaseRunner.withLease({
        key: leaseKey,
        label,
        ttlMs,
        renewIntervalMs,
        fn: async (lease) => {
          entered = true;
          lease.assertValid();

          const tableReports: OceanBaseTtlTableRunReport[] = [];
          let dsDeleted = 0;
          let dsChildDeleted = 0;

          for (const policy of scopedPolicies) {
            if (signal?.aborted) {
              break;
            }
            lease.assertValid();
            const tableStartedAt = Date.now();
            let confirmedProgress: OceanBaseTtlBatchProgress | undefined;

            try {
              const tableReport = await runOceanBaseTtlPolicy({
                policy,
                physicalDatasource,
                runtime,
                now,
                defaults,
                lease,
                signal,
                logger,
                onBatchCommitted: (progress) => {
                  confirmedProgress = progress;
                }
              });
              tableReports.push(tableReport);
              dsDeleted += tableReport.deletedRows;
              dsChildDeleted += tableReport.childDeletedRows;

              if (tableReport.deletedRows > 0 || tableReport.childDeletedRows > 0) {
                logger.info('OceanBase TTL cleanup batch sweep completed for table', {
                  scope: parsedScope,
                  datasource: physicalDatasource,
                  policyId: policy.id,
                  table: policy.table,
                  status: tableReport.status,
                  deletedRows: tableReport.deletedRows,
                  childDeletedRows: tableReport.childDeletedRows,
                  batchesExecuted: tableReport.batchesExecuted,
                  durationMs: tableReport.durationMs
                });
              }
            } catch (error) {
              // 租约丢失必须立即中止本轮剩余表，防止失租后继续产生并发物理删除。
              if (
                error instanceof RedisLeaseLostError ||
                (error instanceof OceanBaseTtlError && error.reason === 'lease_lost')
              ) {
                throw error;
              }
              // 仅穿透写路径/事务层明确标记为提交结果未知的 DbTransactionOutcomeUnknownError，
              // 避免非事务只读 SELECT 的原始 errno 4012（ob_query_timeout）破坏单表故障隔离。
              if (error instanceof DbTransactionOutcomeUnknownError) {
                throw error;
              }

              const errorFields = buildSafeTtlErrorLogFields(error);
              const committedScannedRows = confirmedProgress?.scannedRows ?? 0;
              const committedDeletedRows = confirmedProgress?.deletedRows ?? 0;
              const committedChildDeletedRows = confirmedProgress?.childDeletedRows ?? 0;
              const committedBatchesExecuted = confirmedProgress?.batchesExecuted ?? 0;

              dsDeleted += committedDeletedRows;
              dsChildDeleted += committedChildDeletedRows;

              logger.error('OceanBase TTL cleanup failed for table', {
                scope: parsedScope,
                datasource: physicalDatasource,
                policyId: policy.id,
                table: policy.table,
                batchesExecuted: committedBatchesExecuted,
                deletedRows: committedDeletedRows,
                childDeletedRows: committedChildDeletedRows,
                ...errorFields
              });
              tableReports.push({
                id: policy.id,
                table: policy.table,
                datasource: policy.datasource,
                physicalDatasource,
                status: 'failed',
                cutoff: confirmedProgress?.cutoff ?? null,
                scannedRows: committedScannedRows,
                deletedRows: committedDeletedRows,
                childDeletedRows: committedChildDeletedRows,
                batchesExecuted: committedBatchesExecuted,
                reachedBatchLimit: false,
                durationMs: Date.now() - tableStartedAt,
                errorMessage: errorFields.errorSummary
              });
            }
          }

          return {
            datasource: physicalDatasource,
            skippedLeaseUnavailable: false,
            tables: tableReports,
            totalDeletedRows: dsDeleted,
            totalChildDeletedRows: dsChildDeleted,
            durationMs: Date.now() - startedAt
          };
        }
      });
    } catch (error) {
      if (error instanceof RedisLeaseLostError) {
        throw new OceanBaseTtlError({
          reason: 'lease_lost',
          scope: parsedScope,
          datasource: physicalDatasource,
          message: `Lost Redis lease while executing OceanBase TTL cleanup (${parsedScope}:${physicalDatasource})`,
          cause: error
        });
      }
      if (!entered && error instanceof RedisLeaseUnavailableError) {
        logger.info('Skipping OceanBase TTL cleanup because Redis lease is held by another node', {
          scope: parsedScope,
          datasource: physicalDatasource
        });
        report = {
          datasource: physicalDatasource,
          skippedLeaseUnavailable: true,
          tables: [],
          totalDeletedRows: 0,
          totalChildDeletedRows: 0,
          durationMs: Date.now() - startedAt
        };
      } else {
        throw error;
      }
    }

    datasourceReports.push(report);
    totalDeletedRows += report.totalDeletedRows;
    totalChildDeletedRows += report.totalChildDeletedRows;
  }

  return {
    scope: parsedScope,
    logMode: runtime.logMode,
    datasources: datasourceReports,
    totalDeletedRows,
    totalChildDeletedRows
  };
};

/**
 * 创建带进程内防重入保护与优雅停机中止能力的 OceanBase TTL 调度控制器（不绑定具体 cron 库）。
 */
export const createOceanBaseTtlScheduler = ({
  onError,
  shouldSkip,
  ...runOptions
}: OceanBaseTtlSchedulerOptions): OceanBaseTtlScheduler => {
  let stopped = false;
  let inFlight: Promise<OceanBaseTtlRunReport | undefined> | undefined;
  let activeController: AbortController | undefined;

  const trigger = async (): Promise<OceanBaseTtlRunReport | undefined> => {
    if (stopped || inFlight !== undefined || shouldSkip?.()) {
      return undefined;
    }

    const runtime = runOptions.runtime ?? getConfiguredDbRuntime();
    if (runtime === undefined || runtime.dialect !== 'oceanbase' || runtime.getState() !== 'open') {
      return undefined;
    }

    const controller = new AbortController();
    activeController = controller;

    const runPromise = runOceanBaseTtlCleanup({
      ...runOptions,
      runtime,
      signal: controller.signal
    })
      .catch((error) => {
        if (onError !== undefined) {
          onError(error);
        } else {
          const logger = runOptions.logger ?? runtime.getLogger();
          logger.error('Scheduled OceanBase TTL cleanup run failed', {
            scope: runOptions.scope,
            ...buildSafeTtlErrorLogFields(error)
          });
        }
        return undefined;
      })
      .finally(() => {
        if (activeController === controller) {
          activeController = undefined;
        }
        if (inFlight === runPromise) {
          inFlight = undefined;
        }
      });

    inFlight = runPromise;
    return runPromise;
  };

  const stop = (): void => {
    stopped = true;
    activeController?.abort();
  };

  const waitForIdle = async (): Promise<void> => {
    while (inFlight !== undefined) {
      await inFlight;
    }
  };

  return {
    trigger,
    stop,
    waitForIdle,
    isRunning: () => inFlight !== undefined
  };
};
