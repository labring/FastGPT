import type { FilterQuery } from 'mongoose';
import { createEntityId, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS } from '../../../mongo/query';
import { clampQueryLimit, dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateMemberGroupWriteSchema,
  MemberGroupDisplayReadSchema,
  MemberGroupIdReadSchema,
  MemberGroupReadSchema,
  MemberGroupSummaryReadSchema,
  MemberGroupUpdateBeforeReadSchema,
  UpdateMemberGroupWriteSchema,
  type CreateMemberGroupWriteInput,
  type MemberGroupDTO,
  type MemberGroupDisplayDTO,
  type MemberGroupRepository,
  type MemberGroupSummaryDTO,
  type MemberGroupUpdateBeforeDTO,
  type UpdateMemberGroupWriteInput
} from '../repo.type';
import { memberGroupMongoCollection, type MemberGroupMongoDoc } from './schema';

const MEMBER_GROUP_PROJECTION = {
  _id: 1,
  teamId: 1,
  name: 1,
  avatar: 1,
  updateTime: 1
} as const;

const MEMBER_GROUP_ID_PROJECTION = {
  _id: 1
} as const;

const MEMBER_GROUP_SUMMARY_PROJECTION = {
  _id: 1,
  teamId: 1,
  name: 1
} as const;

const MEMBER_GROUP_DISPLAY_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1
} as const;

const MEMBER_GROUP_UPDATE_BEFORE_PROJECTION = {
  _id: 1,
  avatar: 1
} as const;

/** `team_member_groups` 的 MongoDB 领域仓储实现（Phase 1A Mongo 先行收口）。 */
export class MongoMemberGroupRepository
  extends MongoRepositoryBase<MemberGroupMongoDoc, typeof MemberGroupReadSchema>
  implements MemberGroupRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: memberGroupMongoCollection,
      readSchema: MemberGroupReadSchema,
      runtime
    });
  }

  async findDisplayById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<MemberGroupDisplayDTO | null> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const groupOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (groupOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: groupOid,
          teamId: teamOid
        },
        MEMBER_GROUP_DISPLAY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, MemberGroupDisplayReadSchema);
  }

  async findSummaryById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<MemberGroupSummaryDTO | null> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const groupOid = this.tryOid(id);
    if (groupOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: groupOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        MEMBER_GROUP_SUMMARY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, MemberGroupSummaryReadSchema);
  }

  async findIdByTeamAndName({
    teamId,
    name,
    tx,
    useReadReplica
  }: { teamId: string; name: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid, name }, MEMBER_GROUP_ID_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, MemberGroupIdReadSchema)?._id ?? null;
  }

  async ensureDefaultGroup({
    teamId,
    tx
  }: { teamId: string } & DbWriteOptions): Promise<MemberGroupSummaryDTO> {
    const txOpts = this.txOpts(tx);
    const primaryReadOpts =
      txOpts.session !== undefined ? txOpts : { readPreference: 'primary' as const };
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const teamOid = this.oid(normalizedTeamId);
    const filter: FilterQuery<MemberGroupMongoDoc> = {
      teamId: teamOid,
      name: DefaultGroupName
    };

    // 1. 快路径纯读：绝大多数请求命中既有默认组，避免每次鉴权/列表热路径触发写入或刷新 updateTime；
    //    仅投影身份摘要字段（_id/teamId/name），防止存量默认组损坏 updateTime 阻断鉴权。
    const existing = await this.model
      .findOne(filter, MEMBER_GROUP_SUMMARY_PROJECTION, primaryReadOpts)
      .lean();
    if (existing !== null) {
      return this.parseRow(existing, MemberGroupSummaryReadSchema);
    }

    // 2. 冷路径幂等初始化：用 $setOnInsert + timestamps: false 实现 INSERT IGNORE 语义，
    //    随后按业务唯一键 (teamId, name) 回读权威记录，彻底去除服务层对 11000 捕获的依赖。
    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTransaction ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const now = new Date();
      try {
        await this.model.updateOne(
          filter,
          {
            $setOnInsert: {
              _id: this.oid(createEntityId()),
              createdAt: now,
              updateTime: now
            }
          },
          {
            ...txOpts,
            upsert: true,
            timestamps: false
          }
        );
      } catch (error) {
        if (this.isUniqueConflictOnFields({ error, fields: ['teamId', 'name'], strict: true })) {
          if (inActiveTransaction) {
            // 活跃事务命中 E11000 后服务端已中止当前事务，严禁复用已中止会话回读（防 251 NoSuchTransaction）。
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent default group initialization conflict inside transaction`
            );
          }
        } else if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            cause: error
          });
        } else {
          throw error;
        }
      }

      const authoritative = await this.model
        .findOne(filter, MEMBER_GROUP_SUMMARY_PROJECTION, primaryReadOpts)
        .lean();
      if (authoritative !== null) {
        return this.parseRow(authoritative, MemberGroupSummaryReadSchema);
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} concurrent default group initialization exceeded retry attempts`
    );
  }

  async findTeamMemberGroupIds({
    teamId,
    groupIds,
    tx,
    useReadReplica
  }: { teamId: string; groupIds: readonly string[] } & DbReadOptions): Promise<Set<string>> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(groupIds);
    if (teamOid === null || validObjectIds.length === 0) {
      return new Set();
    }

    const rows = await this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({ teamId: teamOid, _id: idFilter }),
      projection: MEMBER_GROUP_ID_PROJECTION,
      readSchema: MemberGroupIdReadSchema,
      readOpts
    });
    return new Set(rows.map((item) => item._id));
  }

  async listIdsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid }, MEMBER_GROUP_ID_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, MemberGroupIdReadSchema).map((item) => item._id);
  }

  async listSummariesByIds({
    teamId,
    groupIds,
    tx,
    useReadReplica
  }: { teamId: string; groupIds: readonly string[] } & DbReadOptions): Promise<
    MemberGroupSummaryDTO[]
  > {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(groupIds);
    if (teamOid === null || validObjectIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({ _id: idFilter, teamId: teamOid }),
      projection: MEMBER_GROUP_SUMMARY_PROJECTION,
      readSchema: MemberGroupSummaryReadSchema,
      readOpts
    });
  }

  async listDisplaysByIds({
    teamId,
    groupIds,
    tx,
    useReadReplica
  }: { teamId: string; groupIds: readonly string[] } & DbReadOptions): Promise<
    MemberGroupDisplayDTO[]
  > {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(groupIds);
    if (teamOid === null || validObjectIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({ _id: idFilter, teamId: teamOid }),
      projection: MEMBER_GROUP_DISPLAY_PROJECTION,
      readSchema: MemberGroupDisplayReadSchema,
      readOpts
    });
  }

  async listSummariesByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<MemberGroupSummaryDTO[]> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid }, MEMBER_GROUP_SUMMARY_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, MemberGroupSummaryReadSchema);
  }

  async listByTeam({
    teamId,
    searchKey,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    searchKey?: string;
    limit?: number;
  } & DbReadOptions): Promise<MemberGroupDTO[]> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const filter: FilterQuery<MemberGroupMongoDoc> = {
      teamId: teamOid,
      ...(searchKey !== undefined && searchKey.length > 0
        ? { name: new RegExp(replaceRegChars(searchKey), 'i') }
        : {})
    };
    const safeLimit =
      limit !== undefined
        ? clampQueryLimit(limit, { defaultLimit: 30, maxLimit: PaginationPageSizeLimit })
        : undefined;

    const docs = await this.model
      .find(filter, MEMBER_GROUP_PROJECTION, {
        ...readOpts,
        sort: { updateTime: -1, _id: -1 },
        ...(safeLimit !== undefined ? { limit: safeLimit } : {})
      })
      .lean();
    return this.parseList(docs);
  }

  async findDisplayPageByTeam({
    teamId,
    searchKey,
    includeExactNames,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    searchKey?: string;
    includeExactNames?: readonly string[];
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: MemberGroupDisplayDTO[] }> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return { total: 0, list: [] };
    }

    const filter: FilterQuery<MemberGroupMongoDoc> = {
      teamId: teamOid
    };
    if (searchKey !== undefined && searchKey.length > 0) {
      const regex = new RegExp(replaceRegChars(searchKey), 'i');
      const exactNames = dedupeNonEmptyStrings(includeExactNames ?? []);
      filter.name = exactNames.length > 0 ? { $in: [regex, ...exactNames] } : regex;
    }

    return this.findOffsetPage({
      filter,
      projection: MEMBER_GROUP_DISPLAY_PROJECTION,
      readSchema: MemberGroupDisplayReadSchema,
      sort: { _id: 1 },
      offset,
      limit,
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit,
      readOpts
    });
  }

  async create({
    data,
    tx
  }: { data: CreateMemberGroupWriteInput } & DbWriteOptions): Promise<MemberGroupDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateMemberGroupWriteSchema.parse(data);
    return this.createOne({
      doc: {
        teamId: this.oid(parsed.teamId),
        name: parsed.name,
        ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {})
      },
      txOpts
    });
  }

  async updateNonDefaultById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateMemberGroupWriteInput;
  } & DbWriteOptions): Promise<MemberGroupUpdateBeforeDTO | null> {
    const txOpts = this.txOpts(tx);
    const groupOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (groupOid === null || teamOid === null) {
      return null;
    }

    const parsed = UpdateMemberGroupWriteSchema.parse(data);
    const filter: FilterQuery<MemberGroupMongoDoc> = {
      _id: groupOid,
      teamId: teamOid,
      name: { $ne: DefaultGroupName }
    };

    // 即使仅替换成员列表（name/avatar 均未传入）也必须在事务内对所属群组执行真实写入，
    // 借父聚合根写锁串行化空成员组并发全量替换；同时保证 updateTime 至少单调递增 1ms，
    // 避免同一毫秒内等值写入被 MongoDB 视为 no-op 而跳过写锁，并用 $literal 防止 '$' 路径注入。
    const previous = await this.withUniqueConflict(() =>
      this.model
        .findOneAndUpdate(
          filter,
          [
            {
              $set: {
                ...(parsed.name !== undefined ? { name: { $literal: parsed.name } } : {}),
                ...(parsed.avatar !== undefined ? { avatar: { $literal: parsed.avatar } } : {}),
                updateTime: {
                  $cond: {
                    if: {
                      $and: [
                        { $eq: [{ $type: '$updateTime' }, 'date'] },
                        { $gte: ['$updateTime', '$$NOW'] }
                      ]
                    },
                    then: { $add: ['$updateTime', 1] },
                    else: '$$NOW'
                  }
                }
              }
            }
          ],
          {
            ...txOpts,
            timestamps: false,
            returnDocument: 'before',
            projection: MEMBER_GROUP_UPDATE_BEFORE_PROJECTION
          }
        )
        .lean()
    );
    return this.parseNullable(previous, MemberGroupUpdateBeforeReadSchema);
  }

  async updateDefaultGroupAvatar({
    teamId,
    avatar,
    tx
  }: { teamId: string; avatar: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        teamId: teamOid,
        name: DefaultGroupName
      },
      {
        $set: { avatar }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async deleteById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const groupOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (groupOid === null || teamOid === null) {
      return false;
    }

    return (await this.deleteOneCount({ _id: groupOid, teamId: teamOid }, txOpts)) > 0;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
