import { defineRepoToken } from '../../container';
import { MongoUserRepository } from './mongo/repo';
import type { UserRepository } from './repo.type';

/** `users` 领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const UserRepoToken = defineRepoToken<UserRepository>('UserRepository', {
  mongo: (runtime) => new MongoUserRepository(runtime)
});
