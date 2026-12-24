import { defineRepoToken } from '../../container';
import { getConfiguredDbRuntime, type DbRuntime } from '../../runtime';
import type {
  DatasetCollectionRepository,
  DatasetCollectionTrainingOrchestrationOperations
} from './repo.type';
import { MongoDatasetCollectionRepository } from './mongo/repo';
import { OceanBaseDatasetCollectionRepository } from './oceanbase/repo';

const oceanBaseDatasetCollectionRepoCache = new WeakMap<
  DbRuntime,
  OceanBaseDatasetCollectionRepository
>();
const getOceanBaseDatasetCollectionRepo = (
  runtime: DbRuntime
): OceanBaseDatasetCollectionRepository => {
  let instance = oceanBaseDatasetCollectionRepoCache.get(runtime);
  if (instance === undefined) {
    instance = new OceanBaseDatasetCollectionRepository(runtime);
    oceanBaseDatasetCollectionRepoCache.set(runtime, instance);
  }
  return instance;
};

/** DatasetCollection 领域仓储 DI Token。 */
export const DatasetCollectionRepoToken = defineRepoToken<DatasetCollectionRepository>(
  'DatasetCollectionRepository',
  {
    mongo: (runtime) => new MongoDatasetCollectionRepository(runtime),
    oceanbase: getOceanBaseDatasetCollectionRepo
  }
);

/**
 * 获取 OceanBase 有界训练编排与团队暂停协调操作（编译期校验 `OceanBaseDatasetCollectionRepository` 实现）。
 * 仅当主运行时方言为 `oceanbase` 时返回与 `DatasetCollectionRepoToken` 相同的单例；MongoDB 维持既有单事务基线。
 */
export const getOceanBaseDatasetCollectionTrainingOrchestration = ():
  | DatasetCollectionTrainingOrchestrationOperations
  | undefined => {
  const runtime = getConfiguredDbRuntime();
  if (runtime?.dialect !== 'oceanbase') {
    return undefined;
  }
  return getOceanBaseDatasetCollectionRepo(runtime);
};
