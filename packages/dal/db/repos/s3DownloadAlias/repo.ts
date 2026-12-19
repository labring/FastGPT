import { defineRepoToken } from '../../container';
import type { S3DownloadAliasRepository } from './repo.type';
import { MongoS3DownloadAliasRepository } from './mongo/repo';
import { OceanBaseS3DownloadAliasRepository } from './oceanbase/repo';

/** S3DownloadAlias 仓储 DI Token（按运行时方言路由至 MongoDB 或 OceanBase 实现）。 */
export const S3DownloadAliasRepoToken = defineRepoToken<S3DownloadAliasRepository>(
  'S3DownloadAliasRepository',
  {
    mongo: (runtime) => new MongoS3DownloadAliasRepository(runtime),
    oceanbase: (runtime) => new OceanBaseS3DownloadAliasRepository(runtime)
  }
);
