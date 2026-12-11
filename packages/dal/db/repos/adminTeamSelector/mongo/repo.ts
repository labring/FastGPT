import type { Model } from 'mongoose';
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
import {
  adminTeamSelectorMongoCollection,
  adminTeamSelectorTeamsMongoCollection,
  type AdminTeamSelectorMemberMongoDoc,
  type AdminTeamSelectorTeamMongoDoc
} from './schema';

const isSwitchedTeamFacetDoc = (
  value: unknown
): value is {
  total?: Array<{ count?: unknown }>;
  list?: unknown[];
} => typeof value === 'object' && value !== null;

const buildActiveTeamSearchFilter = (searchKey?: string): Record<string, unknown> => ({
  $or: [{ deleteTime: { $exists: false } }, { deleteTime: null }],
  ...(searchKey !== undefined && searchKey.length > 0
    ? { name: { $regex: new RegExp(replaceRegChars(searchKey), 'i') } }
    : {})
});

/** 管理员团队选择器跨集合只读 MongoDB 仓储实现（关联 `teams` 与 `team_members`）。 */
export class MongoAdminTeamSelectorRepository
  extends MongoRepositoryBase<
    AdminTeamSelectorMemberMongoDoc,
    typeof AdminTeamSelectorSwitchedTeamReadSchema
  >
  implements AdminTeamSelectorRepository
{
  private readonly teamsViewModel: Model<AdminTeamSelectorTeamMongoDoc>;

  constructor(runtime?: DbRuntime) {
    super({
      collection: adminTeamSelectorMongoCollection,
      readSchema: AdminTeamSelectorSwitchedTeamReadSchema,
      runtime
    });
    this.teamsViewModel = this.runtime.bindMongoModel<
      AdminTeamSelectorTeamMongoDoc,
      Model<AdminTeamSelectorTeamMongoDoc>
    >(adminTeamSelectorTeamsMongoCollection);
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

  async findOwnedTeamsPage({
    userId,
    currentTeamId,
    searchKey,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    userId: string;
    currentTeamId?: string;
    searchKey?: string;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ list: AdminTeamSelectorSwitchedTeamDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.oid(EntityIdStringSchema.parse(userId));
    const currentTeamOid = currentTeamId !== undefined ? this.tryOid(currentTeamId) : null;
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit
    });

    const baseTeamFilter = buildActiveTeamSearchFilter(searchKey);

    const [facet] = await this.teamsViewModel
      .aggregate([
        { $match: { $and: [baseTeamFilter, { ownerId: userOid }] } },
        {
          $lookup: {
            from: DAL_MONGO_COLLECTION_NAMES.teamMembers,
            let: { teamId: { $ifNull: ['$_id', null] } },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [{ $eq: ['$userId', userOid] }, { $eq: ['$teamId', '$$teamId'] }]
                  },
                  status: { $in: [...effectiveTeamMemberStatuses] },
                  lastSwitchTime: { $exists: true, $ne: null }
                }
              },
              { $limit: 1 },
              { $project: { lastSwitchTime: 1 } }
            ],
            as: 'member'
          }
        },
        {
          $addFields: {
            isCurrent:
              currentTeamOid !== null ? { $cond: [{ $eq: ['$_id', currentTeamOid] }, 1, 0] } : 0,
            lastSwitchTime: {
              $ifNull: [{ $arrayElemAt: ['$member.lastSwitchTime', 0] }, new Date(0)]
            }
          }
        },
        { $sort: { isCurrent: -1, lastSwitchTime: -1, createTime: -1, _id: -1 } },
        {
          $facet: {
            total: [{ $count: 'count' }],
            list: [
              { $skip: safeOffset },
              { $limit: safeLimit },
              { $project: { _id: 1, name: 1, avatar: 1 } }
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

    const baseTeamFilter = buildActiveTeamSearchFilter(searchKey);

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

  async findUnswitchedNonOwnedTeamsPage({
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
  } & DbReadOptions): Promise<AdminTeamSelectorSwitchedTeamDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.oid(EntityIdStringSchema.parse(userId));
    const excludeTeamOid = excludeTeamId !== undefined ? this.tryOid(excludeTeamId) : null;
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit
    });

    const baseTeamFilter = buildActiveTeamSearchFilter(searchKey);

    const docs = await this.teamsViewModel
      .aggregate([
        {
          $match: {
            $and: [
              baseTeamFilter,
              { ownerId: { $ne: userOid } },
              ...(excludeTeamOid !== null ? [{ _id: { $ne: excludeTeamOid } }] : [])
            ]
          }
        },
        { $sort: { createTime: -1, _id: -1 } },
        {
          $lookup: {
            from: DAL_MONGO_COLLECTION_NAMES.teamMembers,
            let: { teamId: { $ifNull: ['$_id', null] } },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [{ $eq: ['$userId', userOid] }, { $eq: ['$teamId', '$$teamId'] }]
                  },
                  status: { $in: [...effectiveTeamMemberStatuses] },
                  lastSwitchTime: { $exists: true, $ne: null }
                }
              },
              { $limit: 1 },
              { $project: { _id: 1 } }
            ],
            as: 'switchedMember'
          }
        },
        { $match: { switchedMember: { $size: 0 } } },
        { $skip: safeOffset },
        { $limit: safeLimit },
        { $project: { _id: 1, name: 1, avatar: 1 } }
      ])
      .option(readOpts);

    return this.parseList(docs, AdminTeamSelectorSwitchedTeamReadSchema);
  }
}
