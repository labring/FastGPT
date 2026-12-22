import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { injectRepo, type RepoToken } from '@fastgpt/dal/db/container';
import { getDbRuntime, type DbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import type {
  SystemMigrationFailedRecordCountDTO,
  SystemMigrationFailedRecordRepository
} from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo.type';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import type {
  SystemMigrationStateDTO,
  SystemMigrationStateEnsureEntry,
  SystemMigrationStateRepository
} from '@fastgpt/dal/db/repos/systemMigrationState/repo.type';
import { hasLegacyMongoSource } from '@fastgpt/service/common/db/dialect';

type ActiveRunProps = {
  migrationId: string;
  runId: string;
};

export type SystemMigrationStoreOwnership = {
  /** 依赖旧版 Mongo 数据源的迁移任务在混部模式下统一使用伴生 Mongo 承载状态、租约与失败快照。 */
  requiresLegacyMongo?: boolean;
};

export type SystemMigrationOwnedEnsureEntry = SystemMigrationStateEnsureEntry &
  SystemMigrationStoreOwnership;

/**
 * 混部 OceanBase + 伴生 Mongo 时，旧库迁移的状态、租约、失败快照归属旧库 Mongo，
 * 使 `context.saveCheckpoint(next, tx)` 与旧库业务写入在同一事务原子提交。
 */
export const usesLegacyMongoMigrationStore = (requiresLegacyMongo?: boolean): boolean =>
  Boolean(requiresLegacyMongo && hasLegacyMongoSource());

const legacyMongoRepoCache = new WeakMap<DbRuntime, WeakMap<object, object>>();

/** 已配置伴生 Mongo 且任务依赖旧库时返回其 Runtime；主库本身为 Mongo 时返回 undefined 复用主库。 */
const resolveLegacyMongoRuntime = (requiresLegacyMongo?: boolean): DbRuntime | undefined => {
  if (!usesLegacyMongoMigrationStore(requiresLegacyMongo)) {
    return undefined;
  }
  return getDbRuntime().dialect === 'oceanbase' ? getDbRuntime('mongo') : undefined;
};

const resolveMigrationRepo = <TRepo extends object>(
  token: RepoToken<TRepo>,
  requiresLegacyMongo?: boolean
): TRepo => {
  const mongoRuntime = resolveLegacyMongoRuntime(requiresLegacyMongo);
  if (mongoRuntime === undefined) {
    return injectRepo(token);
  }
  let scopedCache = legacyMongoRepoCache.get(mongoRuntime);
  if (scopedCache === undefined) {
    scopedCache = new WeakMap();
    legacyMongoRepoCache.set(mongoRuntime, scopedCache);
  }
  const cached = scopedCache.get(token);
  if (cached !== undefined) {
    return cached as TRepo;
  }
  const instance = token.resolveFactory('mongo')(mongoRuntime);
  scopedCache.set(token, instance);
  return instance;
};

export const resolveSystemMigrationStateRepo = (
  requiresLegacyMongo?: boolean
): SystemMigrationStateRepository =>
  resolveMigrationRepo(SystemMigrationStateRepoToken, requiresLegacyMongo);

export const resolveSystemMigrationFailedRecordRepo = (
  requiresLegacyMongo?: boolean
): SystemMigrationFailedRecordRepository =>
  resolveMigrationRepo(SystemMigrationFailedRecordRepoToken, requiresLegacyMongo);

const partitionMigrationIds = (
  migrationIds: readonly string[],
  legacyMongoIds?: ReadonlySet<string>
): { primaryIds: string[]; legacyIds: string[] } => {
  const primaryIds: string[] = [];
  const legacyIds: string[] = [];
  for (const id of migrationIds) {
    if (legacyMongoIds?.has(id)) {
      legacyIds.push(id);
    } else {
      primaryIds.push(id);
    }
  }
  return { primaryIds, legacyIds };
};

/** 按任务各自的状态归属读取迁移状态；混合模式下旧库任务与主库任务可并存。 */
export const getSystemMigrationStates = async (
  migrationIds: readonly string[],
  legacyMongoIds?: ReadonlySet<string>
): Promise<SystemMigrationStateDTO[]> => {
  const { primaryIds, legacyIds } = partitionMigrationIds(migrationIds, legacyMongoIds);
  if (primaryIds.length === 0 && legacyIds.length === 0) {
    return resolveSystemMigrationStateRepo(false).findByIds({ migrationIds: [] });
  }
  const results: SystemMigrationStateDTO[] = [];
  if (primaryIds.length > 0) {
    results.push(
      ...(await resolveSystemMigrationStateRepo(false).findByIds({ migrationIds: primaryIds }))
    );
  }
  if (legacyIds.length > 0) {
    results.push(
      ...(await resolveSystemMigrationStateRepo(true).findByIds({ migrationIds: legacyIds }))
    );
  }
  return results;
};

/** 按任务各自的状态归属幂等初始化状态。 */
export const ensureSystemMigrationStates = async (
  entries: readonly SystemMigrationOwnedEnsureEntry[]
): Promise<void> => {
  const primaryEntries: SystemMigrationStateEnsureEntry[] = [];
  const legacyEntries: SystemMigrationStateEnsureEntry[] = [];
  for (const entry of entries) {
    const normalized: SystemMigrationStateEnsureEntry = {
      id: entry.id,
      ...(entry.manual !== undefined ? { manual: entry.manual } : {})
    };
    if (usesLegacyMongoMigrationStore(entry.requiresLegacyMongo)) {
      legacyEntries.push(normalized);
    } else {
      primaryEntries.push(normalized);
    }
  }
  if (primaryEntries.length === 0 && legacyEntries.length === 0) {
    await resolveSystemMigrationStateRepo(false).ensureStates({ entries: [] });
    return;
  }
  if (primaryEntries.length > 0) {
    await resolveSystemMigrationStateRepo(false).ensureStates({ entries: primaryEntries });
  }
  if (legacyEntries.length > 0) {
    await resolveSystemMigrationStateRepo(true).ensureStates({ entries: legacyEntries });
  }
};

/** 按任务各自的状态归属统计失败明细数量。 */
export const countSystemMigrationFailedRecords = async (
  migrationIds: readonly string[],
  legacyMongoIds?: ReadonlySet<string>
): Promise<SystemMigrationFailedRecordCountDTO[]> => {
  const { primaryIds, legacyIds } = partitionMigrationIds(migrationIds, legacyMongoIds);
  if (primaryIds.length === 0 && legacyIds.length === 0) {
    return resolveSystemMigrationFailedRecordRepo(false).countByMigrationIdsAndStage({
      migrationIds: []
    });
  }
  const results: SystemMigrationFailedRecordCountDTO[] = [];
  if (primaryIds.length > 0) {
    results.push(
      ...(await resolveSystemMigrationFailedRecordRepo(false).countByMigrationIdsAndStage({
        migrationIds: primaryIds
      }))
    );
  }
  if (legacyIds.length > 0) {
    results.push(
      ...(await resolveSystemMigrationFailedRecordRepo(true).countByMigrationIdsAndStage({
        migrationIds: legacyIds
      }))
    );
  }
  return results;
};

/** 复用调用方事务；普通 runner 调用则创建事务（旧库任务落在伴生 Mongo），保证状态和错误明细同步提交。 */
const runWithMigrationTx = <T>(
  tx: DbSession | undefined,
  requiresLegacyMongo: boolean | undefined,
  action: (activeTx: DbSession) => Promise<T>
) => {
  if (tx) {
    return action(tx);
  }
  const runtime = resolveLegacyMongoRuntime(requiresLegacyMongo);
  return runInTransaction(action, {
    repos: [SystemMigrationStateRepoToken, SystemMigrationFailedRecordRepoToken],
    ...(runtime !== undefined ? { runtime } : {})
  });
};

/** 读取单个任务最近保存的错误数据；状态表本身不再承载明细数组。 */
export const getMigrationFailedRecords = async (
  migrationId: string,
  options?: SystemMigrationStoreOwnership & { stageKey?: string }
): Promise<SystemMigrationFailedRecord[]> => {
  const records = await resolveSystemMigrationFailedRecordRepo(
    options?.requiresLegacyMongo
  ).findByMigrationId({
    migrationId,
    stageKey: options?.stageKey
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
    failedRecords,
    requiresLegacyMongo
  }: ActiveRunProps & {
    failedRecords: SystemMigrationFailedRecord[];
  } & SystemMigrationStoreOwnership,
  tx?: DbSession
): Promise<boolean> => {
  return runWithMigrationTx(tx, requiresLegacyMongo, async (activeTx) => {
    const now = new Date();
    const isActive = await resolveSystemMigrationStateRepo(requiresLegacyMongo).touchActiveRun({
      migrationId,
      runId,
      now,
      tx: activeTx
    });
    if (!isActive) return false;

    await resolveSystemMigrationFailedRecordRepo(requiresLegacyMongo).replaceByMigrationId({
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
    result: migrationResult,
    requiresLegacyMongo
  }: ActiveRunProps & {
    result?: SystemMigrationResultData;
  } & SystemMigrationStoreOwnership,
  tx?: DbSession
): Promise<boolean> => {
  return runWithMigrationTx(tx, requiresLegacyMongo, async (activeTx) => {
    const updated = await resolveSystemMigrationStateRepo(requiresLegacyMongo).markSucceeded({
      migrationId,
      runId,
      result: migrationResult,
      tx: activeTx
    });
    if (!updated) return false;

    // 只有状态成功写入时才删除错误数据；事务失败会同时回滚两项修改。
    await resolveSystemMigrationFailedRecordRepo(requiresLegacyMongo).deleteByMigrationId({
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
    error,
    requiresLegacyMongo
  }: ActiveRunProps & {
    stageKey?: string;
    error: SystemMigrationFailureInput;
  } & SystemMigrationStoreOwnership,
  tx?: DbSession
): Promise<boolean> => {
  return runWithMigrationTx(tx, requiresLegacyMongo, async (activeTx) => {
    const now = new Date();
    const { failedRecords, ...lastError } = error;
    const failedStageKeys = [...new Set(failedRecords?.map((record) => record.stageKey) ?? [])];
    const storedError = {
      ...lastError,
      stageKey,
      runId,
      createdAt: now
    };
    const marked = await resolveSystemMigrationStateRepo(requiresLegacyMongo).markFailed({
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
      await resolveSystemMigrationFailedRecordRepo(requiresLegacyMongo).replaceByMigrationId({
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
