import { defineRepoToken, resolveRepoInstance } from '../../container';
import type { DatasetRepository, DatasetTrainingCommitLockOperations } from './repo.type';
import { MongoDatasetRepository } from './mongo/repo';
import { OceanBaseDatasetRepository } from './oceanbase/repo';

/** 容器托管的知识库训练提交互斥锁能力：MongoDB 无有界暂停编排（`lock: undefined`），OceanBase 绑定仓储单例。 */
export type DatasetTrainingCommitLockBinding = {
  readonly lock: DatasetTrainingCommitLockOperations | undefined;
};

/** 知识库领域仓储 DI Token。 */
export const DatasetRepoToken = defineRepoToken<DatasetRepository>('DatasetRepository', {
  mongo: (runtime) => new MongoDatasetRepository(runtime),
  oceanbase: (runtime) => new OceanBaseDatasetRepository(runtime)
});

/**
 * OceanBase 有界训练编排的知识库互斥写锁 DI Token：复用容器对 `DatasetRepoToken` 的生命周期级实例缓存；
 * MongoDB 不提供虚假恒成功锁，固定返回 `{ lock: undefined }`。
 */
export const DatasetTrainingCommitLockRepoToken = defineRepoToken<DatasetTrainingCommitLockBinding>(
  'DatasetTrainingCommitLockRepository',
  {
    mongo: () => ({ lock: undefined }),
    oceanbase: (runtime) => {
      const repo = resolveRepoInstance(DatasetRepoToken, runtime);
      if (!(repo instanceof OceanBaseDatasetRepository)) {
        throw new Error(
          'Expected OceanBaseDatasetRepository for DatasetTrainingCommitLockRepoToken'
        );
      }
      return { lock: repo };
    }
  }
);
