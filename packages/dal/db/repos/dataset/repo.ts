import { defineRepoToken, resolveRepoInstance } from '../../container';
import type { DatasetRepository, DatasetTrainingGateOperations } from './repo.type';
import { MongoDatasetRepository } from './mongo/repo';
import { OceanBaseDatasetRepository } from './oceanbase/repo';

/** 知识库领域仓储 DI Token。 */
export const DatasetRepoToken = defineRepoToken<DatasetRepository>('DatasetRepository', {
  mongo: (runtime) => new MongoDatasetRepository(runtime),
  oceanbase: (runtime) => new OceanBaseDatasetRepository(runtime)
});

/**
 * 知识库训练提交与对账门禁 DI Token：复用容器对 `DatasetRepoToken` 的生命周期级实例缓存，
 * MongoDB 沿用既有 `existsActive` / 无锁基线，OceanBase 复用同一 `OceanBaseDatasetRepository` 实例。
 */
export const DatasetTrainingGateRepoToken = defineRepoToken<DatasetTrainingGateOperations>(
  'DatasetTrainingGateRepository',
  {
    mongo: (runtime) => {
      const repo = resolveRepoInstance(DatasetRepoToken, runtime);
      return {
        findTrainingGate: async ({ teamId, datasetId, tx }) => ({
          active: await repo.existsActive({
            id: datasetId,
            teamId,
            useReadReplica: false,
            tx
          })
        }),
        lockForTrainingCommit: async () => true
      };
    },
    oceanbase: (runtime) => {
      const repo = resolveRepoInstance(DatasetRepoToken, runtime);
      if (!(repo instanceof OceanBaseDatasetRepository)) {
        throw new Error('Expected OceanBaseDatasetRepository for DatasetTrainingGateRepoToken');
      }
      return repo;
    }
  }
);
