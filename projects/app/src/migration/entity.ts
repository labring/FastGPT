import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { resolveRepoInstance, type RepoToken } from '@fastgpt/dal/db/container';
import { getConfiguredDbRuntime, type DbRuntime } from '@fastgpt/dal/db/runtime';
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

/**
 * 迁移注册项中决定存储归属的最小元数据。
 * 状态、租约、失败明细与事务都统一从这里解析目标库，避免逐次调用显式传可选标志。
 */
export type SystemMigrationStoreRegistration = {
  id: string;
  requiresLegacyMongo?: boolean;
};

export type SystemMigrationOwnedEnsureEntry = SystemMigrationStateEnsureEntry &
  Pick<SystemMigrationStoreRegistration, 'requiresLegacyMongo'>;

type ActiveRunProps = {
  migration: SystemMigrationStoreRegistration;
  runId: string;
};

/**
 * 混部 OceanBase + 伴生 Mongo 时，依赖旧库的迁移状态、租约、失败快照与事务归属伴生 Mongo，
 * 使 `context.saveCheckpoint(next, tx)` 与旧库业务写入在同一事务原子提交；
 * 其余场景沿用主库 Runtime 容器。
 */
const resolveLegacyMongoRuntime = (
  registration: Pick<SystemMigrationStoreRegistration, 'requiresLegacyMongo'>
): DbRuntime | undefined => {
  if (!registration.requiresLegacyMongo || !hasLegacyMongoSource()) {
    return undefined;
  }
  return getConfiguredDbRuntime()?.dialect === 'oceanbase'
    ? getConfiguredDbRuntime('mongo')
    : undefined;
};

const resolveMigrationRepo = <TRepo extends object>(
  token: RepoToken<TRepo>,
  registration: SystemMigrationStoreRegistration
): TRepo => resolveRepoInstance(token, resolveLegacyMongoRuntime(registration));

const resolveSystemMigrationFailedRecordRepo = (
  registration: SystemMigrationStoreRegistration
): SystemMigrationFailedRecordRepository =>
  resolveMigrationRepo(SystemMigrationFailedRecordRepoToken, registration);

/** 按注册信息解析任务的状态仓储；同一任务的后续读写都复用该归属判定。 */
export const resolveSystemMigrationStateRepo = (
  registration: SystemMigrationStoreRegistration
): SystemMigrationStateRepository =>
  resolveMigrationRepo(SystemMigrationStateRepoToken, registration);

const lookupMigrationRegistrations = (
  migrationIds: readonly string[],
  registry: readonly SystemMigrationStoreRegistration[]
): SystemMigrationStoreRegistration[] => {
  const registrationById = new Map(registry.map((migration) => [migration.id, migration]));
  return migrationIds.map((id) => registrationById.get(id) ?? { id });
};

const partitionMigrationRegistrations = <T extends SystemMigrationStoreRegistration>(
  migrations: readonly T[]
): { primary: T[]; legacy: T[] } => {
  const primary: T[] = [];
  const legacy: T[] = [];
  for (const migration of migrations) {
    if (resolveLegacyMongoRuntime(migration) === undefined) {
      primary.push(migration);
    } else {
      legacy.push(migration);
    }
  }
  return { primary, legacy };
};

const toEnsureEntry = ({
  id,
  manual
}: SystemMigrationOwnedEnsureEntry): SystemMigrationStateEnsureEntry => ({
  id,
  ...(manual !== undefined ? { manual } : {})
});

/** 按任务各自的状态归属读取迁移状态；混合模式下旧库任务与主库任务可并存。 */
export const getSystemMigrationStates = async ({
  migrationIds,
  registry
}: {
  migrationIds: readonly string[];
  registry: readonly SystemMigrationStoreRegistration[];
}): Promise<SystemMigrationStateDTO[]> => {
  if (migrationIds.length === 0) {
    return resolveRepoInstance(SystemMigrationStateRepoToken).findByIds({ migrationIds: [] });
  }
  const { primary, legacy } = partitionMigrationRegistrations(
    lookupMigrationRegistrations(migrationIds, registry)
  );
  const results: SystemMigrationStateDTO[] = [];
  if (primary.length > 0) {
    results.push(
      ...(await resolveSystemMigrationStateRepo(primary[0]).findByIds({
        migrationIds: primary.map((migration) => migration.id)
      }))
    );
  }
  if (legacy.length > 0) {
    results.push(
      ...(await resolveSystemMigrationStateRepo(legacy[0]).findByIds({
        migrationIds: legacy.map((migration) => migration.id)
      }))
    );
  }
  return results;
};

/** 按任务各自的状态归属幂等初始化状态。 */
export const ensureSystemMigrationStates = async ({
  migrations
}: {
  migrations: readonly SystemMigrationOwnedEnsureEntry[];
}): Promise<void> => {
  if (migrations.length === 0) {
    await resolveRepoInstance(SystemMigrationStateRepoToken).ensureStates({ entries: [] });
    return;
  }
  const { primary, legacy } = partitionMigrationRegistrations(migrations);
  if (primary.length > 0) {
    await resolveSystemMigrationStateRepo(primary[0]).ensureStates({
      entries: primary.map(toEnsureEntry)
    });
  }
  if (legacy.length > 0) {
    await resolveSystemMigrationStateRepo(legacy[0]).ensureStates({
      entries: legacy.map(toEnsureEntry)
    });
  }
};

/** 按任务各自的状态归属统计失败明细数量。 */
export const countSystemMigrationFailedRecords = async ({
  migrationIds,
  registry
}: {
  migrationIds: readonly string[];
  registry: readonly SystemMigrationStoreRegistration[];
}): Promise<SystemMigrationFailedRecordCountDTO[]> => {
  if (migrationIds.length === 0) {
    return resolveRepoInstance(SystemMigrationFailedRecordRepoToken).countByMigrationIdsAndStage({
      migrationIds: []
    });
  }
  const { primary, legacy } = partitionMigrationRegistrations(
    lookupMigrationRegistrations(migrationIds, registry)
  );
  const results: SystemMigrationFailedRecordCountDTO[] = [];
  if (primary.length > 0) {
    results.push(
      ...(await resolveSystemMigrationFailedRecordRepo(primary[0]).countByMigrationIdsAndStage({
        migrationIds: primary.map((migration) => migration.id)
      }))
    );
  }
  if (legacy.length > 0) {
    results.push(
      ...(await resolveSystemMigrationFailedRecordRepo(legacy[0]).countByMigrationIdsAndStage({
        migrationIds: legacy.map((migration) => migration.id)
      }))
    );
  }
  return results;
};

/** 读取列表展示所需的服务端时间；含旧库任务时复用其归属库时钟，否则读取主库。 */
export const getSystemMigrationServerTime = async ({
  migrations
}: {
  migrations?: readonly SystemMigrationStoreRegistration[];
} = {}): Promise<Date> => {
  const legacyMigration = migrations?.find(
    (migration) => resolveLegacyMongoRuntime(migration) !== undefined
  );
  const stateRepo = legacyMigration
    ? resolveMigrationRepo(SystemMigrationStateRepoToken, legacyMigration)
    : resolveRepoInstance(SystemMigrationStateRepoToken);
  return stateRepo.getServerTime();
};

/** 复用调用方事务；普通 runner 调用则按任务注册归属创建事务（旧库任务落在伴生 Mongo），保证状态和错误明细同步提交。 */
const runWithMigrationTx = <T>({
  migration,
  tx,
  action
}: {
  migration: SystemMigrationStoreRegistration;
  tx?: DbSession;
  action: (activeTx: DbSession) => Promise<T>;
}): Promise<T> => {
  if (tx !== undefined) {
    return action(tx);
  }
  const runtime = resolveLegacyMongoRuntime(migration);
  return runInTransaction(action, {
    repos: [SystemMigrationStateRepoToken, SystemMigrationFailedRecordRepoToken],
    ...(runtime !== undefined ? { runtime } : {})
  });
};

/** 读取单个任务最近保存的错误数据；状态表本身不再承载明细数组。 */
export const getMigrationFailedRecords = async ({
  migration,
  stageKey
}: {
  migration: SystemMigrationStoreRegistration;
  stageKey?: string;
}): Promise<SystemMigrationFailedRecord[]> => {
  const records = await resolveSystemMigrationFailedRecordRepo(migration).findByMigrationId({
    migrationId: migration.id,
    stageKey
  });
  return records.map(({ stageKey: key, data, reason }) => ({ stageKey: key, data, reason }));
};

/**
 * 当前 lease 持有者即时替换完整错误快照。
 * 状态时间和错误明细在同一事务提交；调用方应先保存本批错误快照，再推进 checkpoint，
 * 这样即使两次 Context 调用之间退出，接管节点也只会重放批次，不会跳过未记录的坏数据。
 */
export const saveMigrationFailedRecords = async ({
  migration,
  runId,
  failedRecords,
  tx
}: ActiveRunProps & {
  failedRecords: SystemMigrationFailedRecord[];
  tx?: DbSession;
}): Promise<boolean> => {
  return runWithMigrationTx({
    migration,
    tx,
    action: async (activeTx) => {
      const now = new Date();
      const isActive = await resolveSystemMigrationStateRepo(migration).touchActiveRun({
        migrationId: migration.id,
        runId,
        now,
        tx: activeTx
      });
      if (!isActive) return false;

      await resolveSystemMigrationFailedRecordRepo(migration).replaceByMigrationId({
        migrationId: migration.id,
        runId,
        failedRecords,
        createdAt: now,
        tx: activeTx
      });
      return true;
    }
  });
};

/** 当前 lease 持有者完成任务后原子写入成功终态并清空遗留失败快照。 */
export const completeMigration = async ({
  migration,
  runId,
  result: migrationResult,
  tx
}: ActiveRunProps & {
  result?: SystemMigrationResultData;
  tx?: DbSession;
}): Promise<boolean> => {
  return runWithMigrationTx({
    migration,
    tx,
    action: async (activeTx) => {
      const updated = await resolveSystemMigrationStateRepo(migration).markSucceeded({
        migrationId: migration.id,
        runId,
        result: migrationResult,
        tx: activeTx
      });
      if (!updated) return false;

      // 只有状态成功写入时才删除错误数据；事务失败会同时回滚两项修改。
      await resolveSystemMigrationFailedRecordRepo(migration).deleteByMigrationId({
        migrationId: migration.id,
        tx: activeTx
      });
      return true;
    }
  });
};

/**
 * 当前 lease 持有者写入最近错误；只有显式携带 failedRecords 才替换错误快照。
 * 后台 failed 等待管理员重试；启动链 failed 由 Runner 持续续租，修复后重启恢复。
 */
export const failMigration = async ({
  migration,
  runId,
  stageKey,
  error,
  tx
}: ActiveRunProps & {
  stageKey?: string;
  error: SystemMigrationFailureInput;
  tx?: DbSession;
}): Promise<boolean> => {
  return runWithMigrationTx({
    migration,
    tx,
    action: async (activeTx) => {
      const now = new Date();
      const { failedRecords, ...lastError } = error;
      const failedStageKeys = [...new Set(failedRecords?.map((record) => record.stageKey) ?? [])];
      const storedError = {
        ...lastError,
        stageKey,
        runId,
        createdAt: now
      };
      const marked = await resolveSystemMigrationStateRepo(migration).markFailed({
        migrationId: migration.id,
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
        await resolveSystemMigrationFailedRecordRepo(migration).replaceByMigrationId({
          migrationId: migration.id,
          runId,
          failedRecords,
          createdAt: now,
          tx: activeTx
        });
      }
      return true;
    }
  });
};
