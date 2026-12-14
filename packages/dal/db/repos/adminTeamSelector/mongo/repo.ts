import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { effectiveTeamMemberStatuses } from '@fastgpt/global/support/user/team/constant';
import { MongoRepositoryBase } from '../../../mongo/base';
import { withLocalReplicaReadOpts, type MongoReadOpts } from '../../../mongo/session';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession } from '../../../types';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import {
  AdminTeamSelectorSwitchedTeamReadSchema,
  type AdminTeamSelectorRepository,
  type AdminTeamSelectorSwitchedTeamDTO
} from '../repo.type';
import { adminTeamSelectorMongoCollection, type AdminTeamSelectorMemberMongoDoc } from './schema';

const isSwitchedTeamFacetDoc = (
  value: unknown
): value is {
  total?: Array<{ count?: unknown }>;
  list?: unknown[];
} => typeof value === 'object' && value !== null;

/** 管理员团队选择器跨集合只读 MongoDB 仓储实现（`team_members` `$lookup` `teams`）。 */
export class MongoAdminTeamSelectorRepository
  extends MongoRepositoryBase<
    AdminTeamSelectorMemberMongoDoc,
    typeof AdminTeamSelectorSwitchedTeamReadSchema
  >
  implements AdminTeamSelectorRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: adminTeamSelectorMongoCollection,
      readSchema: AdminTeamSelectorSwitchedTeamReadSchema,
      runtime
    });
  }

  protected override readOpts({
    tx,
    useReadReplica,
    forcePrimary = useReadReplica === false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  } = {}): MongoReadOpts {
    return withLocalReplicaReadOpts(
      super.readOpts({
        tx,
        useReadReplica,
        forcePrimary
      }),
      useReadReplica
    );
  }

  async findSwitchedNonOwnedTeamsPage({
    userId,
    excludeTeamId,
    searchKey,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    userId: string;
    excludeTeamId?: string;
    searchKey?: string;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ list: AdminTeamSelectorSwitchedTeamDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.oid(EntityIdStringSchema.parse(userId));
    const excludeTeamOid = excludeTeamId !== undefined ? this.tryOid(excludeTeamId) : null;
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit
    });

    const baseTeamFilter: Record<string, unknown> = {
      $or: [{ deleteTime: { $exists: false } }, { deleteTime: null }],
      ...(searchKey !== undefined && searchKey.length > 0
        ? { name: { $regex: new RegExp(replaceRegChars(searchKey), 'i') } }
        : {})
    };

    const [facet] = await this.model
      .aggregate([
        {
          $match: {
            userId: userOid,
            status: { $in: [...effectiveTeamMemberStatuses] },
            lastSwitchTime: { $exists: true, $ne: null },
            ...(excludeTeamOid !== null ? { teamId: { $ne: excludeTeamOid } } : {})
          }
        },
        {
          $lookup: {
            from: DAL_MONGO_COLLECTION_NAMES.teams,
            let: { teamId: { $ifNull: ['$teamId', null] } },
            pipeline: [
              {
                $match: {
                  $and: [
                    { $expr: { $eq: ['$_id', '$$teamId'] } },
                    baseTeamFilter,
                    { ownerId: { $ne: userOid } }
                  ]
                }
              },
              { $project: { _id: 1, name: 1, avatar: 1, createTime: 1 } }
            ],
            as: 'team'
          }
        },
        { $unwind: '$team' },
        { $sort: { lastSwitchTime: -1, 'team.createTime': -1, 'team._id': -1 } },
        {
          $facet: {
            total: [{ $count: 'count' }],
            list: [
              { $skip: safeOffset },
              { $limit: safeLimit },
              { $project: { _id: '$team._id', name: '$team.name', avatar: '$team.avatar' } }
            ]
          }
        }
      ])
      .option(readOpts);

    if (!isSwitchedTeamFacetDoc(facet)) {
      return { list: [], total: 0 };
    }
    const rawCount = facet.total?.[0]?.count;
    const total = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : 0;
    const rawList = Array.isArray(facet.list) ? facet.list : [];
    return {
      list: this.parseList(rawList, AdminTeamSelectorSwitchedTeamReadSchema),
      total
    };
  }
}
