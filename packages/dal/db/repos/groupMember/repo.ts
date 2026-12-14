import { defineRepoToken } from '../../container';
import type { GroupMemberRepository } from './repo.type';
import { MongoGroupMemberRepository } from './mongo/repo';

/** 群组成员关系领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const GroupMemberRepoToken = defineRepoToken<GroupMemberRepository>(
  'GroupMemberRepository',
  {
    mongo: (runtime) => new MongoGroupMemberRepository(runtime)
  }
);
