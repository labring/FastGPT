import { defineRepoToken } from '../../container';
import type { DatasetTrainingErrorRepository } from './repo.type';
import { MongoDatasetTrainingErrorRepository } from './mongo/repo';

/** 训练异常跨集合只读聚合查询 DI Token（当前仅提供 MongoDB 实现）。 */
export const DatasetTrainingErrorRepoToken = defineRepoToken<DatasetTrainingErrorRepository>(
  'DatasetTrainingErrorRepository',
  {
    mongo: (runtime) => new MongoDatasetTrainingErrorRepository(runtime)
  }
);
