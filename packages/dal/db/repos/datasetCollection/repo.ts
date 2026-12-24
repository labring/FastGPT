import { defineRepoToken, resolveRepoInstance } from '../../container';
import type {
  DatasetCollectionRepository,
  DatasetCollectionTrainingOrchestrationOperations
} from './repo.type';
import { MongoDatasetCollectionRepository } from './mongo/repo';
import { OceanBaseDatasetCollectionRepository } from './oceanbase/repo';

/** 容器托管的集合训练有界编排能力：MongoDB 无暂停协调表（`bounded: undefined`），OceanBase 绑定仓储单例。 */
export type DatasetCollectionTrainingOrchestration = {
  readonly bounded: DatasetCollectionTrainingOrchestrationOperations | undefined;
};

/** DatasetCollection 领域仓储 DI Token。 */
export const DatasetCollectionRepoToken = defineRepoToken<DatasetCollectionRepository>(
  'DatasetCollectionRepository',
  {
    mongo: (runtime) => new MongoDatasetCollectionRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetCollectionRepository(runtime)
  }
);

/**
 * 集合有界训练编排与团队暂停协调 DI Token：复用容器对 `DatasetCollectionRepoToken` 的生命周期级实例缓存，
 * 避免业务层自行维护 WeakMap 或探测运行期方言。
 */
export const DatasetCollectionTrainingOrchestrationRepoToken =
  defineRepoToken<DatasetCollectionTrainingOrchestration>(
    'DatasetCollectionTrainingOrchestrationRepository',
    {
      mongo: () => ({ bounded: undefined }),
      oceanbase: (runtime) => {
        const repo = resolveRepoInstance(DatasetCollectionRepoToken, runtime);
        if (!(repo instanceof OceanBaseDatasetCollectionRepository)) {
          throw new Error(
            'Expected OceanBaseDatasetCollectionRepository for DatasetCollectionTrainingOrchestrationRepoToken'
          );
        }
        return { bounded: repo };
      }
    }
  );
