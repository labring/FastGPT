import { defineRepoToken } from '../../container';
import type { MemberGroupRepository } from './repo.type';
import { MongoMemberGroupRepository } from './mongo/repo';

/** 团队成员分组领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const MemberGroupRepoToken = defineRepoToken<MemberGroupRepository>(
  'MemberGroupRepository',
  {
    mongo: (runtime) => new MongoMemberGroupRepository(runtime)
  }
);
