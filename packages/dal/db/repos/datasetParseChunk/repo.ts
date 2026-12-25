import { defineRepoToken } from '../../container';
import type { DatasetParseChunkRepository } from './repo.type';
import { MongoDatasetParseChunkRepository } from './mongo/repo';
import { OceanBaseDatasetParseChunkRepository } from './oceanbase/repo';

/** 物理隔离未转正解析分块，转正时与目标仓储共享同一事务。 */
export const DatasetParseChunkRepoToken = defineRepoToken<DatasetParseChunkRepository>(
  'DatasetParseChunkRepository',
  {
    mongo: (runtime) => new MongoDatasetParseChunkRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetParseChunkRepository(runtime)
  }
);
