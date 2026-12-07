import { defineRepoToken } from '../../container';
import type { S3DownloadAliasRepository } from './repo.type';
import { MongoS3DownloadAliasRepository } from './mongo/repo';

/** S3DownloadAlias 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const S3DownloadAliasRepoToken = defineRepoToken<S3DownloadAliasRepository>(
  'S3DownloadAliasRepository',
  {
    mongo: (runtime) => new MongoS3DownloadAliasRepository(runtime)
  }
);
