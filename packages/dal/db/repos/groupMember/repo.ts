import { defineRepoToken } from '../../container';
import type { GroupMemberRepository } from './repo.type';
import { MongoGroupMemberRepository } from './mongo/repo';
import { OceanBaseGroupMemberRepository } from './oceanbase/repo';

/** 群组成员关系领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const GroupMemberRepoToken = defineRepoToken<GroupMemberRepository>(
  'GroupMemberRepository',
  {
    mongo: (runtime) => new MongoGroupMemberRepository(runtime),
    oceanbase: (runtime) => new OceanBaseGroupMemberRepository(runtime)
  }
);
