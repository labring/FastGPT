import { defineRepoToken } from '../../container';
import { getConfiguredDbRuntime, type DbRuntime } from '../../runtime';
import type { DatasetRepository, DatasetTrainingGateOperations } from './repo.type';
import { MongoDatasetRepository } from './mongo/repo';
import { OceanBaseDatasetRepository } from './oceanbase/repo';

const oceanBaseDatasetRepoCache = new WeakMap<DbRuntime, OceanBaseDatasetRepository>();
const getOceanBaseDatasetRepo = (runtime: DbRuntime): OceanBaseDatasetRepository => {
  let instance = oceanBaseDatasetRepoCache.get(runtime);
  if (instance === undefined) {
    instance = new OceanBaseDatasetRepository(runtime);
    oceanBaseDatasetRepoCache.set(runtime, instance);
  }
  return instance;
};

/** 知识库领域仓储 DI Token。 */
export const DatasetRepoToken = defineRepoToken<DatasetRepository>('DatasetRepository', {
  mongo: (runtime) => new MongoDatasetRepository(runtime),
  oceanbase: getOceanBaseDatasetRepo
});

/**
 * 获取 OceanBase 训练提交与对账门禁操作（编译期校验 `OceanBaseDatasetRepository` 实现）。
 * 仅当主运行时方言为 `oceanbase` 时返回与 `DatasetRepoToken` 相同的单例；MongoDB 维持既有单事务基线。
 */
export const getOceanBaseDatasetTrainingGate = (): DatasetTrainingGateOperations | undefined => {
  const runtime = getConfiguredDbRuntime();
  if (runtime?.dialect !== 'oceanbase') {
    return undefined;
  }
  return getOceanBaseDatasetRepo(runtime);
};
