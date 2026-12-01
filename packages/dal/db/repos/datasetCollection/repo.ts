import { defineRepoToken } from '../../container';
import type {
  DatasetCollectionApiSyncRepository,
  DatasetTrainingErrorRepository
} from './repo.type';
import { MongoDatasetCollectionApiSyncRepository } from './mongo/repo';
import { MongoDatasetTrainingErrorRepository } from './mongo/trainingErrorRepo';

/** DatasetCollection API 同步仓储 DI Token（当前仅提供 MongoDB 实现）。 */
export const DatasetCollectionApiSyncRepoToken =
  defineRepoToken<DatasetCollectionApiSyncRepository>('DatasetCollectionApiSyncRepository', {
    mongo: (runtime) => new MongoDatasetCollectionApiSyncRepository(runtime)
  });

/** 训练异常聚合查询 DI Token（查询目前保存在 MongoDB 的训练状态）。 */
export const DatasetTrainingErrorRepoToken = defineRepoToken<DatasetTrainingErrorRepository>(
  'DatasetTrainingErrorRepository',
  { mongo: (runtime) => new MongoDatasetTrainingErrorRepository(runtime) }
);
