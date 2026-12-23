import { defineRepoToken } from '../../container';
import { MongoUserAccountRepository } from './mongo/repo';
import { OceanBaseUserAccountRepository } from './oceanbase/repo';
import type { UserAccountRepository } from './repo.type';

/** 外部身份绑定表仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const UserAccountRepoToken = defineRepoToken<UserAccountRepository>(
  'UserAccountRepository',
  {
    mongo: (runtime) => new MongoUserAccountRepository(runtime),
    oceanbase: (runtime) => new OceanBaseUserAccountRepository(runtime)
  }
);
