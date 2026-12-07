import { defineRepoToken } from '../../container';
import type { S3UploadSessionRepository } from './repo.type';
import { MongoS3UploadSessionRepository } from './mongo/repo';

/** S3UploadSession 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const S3UploadSessionRepoToken = defineRepoToken<S3UploadSessionRepository>(
  'S3UploadSessionRepository',
  {
    mongo: (runtime) => new MongoS3UploadSessionRepository(runtime)
  }
);
