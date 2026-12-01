import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import { MemberGroupIdReadSchema, type MemberGroupLookupRepository } from '../repo.type';
import { memberGroupLookupMongoCollection, type MemberGroupLookupMongoDoc } from './schema';

const MEMBER_GROUP_ID_PROJECTION = { _id: 1 } as const;

/** team_member_groups 的 MongoDB 主体解析仓储实现。 */
export class MongoMemberGroupLookupRepository
  extends MongoRepositoryBase<MemberGroupLookupMongoDoc, typeof MemberGroupIdReadSchema>
  implements MemberGroupLookupRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: memberGroupLookupMongoCollection,
      readSchema: MemberGroupIdReadSchema,
      runtime
    });
  }

  /** 校验并返回指定团队内存在的成员分组 ID 集合；非法 ObjectId 自动忽略。 */
  async findTeamMemberGroupIds({
    teamId,
    groupIds,
    tx
  }: {
    teamId: string;
    groupIds: string[];
    tx?: DbSession;
  }): Promise<Set<string>> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(groupIds);
    if (teamOid === null || validObjectIds.length === 0) return new Set();

    const groups = await this.model
      .find({ teamId: teamOid, _id: { $in: validObjectIds } }, MEMBER_GROUP_ID_PROJECTION, readOpts)
      .lean();

    const parsed = this.parseList(groups);
    return new Set(parsed.map((item) => item._id));
  }
}
