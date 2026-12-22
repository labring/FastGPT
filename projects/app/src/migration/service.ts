import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  SystemMigrationFailedRecordsResponseSchema,
  SystemMigrationListResponseSchema,
  type SystemMigrationFailedRecordsResponse,
  type SystemMigrationListResponse
} from '@fastgpt/global/migration/schema';
import type { SystemMigrationStateDTO } from '@fastgpt/dal/db/repos/systemMigrationState/repo.type';
import {
  countSystemMigrationFailedRecords,
  ensureSystemMigrationStates,
  getMigrationFailedRecords,
  getSystemMigrationStates,
  resolveSystemMigrationStateRepo,
  usesLegacyMongoMigrationStore
} from './entity';
import { systemMigrations, type SystemMigration } from './registry';
import { SystemMigrationDependencyError } from './error';
import { createSystemMigrationPlan } from './plan';

const getStateMap = (states: SystemMigrationStateDTO[]) =>
  new Map(states.map((state) => [state._id, state]));

const collectLegacyMongoIds = (
  migrations: readonly Pick<SystemMigration, 'id' | 'requiresLegacyMongo'>[]
): ReadonlySet<string> => {
  const legacyIds = new Set<string>();
  for (const migration of migrations) {
    if (usesLegacyMongoMigrationStore(migration.requiresLegacyMongo)) {
      legacyIds.add(migration.id);
    }
  }
  return legacyIds;
};

/** 启动和重试均要求前置任务成功；缺失、等待、执行中和失败状态都不能作为完成依据。 */
const assertMigrationDependenciesComplete = async (
  migration: SystemMigration,
  registry: readonly SystemMigration[] = systemMigrations
): Promise<void> => {
  const dependencyIds = migration.dependsOn ?? [];
  if (!dependencyIds.length) return;
  const migrationById = new Map(registry.map((item) => [item.id, item]));
  const legacyMongoIds = new Set(
    dependencyIds.filter((id) =>
      usesLegacyMongoMigrationStore(migrationById.get(id)?.requiresLegacyMongo)
    )
  );
  const stateMap = getStateMap(await getSystemMigrationStates(dependencyIds, legacyMongoIds));
  const incompleteId = dependencyIds.find(
    (id) => stateMap.get(id)?.status !== SystemMigrationStatusEnum.succeeded
  );
  if (incompleteId) {
    const prerequisite = registry.find((item) => item.id === incompleteId);
    // 缺失依赖属于注册表配置错误，不能把内部 ID 当作用户提示名称。
    if (!prerequisite)
      throw new Error(`System migration dependency not registered: ${incompleteId}`);
    throw new SystemMigrationDependencyError(prerequisite.nameKey);
  }
};

/** 合并不可变静态元数据和任务归属库中的最新运行状态，供管理员页面读取。 */
export const getSystemMigrationList = async (
  migrations: readonly SystemMigration[] = systemMigrations
): Promise<SystemMigrationListResponse> => {
  const startupIds = new Set(
    createSystemMigrationPlan(migrations).startupMigrations.map((migration) => migration.id)
  );
  const migrationIds = migrations.map((migration) => migration.id);
  const legacyMongoIds = collectLegacyMongoIds(migrations);
  let states = await getSystemMigrationStates(migrationIds, legacyMongoIds);
  const existingIds = new Set(states.map((state) => state._id));
  const missingMigrations = migrations.filter((migration) => !existingIds.has(migration.id));
  if (missingMigrations.length > 0) {
    // 页面可能先于 runner 请求列表；按注册模式原子初始化，手动任务不能短暂暴露为 pending。
    await ensureSystemMigrationStates(missingMigrations);
    states = await getSystemMigrationStates(migrationIds, legacyMongoIds);
  }
  const stateMap = getStateMap(states);
  const failedRecordCounts = await countSystemMigrationFailedRecords(migrationIds, legacyMongoIds);
  const failedRecordCountMap = new Map<string, Map<string, number>>();
  for (const { migrationId, stageKey, count } of failedRecordCounts) {
    const stageCountMap = failedRecordCountMap.get(migrationId) ?? new Map<string, number>();
    stageCountMap.set(stageKey, count);
    failedRecordCountMap.set(migrationId, stageCountMap);
  }

  return SystemMigrationListResponseSchema.parse({
    serverTime: await resolveSystemMigrationStateRepo(legacyMongoIds.size > 0).getServerTime(),
    migrations: migrations.map((migration, index) => {
      const state = stateMap.get(migration.id);
      const stageFailedRecordCounts =
        failedRecordCountMap.get(migration.id) ?? new Map<string, number>();
      const progressMap = new Map(state?.progress?.map((progress) => [progress.key, progress]));
      return {
        id: migration.id,
        version: migration.version,
        order: index + 1,
        nameKey: migration.nameKey,
        descriptionKey: migration.descriptionKey,
        blockStartup: startupIds.has(migration.id),
        independent: !startupIds.has(migration.id) && migration.independent === true,
        status:
          state?.status ??
          (migration.manual
            ? SystemMigrationStatusEnum.waiting
            : SystemMigrationStatusEnum.pending),
        heartbeatAt: state?.heartbeatAt,
        leaseExpireAt: state?.leaseExpireAt,
        // 静态阶段保证未执行项也可见，Mongo 只补充已经上报的状态。
        progress: migration.progressSteps.map(({ key, labelKey }) => ({
          key,
          labelKey,
          status: SystemMigrationStatusEnum.pending,
          ...progressMap.get(key),
          failedRecordCount: stageFailedRecordCounts.get(key) ?? 0
        })),
        // 最终结果只属于 succeeded 终态，异常历史数据不能被客户端误认为本轮成功结果。
        result:
          state?.status === SystemMigrationStatusEnum.succeeded && state.result !== undefined
            ? {
                // i18n key 来自当前代码注册表，Mongo 只提供模板所需的业务参数。
                key: migration.resultKey,
                params: state.result
              }
            : undefined,
        lastError: state?.lastError,
        // 错误明细没有总量上限，列表轮询只返回数量，避免持续传输大对象。
        failedRecordCount: Array.from(stageFailedRecordCounts.values()).reduce(
          (total, count) => total + count,
          0
        ),
        startedAt: state?.startedAt,
        lastStartedAt: state?.lastStartedAt,
        completedAt: state?.completedAt,
        updatedAt: state?.updatedAt
      };
    })
  });
};

/** 按需返回单个任务最近一次失败的数据，避免大数组进入高频列表轮询。 */
export const getSystemMigrationFailedRecords = async ({
  migrationId,
  stageKey,
  migrations = systemMigrations
}: {
  migrationId: string;
  stageKey: string;
  migrations?: readonly SystemMigration[];
}): Promise<SystemMigrationFailedRecordsResponse> => {
  const migration = migrations.find((migration) => migration.id === migrationId);
  if (!migration) {
    throw new UserError('System migration not found');
  }
  if (!migration.progressSteps.some((stage) => stage.key === stageKey)) {
    throw new UserError('System migration stage not found');
  }

  return SystemMigrationFailedRecordsResponseSchema.parse({
    migrationId,
    stageKey,
    failedRecords: await getMigrationFailedRecords(migrationId, {
      stageKey,
      requiresLegacyMongo: migration.requiresLegacyMongo
    })
  });
};

/** 仅允许管理员把 failed 任务恢复为 pending，并保留断点和错误数据等待 runner 接管。 */
export const retrySystemMigration = async (
  migrationId: string,
  migrations: readonly SystemMigration[] = systemMigrations
): Promise<void> => {
  const migration = migrations.find((item) => item.id === migrationId);
  if (!migration) throw new UserError('System migration not found');
  if (
    createSystemMigrationPlan(migrations).startupMigrations.some((item) => item.id === migrationId)
  ) {
    throw new UserError(
      'Startup migration must be recovered by restarting the lease-owning App node'
    );
  }
  await assertMigrationDependenciesComplete(migration, migrations);
  if (
    !(await resolveSystemMigrationStateRepo(migration.requiresLegacyMongo).resetFailed({
      migrationId
    }))
  ) {
    // 条件更新把重复点击、执行中和已成功任务统一挡在状态边界外。
    throw new UserError('Only a failed system migration can be retried');
  }
};

/** 管理员确认环境已满足迁移前提后，将等待中的手动任务交给 runner；请求内不执行脚本。 */
export const startManualSystemMigration = async (
  migrationId: string,
  migrations: readonly SystemMigration[] = systemMigrations
): Promise<void> => {
  const migration = migrations.find((item) => item.id === migrationId);
  if (!migration) throw new UserError('System migration not found');
  if (!migration.manual) {
    throw new UserError('Only a manual system migration can be started');
  }
  await assertMigrationDependenciesComplete(migration, migrations);
  const stateRepo = resolveSystemMigrationStateRepo(migration.requiresLegacyMongo);
  await stateRepo.ensureStates({ entries: [migration] });
  if (!(await stateRepo.enqueueManual({ migrationId }))) {
    throw new UserError('Only a waiting system migration can be started');
  }
};
