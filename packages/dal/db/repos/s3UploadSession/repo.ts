import { defineRepoToken } from '../../container';
import type { S3UploadSessionRepository } from './repo.type';
import { MongoS3UploadSessionRepository } from './mongo/repo';
import { OceanBaseS3UploadSessionRepository } from './oceanbase/repo';

/** S3UploadSession 仓储 DI Token（按运行时方言路由至 MongoDB 或 OceanBase 实现）。 */
export const S3UploadSessionRepoToken = defineRepoToken<S3UploadSessionRepository>(
  'S3UploadSessionRepository',
  {
    mongo: (runtime) => new MongoS3UploadSessionRepository(runtime),
    oceanbase: (runtime) => new OceanBaseS3UploadSessionRepository(runtime)
  }
);
