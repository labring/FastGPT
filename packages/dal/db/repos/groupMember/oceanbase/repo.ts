import { sql, type ExpressionBuilder, type SqlBool } from 'kysely';
import type z from 'zod';
import {
  createEntityId,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import {
  GROUP_MEMBER_ROLE_VALUES,
  GroupMemberRoleWriteSchema
} from '@fastgpt/global/support/permission/memberGroup/type';
import { DbConfigurationError, DbError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import { unwrapNativeDbSession } from '../../../transaction';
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
import {
  GroupMemberTableName,
  type GroupMemberDatabase,
  type GroupMemberOceanBaseRow
} from './table';

const GROUP_MEMBER_COLUMNS = ['_id', 'group_id', 'tmb_id', 'role'] as const;

type GroupMemberSelectedRow = Pick<GroupMemberOceanBaseRow, (typeof GROUP_MEMBER_COLUMNS)[number]>;

/** 前置普通等值条件并叠加二进制强转，规避 `utf8mb4_bin` `PAD SPACE` 忽略尾空格的误匹配。 */
const buildExactRoleEqPredicate = (
  eb: ExpressionBuilder<GroupMemberDatabase, typeof GroupMemberTableName>,
  role: GroupMemberRoleValue
) =>
  eb.and([eb('role', '=', role), sql<SqlBool>`CAST(\`role\` AS BINARY) = CAST(${role} AS BINARY)`]);

/** 前置普通 IN 条件并叠加二进制强转，规避 `utf8mb4_bin` `PAD SPACE` 忽略尾空格的误匹配。 */
const buildExactRoleInPredicate = (
  eb: ExpressionBuilder<GroupMemberDatabase, typeof GroupMemberTableName>,
  roles: readonly GroupMemberRoleValue[]
) =>
  eb.and([
    eb('role', 'in', [...roles]),
    sql<SqlBool>`CAST(\`role\` AS BINARY) IN (${sql.join(
      roles.map((role) => sql`CAST(${role} AS BINARY)`)
    )})`
  ]);

/**
 * 识别非 NULL 的未知角色（含尾空格变体如 `'owner '`）。
 * 严禁前置普通 `role NOT IN (...)`，否则 `utf8mb4_bin` `PAD SPACE` 会先将 `'owner '` 排除。
 */
const buildUnsupportedRolePredicate = (
  eb: ExpressionBuilder<GroupMemberDatabase, typeof GroupMemberTableName>,
  knownRoles: readonly string[]
) =>
  eb.and([
    eb('role', 'is not', null),
    sql<SqlBool>`CAST(\`role\` AS BINARY) NOT IN (${sql.join(
      knownRoles.map((role) => sql`CAST(${role} AS BINARY)`)
    )})`
  ]);

/** `team_group_members` 的 OceanBase（Kysely + mysql2）领域仓储实现。 */
export class OceanBaseGroupMemberRepository
  extends OceanBaseRepositoryBase<
    GroupMemberDatabase,
    typeof GroupMemberTableName,
    typeof GroupMemberReadSchema
  >
  implements GroupMemberRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: GroupMemberTableName,
      readSchema: GroupMemberReadSchema,
      runtime
    });
  }

  private mapRow(row: GroupMemberSelectedRow) {
    return {
      _id: row._id,
      groupId: row.group_id,
      tmbId: row.tmb_id,
      role: row.role
    };
  }

  private isInActiveTransaction(tx: DbSession | undefined): boolean {
    return (
      tx !== undefined &&
      unwrapNativeDbSession(tx, { dialect: 'oceanbase', datasource: this.datasource }) !== undefined
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedGroupId = this.tryNormalizeId(groupId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedGroupId === null || normalizedTmbId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(GroupMemberTableName)
      .select(GROUP_MEMBER_COLUMNS)
      .where('group_id', '=', normalizedGroupId)
      .where('tmb_id', '=', normalizedTmbId)
      .orderBy('_id', 'asc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined, readSchema);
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
    const executor = this.readDb({ tx, useReadReplica });
    const validGroupIds = toUniqueEntityIds(groupIds);
    if (validGroupIds.length === 0) {
      return [];
    }

    const validTmbIds = tmbIds !== undefined ? toUniqueEntityIds(tmbIds) : undefined;
    if (validTmbIds !== undefined && validTmbIds.length === 0) {
      return [];
    }

    const results: z.output<TSchema>[] = [];
    for (const groupChunk of this.chunkBatch(validGroupIds)) {
      if (validTmbIds === undefined) {
        const rows = await executor
          .selectFrom(GroupMemberTableName)
          .select(GROUP_MEMBER_COLUMNS)
          .where('group_id', 'in', [...groupChunk])
          .orderBy('_id', 'asc')
          .execute();
        results.push(
          ...this.parseList(
            rows.map((row) => this.mapRow(row)),
            readSchema
          )
        );
      } else {
        for (const tmbChunk of this.chunkBatch(validTmbIds)) {
          const rows = await executor
            .selectFrom(GroupMemberTableName)
            .select(GROUP_MEMBER_COLUMNS)
            .where('group_id', 'in', [...groupChunk])
            .where('tmb_id', 'in', [...tmbChunk])
            .orderBy('_id', 'asc')
            .execute();
          results.push(
            ...this.parseList(
              rows.map((row) => this.mapRow(row)),
              readSchema
            )
          );
        }
      }
    }

    return results;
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTmbId === null) {
      return [];
    }

    let query = executor
      .selectFrom(GroupMemberTableName)
      .select(GROUP_MEMBER_COLUMNS)
      .where('tmb_id', '=', normalizedTmbId)
      .where('group_id', 'is not', null);

    if (roles !== undefined) {
      const uniqueRoles = Array.from(
        new Set(roles.map((role) => GroupMemberRoleWriteSchema.parse(role)))
      );
      if (uniqueRoles.length === 0) {
        return [];
      }
      query = query.where((eb) => buildExactRoleInPredicate(eb, uniqueRoles));
    }

    const rows = await query.orderBy('_id', 'asc').execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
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
    const executor = this.db(tx);
    const parsed = CreateGroupMemberWriteSchema.parse(data);
    const id = createEntityId();

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(GroupMemberTableName)
          .values({
            _id: id,
            group_id: parsed.groupId,
            tmb_id: parsed.tmbId,
            role: parsed.role
          })
          .execute(),
      { table: GroupMemberTableName }
    );

    return this.parseRow({
      _id: id,
      groupId: parsed.groupId,
      tmbId: parsed.tmbId,
      role: parsed.role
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
    const executor = this.db(tx);
    if (!this.isInActiveTransaction(tx)) {
      throw new DbConfigurationError(
        'GroupMemberRepository.replaceByGroup requires an active transaction'
      );
    }

    const normalizedGroupId = EntityIdStringSchema.parse(groupId);
    const parsedMembers = members.map((item) => ReplaceGroupMemberItemWriteSchema.parse(item));

    // 滚动升级期间若群组内存在旧实例不识别的跨版本角色，禁止全量删库重建，避免静默删除未识别角色的成员关系。
    const unsupportedRoleRow = await executor
      .selectFrom(GroupMemberTableName)
      .select(['_id'])
      .where('group_id', '=', normalizedGroupId)
      .where((eb) => buildUnsupportedRolePredicate(eb, GROUP_MEMBER_ROLE_VALUES))
      .limit(1)
      .executeTakeFirst();
    if (unsupportedRoleRow !== undefined) {
      throw new DbError({
        code: 'DB_OPERATION_FAILED',
        message: 'Group contains unsupported member role; full member replacement is blocked'
      });
    }

    await executor
      .deleteFrom(GroupMemberTableName)
      .where('group_id', '=', normalizedGroupId)
      .execute();

    if (parsedMembers.length === 0) {
      return 0;
    }

    const rows: GroupMemberOceanBaseRow[] = parsedMembers.map((member) => ({
      _id: createEntityId(),
      group_id: normalizedGroupId,
      tmb_id: member.tmbId,
      role: member.role
    }));
    return this.insertChunked({ rows, tx });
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
    const executor = this.db(tx);
    if (!this.isInActiveTransaction(tx)) {
      throw new DbConfigurationError(
        'GroupMemberRepository.transferOwner requires an active transaction'
      );
    }

    const normalizedGroupId = EntityIdStringSchema.parse(groupId);
    const normalizedNewOwnerTmbId = EntityIdStringSchema.parse(newOwnerTmbId);

    await executor
      .updateTable(GroupMemberTableName)
      .set({ role: GroupMemberRole.admin })
      .where('group_id', '=', normalizedGroupId)
      .where((eb) => buildExactRoleEqPredicate(eb, GroupMemberRole.owner))
      .where((eb) => eb.or([eb('tmb_id', 'is', null), eb('tmb_id', '!=', normalizedNewOwnerTmbId)]))
      .execute();

    // 关系表允许同组同成员存在历史重复行；对齐 Mongo updateOne 语义，每组只锁定并提升首行（按 _id 升序），缺失时补插。
    const existingTarget = await executor
      .selectFrom(GroupMemberTableName)
      .select(['_id'])
      .where('group_id', '=', normalizedGroupId)
      .where('tmb_id', '=', normalizedNewOwnerTmbId)
      .orderBy('_id', 'asc')
      .limit(1)
      .forUpdate()
      .executeTakeFirst();

    if (existingTarget !== undefined) {
      await executor
        .updateTable(GroupMemberTableName)
        .set({ role: GroupMemberRole.owner })
        .where('_id', '=', existingTarget._id)
        .execute();
    } else {
      await this.insertChunked({
        tx,
        rows: [
          {
            _id: createEntityId(),
            group_id: normalizedGroupId,
            tmb_id: normalizedNewOwnerTmbId,
            role: GroupMemberRole.owner
          }
        ]
      });
    }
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
    const executor = this.db(tx);
    if (!this.isInActiveTransaction(tx)) {
      throw new DbConfigurationError(
        'GroupMemberRepository.reassignOwnerForGroups requires an active transaction'
      );
    }

    const normalizedFrom = EntityIdStringSchema.parse(fromTmbId);
    const normalizedTo = EntityIdStringSchema.parse(toTmbId);
    const validGroupIds = toUniqueEntityIds(groupIds);
    if (validGroupIds.length === 0 || normalizedFrom === normalizedTo) {
      return 0;
    }

    for (const chunk of this.chunkBatch(validGroupIds)) {
      const existingRows = await executor
        .selectFrom(GroupMemberTableName)
        .select(['_id', 'group_id'])
        .where('group_id', 'in', [...chunk])
        .where('tmb_id', '=', normalizedTo)
        .orderBy('_id', 'asc')
        .forUpdate()
        .execute();

      // 同组存在多条接收人记录时仅提升每组首行，保持与 Mongo bulkWrite updateOne 一致的 member + owner 形态。
      const targetRowIdByGroup = new Map<string, string>();
      for (const row of existingRows) {
        if (row.group_id !== null && !targetRowIdByGroup.has(row.group_id)) {
          targetRowIdByGroup.set(row.group_id, row._id);
        }
      }

      const targetRowIds = Array.from(targetRowIdByGroup.values());
      if (targetRowIds.length > 0) {
        await executor
          .updateTable(GroupMemberTableName)
          .set({ role: GroupMemberRole.owner })
          .where('_id', 'in', targetRowIds)
          .execute();
      }

      const missingGroupIds = chunk.filter((groupId) => !targetRowIdByGroup.has(groupId));
      if (missingGroupIds.length > 0) {
        await this.insertChunked({
          tx,
          rows: missingGroupIds.map((groupId) => ({
            _id: createEntityId(),
            group_id: groupId,
            tmb_id: normalizedTo,
            role: GroupMemberRole.owner
          }))
        });
      }
    }

    let deletedCount = 0;
    for (const chunk of this.chunkBatch(validGroupIds)) {
      const res = await executor
        .deleteFrom(GroupMemberTableName)
        .where('group_id', 'in', [...chunk])
        .where('tmb_id', '=', normalizedFrom)
        .executeTakeFirst();
      deletedCount += Number(res.numDeletedRows ?? 0n);
    }

    return deletedCount;
  }

  async deleteByGroupIds({
    groupIds,
    tx
  }: { groupIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validGroupIds = toUniqueEntityIds(groupIds);
    if (validGroupIds.length === 0) {
      return 0;
    }

    let deletedCount = 0;
    for (const chunk of this.chunkBatch(validGroupIds)) {
      const res = await executor
        .deleteFrom(GroupMemberTableName)
        .where('group_id', 'in', [...chunk])
        .executeTakeFirst();
      deletedCount += Number(res.numDeletedRows ?? 0n);
    }
    return deletedCount;
  }

  async deleteByTmb({ tmbId, tx }: { tmbId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTmbId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(GroupMemberTableName)
      .where('tmb_id', '=', normalizedTmbId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
