import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import { OrgIdReadSchema, type OrgLookupRepository } from '../repo.type';
import { orgLookupMongoCollection, type OrgLookupMongoDoc } from './schema';

const ORG_ID_PROJECTION = { _id: 1 } as const;

/** team_orgs 的 MongoDB 主体解析仓储实现。 */
export class MongoOrgLookupRepository
  extends MongoRepositoryBase<OrgLookupMongoDoc, typeof OrgIdReadSchema>
  implements OrgLookupRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: orgLookupMongoCollection,
      readSchema: OrgIdReadSchema,
      runtime
    });
  }

  /** 校验并返回指定团队内存在的组织 ID 集合；非法 ObjectId 自动忽略。 */
  async findTeamOrgIds({
    teamId,
    orgIds,
    tx
  }: {
    teamId: string;
    orgIds: string[];
    tx?: DbSession;
  }): Promise<Set<string>> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(orgIds);
    if (teamOid === null || validObjectIds.length === 0) return new Set();

    const orgs = await this.model
      .find({ teamId: teamOid, _id: { $in: validObjectIds } }, ORG_ID_PROJECTION, readOpts)
      .lean();

    const parsed = this.parseList(orgs);
    return new Set(parsed.map((item) => item._id));
  }
}
