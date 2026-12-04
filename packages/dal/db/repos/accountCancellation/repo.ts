import { defineRepoToken } from '../../container';
import type { AccountCancellationRepository } from './repo.type';
import { MongoAccountCancellationRepository } from './mongo/repo';

/** AccountCancellation 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const AccountCancellationRepoToken = defineRepoToken<AccountCancellationRepository>(
  'AccountCancellationRepository',
  {
    mongo: (runtime) => new MongoAccountCancellationRepository(runtime)
  }
);
