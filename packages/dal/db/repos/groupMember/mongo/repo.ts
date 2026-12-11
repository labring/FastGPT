import type { FilterQuery } from 'mongoose';
import type z from 'zod';
import { createEntityId, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import {
  GROUP_MEMBER_ROLE_VALUES,
  GroupMemberRoleWriteSchema
} from '@fastgpt/global/support/permission/memberGroup/type';
import { DbConfigurationError, DbError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateGroupMemberWriteSchema,
  GroupMemberDisplayReadSchema,
  GroupMemberReadSchema,
  ReplaceGroupMemberItemWriteSchema,
  type CreateGroupMemberWriteInput,
  type GroupMemberDisplayDTO,
  type GroupMemberDTO,
  type GroupMemberRepository,
  type GroupMemberRoleValue,
  type ReplaceGroupMemberItemWriteInput
} from '../repo.type';
import { groupMemberMongoCollection, type GroupMemberMongoDoc } from './schema';

const GROUP_MEMBER_PROJECTION = {
  _id: 1,
  groupId: 1,
  tmbId: 1,
  role: 1
} as const;

/** `team_group_members` 的 MongoDB 领域仓储实现（Phase 1A Mongo 先行收口）。 */
export class MongoGroupMemberRepository
  extends MongoRepositoryBase<GroupMemberMongoDoc, typeof GroupMemberReadSchema>
  implements GroupMemberRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: groupMemberMongoCollection,
      readSchema: GroupMemberReadSchema,
      runtime
    });
  }

  private async findOneByGroupAndTmbWithSchema<TSchema extends z.ZodTypeAny>({
    groupId,
    tmbId,
    readSchema,
    tx,
    useReadReplica
  }: {
    groupId: string;
    tmbId: string;
    readSchema: TSchema;
  } & DbReadOptions): Promise<z.output<TSchema> | null> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const groupOid = this.tryOid(groupId);
    const tmbOid = this.tryOid(tmbId);
    if (groupOid === null || tmbOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ groupId: groupOid, tmbId: tmbOid }, GROUP_MEMBER_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, readSchema);
  }

  private async listByGroupIdsWithSchema<TSchema extends z.ZodTypeAny>({
    groupIds,
    tmbIds,
    readSchema,
    tx,
    useReadReplica
  }: {
    groupIds: readonly string[];
    tmbIds?: readonly string[];
    readSchema: TSchema;
  } & DbReadOptions): Promise<z.output<TSchema>[]> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const groupOids = this.validUniqueOids(groupIds);
    if (groupOids.length === 0) {
      return [];
    }

    if (tmbIds === undefined) {
      return this.findManyByInChunks({
        values: groupOids,
        buildFilter: (groupIdFilter) => ({ groupId: groupIdFilter }),
        projection: GROUP_MEMBER_PROJECTION,
        readOpts,
        readSchema
      });
    }

    const tmbOids = this.validUniqueOids(tmbIds);
    if (tmbOids.length === 0) {
      return [];
    }

    const parsedRows: z.output<TSchema>[] = [];
    for (const groupChunk of this.chunkBatch(groupOids)) {
      const groupIdFilter = buildEqOrInFilter(groupChunk);
      const chunkRows = await this.findManyByInChunks({
        values: tmbOids,
        buildFilter: (tmbIdFilter) => ({
          groupId: groupIdFilter,
          tmbId: tmbIdFilter
        }),
        projection: GROUP_MEMBER_PROJECTION,
        readOpts,
        readSchema
      });
      for (const row of chunkRows) {
        parsedRows.push(row);
      }
    }
    return parsedRows;
  }

  async findByGroupAndTmb(
    params: { groupId: string; tmbId: string } & DbReadOptions
  ): Promise<GroupMemberDTO | null> {
    return this.findOneByGroupAndTmbWithSchema({
      ...params,
      readSchema: GroupMemberReadSchema
    });
  }

  async listByTmb({
    tmbId,
    roles,
    tx,
    useReadReplica
  }: {
    tmbId: string;
    roles?: readonly GroupMemberRoleValue[];
  } & DbReadOptions): Promise<GroupMemberDTO[]> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const tmbOid = this.tryOid(tmbId);
    if (tmbOid === null) {
      return [];
    }

    const filter: FilterQuery<GroupMemberMongoDoc> = {
      tmbId: tmbOid,
      groupId: { $exists: true, $ne: null }
    };

    if (roles !== undefined) {
      const uniqueRoles = Array.from(
        new Set(roles.map((role) => GroupMemberRoleWriteSchema.parse(role)))
      );
      if (uniqueRoles.length === 0) {
        return [];
      }
      // 读契约将缺失或 null 的 role 归约为 member，筛选包含 member 时同步匹配 null/缺失以保证对称。
      filter.role = uniqueRoles.includes(GroupMemberRole.member)
        ? { $in: [...uniqueRoles, null] }
        : buildEqOrInFilter(uniqueRoles);
    }

    const docs = await this.model.find(filter, GROUP_MEMBER_PROJECTION, readOpts).lean();
    return this.parseList(docs);
  }

  async listByGroupIds(
    params: {
      groupIds: readonly string[];
      tmbIds?: readonly string[];
    } & DbReadOptions
  ): Promise<GroupMemberDTO[]> {
    return this.listByGroupIdsWithSchema({
      ...params,
      readSchema: GroupMemberReadSchema
    });
  }

  async findDisplayByGroupAndTmb(
    params: { groupId: string; tmbId: string } & DbReadOptions
  ): Promise<GroupMemberDisplayDTO | null> {
    return this.findOneByGroupAndTmbWithSchema({
      ...params,
      readSchema: GroupMemberDisplayReadSchema
    });
  }

  async listDisplayByGroupIds({
    groupIds,
    tx,
    useReadReplica
  }: {
    groupIds: readonly string[];
  } & DbReadOptions): Promise<GroupMemberDisplayDTO[]> {
    return this.listByGroupIdsWithSchema({
      groupIds,
      tx,
      useReadReplica,
      readSchema: GroupMemberDisplayReadSchema
    });
  }

  async listDisplayByGroupId({
    groupId,
    tx,
    useReadReplica
  }: { groupId: string } & DbReadOptions): Promise<GroupMemberDisplayDTO[]> {
    return this.listDisplayByGroupIds({
      groupIds: [groupId],
      tx,
      useReadReplica
    });
  }

  async create({
    data,
    tx
  }: { data: CreateGroupMemberWriteInput } & DbWriteOptions): Promise<GroupMemberDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateGroupMemberWriteSchema.parse(data);
    return this.createOne({
      doc: {
        groupId: this.oid(parsed.groupId),
        tmbId: this.oid(parsed.tmbId),
        role: parsed.role
      },
      txOpts
    });
  }

  async replaceByGroup({
    groupId,
    members,
    tx
  }: {
    groupId: string;
    members: readonly ReplaceGroupMemberItemWriteInput[];
    tx: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    // 先删旧成员再按分片有序写入，必须在活跃事务内执行，防止中途失败丢失群组成员关系。
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'GroupMemberRepository.replaceByGroup requires an active transaction'
      );
    }

    const normalizedGroupId = EntityIdStringSchema.parse(groupId);
    const parsedMembers = members.map((item) => ReplaceGroupMemberItemWriteSchema.parse(item));
    const groupOid = this.oid(normalizedGroupId);

    // 滚动升级期间若群组内存在旧实例不识别的跨版本角色，禁止全量删库重建，避免静默删除未识别角色的成员关系。
    const unsupportedRoleRow = await this.model
      .findOne(
        {
          groupId: groupOid,
          role: { $nin: [...GROUP_MEMBER_ROLE_VALUES, null] }
        },
        { _id: 1 },
        txOpts
      )
      .lean();
    if (unsupportedRoleRow) {
      throw new DbError({
        code: 'DB_OPERATION_FAILED',
        message: 'Group contains unsupported member role; full member replacement is blocked'
      });
    }

    await this.deleteManyCount({ groupId: groupOid }, txOpts);
    if (parsedMembers.length === 0) {
      return 0;
    }

    const docs = parsedMembers.map((member) => ({
      _id: this.oid(createEntityId()),
      groupId: groupOid,
      tmbId: this.oid(member.tmbId),
      role: member.role
    }));
    return this.insertChunkedCount({ docs, txOpts });
  }

  async transferOwner({
    groupId,
    newOwnerTmbId,
    tx
  }: {
    groupId: string;
    newOwnerTmbId: string;
    tx: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    // 降级原 owner 与提升新 owner 为两步写操作，必须在活跃事务内执行避免出现双 owner 或无 owner。
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'GroupMemberRepository.transferOwner requires an active transaction'
      );
    }

    const groupOid = this.oid(EntityIdStringSchema.parse(groupId));
    const newOwnerOid = this.oid(EntityIdStringSchema.parse(newOwnerTmbId));

    await this.model.updateMany(
      {
        groupId: groupOid,
        role: GroupMemberRole.owner,
        tmbId: { $ne: newOwnerOid }
      },
      {
        $set: { role: GroupMemberRole.admin }
      },
      txOpts
    );

    await this.model.updateOne(
      {
        groupId: groupOid,
        tmbId: newOwnerOid
      },
      {
        $set: { role: GroupMemberRole.owner },
        $setOnInsert: { groupId: groupOid, tmbId: newOwnerOid }
      },
      {
        ...txOpts,
        upsert: true
      }
    );
  }

  async reassignOwnerForGroups({
    groupIds,
    fromTmbId,
    toTmbId,
    tx
  }: {
    groupIds: readonly string[];
    fromTmbId: string;
    toTmbId: string;
    tx: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    // 先分片 upsert 新 owner 再分片删除原 owner 行，必须在活跃事务内执行保证交接原子性。
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'GroupMemberRepository.reassignOwnerForGroups requires an active transaction'
      );
    }

    const normalizedFrom = EntityIdStringSchema.parse(fromTmbId);
    const normalizedTo = EntityIdStringSchema.parse(toTmbId);
    const groupOids = this.validUniqueOids(groupIds);
    if (groupOids.length === 0 || normalizedFrom === normalizedTo) {
      return 0;
    }

    const fromOid = this.oid(normalizedFrom);
    const toOid = this.oid(normalizedTo);

    for (const chunk of this.chunkBatch(groupOids)) {
      await this.model.bulkWrite(
        chunk.map((groupId) => ({
          updateOne: {
            filter: { groupId, tmbId: toOid },
            update: {
              $set: { role: GroupMemberRole.owner },
              $setOnInsert: { groupId, tmbId: toOid }
            },
            upsert: true
          }
        })),
        { ...txOpts, ordered: true }
      );
    }

    return this.deleteManyByInChunks({
      values: groupOids,
      buildFilter: (groupIdFilter) => ({ groupId: groupIdFilter, tmbId: fromOid }),
      txOpts
    });
  }

  async deleteByGroupIds({
    groupIds,
    tx
  }: { groupIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const groupOids = this.validUniqueOids(groupIds);
    if (groupOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: groupOids,
      buildFilter: (groupIdFilter) => ({ groupId: groupIdFilter }),
      txOpts
    });
  }

  async deleteByTmb({ tmbId, tx }: { tmbId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const tmbOid = this.tryOid(tmbId);
    if (tmbOid === null) {
      return 0;
    }

    return this.deleteManyCount({ tmbId: tmbOid }, txOpts);
  }
}
