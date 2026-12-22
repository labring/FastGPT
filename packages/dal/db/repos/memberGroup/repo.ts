import { defineRepoToken } from '../../container';
import type { MemberGroupRepository } from './repo.type';
import { MongoMemberGroupRepository } from './mongo/repo';
import { OceanBaseMemberGroupRepository } from './oceanbase/repo';

/** 团队成员分组领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const MemberGroupRepoToken = defineRepoToken<MemberGroupRepository>(
  'MemberGroupRepository',
  {
    mongo: (runtime) => new MongoMemberGroupRepository(runtime),
    oceanbase: (runtime) => new OceanBaseMemberGroupRepository(runtime)
  }
);
