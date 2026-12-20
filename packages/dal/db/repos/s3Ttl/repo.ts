import { defineRepoToken } from '../../container';
import type { S3TtlRepository } from './repo.type';
import { MongoS3TtlRepository } from './mongo/repo';
import { OceanBaseS3TtlRepository } from './oceanbase/repo';

/** S3Ttl 仓储 DI Token（按运行时方言路由至 MongoDB 或 OceanBase 实现）。 */
export const S3TtlRepoToken = defineRepoToken<S3TtlRepository>('S3TtlRepository', {
  mongo: (runtime) => new MongoS3TtlRepository(runtime),
  oceanbase: (runtime) => new OceanBaseS3TtlRepository(runtime)
});
