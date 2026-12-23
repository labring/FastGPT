import { defineRepoToken } from '../../container';
import { MongoUserRepository } from './mongo/repo';
import { OceanBaseUserRepository } from './oceanbase/repo';
import type { UserRepository } from './repo.type';

/** `users` 领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const UserRepoToken = defineRepoToken<UserRepository>('UserRepository', {
  mongo: (runtime) => new MongoUserRepository(runtime),
  oceanbase: (runtime) => new OceanBaseUserRepository(runtime)
});
