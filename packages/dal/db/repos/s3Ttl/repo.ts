import { defineRepoToken } from '../../container';
import type { S3TtlRepository } from './repo.type';
import { MongoS3TtlRepository } from './mongo/repo';

export const S3TtlRepoToken = defineRepoToken<S3TtlRepository>('S3TtlRepository', {
  mongo: (runtime) => new MongoS3TtlRepository(runtime)
});
