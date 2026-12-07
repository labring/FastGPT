import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  TeamMemberIdReadSchema,
  TeamMemberUserIdReadSchema,
  type TeamMemberLookupRepository
} from '../repo.type';
import { teamMemberLookupMongoCollection, type TeamMemberLookupMongoDoc } from './schema';

const TEAM_MEMBER_USER_ID_PROJECTION = { _id: 1, userId: 1 } as const;
const TEAM_MEMBER_ID_PROJECTION = { _id: 1 } as const;

/** team_members 的 MongoDB 主体解析仓储实现。 */
export class MongoTeamMemberLookupRepository
  extends MongoRepositoryBase<TeamMemberLookupMongoDoc, typeof TeamMemberUserIdReadSchema>
  implements TeamMemberLookupRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamMemberLookupMongoCollection,
      readSchema: TeamMemberUserIdReadSchema,
      runtime
    });
  }

  /** 查询指定团队内处于 active 状态的 userId -> tmbId 映射；非法 ObjectId 自动忽略。 */
  async findActiveTeamMemberIdsByUserIds({
    teamId,
    userIds,
    tx
  }: {
    teamId: string;
    userIds: string[];
    tx?: DbSession;
  }): Promise<Map<string, string>> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const validUserOids = this.validUniqueOids(userIds);
    if (teamOid === null || validUserOids.length === 0) return new Map();

    const members = await this.model
      .find(
        {
          teamId: teamOid,
          userId: { $in: validUserOids },
          status: TeamMemberStatusEnum.active
        },
        TEAM_MEMBER_USER_ID_PROJECTION,
        readOpts
      )
      .lean();

    const parsed = this.parseList(members);
    return new Map(parsed.map((member) => [member.userId, member._id]));
  }

  /** 校验并返回指定团队内处于 active 状态的 tmbId 集合；非法 ObjectId 自动忽略。 */
  async findActiveTeamMemberIds({
    teamId,
    tmbIds,
    tx
  }: {
    teamId: string;
    tmbIds: string[];
    tx?: DbSession;
  }): Promise<Set<string>> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(tmbIds);
    if (teamOid === null || validObjectIds.length === 0) return new Set();

    const members = await this.model
      .find(
        {
          teamId: teamOid,
          _id: { $in: validObjectIds },
          status: TeamMemberStatusEnum.active
        },
        TEAM_MEMBER_ID_PROJECTION,
        readOpts
      )
      .lean();

    const parsed = this.parseList(members, TeamMemberIdReadSchema);
    return new Set(parsed.map((item) => item._id));
  }
}
