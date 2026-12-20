import { defineRepoToken } from '../../container';
import type { AccountCancellationRepository } from './repo.type';
import { MongoAccountCancellationRepository } from './mongo/repo';
import { OceanBaseAccountCancellationRepository } from './oceanbase/repo';

/** AccountCancellation 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const AccountCancellationRepoToken = defineRepoToken<AccountCancellationRepository>(
  'AccountCancellationRepository',
  {
    mongo: (runtime) => new MongoAccountCancellationRepository(runtime),
    oceanbase: (runtime) => new OceanBaseAccountCancellationRepository(runtime)
  }
);
