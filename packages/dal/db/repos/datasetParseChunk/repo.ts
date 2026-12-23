import { defineRepoToken } from '../../container';
import type { DatasetParseChunkRepository } from './repo.type';
import { MongoDatasetParseChunkRepository } from './mongo/repo';

/** DatasetParseChunk 仓储 DI Token（Phase 1A Mongo-first，物理隔离未转正解析分块）。 */
export const DatasetParseChunkRepoToken = defineRepoToken<DatasetParseChunkRepository>(
  'DatasetParseChunkRepository',
  {
    mongo: (runtime) => new MongoDatasetParseChunkRepository(runtime)
  }
);
