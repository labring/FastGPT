import { defineRepoToken } from '../../container';
import { MongoUserAccountRepository } from './mongo/repo';
import type { UserAccountRepository } from './repo.type';

/** 外部身份绑定表仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；纯 OceanBase 模式 fail-closed）。 */
export const UserAccountRepoToken = defineRepoToken<UserAccountRepository>(
  'UserAccountRepository',
  {
    mongo: (runtime) => new MongoUserAccountRepository(runtime)
  }
);
