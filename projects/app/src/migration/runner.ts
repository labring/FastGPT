import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { systemMigrationDefaultTiming, systemMigrationIndependentConcurrency } from './constants';
import {
  LeaseCache,
  RedisLeaseWaitTimeoutError,
  type RedisLeaseContext
} from '@fastgpt/dal/redis/caches/lease';
import {
  SystemMigrationFailedRecordsSchema,
  SystemMigrationFailureInputSchema,
  SystemMigrationProgressInputSchema,
  SystemMigrationResultDataSchema,
  type SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { isDbTransientConflictError } from '@fastgpt/dal/db/errors';
import type { DbSession } from '@fastgpt/dal/db/types';
import type {
  ActiveSystemMigrationRunInput,
  ClaimSystemMigrationLeaseInput,
  RenewSystemMigrationLeaseInput,
  SaveSystemMigrationCheckpointInput,
  SaveSystemMigrationStageProgressInput,
  SystemMigrationClaimedLeaseDTO,
  SystemMigrationStateDTO
} from '@fastgpt/dal/db/repos/systemMigrationState/repo.type';
import { hasLegacyMongoSource } from '@fastgpt/service/common/db/dialect';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  completeMigration,
  ensureSystemMigrationStates,
  failMigration,
  getMigrationFailedRecords,
  getSystemMigrationStates,
  resolveSystemMigrationStateRepo,
  saveMigrationFailedRecords,
  usesLegacyMongoMigrationStore,
  type SystemMigrationOwnedEnsureEntry,
  type SystemMigrationStoreOwnership
} from './entity';
import {
  systemMigrations,
  type SystemMigration,
  type SystemMigrationContext,
  type SystemMigrationLogger
} from './registry';
import { createSystemMigrationPlan } from './plan';
import { assertMigrationCheckpointSize, normalizeMigrationFailure } from './utils';

type SystemMigrationTiming = {
  [Key in keyof typeof systemMigrationDefaultTiming]: number;
};

type SystemMigrationExecutionOutcome = 'succeeded' | 'failed' | 'interrupted';

export type SystemMigrationRunnerStore = {
  ensureStates: (entries: readonly SystemMigrationOwnedEnsureEntry[]) => Promise<void>;
  getStates: (
    migrationIds: readonly string[],
    options?: { legacyMongoIds?: ReadonlySet<string> }
  ) => Promise<SystemMigrationStateDTO[]>;
  getFailedRecords: typeof getMigrationFailedRecords;
  claimLease: (
    params: ClaimSystemMigrationLeaseInput & SystemMigrationStoreOwnership
  ) => Promise<SystemMigrationClaimedLeaseDTO | null>;
  renewLease: (
    params: RenewSystemMigrationLeaseInput & SystemMigrationStoreOwnership
  ) => Promise<boolean>;
  isLeaseActive: (
    params: ActiveSystemMigrationRunInput & SystemMigrationStoreOwnership
  ) => Promise<boolean>;
  saveCheckpoint: (
    params: SaveSystemMigrationCheckpointInput & SystemMigrationStoreOwnership
  ) => Promise<boolean>;
  saveFailedRecords: typeof saveMigrationFailedRecords;
  saveProgress: (
    params: SaveSystemMigrationStageProgressInput & SystemMigrationStoreOwnership
  ) => Promise<boolean>;
  complete: typeof completeMigration;
  fail: typeof failMigration;
};

/** 默认生产存储：按任务归属路由到主库或伴生 Mongo，跨集合事务协调委托 entity。 */
export const defaultSystemMigrationRunnerStore: SystemMigrationRunnerStore = {
  ensureStates: (entries) => ensureSystemMigrationStates(entries),
  getStates: (migrationIds, options) =>
    getSystemMigrationStates(migrationIds, options?.legacyMongoIds),
  getFailedRecords: getMigrationFailedRecords,
  claimLease: ({ requiresLegacyMongo, ...params }) =>
    resolveSystemMigrationStateRepo(requiresLegacyMongo).claimLease(params),
  renewLease: ({ requiresLegacyMongo, ...params }) =>
    resolveSystemMigrationStateRepo(requiresLegacyMongo).renewLease(params),
  isLeaseActive: ({ requiresLegacyMongo, ...params }) =>
    resolveSystemMigrationStateRepo(requiresLegacyMongo).isLeaseActive(params),
  saveCheckpoint: ({ requiresLegacyMongo, ...params }) =>
    resolveSystemMigrationStateRepo(requiresLegacyMongo).saveCheckpoint(params),
  saveFailedRecords: saveMigrationFailedRecords,
  saveProgress: ({ requiresLegacyMongo, ...params }) =>
    resolveSystemMigrationStateRepo(requiresLegacyMongo).saveStageProgress(params),
  complete: completeMigration,
  fail: failMigration
};

// 各 App 节点使用相同 key 竞争名额；任务自身的所有权仍由 Mongo lease + runId 保护。
const independentMigrationLease = new LeaseCache();

export class SystemMigrationLeaseLostError extends Error {
  constructor(message = 'System migration lease is no longer active', options?: ErrorOptions) {
    super(message, options);
    this.name = 'SystemMigrationLeaseLostError';
  }
}

/** context.fail 已经持久化错误，用专用异常退出任务，避免 catch 再次覆盖 lastError。 */
class SystemMigrationFailureReportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SystemMigrationFailureReportedError';
  }
}

/** 支持 AbortSignal 的轮询等待，runner 停止或 lease 丢失时无需等满间隔。 */
const delay = (milliseconds: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new SystemMigrationLeaseLostError());
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(new SystemMigrationLeaseLostError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });

const createMigrationLogger = ({
  logger,
  migrationId,
  runId,
  runnerId
}: {
  logger: SystemMigrationLogger;
  migrationId: string;
  runId: string;
  runnerId: string;
}): SystemMigrationLogger => {
  // 任务脚本无需重复拼装定位字段，且所有日志都能关联到一次具体 lease。
  const metadata = (value?: Record<string, unknown>) => ({
    ...value,
    migrationId,
    runId,
    runnerId
  });

  return {
    info: (message, value) => logger.info(message, metadata(value)),
    warn: (message, value) => logger.warn(message, metadata(value)),
    error: (message, value) => logger.error(message, metadata(value))
  };
};

/**
 * 创建一个可注入存储和时序的迁移执行器。
 * 执行器在单进程内防重入，Mongo lease + runId fencing 保证任务互斥，Redis lease 限制独立任务集群并发。
 */
export const createSystemMigrationRunner = ({
  migrations = systemMigrations,
  runnerId = `${hostname()}:${process.pid}:${randomUUID()}`,
  timing,
  store = defaultSystemMigrationRunnerStore,
  logger = getLogger(LogCategories.SYSTEM),
  createRunId = randomUUID
}: {
  migrations?: readonly SystemMigration[];
  runnerId?: string;
  timing?: Partial<SystemMigrationTiming>;
  store?: SystemMigrationRunnerStore;
  logger?: SystemMigrationLogger;
  createRunId?: () => string;
} = {}) => {
  const resolvedTiming: SystemMigrationTiming = {
    ...systemMigrationDefaultTiming,
    ...timing
  };
  let started = false;
  let stopped = false;
  let runnerAbortController = new AbortController();
  const activeAbortControllers = new Set<AbortController>();
  const loggedFailures = new Set<string>();
  const { startupMigrations, backgroundMigrations } = createSystemMigrationPlan(migrations);
  const migrationById = new Map(migrations.map((migration) => [migration.id, migration]));
  const collectLegacyMongoIds = (ids: readonly string[]): ReadonlySet<string> => {
    const legacyIds = new Set<string>();
    for (const id of ids) {
      if (usesLegacyMongoMigrationStore(migrationById.get(id)?.requiresLegacyMongo)) {
        legacyIds.add(id);
      }
    }
    return legacyIds;
  };
  const startupIds = new Set(startupMigrations.map((migration) => migration.id));
  let startupCompleted = startupIds.size === 0;
  let backgroundEnabled = startupCompleted;
  /**
   * 本节点这一轮确实跑完过的 resumable 任务。resumable 的 succeeded 可能来自上一轮进程，
   * 只看库里的状态会在补建失败时（例如领取异常被 tick 的 catch 吞掉）提前放行启动门禁，
   * 让节点用 Schema 默认值进入 ready。
   */
  const confirmedResumableIds = new Set<string>();

  /** 每个节点针对同一次失败只输出一组错误与人工处理提示，避免轮询刷屏。 */
  const logObservedFailure = (migration: SystemMigration, state: SystemMigrationStateDTO) => {
    const failureKey = `${migration.id}:${state.lastError?.runId ?? 'unknown'}`;
    if (loggedFailures.has(failureKey)) return;

    loggedFailures.add(failureKey);
    logger.error('System migration failure observed from another App node', {
      migrationId: migration.id,
      runnerId,
      lastError: state.lastError
    });
    logger.warn(
      startupIds.has(migration.id)
        ? 'Startup migration failed; App nodes remain not ready'
        : 'System migration failed; only dependent migrations will wait',
      {
        migrationId: migration.id,
        runnerId,
        requiredAction: startupIds.has(migration.id)
          ? 'Fix the migration error and restart the lease-owning App node'
          : 'Fix the failed records and retry the migration from the admin page'
      }
    );
  };

  /** 构造所有有状态写入均带 fencing 的任务上下文。 */
  const executeMigration = async ({
    migration,
    claimedState,
    concurrencyLease
  }: {
    migration: SystemMigration;
    claimedState: SystemMigrationClaimedLeaseDTO;
    concurrencyLease?: RedisLeaseContext;
  }): Promise<SystemMigrationExecutionOutcome> => {
    const runId = claimedState.runId;
    if (!runId) {
      logger.error('Claimed system migration has no runId', {
        migrationId: migration.id,
        runnerId
      });
      return 'interrupted';
    }

    const migrationLogger = createMigrationLogger({
      logger,
      migrationId: migration.id,
      runId,
      runnerId
    });
    const abortController = new AbortController();
    activeAbortControllers.add(abortController);
    let currentCheckpoint = claimedState.checkpoint;
    const progressStepKeys = new Set(migration.progressSteps.map((step) => step.key));
    const progressState = new Map(
      (claimedState.progress ?? []).map((progress) => [progress.key, progress.status])
    );
    let currentProgressKey = claimedState.progress?.find(
      (progress) => progress.status === SystemMigrationStatusEnum.running
    )?.key;
    let leaseLost = false;
    let heartbeatStopped = false;
    let heartbeatPromise: Promise<void> | undefined;

    const loseLease = (message: string, error?: unknown) => {
      if (leaseLost) return;
      leaseLost = true;
      abortController.abort();
      migrationLogger.warn(message, error ? { error } : undefined);
    };

    const runFencedMutation = async (mutation: () => Promise<boolean>, tx?: DbSession) => {
      // 停止后 lease 可能尚未到期，但本地执行者不能再开始新的批次或状态写入。
      if (abortController.signal.aborted) throw new SystemMigrationLeaseLostError();
      try {
        concurrencyLease?.assertValid();
        if (!(await mutation())) {
          loseLease('System migration lease was lost');
          throw new SystemMigrationLeaseLostError();
        }
      } catch (error) {
        if (error instanceof SystemMigrationLeaseLostError) throw error;
        // 心跳续租与事务内的断点可能写同一行。由外层事务重试冲突，每次仍校验 runId。
        if (tx && isDbTransientConflictError(error)) throw error;
        loseLease('Unable to verify system migration lease', error);
        throw new SystemMigrationLeaseLostError('Unable to verify system migration lease', {
          cause: error
        });
      }
    };

    /** 每条错误记录必须归属静态声明的阶段，避免写入页面无法展示的数据。 */
    const parseFailedRecordSnapshot = (input: unknown) => {
      const failedRecords = SystemMigrationFailedRecordsSchema.parse(input);
      const undeclaredFailedRecord = failedRecords.find(
        (record) => !progressStepKeys.has(record.stageKey)
      );
      if (undeclaredFailedRecord) {
        throw new Error(
          `System migration ${migration.id} reported a failed record for undeclared progress step: ${undeclaredFailedRecord.stageKey}`
        );
      }
      return failedRecords;
    };

    const context: SystemMigrationContext = {
      migrationId: migration.id,
      runId,
      signal: abortController.signal,
      getCheckpoint: async (schema, options) => {
        // 提交结果未知时 afterCommit 未必执行，仅在调用方要求核实时从主库重读。
        if (options?.refresh) {
          const [persisted] = await store.getStates([migration.id], {
            legacyMongoIds: collectLegacyMongoIds([migration.id])
          });
          if (
            persisted?.runId !== runId ||
            persisted.status !== SystemMigrationStatusEnum.running
          ) {
            loseLease('System migration checkpoint belongs to another run');
            throw new SystemMigrationLeaseLostError();
          }
          currentCheckpoint = persisted.checkpoint;
        }
        return currentCheckpoint === undefined ? undefined : schema.parse(currentCheckpoint);
      },
      getFailedRecords: () =>
        store.getFailedRecords(migration.id, {
          requiresLegacyMongo: migration.requiresLegacyMongo
        }),
      reportFailedRecords: async (input) => {
        const failedRecords = parseFailedRecordSnapshot(input);
        await runFencedMutation(() =>
          store.saveFailedRecords({
            migrationId: migration.id,
            runId,
            failedRecords,
            requiresLegacyMongo: migration.requiresLegacyMongo
          })
        );
      },
      saveCheckpoint: async (checkpoint, tx) => {
        assertMigrationCheckpointSize(checkpoint);
        await runFencedMutation(
          () =>
            store.saveCheckpoint({
              migrationId: migration.id,
              runId,
              checkpoint,
              tx,
              requiresLegacyMongo: migration.requiresLegacyMongo
            }),
          tx
        );
        const committed = () => {
          currentCheckpoint = checkpoint;
        };
        if (tx) tx.afterCommit(committed);
        else committed();
      },
      reportProgress: async (input) => {
        const progress = SystemMigrationProgressInputSchema.parse(input);
        if (!progressStepKeys.has(progress.key)) {
          throw new Error(
            `System migration ${migration.id} reported undeclared progress step: ${progress.key}`
          );
        }
        await runFencedMutation(() =>
          store.saveProgress({
            migrationId: migration.id,
            runId,
            progress,
            requiresLegacyMongo: migration.requiresLegacyMongo
          })
        );
        progressState.set(progress.key, progress.status);
        if (
          progress.status === SystemMigrationStatusEnum.running &&
          progress.key !== currentProgressKey
        ) {
          currentProgressKey = progress.key;
          migrationLogger.info('System migration progress stage changed', {
            progressKey: progress.key,
            current: progress.current,
            total: progress.total
          });
        }
        if (
          progress.status === SystemMigrationStatusEnum.succeeded &&
          currentProgressKey === progress.key
        ) {
          currentProgressKey = undefined;
        }
      },
      assertActive: async () => {
        await runFencedMutation(() =>
          store.isLeaseActive({
            migrationId: migration.id,
            runId,
            requiresLegacyMongo: migration.requiresLegacyMongo
          })
        );
      },
      fail: async (input) => {
        // 先持久化再抛出专用异常；若此时失去 lease，runFencedMutation 会转成失权错误。
        const parsedError = SystemMigrationFailureInputSchema.parse(input);
        const error =
          parsedError.failedRecords === undefined
            ? parsedError
            : {
                ...parsedError,
                failedRecords: parseFailedRecordSnapshot(parsedError.failedRecords)
              };
        await runFencedMutation(() =>
          store.fail({
            migrationId: migration.id,
            runId,
            stageKey: currentProgressKey,
            error,
            requiresLegacyMongo: migration.requiresLegacyMongo
          })
        );
        throw new SystemMigrationFailureReportedError(error.message);
      },
      logger: migrationLogger
    };

    const heartbeat = async () => {
      if (heartbeatStopped || leaseLost) return;

      try {
        const renewed = await store.renewLease({
          migrationId: migration.id,
          runId,
          leaseDurationMs: resolvedTiming.leaseDurationMs,
          allowFailed: startupIds.has(migration.id),
          requiresLegacyMongo: migration.requiresLegacyMongo
        });
        if (!renewed) {
          loseLease('System migration heartbeat lost its lease');
        }
      } catch (error) {
        loseLease('System migration heartbeat could not verify its lease', error);
      }
    };

    const heartbeatTimer = setInterval(() => {
      // Mongo 响应慢时不并发续租，避免同一 runId 堆积 heartbeat 请求。
      if (heartbeatPromise) return;
      heartbeatPromise = heartbeat().finally(() => {
        heartbeatPromise = undefined;
      });
    }, resolvedTiming.heartbeatIntervalMs);

    const stopHeartbeat = async () => {
      heartbeatStopped = true;
      clearInterval(heartbeatTimer);
      await heartbeatPromise;
    };

    // 多个独立任务可能并发运行，停止或失权时每个任务都必须停止自己的 heartbeat。
    abortController.signal.addEventListener('abort', () => void stopHeartbeat(), { once: true });

    // 共享名额失效后立即停止 Mongo 续租，并通知脚本结束，不能继续占用业务执行权。
    const onConcurrencyLeaseLost = () =>
      loseLease('System migration concurrency lease was lost', concurrencyLease?.signal.reason);
    concurrencyLease?.signal.addEventListener('abort', onConcurrencyLeaseLost, { once: true });
    if (concurrencyLease?.signal.aborted) onConcurrencyLeaseLost();

    let executionStartedAt = Date.now();

    const commitSucceeded = async (
      result?: SystemMigrationResultData
    ): Promise<SystemMigrationExecutionOutcome> => {
      // 提交成功状态前排空续租请求；若提交失败，启动链仍需恢复续租并等待人工处理。
      heartbeatStopped = true;
      await heartbeatPromise;

      if (abortController.signal.aborted) return 'interrupted';

      concurrencyLease?.assertValid();
      const completed = await store.complete({
        migrationId: migration.id,
        runId,
        result,
        requiresLegacyMongo: migration.requiresLegacyMongo
      });
      if (!completed) {
        loseLease('System migration completed after its lease was lost');
        return 'interrupted';
      }

      // 只有本轮跑完才算确认；resumable 任务据此区分「历史成功」与「本次补建成功」。
      if (migration.resumable) confirmedResumableIds.add(migration.id);

      migrationLogger.info('System migration execution succeeded', {
        durationMs: Date.now() - executionStartedAt,
        // 最终结果同时写入数据库和结构化日志，便于页面展示与终端排障相互核对。
        result
      });
      return 'succeeded';
    };

    try {
      if (abortController.signal.aborted) return 'interrupted';

      // 纯 OceanBase 等无旧 Mongo 数据源场景下跳过旧迁移脚本，仍同步推进阶段与终态以放行依赖门禁。
      if (migration.requiresLegacyMongo && !hasLegacyMongoSource()) {
        migrationLogger.info(
          'Skipping legacy Mongo migration because legacy Mongo source is disabled'
        );
        for (const step of migration.progressSteps) {
          await context.reportProgress({
            key: step.key,
            current: 0,
            total: 0,
            status: SystemMigrationStatusEnum.succeeded
          });
        }
        return await commitSucceeded();
      }

      if (migration.delay && resolvedTiming.delayMs > 0) {
        migrationLogger.info('System migration execution delayed by configuration', {
          delayMs: resolvedTiming.delayMs
        });
        await delay(resolvedTiming.delayMs, abortController.signal);
      }

      executionStartedAt = Date.now();
      migrationLogger.info('System migration execution started');

      // 先校验任务返回值，再与 succeeded 一起提交，避免提前暴露尚未成功的结果。
      const result = SystemMigrationResultDataSchema.optional().parse(await migration.run(context));
      const incompleteProgressStep = migration.progressSteps.find(
        (step) => progressState.get(step.key) !== SystemMigrationStatusEnum.succeeded
      );
      if (incompleteProgressStep) {
        throw new Error(
          `System migration ${migration.id} returned before completing progress step: ${incompleteProgressStep.key}`
        );
      }
      return await commitSucceeded(result);
    } catch (error) {
      if (abortController.signal.aborted || error instanceof SystemMigrationLeaseLostError) {
        return 'interrupted';
      }
      if (error instanceof SystemMigrationFailureReportedError) {
        migrationLogger.error('System migration reported a failure', {
          message: error.message,
          durationMs: Date.now() - executionStartedAt
        });
      } else {
        try {
          const failed = await store.fail({
            migrationId: migration.id,
            runId,
            stageKey: currentProgressKey,
            error: normalizeMigrationFailure(error),
            requiresLegacyMongo: migration.requiresLegacyMongo
          });
          if (!failed) {
            loseLease('System migration failed after its lease was lost');
            return 'interrupted';
          }
        } catch (writeError) {
          loseLease('Unable to persist system migration failure', writeError);
          return 'interrupted';
        }
        migrationLogger.error('System migration execution failed', {
          error,
          durationMs: Date.now() - executionStartedAt
        });
      }

      // 两种明确失败共用人工恢复提示；heartbeat 和中止监听统一在 finally 清理。
      loggedFailures.add(`${migration.id}:${runId}`);
      if (startupIds.has(migration.id)) {
        heartbeatStopped = false;
        migrationLogger.warn('Startup migration failed; App nodes remain not ready', {
          requiredAction: 'Fix the migration error and restart the lease-owning App node'
        });
        // 失败事实仍可被其他节点观察；owner 活着时持续续租，不自动重放业务写入。
        await new Promise<void>((resolve) => {
          if (abortController.signal.aborted) return resolve();
          abortController.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return 'interrupted';
      }
      migrationLogger.warn('System migration failed; only dependent migrations will wait', {
        requiredAction: 'Fix the failed records and retry the migration from the admin page'
      });
      return 'failed';
    } finally {
      await stopHeartbeat();
      concurrencyLease?.signal.removeEventListener('abort', onConcurrencyLeaseLost);
      activeAbortControllers.delete(abortController);
    }
  };

  /**
   * 每个队列单独防重入和探活，长任务或 delay 只占用自己的队列。
   * 依赖状态仍从主库读取，普通任务可以等待已注册的独立前置任务成功。
   */
  const createQueue = (queueMigrations: readonly SystemMigration[], startup = false) => {
    const migrationIds = [
      ...new Set(
        queueMigrations.flatMap((migration) => [migration.id, ...(migration.dependsOn ?? [])])
      )
    ];
    let scanTimer: ReturnType<typeof setInterval> | undefined;
    let scanGeneration = 0;
    let tickPromise: Promise<void> | undefined;

    /**
     * 同一队列始终串行执行；独立任务使用各自的单任务队列，互不等待。
     * 后台失败只阻止显式依赖；启动链失败持续等待 owner 重启后的过期接管。
     */
    const runQueue = async (): Promise<boolean> => {
      /**
       * 本轮 drain 内已执行过的 resumable 任务。succeeded 对其不是终态，若不记账，
       * 成功状态写回后循环会立刻再次选中同一任务，变成只读空转的死循环。
       */
      const executedResumableIds = new Set<string>();
      const legacyMongoIds = collectLegacyMongoIds(migrationIds);
      while (!stopped) {
        const states = await store.getStates(migrationIds, { legacyMongoIds });
        const stateMap = new Map(states.map((state) => [state._id, state]));
        let migration: SystemMigration | undefined;
        let hasActiveDependencies = false;
        let hasUnknownState = false;

        for (const item of queueMigrations) {
          const state = stateMap.get(item.id);
          // succeeded 默认永久跳过；resumable 每轮 drain 最多执行一次，写不写库由任务自身的幂等判断决定。
          if (state?.status === SystemMigrationStatusEnum.succeeded) {
            if (!item.resumable || executedResumableIds.has(item.id)) continue;
          }
          // waiting 只接受管理员显式入队；但无旧 Mongo 源时直接跳过并收敛需要旧 Mongo 的手动任务。
          const shouldSkipLegacyMongo = Boolean(
            item.requiresLegacyMongo && !hasLegacyMongoSource()
          );
          if (
            !shouldSkipLegacyMongo &&
            (state?.status === SystemMigrationStatusEnum.waiting || (!state && item.manual))
          )
            continue;

          // 执行前再次校验显式依赖，覆盖旧节点已入队或绕过入口的情况；前置未成功不能执行。
          const incompleteDependencies = item.dependsOn?.filter(
            (id) => stateMap.get(id)?.status !== SystemMigrationStatusEnum.succeeded
          );
          if (incompleteDependencies?.length) {
            // 独立前置任务可能仍在另一个队列执行或处于新版未知状态，保留探活才能在其恢复/成功后自动推进。
            hasActiveDependencies ||= incompleteDependencies.some((id) => {
              const status = stateMap.get(id)?.status;
              return (
                status === SystemMigrationStatusEnum.pending ||
                status === SystemMigrationStatusEnum.running ||
                status === UNKNOWN_ENUM_VALUE
              );
            });
            continue;
          }

          if (state?.status === SystemMigrationStatusEnum.failed) {
            logObservedFailure(item, state);
            // 失败只阻止显式依赖它的任务，其他可执行任务继续。
            if (!startup) continue;
          }

          // 未知状态来自更高版本或脏数据，调度层保守跳过，不抢占也不阻断后续可执行任务，
          // 但保留低频重扫，确保状态恢复为 pending 后可自动推进而无需显式 wake。
          if (state?.status === UNKNOWN_ENUM_VALUE) {
            hasUnknownState = true;
            continue;
          }

          migration = item;
          // 选中即记账：首次从 pending 跑成 succeeded 的同一轮也不该再被补跑。
          if (item.resumable) executedResumableIds.add(item.id);
          break;
        }
        // 仍有其他队列中的前置任务执行或未知状态待观察恢复时保留探活；仅等待人工操作时停止扫描。
        if (!migration) return hasActiveDependencies || hasUnknownState;

        /** 先取得共享名额再领取任务，避免排队期间持有未执行任务的 Mongo lease。 */
        const claimAndExecute = async (
          concurrencyLease?: RedisLeaseContext
        ): Promise<SystemMigrationExecutionOutcome | 'unclaimed'> => {
          if (stopped) return 'interrupted';
          concurrencyLease?.assertValid();
          const claimedState = await store.claimLease({
            migrationId: migration.id,
            runId: createRunId(),
            leaseDurationMs: resolvedTiming.leaseDurationMs,
            allowFailed: startup,
            // resumable 任务的成功态不是终态，允许重新领取以补写注册表后来新增的成员。
            allowSucceeded: migration.resumable,
            allowWaiting: Boolean(migration.requiresLegacyMongo && !hasLegacyMongoSource()),
            requiresLegacyMongo: migration.requiresLegacyMongo
          });
          // stop 或共享名额丢失可能发生在 claim 期间，不能再开始业务执行。
          if (stopped) return 'interrupted';
          concurrencyLease?.assertValid();
          if (!claimedState) return 'unclaimed';
          return executeMigration({ migration, claimedState, concurrencyLease });
        };

        const outcome = await (async () => {
          // 被提升到启动链的独立前置串行执行，不竞争后台 Redis 名额。
          if (startup || !migration.independent) return claimAndExecute();
          try {
            return await independentMigrationLease.withConcurrency({
              key: 'system-migration:independent',
              label: `system-migration:${migration.id}`,
              concurrency: systemMigrationIndependentConcurrency,
              ttlMs: resolvedTiming.leaseDurationMs,
              renewIntervalMs: resolvedTiming.heartbeatIntervalMs,
              waitTimeoutMs: resolvedTiming.scanIntervalMs,
              retryIntervalMs: 1_000,
              signal: runnerAbortController.signal,
              fn: claimAndExecute
            });
          } catch (error) {
            // 额度占满属于等待，不把任务置为失败；下轮扫描继续竞争，Redis 故障则上报。
            if (error instanceof RedisLeaseWaitTimeoutError) return 'unclaimed';
            throw error;
          }
        })();
        if (outcome === 'interrupted' || outcome === 'unclaimed') return !stopped;
      }

      return false;
    };

    /** 清除空闲扫描器；显式 stop 还会额外终止当前任务。 */
    const pauseScanning = () => {
      if (!scanTimer) return;
      clearInterval(scanTimer);
      scanTimer = undefined;
    };

    /** 仅在存在 pending/running/未知状态时保留分钟级扫描器。 */
    const ensureScanTimer = () => {
      if (scanTimer || stopped) return;
      scanTimer = setInterval(() => void tick(), resolvedTiming.scanIntervalMs);
    };

    /** 合并重叠 tick；队列无需自动推进时停止扫描，扫描异常则保留下一轮探活。 */
    const tick = () => {
      // stop 后仍允许调用方等待已有执行和共享名额释放，但不再启动新扫描。
      if (tickPromise) return tickPromise;
      if (stopped) return Promise.resolve();

      const generation = scanGeneration;
      tickPromise = runQueue()
        .then((shouldKeepScanning) => {
          // retry 可能在本轮扫描期间重新唤醒 runner；旧快照不能关闭新一轮定时器。
          if (!shouldKeepScanning && generation === scanGeneration) pauseScanning();
        })
        .catch((error) => {
          if (stopped) return;
          logger.error('System migration scan failed', { runnerId, error });
        })
        .finally(() => {
          tickPromise = undefined;
        });
      return tickPromise;
    };

    /**
     * 重新启动空闲扫描器并立即扫描。若唤醒发生在旧 tick 内，旧 tick 完成后再读一次最新状态。
     */
    const wake = () => {
      if (stopped) return Promise.resolve();
      scanGeneration += 1;
      ensureScanTimer();
      const hadActiveTick = tickPromise !== undefined;
      const activeTick = tick();
      return hadActiveTick ? activeTick.then(() => tick()) : activeTick;
    };

    return { tick, wake, stop: pauseScanning };
  };

  const startupQueue =
    startupMigrations.length > 0 ? createQueue(startupMigrations, true) : undefined;
  const queuedMigrations = backgroundMigrations.filter((migration) => !migration.independent);
  const backgroundQueues = [
    ...(queuedMigrations.length > 0 ? [createQueue(queuedMigrations)] : []),
    ...backgroundMigrations
      .filter((migration) => migration.independent)
      .map((migration) => createQueue([migration]))
  ];
  const activeQueues = () =>
    backgroundEnabled ? backgroundQueues : startupQueue ? [startupQueue] : [];
  /** 所有队列同时唤醒，普通队列的运行状态不能延迟独立任务的首次执行或重试。 */
  const wake = async () => {
    await Promise.all(activeQueues().map((queue) => queue.wake()));
  };

  return {
    runnerId,
    hasBlockingMigrations: startupIds.size > 0,
    tick: async () => {
      await Promise.all(activeQueues().map((queue) => queue.tick()));
    },
    wake,
    /** 初始化状态并立即扫描；只有仍需自动推进或接管时才保留分钟级探活。 */
    start: async () => {
      if (started) return;
      started = true;
      stopped = false;
      runnerAbortController = new AbortController();
      await store.ensureStates(migrations);
      /**
       * resumable 的 blockStartup 任务必须先补跑完再放行：库里残留的 succeeded 可能来自上一轮进程，
       * 只读的门禁会立刻判定通过，导致本节点在补写注册表新增成员之前就进入 ready（Pro 侧表现为断言失败）。
       * 其余任务保持原有语义：扫描在后台推进，由门禁读取持久化状态。
       */
      if (startupMigrations.some((migration) => migration.resumable)) {
        await wake();
      } else {
        void wake();
      }
    },
    /** 所有节点只依据启动链的持久化成功状态放行；读取失败、缺失和明确失败均继续等待。 */
    waitForBlockingMigrations: async () => {
      if (startupCompleted) return;
      logger.info('Waiting for startup migration chain', {
        runnerId,
        migrationIds: [...startupIds]
      });
      while (!stopped) {
        try {
          const states = await store.getStates([...startupIds], {
            legacyMongoIds: collectLegacyMongoIds([...startupIds])
          });
          if (stopped) break;
          const stateMap = new Map(states.map((state) => [state._id, state]));
          for (const migration of startupMigrations) {
            const state = stateMap.get(migration.id);
            if (state?.status === SystemMigrationStatusEnum.failed)
              logObservedFailure(migration, state);
          }
          if (
            startupMigrations.every((migration) => {
              if (stateMap.get(migration.id)?.status !== SystemMigrationStatusEnum.succeeded) {
                return false;
              }
              // resumable 必须等本节点这一轮真的跑完；历史 succeeded 不代表当前补建目标已完成。
              return !migration.resumable || confirmedResumableIds.has(migration.id);
            })
          ) {
            startupCompleted = true;
            logger.info('Startup migration chain completed', { runnerId });
            return;
          }
        } catch (error) {
          logger.warn('Unable to read startup migration states; App remains not ready', {
            runnerId,
            error
          });
        }
        await delay(resolvedTiming.blockingPollIntervalMs, runnerAbortController.signal);
      }
      throw new SystemMigrationLeaseLostError('Runner stopped before startup migrations completed');
    },
    /** 调用方完成本节点模型缓存重载及业务初始化后，才允许后台迁移开始竞争 lease。 */
    startBackgroundMigrations: () => {
      if (!startupCompleted) throw new Error('Startup migrations have not completed');
      if (backgroundEnabled || stopped) return;
      startupQueue?.stop();
      backgroundEnabled = true;
      void wake();
    },
    /** 停止本节点扫描和 heartbeat；当前任务通过 AbortSignal 配合退出。 */
    stop: () => {
      stopped = true;
      runnerAbortController.abort();
      startupQueue?.stop();
      backgroundQueues.forEach((queue) => queue.stop());
      activeAbortControllers.forEach((controller) => controller.abort());
    }
  };
};

export type SystemMigrationRunner = ReturnType<typeof createSystemMigrationRunner>;

declare global {
  var systemMigrationRunner: SystemMigrationRunner | undefined;
}

/** 启动当前进程唯一的生产迁移执行器。 */
export const startSystemMigrationRunner = async (): Promise<SystemMigrationRunner> => {
  if (!global.systemMigrationRunner) {
    global.systemMigrationRunner = createSystemMigrationRunner();
    await global.systemMigrationRunner.start();
  }
  return global.systemMigrationRunner;
};

/** 管理员重置失败任务后唤醒当前 API 节点；实际执行仍需正常竞争 Mongo lease。 */
export const wakeSystemMigrationRunner = (): void => {
  void global.systemMigrationRunner?.wake();
};
