import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput,
  SystemMigrationProgressInput,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { injectRepo } from '@fastgpt/dal/db/container';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import type { SystemMigrationStateDTO } from '@fastgpt/dal/db/repos/systemMigrationState/repo.type';

type ActiveRunProps = {
  migrationId: string;
  runId: string;
};

/** 复用调用方事务；普通 runner 调用则创建事务，保证状态和错误明细同步提交。 */
const runWithMigrationTx = <T>(
  tx: DbSession | undefined,
  action: (activeTx: DbSession) => Promise<T>
) =>
  tx
    ? action(tx)
    : runInTransaction(action, {
        repos: [SystemMigrationStateRepoToken, SystemMigrationFailedRecordRepoToken]
      });

/** 幂等创建当前静态注册表对应的状态文档，已存在的运行状态不会被覆盖。 */
export const ensureMigrationStates = async (
  migrations: readonly { id: string; manual?: boolean }[],
  tx?: DbSession
) => {
  await injectRepo(SystemMigrationStateRepoToken).ensureStates({ entries: migrations, tx });
};

/** 从主库读取注册表状态；执行顺序和依赖判断不能使用可能延迟的 secondary。 */
export const getMigrationStates = async (
  migrationIds: string[],
  tx?: DbSession
): Promise<SystemMigrationStateDTO[]> => {
  return injectRepo(SystemMigrationStateRepoToken).findByIds({ migrationIds, tx });
};

/** 读取单个任务最近保存的错误数据；状态表本身不再承载明细数组。 */
export const getMigrationFailedRecords = async (
  migrationId: string,
  stageKey?: string
): Promise<SystemMigrationFailedRecord[]> => {
  const records = await injectRepo(SystemMigrationFailedRecordRepoToken).findByMigrationId({
    migrationId,
    stageKey
  });
  return records.map(({ stageKey: key, data, reason }) => ({ stageKey: key, data, reason }));
};

export type SystemMigrationFailedRecordCount = {
  migrationId: string;
  stageKey: string;
  count: number;
};

/** 按任务和阶段实时聚合错误数量，状态表不再维护可能漂移的冗余计数。 */
export const getMigrationFailedRecordCounts = async (
  migrationIds: string[]
): Promise<SystemMigrationFailedRecordCount[]> => {
  return injectRepo(SystemMigrationFailedRecordRepoToken).countByMigrationIdsAndStage({
    migrationIds
  });
};

/** 返回数据库主节点时间，供页面判断 lease 是否过期，避免依赖 App 宿主机时钟。 */
export const getMigrationServerTime = async (): Promise<Date> => {
  return injectRepo(SystemMigrationStateRepoToken).getServerTime();
};

/**
 * 原子获取 pending 或 lease 已过期的 running 任务。
 * 启动链允许在失败持有者重启、lease 过期后接管 failed；后台任务仍需管理员重置。
 * 所有 lease 时间由数据库 `$$NOW` 生成，避免多节点宿主机时钟偏差。
 */
export const claimMigrationLease = async (
  {
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed = false,
    allowSucceeded = false,
    allowWaiting = false
  }: {
    migrationId: string;
    runId: string;
    leaseDurationMs: number;
    allowFailed?: boolean;
    /** resumable 任务：succeeded 也视为可领取，用于声明集合增长后补写新成员。 */
    allowSucceeded?: boolean;
    /** 无旧 Mongo 数据源时跳过等待人工触发，直接领取并标记为 succeeded。 */
    allowWaiting?: boolean;
  },
  tx?: DbSession
): Promise<SystemMigrationStateDTO | null> => {
  return injectRepo(SystemMigrationStateRepoToken).claimLease({
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed,
    allowSucceeded,
    allowWaiting,
    tx
  });
};

/** 仅当前有效 runId 可续租；启动链失败后继续持有 lease，直到 owner 停止或失权。 */
export const renewMigrationLease = async (
  {
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed = false
  }: ActiveRunProps & {
    leaseDurationMs: number;
    allowFailed?: boolean;
  },
  tx?: DbSession
): Promise<boolean> => {
  return injectRepo(SystemMigrationStateRepoToken).renewLease({
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed,
    tx
  });
};

/** 检查调用方是否仍持有未过期 lease，用于每个业务批次开始前的主动防护。 */
export const isMigrationLeaseActive = async ({
  migrationId,
  runId
}: ActiveRunProps): Promise<boolean> => {
  return injectRepo(SystemMigrationStateRepoToken).isLeaseActive({ migrationId, runId });
};

/** 保存最近 checkpoint；runId fencing 防止已失权节点覆盖新执行器的恢复位置。 */
export const saveMigrationCheckpoint = async (
  {
    migrationId,
    runId,
    checkpoint
  }: ActiveRunProps & {
    checkpoint: Record<string, unknown>;
  },
  tx?: DbSession
): Promise<boolean> => {
  return injectRepo(SystemMigrationStateRepoToken).saveCheckpoint({
    migrationId,
    runId,
    checkpoint,
    tx
  });
};

/**
 * 当前 lease 持有者即时替换完整错误快照。
 * 状态时间和错误明细在同一事务提交；调用方应先保存本批错误快照，再推进 checkpoint，
 * 这样即使两次 Context 调用之间退出，接管节点也只会重放批次，不会跳过未记录的坏数据。
 */
export const saveMigrationFailedRecords = async (
  {
    migrationId,
    runId,
    failedRecords
  }: ActiveRunProps & {
    failedRecords: SystemMigrationFailedRecord[];
  },
  tx?: DbSession
): Promise<boolean> => {
  return runWithMigrationTx(tx, async (activeTx) => {
    const now = new Date();
    const isActive = await injectRepo(SystemMigrationStateRepoToken).touchActiveRun({
      migrationId,
      runId,
      now,
      tx: activeTx
    });
    if (!isActive) return false;

    await injectRepo(SystemMigrationFailedRecordRepoToken).replaceByMigrationId({
      migrationId,
      runId,
      failedRecords,
      createdAt: now,
      tx: activeTx
    });
    return true;
  });
};

/**
 * 按 key 覆盖单个阶段的最新状态；首次上报的阶段原子追加到数组。
 * 状态写入始终带 runId fencing，失去 lease 后不能更新任何阶段。
 */
export const saveMigrationProgress = async (
  {
    migrationId,
    runId,
    progress
  }: ActiveRunProps & {
    progress: SystemMigrationProgressInput;
  },
  tx?: DbSession
): Promise<boolean> => {
  return injectRepo(SystemMigrationStateRepoToken).saveStageProgress({
    migrationId,
    runId,
    progress,
    tx
  });
};

/** 当前 lease 持有者完成任务后原子写入成功终态。 */
export const completeMigration = async (
  {
    migrationId,
    runId,
    result: migrationResult
  }: ActiveRunProps & {
    result?: SystemMigrationResultData;
  },
  tx?: DbSession
): Promise<boolean> => {
  return runWithMigrationTx(tx, async (activeTx) => {
    const updated = await injectRepo(SystemMigrationStateRepoToken).markSucceeded({
      migrationId,
      runId,
      result: migrationResult,
      tx: activeTx
    });
    if (!updated) return false;

    // 只有状态成功写入时才删除错误数据；事务失败会同时回滚两项修改。
    await injectRepo(SystemMigrationFailedRecordRepoToken).deleteByMigrationId({
      migrationId,
      tx: activeTx
    });
    return true;
  });
};

/**
 * 当前 lease 持有者写入最近错误；只有显式携带 failedRecords 才替换错误快照。
 * 后台 failed 等待管理员重试；启动链 failed 由 Runner 持续续租，修复后重启恢复。
 */
export const failMigration = async (
  {
    migrationId,
    runId,
    stageKey,
    error
  }: ActiveRunProps & {
    stageKey?: string;
    error: SystemMigrationFailureInput;
  },
  tx?: DbSession
): Promise<boolean> => {
  return runWithMigrationTx(tx, async (activeTx) => {
    const now = new Date();
    const { failedRecords, ...lastError } = error;
    const failedStageKeys = [...new Set(failedRecords?.map((record) => record.stageKey) ?? [])];
    const storedError = {
      ...lastError,
      stageKey,
      runId,
      createdAt: now
    };
    const marked = await injectRepo(SystemMigrationStateRepoToken).markFailed({
      migrationId,
      runId,
      stageKey,
      lastError: storedError,
      failedStageKeys,
      now,
      tx: activeTx
    });
    if (!marked) return false;

    if (failedRecords !== undefined) {
      // 显式快照（包括空数组）才替换旧明细；普通 throw 必须保留已即时上报的坏数据。
      await injectRepo(SystemMigrationFailedRecordRepoToken).replaceByMigrationId({
        migrationId,
        runId,
        failedRecords,
        createdAt: now,
        tx: activeTx
      });
    }
    return true;
  });
};

/**
 * 管理员确认修复后解除失败任务的旧 lease，使其重新进入竞争。
 * checkpoint、progress 和错误信息全部保留，恢复语义与 running 任务的过期 lease 接管一致。
 */
export const resetFailedMigration = async (
  migrationId: string,
  tx?: DbSession
): Promise<boolean> => {
  return injectRepo(SystemMigrationStateRepoToken).resetFailed({ migrationId, tx });
};

/** 原子接受首次手动执行请求；重复请求或已经开始的任务不会重新入队。 */
export const enqueueManualMigration = async (migrationId: string, tx?: DbSession) => {
  return injectRepo(SystemMigrationStateRepoToken).enqueueManual({ migrationId, tx });
};

export { SystemMigrationStatusEnum };
