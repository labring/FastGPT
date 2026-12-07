import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { injectRepo } from '@fastgpt/dal/db/container';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';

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

/** 当前 lease 持有者完成任务后原子写入成功终态并清空遗留失败快照。 */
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
