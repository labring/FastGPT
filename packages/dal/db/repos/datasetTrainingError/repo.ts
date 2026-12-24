import { defineRepoToken } from '../../container';
import type { DatasetTrainingErrorRepository } from './repo.type';
import { MongoDatasetTrainingErrorRepository } from './mongo/repo';
import { OceanBaseDatasetTrainingErrorRepository } from './oceanbase/repo';

/** 训练异常跨集合只读聚合查询 DI Token（支持 MongoDB 与 OceanBase/SeekDB）。 */
export const DatasetTrainingErrorRepoToken = defineRepoToken<DatasetTrainingErrorRepository>(
  'DatasetTrainingErrorRepository',
  {
    mongo: (runtime) => new MongoDatasetTrainingErrorRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetTrainingErrorRepository(runtime)
  }
);
