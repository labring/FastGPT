import type { InsertObject, SelectQueryBuilder } from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { getRandomUserAvatar } from '@fastgpt/global/support/user/utils';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  OceanBaseRepositoryBase,
  sqlCaseInsensitiveContains,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateTeamMemberWriteSchema,
  ORDERED_TEAM_MEMBER_STATUSES,
  TeamMemberAdminMembershipReadSchema,
  TeamMemberAuditDisplayReadSchema,
  TeamMemberAvatarReadSchema,
  TeamMemberDisplayReadSchema,
  TeamMemberDisplayWithUserReadSchema,
  TeamMemberIdentityNameReadSchema,
  TeamMemberIdentityReadSchema,
  TeamMemberIdReadSchema,
  TeamMemberListItemReadSchema,
  TeamMemberMembershipReadSchema,
  TeamMemberNameReadSchema,
  TeamMemberReadSchema,
  TeamMemberRoleSummaryReadSchema,
  TeamMemberSessionInfoReadSchema,
  TeamMemberStatusSummaryReadSchema,
  TeamMemberSyncStateReadSchema,
  TeamMemberTeamIdReadSchema,
  TeamMemberTeamNameReadSchema,
  TeamMemberTransferTargetReadSchema,
  TeamMemberUserAvatarReadSchema,
  TeamMemberUserIdReadSchema,
  type CreateTeamMemberWriteInput,
  type FindTeamMemberPageParams,
  type FindTeamMemberPageResult,
  type TeamMemberAdminMembershipDTO,
  type TeamMemberAuditDisplayDTO,
  type TeamMemberAvatarDTO,
  type TeamMemberDisplayDTO,
  type TeamMemberDisplayWithUserDTO,
  type TeamMemberDTO,
  type TeamMemberIdentityDTO,
  type TeamMemberIdentityNameDTO,
  type TeamMemberIdDTO,
  type TeamMemberListItemDTO,
  type TeamMemberMembershipDTO,
  type TeamMemberNameDTO,
  type TeamMemberRepository,
  type TeamMemberRoleSummaryDTO,
  type TeamMemberSessionInfoDTO,
  type TeamMemberStatusSummaryDTO,
  type TeamMemberStoredStatus,
  type TeamMemberSyncStateDTO,
  type TeamMemberTeamIdDTO,
  type TeamMemberTeamNameDTO,
  type TeamMemberTransferTargetDTO,
  type TeamMemberUserAvatarDTO,
  type TeamMemberUserIdDTO
} from '../repo.type';
import { normalizeStatusesFilter } from '../../_shared/teamMember';
import { TeamMemberTableName, type TeamMemberDatabase, type TeamMemberOceanBaseRow } from './table';

const MAX_USAGE_FILTER_PAGE_SIZE = 1000;
const TEAM_MEMBER_ID_FILTER_CHUNK_SIZE = 400;
const TEAM_MEMBER_NAME_SCAN_BATCH_SIZE = 500;
const TEAM_MEMBER_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'user_id',
  'avatar',
  'name',
  'name_sort_key',
  'is_set_member_name',
  'status',
  'status_is_null',
  'forbidden_before_pending_leave',
  'create_time',
  'update_time',
  'last_switch_time',
  'role',
  'role_is_null'
] as const;
const USAGE_FILTER_STATUS_ORDER = [
  TeamMemberStatusEnum.active,
  TeamMemberStatusEnum.pendingLeave,
  TeamMemberStatusEnum.leave,
  TeamMemberStatusEnum.forbidden
] as const;

/** 解码 `VARBINARY` 排序键并原样保留尾随空格（适配 `Buffer` 与测试 mock 字符串）。 */
const decodeSortKey = (raw: Buffer | string | null): string | null => {
  if (raw === null) {
    return null;
  }
  return Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
};

/** 对齐 `VARBINARY` 与 MongoDB 的 NO-PAD UTF-8 字节序（NULL 最前，不剥离尾随空格）。 */
const compareNullableUtf8 = (
  left: Buffer | string | null,
  right: Buffer | string | null
): number => {
  const leftStr = decodeSortKey(left);
  const rightStr = decodeSortKey(right);
  if (leftStr === rightStr) {
    return 0;
  }
  if (leftStr === null) {
    return -1;
  }
  if (rightStr === null) {
    return 1;
  }
  return compareOceanBaseUtf8(leftStr, rightStr);
};

/** 写库时按 Buffer 十六进制绑定自由文本列（`name_sort_key` 已是 `Buffer | null`），免疫 `NO_BACKSLASH_ESCAPES` 并保留原行映射 DTO。 */
const toTeamMemberInsertValues = (
  row: TeamMemberOceanBaseRow
): InsertObject<TeamMemberDatabase, typeof TeamMemberTableName> => ({
  ...row,
  avatar: row.avatar !== null ? sqlOceanBaseUtf8Bin(row.avatar) : null,
  name: row.name !== null ? sqlOceanBaseUtf8Bin(row.name) : null
});

/** `team_members` 领域仓储的 OceanBase（Kysely + mysql2）实现。 */
export class OceanBaseTeamMemberRepository
  extends OceanBaseRepositoryBase<
    TeamMemberDatabase,
    typeof TeamMemberTableName,
    typeof TeamMemberReadSchema
  >
  implements TeamMemberRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TeamMemberTableName,
      readSchema: TeamMemberReadSchema,
      runtime
    });
  }

  private async runBucketTasks<T>(
    isInTx: boolean,
    tasks: readonly (() => Promise<T>)[]
  ): Promise<T[]> {
    if (isInTx) {
      const results: T[] = [];
      for (const task of tasks) {
        results.push(await task());
      }
      return results;
    }
    return Promise.all(tasks.map((task) => task()));
  }

  private mapRawRoleValue(
    row: Pick<TeamMemberOceanBaseRow, 'role' | 'role_is_null'>
  ): string | null | undefined {
    if (row.role !== null) {
      return row.role;
    }
    return row.role_is_null === 1 ? null : undefined;
  }

  private mapStatusValue(
    row: Pick<TeamMemberOceanBaseRow, 'status' | 'status_is_null'>
  ): string | null | undefined {
    if (row.status !== null) {
      return row.status;
    }
    return row.status_is_null === 1 ? null : undefined;
  }

  private mapRow(row: TeamMemberOceanBaseRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      userId: row.user_id,
      name: row.name ?? undefined,
      avatar: row.avatar ?? undefined,
      isSetMemberName: row.is_set_member_name !== null ? row.is_set_member_name === 1 : undefined,
      role: row.role ?? undefined,
      status: this.mapStatusValue(row),
      forbiddenBeforePendingLeave:
        row.forbidden_before_pending_leave !== null
          ? row.forbidden_before_pending_leave === 1
          : undefined,
      createTime: row.create_time ?? undefined,
      updateTime: row.update_time ?? undefined,
      lastSwitchTime: row.last_switch_time ?? undefined
    };
  }

  private buildCreateRow(input: CreateTeamMemberWriteInput): TeamMemberOceanBaseRow {
    const parsed = CreateTeamMemberWriteSchema.parse(input);
    const normalizedName = parsed.name !== undefined ? parsed.name.trim() : 'Member';
    // 对齐 Mongoose Schema `name: { required: true, trim: true }`：全空格或空串即使带排序键也必须拒绝落库
    if (normalizedName.length === 0) {
      throw new z.ZodError([
        {
          code: 'custom',
          path: ['name'],
          message: 'Team member name is required'
        }
      ]);
    }
    return {
      _id: parsed._id !== undefined ? normalizeEntityId(parsed._id) : createEntityId(),
      team_id: normalizeEntityId(parsed.teamId),
      user_id: normalizeEntityId(parsed.userId),
      avatar: parsed.avatar ?? getRandomUserAvatar(),
      name: normalizedName,
      name_sort_key: Buffer.from(parsed.nameSortKey ?? '0:m:1:member', 'utf8'),
      is_set_member_name: (parsed.isSetMemberName ?? false) ? 1 : 0,
      status: parsed.status ?? null,
      status_is_null: parsed.status === null ? 1 : 0,
      forbidden_before_pending_leave:
        parsed.forbiddenBeforePendingLeave !== undefined
          ? parsed.forbiddenBeforePendingLeave
            ? 1
            : 0
          : null,
      create_time: parsed.createTime ?? new Date(),
      update_time: parsed.updateTime ?? null,
      last_switch_time: parsed.lastSwitchTime ?? null,
      role: parsed.role ?? null,
      role_is_null: 0
    };
  }

  private applyActiveOrPendingLeaveFilter<O>(
    query: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
  ): SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O> {
    return query.where((eb) =>
      eb.or([
        eb('status', '=', TeamMemberStatusEnum.active),
        eb.and([
          eb('status', '=', TeamMemberStatusEnum.pendingLeave),
          eb.or([
            eb('forbidden_before_pending_leave', 'is', null),
            eb('forbidden_before_pending_leave', '!=', 1)
          ])
        ])
      ])
    );
  }

  async findActiveTeamMemberIdsByUserIds({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds: readonly string[] } & DbReadOptions): Promise<Map<string, string>> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueUserIds = toUniqueEntityIds(userIds);
    if (normalizedTeamId === null || uniqueUserIds.length === 0) {
      return new Map();
    }

    const result = new Map<string, string>();
    for (const chunk of this.chunkBatch(uniqueUserIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'user_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('user_id', 'in', chunk)
        .where('status', '=', TeamMemberStatusEnum.active)
        .execute();
      for (const item of this.parseList(
        rows.map((r) => ({ _id: r._id, userId: r.user_id })),
        TeamMemberUserIdReadSchema
      )) {
        result.set(item.userId, item._id);
      }
    }
    return result;
  }

  async findActiveTeamMemberIds({
    teamId,
    tmbIds,
    tx,
    useReadReplica
  }: { teamId: string; tmbIds: readonly string[] } & DbReadOptions): Promise<Set<string>> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(tmbIds);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return new Set();
    }

    const result = new Set<string>();
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('status', '=', TeamMemberStatusEnum.active)
        .execute();
      for (const item of this.parseList(rows, TeamMemberIdReadSchema)) {
        result.add(item._id);
      }
    }
    return result;
  }

  async findUserIdById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberUserIdDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'user_id'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, userId: row.user_id } : undefined,
      TeamMemberUserIdReadSchema
    );
  }

  async findUserAndAvatarById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberUserAvatarDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'user_id', 'avatar'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, userId: row.user_id, avatar: row.avatar ?? undefined }
        : undefined,
      TeamMemberUserAvatarReadSchema
    );
  }

  async findTeamIdById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, teamId: row.team_id } : undefined,
      TeamMemberTeamIdReadSchema
    );
  }

  async findDisplayById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<TeamMemberDisplayDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'name', 'avatar'])
      .where('_id', '=', normalizedId);

    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, name: row.name ?? undefined, avatar: row.avatar ?? undefined }
        : undefined,
      TeamMemberDisplayReadSchema
    );
  }

  async findTeamDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberTeamNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id', 'name'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, teamId: row.team_id, name: row.name ?? undefined }
        : undefined,
      TeamMemberTeamNameReadSchema
    );
  }

  async findIdentityById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberIdentityDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id', 'user_id'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, teamId: row.team_id, userId: row.user_id } : undefined,
      TeamMemberIdentityReadSchema
    );
  }

  async findIdentityAndNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberIdentityNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id', 'user_id', 'name'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            teamId: row.team_id,
            userId: row.user_id,
            name: row.name ?? undefined
          }
        : undefined,
      TeamMemberIdentityNameReadSchema
    );
  }

  async findDisplayWithUserByTeamAndId({
    teamId,
    id,
    tx,
    useReadReplica
  }: { teamId: string; id: string } & DbReadOptions): Promise<TeamMemberDisplayWithUserDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedTeamId === null || normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'name', 'avatar', 'user_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            name: row.name ?? undefined,
            avatar: row.avatar ?? undefined,
            userId: row.user_id
          }
        : undefined,
      TeamMemberDisplayWithUserReadSchema
    );
  }

  async findActiveOrPendingLeaveSessionById({
    id,
    allowPendingLeave = false,
    tx,
    useReadReplica
  }: {
    id: string;
    allowPendingLeave?: boolean;
  } & DbReadOptions): Promise<TeamMemberSessionInfoDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select([
        '_id',
        'team_id',
        'user_id',
        'name',
        'is_set_member_name',
        'avatar',
        'role',
        'status',
        'status_is_null',
        'last_switch_time'
      ])
      .where('_id', '=', normalizedId)
      .$if(allowPendingLeave, (qb) => this.applyActiveOrPendingLeaveFilter(qb))
      .$if(!allowPendingLeave, (qb) => qb.where('status', '=', TeamMemberStatusEnum.active))
      .executeTakeFirst();
    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            teamId: row.team_id,
            userId: row.user_id,
            name: row.name ?? undefined,
            isSetMemberName:
              row.is_set_member_name !== null ? row.is_set_member_name === 1 : undefined,
            avatar: row.avatar ?? undefined,
            role: row.role ?? undefined,
            status: this.mapStatusValue(row),
            lastSwitchTime: row.last_switch_time ?? undefined
          }
        : undefined,
      TeamMemberSessionInfoReadSchema
    );
  }

  async findFirstActiveSessionByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberSessionInfoDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select([
        '_id',
        'team_id',
        'user_id',
        'name',
        'is_set_member_name',
        'avatar',
        'role',
        'status',
        'status_is_null',
        'last_switch_time'
      ])
      .where('user_id', '=', normalizedUserId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            teamId: row.team_id,
            userId: row.user_id,
            name: row.name ?? undefined,
            isSetMemberName:
              row.is_set_member_name !== null ? row.is_set_member_name === 1 : undefined,
            avatar: row.avatar ?? undefined,
            role: row.role ?? undefined,
            status: this.mapStatusValue(row),
            lastSwitchTime: row.last_switch_time ?? undefined
          }
        : undefined,
      TeamMemberSessionInfoReadSchema
    );
  }

  async findFirstByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(TEAM_MEMBER_SELECT_COLUMNS)
      .where('user_id', '=', normalizedUserId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? this.mapRow(row) : undefined,
      TeamMemberReadSchema
    );
  }

  async findRoleByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberRoleSummaryDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'role'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, role: row.role ?? undefined } : undefined,
      TeamMemberRoleSummaryReadSchema
    );
  }

  async findActiveAvatarByIdentity({
    id,
    userId,
    teamId,
    tx,
    useReadReplica
  }: {
    id: string;
    userId: string;
    teamId: string;
  } & DbReadOptions): Promise<TeamMemberAvatarDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedUserId = this.tryNormalizeId(userId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedUserId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'avatar'])
      .where('_id', '=', normalizedId)
      .where('user_id', '=', normalizedUserId)
      .where('team_id', '=', normalizedTeamId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, avatar: row.avatar ?? undefined } : undefined,
      TeamMemberAvatarReadSchema
    );
  }

  async findIdByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedTeamId === null || normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('user_id', '=', normalizedUserId)
      .executeTakeFirst();

    return this.parseNullable(row, TeamMemberIdReadSchema)?._id ?? null;
  }

  async findStatusByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    userId: string;
  } & DbReadOptions): Promise<TeamMemberStatusSummaryDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedTeamId === null || normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'status', 'status_is_null'])
      .where('team_id', '=', normalizedTeamId)
      .where('user_id', '=', normalizedUserId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, status: this.mapStatusValue(row) } : undefined,
      TeamMemberStatusSummaryReadSchema
    );
  }

  async findStatusByTeamAndId({
    teamId,
    id,
    tx,
    useReadReplica
  }: { teamId: string; id: string } & DbReadOptions): Promise<TeamMemberStatusSummaryDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedTeamId === null || normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'status', 'status_is_null'])
      .where('team_id', '=', normalizedTeamId)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, status: this.mapStatusValue(row) } : undefined,
      TeamMemberStatusSummaryReadSchema
    );
  }

  async findTeamIdByIdAndUser({
    id,
    userId,
    tx,
    useReadReplica
  }: { id: string; userId: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedId === null || normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id'])
      .where('_id', '=', normalizedId)
      .where('user_id', '=', normalizedUserId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, teamId: row.team_id } : undefined,
      TeamMemberTeamIdReadSchema
    );
  }

  async findActiveIdentityByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberIdentityDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id', 'user_id'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, teamId: row.team_id, userId: row.user_id } : undefined,
      TeamMemberIdentityReadSchema
    );
  }

  async findActiveIdentityByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<TeamMemberIdentityDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedTeamId === null || normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id', 'user_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('user_id', '=', normalizedUserId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, teamId: row.team_id, userId: row.user_id } : undefined,
      TeamMemberIdentityReadSchema
    );
  }

  async findActiveIdByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return this.parseNullable(row, TeamMemberIdReadSchema)?._id ?? null;
  }

  async findActiveIdByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedTeamId === null || normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('user_id', '=', normalizedUserId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return this.parseNullable(row, TeamMemberIdReadSchema)?._id ?? null;
  }

  async findActiveNameByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'name'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, name: row.name ?? undefined } : undefined,
      TeamMemberNameReadSchema
    );
  }

  async findActiveOrPendingLeaveUserId({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberUserIdDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const query = this.applyActiveOrPendingLeaveFilter(
      executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'user_id'])
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
    );

    const row = await query.executeTakeFirst();
    return this.parseNullable(
      row !== undefined ? { _id: row._id, userId: row.user_id } : undefined,
      TeamMemberUserIdReadSchema
    );
  }

  async findActiveIdAndNameByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<TeamMemberNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedTeamId === null || normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'name'])
      .where('team_id', '=', normalizedTeamId)
      .where('user_id', '=', normalizedUserId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, name: row.name ?? undefined } : undefined,
      TeamMemberNameReadSchema
    );
  }

  async findActiveForTransfer({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId?: string;
  } & DbReadOptions): Promise<TeamMemberTransferTargetDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }
    const normalizedTmbId = tmbId !== undefined ? this.tryNormalizeId(tmbId) : undefined;
    if (normalizedTmbId === null) {
      return null;
    }

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'user_id', 'role', 'name'])
      .where('team_id', '=', normalizedTeamId)
      .where('status', '=', TeamMemberStatusEnum.active);

    query =
      normalizedTmbId !== undefined
        ? query.where('_id', '=', normalizedTmbId)
        : query.where('role', '=', TeamMemberRoleEnum.owner);

    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            userId: row.user_id,
            role: row.role ?? undefined,
            name: row.name ?? undefined
          }
        : undefined,
      TeamMemberTransferTargetReadSchema
    );
  }

  async findOwnerDisplayByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<TeamMemberDisplayDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'name', 'avatar'])
      .where('team_id', '=', normalizedTeamId)
      .where('role', '=', TeamMemberRoleEnum.owner)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, name: row.name ?? undefined, avatar: row.avatar ?? undefined }
        : undefined,
      TeamMemberDisplayReadSchema
    );
  }

  async findFirstActiveTeamByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id'])
      .where('user_id', '=', normalizedUserId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, teamId: row.team_id } : undefined,
      TeamMemberTeamIdReadSchema
    );
  }

  async findByTeamAndId({
    teamId,
    id,
    tx,
    useReadReplica
  }: { teamId: string; id: string } & DbReadOptions): Promise<TeamMemberListItemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedTeamId === null || normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select([
        '_id',
        'team_id',
        'user_id',
        'name',
        'is_set_member_name',
        'role',
        'status',
        'status_is_null',
        'avatar',
        'create_time',
        'update_time'
      ])
      .where('team_id', '=', normalizedTeamId)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            teamId: row.team_id,
            userId: row.user_id,
            name: row.name ?? undefined,
            isSetMemberName:
              row.is_set_member_name !== null ? row.is_set_member_name === 1 : undefined,
            role: row.role ?? undefined,
            status: this.mapStatusValue(row),
            avatar: row.avatar ?? undefined,
            createTime: row.create_time ?? undefined,
            updateTime: row.update_time ?? undefined
          }
        : undefined,
      TeamMemberListItemReadSchema
    );
  }

  async existsByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id'])
      .where('user_id', '=', normalizedUserId)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async existsByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return row !== undefined;
  }

  async existsActiveOrPendingLeaveByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const row = await this.applyActiveOrPendingLeaveFilter(
      executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
    ).executeTakeFirst();

    return row !== undefined;
  }

  async existsByIdsAndUser({
    ids,
    userId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; userId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedUserId === null || uniqueIds.length === 0) {
      return false;
    }

    for (const chunk of this.chunkBatch(uniqueIds)) {
      const row = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('_id', 'in', chunk)
        .where('user_id', '=', normalizedUserId)
        .limit(1)
        .executeTakeFirst();
      if (row !== undefined) {
        return true;
      }
    }

    return false;
  }

  async listUserIdsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamMemberUserIdDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamMemberUserIdDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'user_id'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({ _id: r._id, userId: r.user_id })),
          TeamMemberUserIdReadSchema
        )
      );
    }
    return results;
  }

  async listNamesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<TeamMemberNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return [];
    }
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamMemberNameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'name'])
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({ _id: r._id, name: r.name ?? undefined })),
          TeamMemberNameReadSchema
        )
      );
    }
    return results;
  }

  async listDisplaysByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<TeamMemberDisplayDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return [];
    }
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamMemberDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'name', 'avatar'])
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            name: r.name ?? undefined,
            avatar: r.avatar ?? undefined
          })),
          TeamMemberDisplayReadSchema
        )
      );
    }
    return results;
  }

  async listAuditDisplaysByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<
    TeamMemberAuditDisplayDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const resolvedTeamId =
      teamId !== undefined ? normalizeEntityId(EntityIdStringSchema.parse(teamId)) : undefined;
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamMemberAuditDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'name', 'avatar', 'status', 'status_is_null'])
        .where('_id', 'in', chunk);
      if (resolvedTeamId !== undefined) {
        query = query.where('team_id', '=', resolvedTeamId);
      }
      const rows = await query.execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            name: r.name ?? undefined,
            avatar: r.avatar ?? undefined,
            status: this.mapStatusValue(r)
          })),
          TeamMemberAuditDisplayReadSchema
        )
      );
    }
    return results;
  }

  async listDisplaysWithUserByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    TeamMemberDisplayWithUserDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }

    const results: TeamMemberDisplayWithUserDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'name', 'avatar', 'user_id'])
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            name: r.name ?? undefined,
            avatar: r.avatar ?? undefined,
            userId: r.user_id
          })),
          TeamMemberDisplayWithUserReadSchema
        )
      );
    }
    return results;
  }

  async listByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<TeamMemberDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return [];
    }
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamMemberDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(TeamMemberTableName)
        .select(TEAM_MEMBER_SELECT_COLUMNS)
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      results.push(...this.parseList(rows.map((r) => this.mapRow(r))));
    }
    return results;
  }

  async listIdsByTeamAndIds({
    teamId,
    ids,
    statuses,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    statuses?: readonly TeamMemberStatusEnum[];
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    if (statuses !== undefined && statuses.length === 0) {
      return [];
    }

    const uniqueStatuses = statuses !== undefined ? Array.from(new Set(statuses)) : undefined;
    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk);
      if (uniqueStatuses !== undefined) {
        query = query.where('status', 'in', uniqueStatuses);
      }
      const rows = await query.execute();
      for (const item of this.parseList(rows, TeamMemberIdReadSchema)) {
        results.push(item._id);
      }
    }
    return results;
  }

  async listIdsByTeamAndUserIds({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueUserIds = toUniqueEntityIds(userIds);
    if (normalizedTeamId === null || uniqueUserIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueUserIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('user_id', 'in', chunk)
        .execute();
      for (const item of this.parseList(rows, TeamMemberIdReadSchema)) {
        results.push(item._id);
      }
    }
    return results;
  }

  async listIdsByUserIds({
    userIds,
    tx,
    useReadReplica
  }: { userIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueUserIds = toUniqueEntityIds(userIds);
    if (uniqueUserIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueUserIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('user_id', 'in', chunk)
        .execute();
      for (const item of this.parseList(rows, TeamMemberIdReadSchema)) {
        results.push(item._id);
      }
    }
    return results;
  }

  async listIdsByTeam({
    teamId,
    status,
    tx,
    useReadReplica
  }: { teamId: string; status?: TeamMemberStatusEnum } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId);
    if (status !== undefined) {
      query = query.where('status', '=', status);
    }
    const rows = await query.execute();
    return this.parseList(rows, TeamMemberIdReadSchema).map((item) => item._id);
  }

  async listUserIdsByTeam({
    teamId,
    status,
    tx,
    useReadReplica
  }: { teamId: string; status?: TeamMemberStatusEnum } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = normalizeEntityId(EntityIdStringSchema.parse(teamId));

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'user_id'])
      .where('team_id', '=', normalizedTeamId);
    if (status !== undefined) {
      query = query.where('status', '=', status);
    }
    const rows = await query.execute();
    return this.parseList(
      rows.map((r) => ({ _id: r._id, userId: r.user_id })),
      TeamMemberUserIdReadSchema
    ).map((item) => item.userId);
  }

  async listTeamIdsByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id'])
      .where('user_id', '=', normalizedUserId)
      .execute();

    return this.parseList(
      rows.map((r) => ({ _id: r._id, teamId: r.team_id })),
      TeamMemberTeamIdReadSchema
    );
  }

  async listActiveTeamIdsByUser({
    userId,
    excludeTeamId,
    tx,
    useReadReplica
  }: { userId: string; excludeTeamId?: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return [];
    }
    const normalizedExcludeTeamId =
      excludeTeamId !== undefined ? this.tryNormalizeId(excludeTeamId) : null;

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id'])
      .where('user_id', '=', normalizedUserId)
      .where('status', '=', TeamMemberStatusEnum.active);

    if (normalizedExcludeTeamId !== null) {
      query = query.where('team_id', '!=', normalizedExcludeTeamId);
    }

    const rows = await query.orderBy('create_time', 'asc').execute();
    return this.parseList(
      rows.map((r) => ({ _id: r._id, teamId: r.team_id })),
      TeamMemberTeamIdReadSchema
    );
  }

  async listActiveTeamIdsByUserPage({
    userId,
    cursorTeamId,
    limit,
    tx,
    useReadReplica
  }: {
    userId: string;
    cursorTeamId?: string;
    limit: number;
  } & DbReadOptions): Promise<{
    items: TeamMemberTeamIdDTO[];
    nextCursorTeamId?: string;
  }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return { items: [] };
    }
    const normalizedCursorTeamId =
      cursorTeamId !== undefined ? this.tryNormalizeId(cursorTeamId) : null;
    if (cursorTeamId !== undefined && normalizedCursorTeamId === null) {
      return { items: [] };
    }
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 100, maxLimit: 500 });

    const collected: TeamMemberTeamIdDTO[] = [];
    let scanCursor: string | null = normalizedCursorTeamId;
    let nextCursorTeamId: string | undefined;

    while (collected.length < safeLimit) {
      const remaining = safeLimit - collected.length;
      let query = executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'team_id'])
        .where('user_id', '=', normalizedUserId)
        .where('status', '=', TeamMemberStatusEnum.active);

      if (scanCursor !== null) {
        query = query.where('team_id', '>', scanCursor);
      }

      const rows = await query.orderBy('team_id', 'asc').limit(remaining).execute();
      if (rows.length === 0) {
        nextCursorTeamId = undefined;
        break;
      }

      const parsed = this.parseList(
        rows.map((r) => ({ _id: r._id, teamId: r.team_id })),
        TeamMemberTeamIdReadSchema
      );
      collected.push(...parsed);

      if (rows.length < remaining) {
        nextCursorTeamId = undefined;
        break;
      }

      const lastRawTeamId = rows[rows.length - 1]?.team_id;
      if (collected.length === safeLimit) {
        nextCursorTeamId =
          lastRawTeamId !== undefined && lastRawTeamId !== null
            ? (this.tryNormalizeId(String(lastRawTeamId)) ?? undefined)
            : undefined;
        break;
      }

      if (
        lastRawTeamId === undefined ||
        lastRawTeamId === null ||
        String(lastRawTeamId) === scanCursor
      ) {
        nextCursorTeamId = undefined;
        break;
      }
      scanCursor = String(lastRawTeamId);
    }

    return {
      items: collected,
      ...(nextCursorTeamId ? { nextCursorTeamId } : {})
    };
  }

  async listMembershipsByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberMembershipDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id', 'user_id', 'role', 'status', 'status_is_null'])
      .where('user_id', '=', normalizedUserId)
      .execute();

    return this.parseList(
      rows.map((r) => ({
        _id: r._id,
        teamId: r.team_id,
        userId: r.user_id,
        role: r.role ?? undefined,
        status: this.mapStatusValue(r)
      })),
      TeamMemberMembershipReadSchema
    );
  }

  async listByUserIdsAndStatuses({
    userIds,
    statuses,
    tx,
    useReadReplica
  }: {
    userIds: readonly string[];
    statuses: readonly TeamMemberStatusEnum[];
  } & DbReadOptions): Promise<TeamMemberIdentityNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueUserIds = toUniqueEntityIds(userIds);
    const uniqueStatuses = Array.from(new Set(statuses));
    if (uniqueUserIds.length === 0 || uniqueStatuses.length === 0) {
      return [];
    }

    const results: TeamMemberIdentityNameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueUserIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'team_id', 'user_id', 'name'])
        .where('user_id', 'in', chunk)
        .where('status', 'in', uniqueStatuses)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            teamId: r.team_id,
            userId: r.user_id,
            name: r.name ?? undefined
          })),
          TeamMemberIdentityNameReadSchema
        )
      );
    }
    return results;
  }

  async listMembershipsByTeamIds({
    teamIds,
    tx,
    useReadReplica
  }: { teamIds: readonly string[] } & DbReadOptions): Promise<TeamMemberMembershipDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueTeamIds = toUniqueEntityIds(teamIds);
    if (uniqueTeamIds.length === 0) {
      return [];
    }

    const results: TeamMemberMembershipDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueTeamIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'team_id', 'user_id', 'role', 'status', 'status_is_null'])
        .where('team_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            teamId: r.team_id,
            userId: r.user_id,
            role: r.role ?? undefined,
            status: this.mapStatusValue(r)
          })),
          TeamMemberMembershipReadSchema
        )
      );
    }
    return results;
  }

  async listAdminMembershipsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<TeamMemberAdminMembershipDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'team_id', 'user_id', 'role', 'role_is_null', 'status', 'status_is_null'])
      .where('team_id', '=', normalizedTeamId)
      .execute();

    return this.parseList(
      rows.map((r) => ({
        _id: r._id,
        teamId: r.team_id,
        userId: r.user_id,
        role: this.mapRawRoleValue(r),
        status: this.mapStatusValue(r)
      })),
      TeamMemberAdminMembershipReadSchema
    );
  }

  async listNonActiveUserIdsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'user_id'])
      .where('team_id', '=', normalizedTeamId)
      .where((eb) =>
        eb.or([eb('status', 'is', null), eb('status', '!=', TeamMemberStatusEnum.active)])
      )
      .execute();

    return this.parseList(
      rows.map((r) => ({ _id: r._id, userId: r.user_id })),
      TeamMemberUserIdReadSchema
    ).map((item) => item.userId);
  }

  async listSyncStatesByTeam({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds?: readonly string[] } & DbReadOptions): Promise<
    TeamMemberSyncStateDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const mapSyncRows = (
      rows: Array<
        Pick<
          TeamMemberOceanBaseRow,
          | '_id'
          | 'user_id'
          | 'name'
          | 'avatar'
          | 'status'
          | 'status_is_null'
          | 'forbidden_before_pending_leave'
        >
      >
    ) =>
      this.parseList(
        rows.map((r) => ({
          _id: r._id,
          userId: r.user_id,
          name: r.name ?? undefined,
          avatar: r.avatar ?? undefined,
          status: this.mapStatusValue(r),
          forbiddenBeforePendingLeave:
            r.forbidden_before_pending_leave !== null
              ? r.forbidden_before_pending_leave === 1
              : undefined
        })),
        TeamMemberSyncStateReadSchema
      );

    if (userIds !== undefined) {
      const uniqueUserIds = toUniqueEntityIds(userIds);
      if (uniqueUserIds.length === 0) {
        return [];
      }
      const results: TeamMemberSyncStateDTO[] = [];
      for (const chunk of this.chunkBatch(uniqueUserIds)) {
        const rows = await executor
          .selectFrom(TeamMemberTableName)
          .select([
            '_id',
            'user_id',
            'name',
            'avatar',
            'status',
            'status_is_null',
            'forbidden_before_pending_leave'
          ])
          .where('team_id', '=', normalizedTeamId)
          .where('user_id', 'in', chunk)
          .execute();
        results.push(...mapSyncRows(rows));
      }
      return results;
    }

    const rows = await executor
      .selectFrom(TeamMemberTableName)
      .select([
        '_id',
        'user_id',
        'name',
        'avatar',
        'status',
        'status_is_null',
        'forbidden_before_pending_leave'
      ])
      .where('team_id', '=', normalizedTeamId)
      .execute();

    return mapSyncRows(rows);
  }

  async listAuditDisplaysByTeamAndIds({
    teamId,
    ids,
    excludeStatuses,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    excludeStatuses?: readonly TeamMemberStatusEnum[];
  } & DbReadOptions): Promise<TeamMemberAuditDisplayDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }

    const excluded =
      excludeStatuses !== undefined && excludeStatuses.length > 0
        ? Array.from(new Set(excludeStatuses))
        : undefined;

    const results: TeamMemberAuditDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'name', 'avatar', 'status', 'status_is_null'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk);

      if (excluded !== undefined) {
        query = query.where((eb) =>
          eb.or([eb('status', 'is', null), eb('status', 'not in', excluded)])
        );
      }
      const rows = await query.execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            name: r.name ?? undefined,
            avatar: r.avatar ?? undefined,
            status: this.mapStatusValue(r)
          })),
          TeamMemberAuditDisplayReadSchema
        )
      );
    }
    return results;
  }

  async listDisplaysByTeam({
    teamId,
    excludeUserId,
    limit,
    tx,
    useReadReplica
  }: { teamId: string; excludeUserId?: string; limit?: number } & DbReadOptions): Promise<
    TeamMemberDisplayDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }
    const normalizedExcludeUserId =
      excludeUserId !== undefined ? this.tryNormalizeId(excludeUserId) : null;

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'name', 'avatar'])
      .where('team_id', '=', normalizedTeamId);

    if (normalizedExcludeUserId !== null) {
      query = query.where('user_id', '!=', normalizedExcludeUserId);
    }
    if (limit !== undefined) {
      query = query.limit(clampQueryLimit(limit, { defaultLimit: limit, maxLimit: 1000 }));
    }

    const rows = await query.execute();
    return this.parseList(
      rows.map((r) => ({
        _id: r._id,
        name: r.name ?? undefined,
        avatar: r.avatar ?? undefined
      })),
      TeamMemberDisplayReadSchema
    );
  }

  async listSessionsByQuery({
    userId,
    tmbId,
    status,
    role,
    tx,
    useReadReplica
  }: {
    userId?: string;
    tmbId?: string;
    status?: TeamMemberStoredStatus;
    role?: TeamMemberRoleEnum;
  } & DbReadOptions): Promise<TeamMemberSessionInfoDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = userId !== undefined ? this.tryNormalizeId(userId) : undefined;
    const normalizedTmbId = tmbId !== undefined ? this.tryNormalizeId(tmbId) : undefined;
    if (normalizedUserId === null || normalizedTmbId === null) {
      return [];
    }
    if (normalizedUserId === undefined && normalizedTmbId === undefined) {
      return [];
    }

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select([
        '_id',
        'team_id',
        'user_id',
        'name',
        'is_set_member_name',
        'avatar',
        'role',
        'status',
        'status_is_null',
        'last_switch_time'
      ]);

    if (normalizedUserId !== undefined) {
      query = query.where('user_id', '=', normalizedUserId);
    }
    if (normalizedTmbId !== undefined) {
      query = query.where('_id', '=', normalizedTmbId);
    }
    if (status !== undefined) {
      query = query.where('status', '=', status);
    }
    if (role !== undefined) {
      query = query.where('role', '=', role);
    }

    const rows = await query.execute();
    return this.parseList(
      rows.map((r) => ({
        _id: r._id,
        teamId: r.team_id,
        userId: r.user_id,
        name: r.name ?? undefined,
        isSetMemberName: r.is_set_member_name !== null ? r.is_set_member_name === 1 : undefined,
        avatar: r.avatar ?? undefined,
        role: r.role ?? undefined,
        status: this.mapStatusValue(r),
        lastSwitchTime: r.last_switch_time ?? undefined
      })),
      TeamMemberSessionInfoReadSchema
    );
  }

  async listByTeam({
    teamId,
    status,
    excludeUserId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    status?: TeamMemberStatusEnum;
    excludeUserId?: string;
  } & DbReadOptions): Promise<TeamMemberListItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }
    const normalizedExcludeUserId =
      excludeUserId !== undefined ? this.tryNormalizeId(excludeUserId) : null;

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select([
        '_id',
        'team_id',
        'user_id',
        'name',
        'is_set_member_name',
        'role',
        'status',
        'status_is_null',
        'avatar',
        'create_time',
        'update_time'
      ])
      .where('team_id', '=', normalizedTeamId);

    if (status !== undefined) {
      query = query.where('status', '=', status);
    }
    if (normalizedExcludeUserId !== null) {
      query = query.where('user_id', '!=', normalizedExcludeUserId);
    }

    const rows = await query.execute();
    return this.parseList(
      rows.map((r) => ({
        _id: r._id,
        teamId: r.team_id,
        userId: r.user_id,
        name: r.name ?? undefined,
        isSetMemberName: r.is_set_member_name !== null ? r.is_set_member_name === 1 : undefined,
        role: r.role ?? undefined,
        status: this.mapStatusValue(r),
        avatar: r.avatar ?? undefined,
        createTime: r.create_time ?? undefined,
        updateTime: r.update_time ?? undefined
      })),
      TeamMemberListItemReadSchema
    );
  }

  async listIdsByTeamAndNameOrUsers({
    teamId,
    searchKey,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; searchKey: string; userIds: readonly string[] } & DbReadOptions): Promise<
    string[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const uniqueUserIds = toUniqueEntityIds(userIds);

    if (uniqueUserIds.length === 0) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where(() => sqlCaseInsensitiveContains('name', searchKey))
        .execute();
      return this.parseList(rows, TeamMemberIdReadSchema).map((item) => item._id);
    }

    if (uniqueUserIds.length <= 500) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where((eb) =>
          eb.or([sqlCaseInsensitiveContains('name', searchKey), eb('user_id', 'in', uniqueUserIds)])
        )
        .execute();
      return this.parseList(rows, TeamMemberIdReadSchema).map((item) => item._id);
    }

    const matchedIds = new Set<string>();
    const nameRows = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where(() => sqlCaseInsensitiveContains('name', searchKey))
      .execute();
    for (const item of this.parseList(nameRows, TeamMemberIdReadSchema)) {
      matchedIds.add(item._id);
    }
    for (const chunk of this.chunkBatch(uniqueUserIds)) {
      const userRows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('user_id', 'in', chunk)
        .execute();
      for (const item of this.parseList(userRows, TeamMemberIdReadSchema)) {
        matchedIds.add(item._id);
      }
    }
    return Array.from(matchedIds);
  }

  async listByTeamAndUserIds({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds: readonly string[] } & DbReadOptions): Promise<
    TeamMemberUserIdDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueUserIds = toUniqueEntityIds(userIds);
    if (normalizedTeamId === null || uniqueUserIds.length === 0) {
      return [];
    }

    const results: TeamMemberUserIdDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueUserIds)) {
      const rows = await executor
        .selectFrom(TeamMemberTableName)
        .select(['_id', 'user_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('user_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({ _id: r._id, userId: r.user_id })),
          TeamMemberUserIdReadSchema
        )
      );
    }
    return results;
  }

  async countByTeam({
    teamId,
    excludeUserId,
    status,
    statuses,
    tx,
    useReadReplica
  }: {
    teamId: string;
    excludeUserId?: string;
    status?: TeamMemberStatusEnum;
    statuses?: readonly TeamMemberStatusEnum[];
  } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }
    if (statuses !== undefined && statuses.length === 0) {
      return 0;
    }

    const normalizedExcludeUserId =
      excludeUserId !== undefined ? this.tryNormalizeId(excludeUserId) : null;

    let query = executor
      .selectFrom(TeamMemberTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('team_id', '=', normalizedTeamId);

    if (statuses !== undefined) {
      query = query.where('status', 'in', Array.from(new Set(statuses)));
    } else if (status !== undefined) {
      query = query.where('status', '=', status);
    }
    if (normalizedExcludeUserId !== null) {
      query = query.where('user_id', '!=', normalizedExcludeUserId);
    }

    const row = await query.executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async countByUserAndRole({
    userId,
    role,
    tx,
    useReadReplica
  }: { userId: string; role: TeamMemberRoleEnum } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('user_id', '=', normalizedUserId)
      .where('role', '=', role)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async countByUserAndStatuses({
    userId,
    statuses,
    tx,
    useReadReplica
  }: {
    userId: string;
    statuses: readonly TeamMemberStatusEnum[];
  } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    const uniqueStatuses = Array.from(new Set(statuses));
    if (normalizedUserId === null || uniqueStatuses.length === 0) {
      return 0;
    }

    const row = await executor
      .selectFrom(TeamMemberTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('user_id', '=', normalizedUserId)
      .where('status', 'in', uniqueStatuses)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  private async paginateByStatusBuckets<TItem>({
    isInTx,
    offset,
    limit,
    buckets,
    countBucket,
    fetchBucket
  }: {
    isInTx: boolean;
    offset: number;
    limit: number;
    buckets: ReadonlyArray<
      { kind: 'eq'; status: string } | { kind: 'other'; excludeStatuses: readonly string[] }
    >;
    countBucket: (
      applyStatus: <O>(
        qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
      ) => SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
    ) => Promise<number>;
    fetchBucket: (
      applyStatus: <O>(
        qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
      ) => SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>,
      window: { skip: number; limit: number }
    ) => Promise<TItem[]>;
  }): Promise<{ items: TItem[]; total: number }> {
    const toApplyStatus =
      (
        bucket:
          | { kind: 'eq'; status: string }
          | { kind: 'other'; excludeStatuses: readonly string[] }
      ) =>
      <O>(qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>) =>
        bucket.kind === 'eq'
          ? qb.where('status', '=', bucket.status)
          : qb.where((eb) =>
              eb.or([eb('status', 'is', null), eb('status', 'not in', [...bucket.excludeStatuses])])
            );

    const bucketCounts = await this.runBucketTasks(
      isInTx,
      buckets.map((bucket) => () => countBucket(toApplyStatus(bucket)))
    );
    const total = bucketCounts.reduce((sum, count) => sum + count, 0);

    const bucketTasks: Array<() => Promise<TItem[]>> = [];
    let cursor = 0;
    let needed = limit;
    for (let i = 0; i < buckets.length; i += 1) {
      const count = bucketCounts[i];
      if (needed <= 0 || count === 0) {
        cursor += count;
        continue;
      }
      if (offset >= cursor + count) {
        cursor += count;
        continue;
      }

      const skip = Math.max(0, offset - cursor);
      const bucketLimit = Math.min(needed, count - skip);
      const applyStatus = toApplyStatus(buckets[i]);
      bucketTasks.push(() => fetchBucket(applyStatus, { skip, limit: bucketLimit }));
      needed -= bucketLimit;
      cursor += count;
    }

    const items =
      bucketTasks.length > 0 ? (await this.runBucketTasks(isInTx, bucketTasks)).flat() : [];
    return { items, total };
  }

  async findPage({
    teamId,
    status,
    statuses,
    offset,
    pageSize,
    pinnedTmbId,
    matchedTmbIds,
    excludeUserId,
    search,
    tx,
    useReadReplica
  }: FindTeamMemberPageParams & DbReadOptions): Promise<FindTeamMemberPageResult> {
    const executor = this.readDb({ tx, useReadReplica });
    const isInTx = tx !== undefined;
    const effectiveStatuses = normalizeStatusesFilter({ status, statuses });
    if (effectiveStatuses !== undefined && effectiveStatuses.length === 0) {
      return { members: [], total: 0 };
    }

    const normalizedMatchedIds =
      matchedTmbIds !== undefined ? toUniqueEntityIds(matchedTmbIds) : undefined;
    if (normalizedMatchedIds !== undefined && normalizedMatchedIds.length === 0) {
      return { members: [], total: 0 };
    }

    const normalizedTeamId = normalizeEntityId(EntityIdStringSchema.parse(teamId));
    const normalizedExcludeUserId =
      excludeUserId !== undefined
        ? normalizeEntityId(EntityIdStringSchema.parse(excludeUserId))
        : undefined;

    const matchedUserIds = search !== undefined ? toUniqueEntityIds(search.matchedUserIds) : [];
    const matchedUserIdSet = new Set(matchedUserIds);
    const searchKey = search?.searchKey;

    const applySharedFilters = <O>(
      qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
    ): SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O> => {
      let query = qb.where('team_id', '=', normalizedTeamId);
      if (normalizedExcludeUserId !== undefined) {
        query = query.where('user_id', '!=', normalizedExcludeUserId);
      }
      if (matchedUserIds.length > 0 && searchKey !== undefined) {
        query = query.where((eb) =>
          eb.or([
            eb('user_id', 'in', matchedUserIds),
            sqlCaseInsensitiveContains('name', searchKey)
          ])
        );
      } else if (matchedUserIds.length > 0) {
        query = query.where('user_id', 'in', matchedUserIds);
      } else if (searchKey !== undefined) {
        query = query.where(() => sqlCaseInsensitiveContains('name', searchKey));
      }
      return query;
    };

    const normalizedPinnedId =
      pinnedTmbId !== undefined && isValidEntityId(pinnedTmbId)
        ? normalizeEntityId(pinnedTmbId)
        : undefined;
    const canMatchPinned =
      normalizedPinnedId !== undefined &&
      (normalizedMatchedIds === undefined || normalizedMatchedIds.includes(normalizedPinnedId));

    const selectListColumns = <O>(
      qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
    ) =>
      qb.select([
        '_id',
        'team_id',
        'user_id',
        'name',
        'is_set_member_name',
        'role',
        'status',
        'status_is_null',
        'avatar',
        'create_time',
        'update_time'
      ]);

    const mapListRows = (
      rows: Array<
        Pick<
          TeamMemberOceanBaseRow,
          | '_id'
          | 'team_id'
          | 'user_id'
          | 'name'
          | 'is_set_member_name'
          | 'role'
          | 'status'
          | 'status_is_null'
          | 'avatar'
          | 'create_time'
          | 'update_time'
        >
      >
    ) =>
      this.parseList(
        rows.map((r) => ({
          _id: r._id,
          teamId: r.team_id,
          userId: r.user_id,
          name: r.name ?? undefined,
          isSetMemberName: r.is_set_member_name !== null ? r.is_set_member_name === 1 : undefined,
          role: r.role ?? undefined,
          status: this.mapStatusValue(r),
          avatar: r.avatar ?? undefined,
          createTime: r.create_time ?? undefined,
          updateTime: r.update_time ?? undefined
        })),
        TeamMemberListItemReadSchema
      );

    // 置顶成员按主键单查，并在 JS 复核 matchedUserIds（避免向置顶探测注入无界 IN 参数）
    let pinnedMember: TeamMemberListItemDTO | null = null;
    if (canMatchPinned && normalizedPinnedId !== undefined) {
      const rawPinned = await selectListColumns(executor.selectFrom(TeamMemberTableName))
        .where('team_id', '=', normalizedTeamId)
        .where('_id', '=', normalizedPinnedId)
        .$if(normalizedExcludeUserId !== undefined, (qb) =>
          qb.where('user_id', '!=', normalizedExcludeUserId ?? '')
        )
        .$if(effectiveStatuses !== undefined && effectiveStatuses.length > 0, (qb) =>
          qb.where('status', 'in', effectiveStatuses ?? [])
        )
        .executeTakeFirst();
      if (rawPinned !== undefined) {
        let matchesSearch = true;
        if (matchedUserIds.length > 0 || searchKey !== undefined) {
          const matchedByUserId = matchedUserIdSet.has(rawPinned.user_id);
          if (matchedByUserId) {
            matchesSearch = true;
          } else if (searchKey !== undefined) {
            const nameHit = await executor
              .selectFrom(TeamMemberTableName)
              .select(['_id'])
              .where('_id', '=', rawPinned._id)
              .where(() => sqlCaseInsensitiveContains('name', searchKey))
              .executeTakeFirst();
            matchesSearch = nameHit !== undefined;
          } else {
            matchesSearch = false;
          }
        }
        if (matchesSearch) {
          pinnedMember = this.parseNullable(
            {
              _id: rawPinned._id,
              teamId: rawPinned.team_id,
              userId: rawPinned.user_id,
              name: rawPinned.name ?? undefined,
              isSetMemberName:
                rawPinned.is_set_member_name !== null
                  ? rawPinned.is_set_member_name === 1
                  : undefined,
              role: rawPinned.role ?? undefined,
              status: this.mapStatusValue(rawPinned),
              avatar: rawPinned.avatar ?? undefined,
              createTime: rawPinned.create_time ?? undefined,
              updateTime: rawPinned.update_time ?? undefined
            },
            TeamMemberListItemReadSchema
          );
        }
      }
    }

    const pinnedIdHex = pinnedMember?._id;
    const safeOffset = clampQueryOffset(offset);
    const safePageSize = pageSize > 0 ? Math.trunc(pageSize) : 0;
    const pinnedPrefix =
      pinnedMember !== null && safeOffset === 0 && safePageSize > 0 ? [pinnedMember] : [];
    const remainingOffset = pinnedMember !== null ? Math.max(0, safeOffset - 1) : safeOffset;
    const remainingLimit = Math.max(0, safePageSize - pinnedPrefix.length);

    let remainingIdsSubset: string[] | undefined;
    if (normalizedMatchedIds !== undefined) {
      remainingIdsSubset =
        pinnedIdHex !== undefined
          ? normalizedMatchedIds.filter((id) => id !== pinnedIdHex)
          : normalizedMatchedIds;
      if (remainingIdsSubset.length === 0) {
        return {
          members: pinnedPrefix,
          total: pinnedMember !== null ? 1 : 0
        };
      }
    }

    // 任意一侧或合并 ID 参数超出预算时，改用有界流式归并 + top-K 维护，
    // 保证内存与排序工作仅随 (BATCH_SIZE + remainingOffset + remainingLimit) 增长，且单条 SQL 参数不超预算。
    if (
      matchedUserIds.length + (remainingIdsSubset?.length ?? 0) >
      TEAM_MEMBER_ID_FILTER_CHUNK_SIZE
    ) {
      type PageCandidate = {
        _id: string;
        status: string | null;
        name_sort_key: Buffer | null;
      };
      const rankOrderList =
        effectiveStatuses !== undefined ? effectiveStatuses : ORDERED_TEAM_MEMBER_STATUSES;
      const statusRankMap = new Map<string, number>(
        rankOrderList.map((item, index) => [item, index])
      );
      const otherRank = rankOrderList.length;

      const compareCandidate = (a: PageCandidate, b: PageCandidate): number => {
        const rankDiff =
          (a.status !== null ? (statusRankMap.get(a.status) ?? otherRank) : otherRank) -
          (b.status !== null ? (statusRankMap.get(b.status) ?? otherRank) : otherRank);
        if (rankDiff !== 0) {
          return rankDiff;
        }
        const sortKeyDiff = compareNullableUtf8(a.name_sort_key, b.name_sort_key);
        if (sortKeyDiff !== 0) {
          return sortKeyDiff;
        }
        return compareOceanBaseUtf8(a._id, b._id);
      };

      const needCount = remainingLimit > 0 ? remainingOffset + remainingLimit : 0;
      const topK: PageCandidate[] = [];
      let total = 0;

      const pushCandidate = (candidate: PageCandidate) => {
        total += 1;
        if (needCount === 0) {
          return;
        }
        if (topK.length === needCount && compareCandidate(candidate, topK[needCount - 1]) >= 0) {
          return;
        }
        let low = 0;
        let high = topK.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (compareCandidate(candidate, topK[mid]) < 0) {
            high = mid;
          } else {
            low = mid + 1;
          }
        }
        topK.splice(low, 0, candidate);
        if (topK.length > needCount) {
          topK.pop();
        }
      };

      const applyBaseBounds = <O>(
        qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
      ) => {
        let q = qb.where('team_id', '=', normalizedTeamId);
        if (normalizedExcludeUserId !== undefined) {
          q = q.where('user_id', '!=', normalizedExcludeUserId);
        }
        if (pinnedIdHex !== undefined && remainingIdsSubset === undefined) {
          q = q.where('_id', '!=', pinnedIdHex);
        }
        if (effectiveStatuses !== undefined && effectiveStatuses.length > 0) {
          q = q.where('status', 'in', effectiveStatuses);
        }
        return q;
      };

      if (remainingIdsSubset !== undefined) {
        // remainingIdsSubset 已去重，分片之间 _id 严格互斥，仅在单片（<= 400）内去重。
        for (const idChunk of chunkOceanBaseByParamBudget({
          items: remainingIdsSubset,
          estimateParams: () => 1,
          maxParams: TEAM_MEMBER_ID_FILTER_CHUNK_SIZE
        })) {
          if (matchedUserIds.length === 0 && searchKey === undefined) {
            const rows = await applyBaseBounds(executor.selectFrom(TeamMemberTableName))
              .select(['_id', 'status', 'name_sort_key'])
              .where('_id', 'in', idChunk)
              .execute();
            for (const row of rows) {
              pushCandidate(row);
            }
          } else {
            const chunkSeenIds = new Set<string>();
            if (matchedUserIds.length > 0) {
              const rows = await applyBaseBounds(executor.selectFrom(TeamMemberTableName))
                .select(['_id', 'user_id', 'status', 'name_sort_key'])
                .where('_id', 'in', idChunk)
                .execute();
              for (const row of rows) {
                if (matchedUserIdSet.has(row.user_id) && !chunkSeenIds.has(row._id)) {
                  chunkSeenIds.add(row._id);
                  pushCandidate({
                    _id: row._id,
                    status: row.status,
                    name_sort_key: row.name_sort_key
                  });
                }
              }
            }
            if (searchKey !== undefined) {
              const nameRows = await applyBaseBounds(executor.selectFrom(TeamMemberTableName))
                .select(['_id', 'status', 'name_sort_key'])
                .where('_id', 'in', idChunk)
                .where(() => sqlCaseInsensitiveContains('name', searchKey))
                .execute();
              for (const row of nameRows) {
                if (!chunkSeenIds.has(row._id)) {
                  chunkSeenIds.add(row._id);
                  pushCandidate(row);
                }
              }
            }
          }
        }
      } else {
        // Branch A：UNIQUE KEY (user_id, team_id) 保证不同 userChunk 之间成员行严格互斥。
        for (const userChunk of chunkOceanBaseByParamBudget({
          items: matchedUserIds,
          estimateParams: () => 1,
          maxParams: TEAM_MEMBER_ID_FILTER_CHUNK_SIZE
        })) {
          const rows = await applyBaseBounds(executor.selectFrom(TeamMemberTableName))
            .select(['_id', 'status', 'name_sort_key'])
            .where('user_id', 'in', userChunk)
            .execute();
          for (const row of rows) {
            pushCandidate(row);
          }
        }
        // Branch B：按 _id 游标分批扫描姓名命中项，跳过 Branch A 已计数的 user_id，确保两分支严格互斥且无需全局 Map。
        if (searchKey !== undefined) {
          let lastId: string | undefined;
          while (true) {
            const nameRows = await applyBaseBounds(executor.selectFrom(TeamMemberTableName))
              .select(['_id', 'user_id', 'status', 'name_sort_key'])
              .where(() => sqlCaseInsensitiveContains('name', searchKey))
              .$if(lastId !== undefined, (qb) => qb.where('_id', '>', lastId ?? ''))
              .orderBy('_id', 'asc')
              .limit(TEAM_MEMBER_NAME_SCAN_BATCH_SIZE)
              .execute();
            if (nameRows.length === 0) {
              break;
            }
            for (const row of nameRows) {
              if (!matchedUserIdSet.has(row.user_id)) {
                pushCandidate({
                  _id: row._id,
                  status: row.status,
                  name_sort_key: row.name_sort_key
                });
              }
            }
            if (nameRows.length < TEAM_MEMBER_NAME_SCAN_BATCH_SIZE) {
              break;
            }
            lastId = nameRows[nameRows.length - 1]._id;
          }
        }
      }

      const pageCandidates =
        remainingLimit > 0 ? topK.slice(remainingOffset, remainingOffset + remainingLimit) : [];

      const fetchedById = new Map<string, TeamMemberListItemDTO>();
      for (const pageIdChunk of chunkOceanBaseByParamBudget({
        items: pageCandidates.map((item) => item._id),
        estimateParams: () => 1,
        maxParams: TEAM_MEMBER_ID_FILTER_CHUNK_SIZE
      })) {
        const pageRows = await selectListColumns(executor.selectFrom(TeamMemberTableName))
          .where('team_id', '=', normalizedTeamId)
          .where('_id', 'in', pageIdChunk)
          .execute();
        for (const dto of mapListRows(pageRows)) {
          fetchedById.set(dto._id, dto);
        }
      }

      const orderedPageMembers = pageCandidates
        .map((item) => fetchedById.get(item._id))
        .filter((item): item is TeamMemberListItemDTO => item !== undefined);

      return {
        members: [...pinnedPrefix, ...orderedPageMembers],
        total: total + (pinnedMember !== null ? 1 : 0)
      };
    }

    const applyRemainingFilters = <O>(
      qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
    ): SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O> => {
      let query = applySharedFilters(qb);
      if (remainingIdsSubset !== undefined) {
        query = query.where('_id', 'in', remainingIdsSubset);
      } else if (pinnedIdHex !== undefined) {
        query = query.where('_id', '!=', pinnedIdHex);
      }
      return query;
    };

    if (effectiveStatuses !== undefined && effectiveStatuses.length === 1) {
      const targetStatus = effectiveStatuses[0];
      const [countRow, remainingRows] = await this.runReadPair({
        tx,
        runFirst: () =>
          applyRemainingFilters(executor.selectFrom(TeamMemberTableName))
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('status', '=', targetStatus)
            .executeTakeFirstOrThrow(),
        runSecond: () =>
          remainingLimit > 0
            ? applyRemainingFilters(selectListColumns(executor.selectFrom(TeamMemberTableName)))
                .where('status', '=', targetStatus)
                .orderBy('name_sort_key', 'asc')
                .orderBy('_id', 'asc')
                .limit(remainingLimit)
                .offset(remainingOffset)
                .execute()
            : Promise.resolve([])
      });

      return {
        members: [...pinnedPrefix, ...mapListRows(remainingRows)],
        total: Number(countRow.count) + (pinnedMember !== null ? 1 : 0)
      };
    }

    const buckets =
      effectiveStatuses !== undefined
        ? effectiveStatuses.map((statusItem) => ({ kind: 'eq' as const, status: statusItem }))
        : [
            ...ORDERED_TEAM_MEMBER_STATUSES.map((statusItem) => ({
              kind: 'eq' as const,
              status: statusItem
            })),
            { kind: 'other' as const, excludeStatuses: ORDERED_TEAM_MEMBER_STATUSES }
          ];

    const { items: bucketResults, total: remainingTotal } = await this.paginateByStatusBuckets({
      isInTx,
      offset: remainingOffset,
      limit: remainingLimit,
      buckets,
      countBucket: async (applyStatus) => {
        const row = await applyStatus(
          applyRemainingFilters(executor.selectFrom(TeamMemberTableName))
        )
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow();
        return Number(row.count);
      },
      fetchBucket: async (applyStatus, { skip, limit }) => {
        const rows = await applyStatus(
          applyRemainingFilters(selectListColumns(executor.selectFrom(TeamMemberTableName)))
        )
          .orderBy('name_sort_key', 'asc')
          .orderBy('_id', 'asc')
          .limit(limit)
          .offset(skip)
          .execute();
        return mapListRows(rows);
      }
    });

    return {
      members: [...pinnedPrefix, ...bucketResults],
      total: remainingTotal + (pinnedMember !== null ? 1 : 0)
    };
  }

  async findUsageFilterPageByTeam({
    teamId,
    searchKey = '',
    offset,
    pageSize,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    searchKey?: string;
    offset: number;
    pageSize: number;
  } & DbReadOptions): Promise<{ list: TeamMemberAuditDisplayDTO[]; total: number }> {
    const executor = this.readDb({ tx, useReadReplica });
    const isInTx = tx !== undefined;
    const normalizedTeamId = normalizeEntityId(EntityIdStringSchema.parse(teamId));
    const safeOffset = clampQueryOffset(offset);
    const safePageSize = clampQueryLimit(pageSize, {
      defaultLimit: 20,
      maxLimit: MAX_USAGE_FILTER_PAGE_SIZE
    });
    const applyBaseWhere = <O>(
      qb: SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O>
    ): SelectQueryBuilder<TeamMemberDatabase, typeof TeamMemberTableName, O> => {
      let query = qb.where('team_id', '=', normalizedTeamId);
      if (searchKey.length > 0) {
        query = query.where(() => sqlCaseInsensitiveContains('name', searchKey));
      }
      return query;
    };

    const buckets = [
      ...USAGE_FILTER_STATUS_ORDER.map((statusItem) => ({
        kind: 'eq' as const,
        status: statusItem
      })),
      { kind: 'other' as const, excludeStatuses: USAGE_FILTER_STATUS_ORDER }
    ];

    const { items: list, total } = await this.paginateByStatusBuckets({
      isInTx,
      offset: safeOffset,
      limit: safePageSize,
      buckets,
      countBucket: async (applyStatus) => {
        const row = await applyStatus(applyBaseWhere(executor.selectFrom(TeamMemberTableName)))
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow();
        return Number(row.count);
      },
      fetchBucket: async (applyStatus, { skip, limit }) => {
        const rows = await applyStatus(
          applyBaseWhere(
            executor
              .selectFrom(TeamMemberTableName)
              .select(['_id', 'name', 'avatar', 'status', 'status_is_null'])
          )
        )
          .orderBy('_id', 'asc')
          .limit(limit)
          .offset(skip)
          .execute();
        return this.parseList(
          rows.map((r) => ({
            _id: r._id,
            name: r.name ?? undefined,
            avatar: r.avatar ?? undefined,
            status: this.mapStatusValue(r)
          })),
          TeamMemberAuditDisplayReadSchema
        );
      }
    });

    return { list, total };
  }

  async create({
    data,
    tx
  }: { data: CreateTeamMemberWriteInput } & DbWriteOptions): Promise<TeamMemberDTO> {
    const executor = this.db(tx);
    const row = this.buildCreateRow(data);

    await this.withUniqueConflict(
      () =>
        executor.insertInto(TeamMemberTableName).values(toTeamMemberInsertValues(row)).execute(),
      { table: TeamMemberTableName }
    );

    return this.parseRow(this.mapRow(row));
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateTeamMemberWriteInput[] } & DbWriteOptions): Promise<TeamMemberDTO[]> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return [];
    }

    const rows = items.map((item) => this.buildCreateRow(item));
    for (const chunk of chunkOceanBaseByParamBudget({
      items: rows,
      estimateParams: (row) => Object.keys(row).length,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
    })) {
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(TeamMemberTableName)
            .values(chunk.map(toTeamMemberInsertValues))
            .execute(),
        { table: TeamMemberTableName }
      );
    }
    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async upsertRootMember({
    teamId,
    userId,
    isOwner,
    lastSwitchTime,
    nameSortKey,
    avatar,
    tx
  }: {
    teamId: string;
    userId: string;
    isOwner: boolean;
    lastSwitchTime: Date;
    nameSortKey: string;
    avatar: string;
  } & DbWriteOptions): Promise<TeamMemberDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = normalizeEntityId(EntityIdStringSchema.parse(teamId));
    const normalizedUserId = normalizeEntityId(EntityIdStringSchema.parse(userId));
    const validLastSwitchTime = PersistedDateSchema.parse(lastSwitchTime);

    return writeTx.run(async (db, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (q) =>
          q
            .selectFrom(TeamMemberTableName)
            .select(TEAM_MEMBER_SELECT_COLUMNS)
            .where('user_id', '=', normalizedUserId)
            .where('team_id', '=', normalizedTeamId)
      });
      const existing = lockedRows[0];

      if (existing !== undefined) {
        await db
          .updateTable(TeamMemberTableName)
          .set({
            status: TeamMemberStatusEnum.active,
            status_is_null: 0,
            last_switch_time: validLastSwitchTime,
            ...(isOwner ? { role: TeamMemberRoleEnum.owner, role_is_null: 0 } : {})
          })
          .where('_id', '=', existing._id)
          .execute();
      } else {
        await this.upsertRow({
          tx: activeTx,
          values: {
            _id: createEntityId(),
            team_id: normalizedTeamId,
            user_id: normalizedUserId,
            name: sqlOceanBaseUtf8Bin('root'),
            name_sort_key: Buffer.from(nameSortKey, 'utf8'),
            avatar: sqlOceanBaseUtf8Bin(avatar),
            is_set_member_name: 1,
            status: TeamMemberStatusEnum.active,
            status_is_null: 0,
            last_switch_time: validLastSwitchTime,
            create_time: new Date(),
            role_is_null: 0,
            ...(isOwner ? { role: TeamMemberRoleEnum.owner } : {})
          },
          update: {
            status: TeamMemberStatusEnum.active,
            status_is_null: 0,
            last_switch_time: validLastSwitchTime,
            ...(isOwner ? { role: TeamMemberRoleEnum.owner, role_is_null: 0 } : {})
          }
        });
      }

      const saved = await db
        .selectFrom(TeamMemberTableName)
        .select(TEAM_MEMBER_SELECT_COLUMNS)
        .where('user_id', '=', normalizedUserId)
        .where('team_id', '=', normalizedTeamId)
        .executeTakeFirstOrThrow();

      return this.parseRow(this.mapRow(saved));
    });
  }

  async upsertActiveMemberOnInvitation({
    teamId,
    userId,
    name,
    nameSortKey,
    isSetMemberName,
    tx
  }: {
    teamId: string;
    userId: string;
    name: string;
    nameSortKey: string;
    isSetMemberName: boolean;
  } & DbWriteOptions): Promise<TeamMemberIdDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = normalizeEntityId(EntityIdStringSchema.parse(teamId));
    const normalizedUserId = normalizeEntityId(EntityIdStringSchema.parse(userId));
    const trimmedName = name.trim();

    return writeTx.run(async (db, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (q) =>
          q
            .selectFrom(TeamMemberTableName)
            .select(['_id'])
            .where('user_id', '=', normalizedUserId)
            .where('team_id', '=', normalizedTeamId)
      });
      const existing = lockedRows[0];

      if (existing !== undefined) {
        await db
          .updateTable(TeamMemberTableName)
          .set({
            status: TeamMemberStatusEnum.active,
            status_is_null: 0,
            name: sqlOceanBaseUtf8Bin(trimmedName),
            name_sort_key: Buffer.from(nameSortKey, 'utf8'),
            is_set_member_name: isSetMemberName ? 1 : 0
          })
          .where('_id', '=', existing._id)
          .execute();
        return this.parseRow({ _id: existing._id }, TeamMemberIdReadSchema);
      }

      await this.upsertRow({
        tx: activeTx,
        values: {
          _id: createEntityId(),
          team_id: normalizedTeamId,
          user_id: normalizedUserId,
          avatar: sqlOceanBaseUtf8Bin(getRandomUserAvatar()),
          status: TeamMemberStatusEnum.active,
          status_is_null: 0,
          name: sqlOceanBaseUtf8Bin(trimmedName),
          name_sort_key: Buffer.from(nameSortKey, 'utf8'),
          is_set_member_name: isSetMemberName ? 1 : 0,
          create_time: new Date(),
          role_is_null: 0
        },
        update: {
          status: TeamMemberStatusEnum.active,
          status_is_null: 0,
          name: sqlOceanBaseUtf8Bin(trimmedName),
          name_sort_key: Buffer.from(nameSortKey, 'utf8'),
          is_set_member_name: isSetMemberName ? 1 : 0
        }
      });

      const saved = await db
        .selectFrom(TeamMemberTableName)
        .select(['_id'])
        .where('user_id', '=', normalizedUserId)
        .where('team_id', '=', normalizedTeamId)
        .executeTakeFirstOrThrow();

      return this.parseRow(saved, TeamMemberIdReadSchema);
    });
  }

  async updateNameById({
    id,
    name,
    nameSortKey,
    isSetMemberName,
    tx
  }: {
    id: string;
    name: string;
    nameSortKey: string;
    isSetMemberName: boolean;
  } & DbWriteOptions): Promise<TeamMemberDisplayDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const trimmedName = name.trim();

    return writeTx.run(async (executor, activeTx) => {
      const locked = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(TeamMemberTableName)
            .select(['_id', 'name', 'avatar'])
            .where('_id', '=', normalizedId)
      });
      const existing = locked[0];
      if (existing === undefined) {
        return null;
      }

      await executor
        .updateTable(TeamMemberTableName)
        .set({
          name: sqlOceanBaseUtf8Bin(trimmedName),
          name_sort_key: Buffer.from(nameSortKey, 'utf8'),
          is_set_member_name: isSetMemberName ? 1 : 0
        })
        .where('_id', '=', normalizedId)
        .execute();

      return this.parseRow(
        {
          _id: existing._id,
          name: existing.name ?? undefined,
          avatar: existing.avatar ?? undefined
        },
        TeamMemberDisplayReadSchema
      );
    });
  }

  async updateNameByTeamAndId({
    teamId,
    id,
    name,
    nameSortKey,
    isSetMemberName,
    tx
  }: {
    teamId: string;
    id: string;
    name: string;
    nameSortKey: string;
    isSetMemberName: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedTeamId === null || normalizedId === null) {
      return false;
    }
    const trimmedName = name.trim();

    const res = await executor
      .updateTable(TeamMemberTableName)
      .set({
        name: sqlOceanBaseUtf8Bin(trimmedName),
        name_sort_key: Buffer.from(nameSortKey, 'utf8'),
        is_set_member_name: isSetMemberName ? 1 : 0
      })
      .where('team_id', '=', normalizedTeamId)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateNameByUserId({
    userId,
    name,
    nameSortKey,
    isSetMemberName,
    updateTime,
    tx
  }: {
    userId: string;
    name: string;
    nameSortKey: string;
    isSetMemberName: boolean;
    updateTime: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validUpdateTime = PersistedDateSchema.parse(updateTime);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return 0;
    }
    const trimmedName = name.trim();

    const res = await executor
      .updateTable(TeamMemberTableName)
      .set({
        name: sqlOceanBaseUtf8Bin(trimmedName),
        name_sort_key: Buffer.from(nameSortKey, 'utf8'),
        is_set_member_name: isSetMemberName ? 1 : 0,
        update_time: validUpdateTime
      })
      .where('user_id', '=', normalizedUserId)
      .limit(1)
      .executeTakeFirst();

    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
  }

  async updateAvatarById({
    id,
    avatar,
    tx
  }: { id: string; avatar: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamMemberTableName)
      .set({ avatar: sqlOceanBaseUtf8Bin(avatar) })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateLastSwitchTimeById({
    id,
    lastSwitchTime,
    tx
  }: { id: string; lastSwitchTime: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validLastSwitchTime = PersistedDateSchema.parse(lastSwitchTime);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamMemberTableName)
      .set({ last_switch_time: validLastSwitchTime })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateStatusByIdAndUser({
    id,
    userId,
    status,
    updateTime,
    tx
  }: {
    id: string;
    userId: string;
    status: TeamMemberStatusEnum;
    updateTime: Date;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validUpdateTime = PersistedDateSchema.parse(updateTime);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedId === null || normalizedUserId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamMemberTableName)
      .set({ status, status_is_null: 0, update_time: validUpdateTime })
      .where('_id', '=', normalizedId)
      .where('user_id', '=', normalizedUserId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateStatusByTeamAndId({
    teamId,
    id,
    status,
    clearForbiddenBeforePendingLeave = false,
    updateTime,
    tx
  }: {
    teamId: string;
    id: string;
    status: TeamMemberStatusEnum;
    clearForbiddenBeforePendingLeave?: boolean;
    updateTime: Date;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validUpdateTime = PersistedDateSchema.parse(updateTime);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedTeamId === null || normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamMemberTableName)
      .set({
        status,
        status_is_null: 0,
        update_time: validUpdateTime,
        ...(clearForbiddenBeforePendingLeave ? { forbidden_before_pending_leave: null } : {})
      })
      .where('team_id', '=', normalizedTeamId)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async restoreForbiddenToActive({
    id,
    teamId,
    updateTime,
    tx
  }: {
    id: string;
    teamId: string;
    updateTime: Date;
  } & DbWriteOptions): Promise<TeamMemberDisplayDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const validUpdateTime = PersistedDateSchema.parse(updateTime);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    return writeTx.run(async (executor, activeTx) => {
      const locked = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(TeamMemberTableName)
            .select(['_id', 'name', 'avatar'])
            .where('_id', '=', normalizedId)
            .where('team_id', '=', normalizedTeamId)
            .where('status', '=', TeamMemberStatusEnum.forbidden)
      });
      const existing = locked[0];
      if (existing === undefined) {
        return null;
      }

      await executor
        .updateTable(TeamMemberTableName)
        .set({
          status: TeamMemberStatusEnum.active,
          status_is_null: 0,
          update_time: validUpdateTime,
          forbidden_before_pending_leave: null
        })
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where('status', '=', TeamMemberStatusEnum.forbidden)
        .execute();

      return this.parseRow(
        {
          _id: existing._id,
          name: existing.name ?? undefined,
          avatar: existing.avatar ?? undefined
        },
        TeamMemberDisplayReadSchema
      );
    });
  }

  async markPendingLeaveIfNotLeft({
    id,
    teamId,
    updateTime,
    tx
  }: { id: string; teamId: string; updateTime: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validUpdateTime = PersistedDateSchema.parse(updateTime);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const latest = await executor
      .selectFrom(TeamMemberTableName)
      .select(['_id', 'status', 'status_is_null'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    if (
      latest === undefined ||
      latest.status === TeamMemberStatusEnum.leave ||
      latest.status === TeamMemberStatusEnum.pendingLeave
    ) {
      return false;
    }

    const wasForbidden = latest.status === TeamMemberStatusEnum.forbidden;
    let updateQuery = executor
      .updateTable(TeamMemberTableName)
      .set({
        status: TeamMemberStatusEnum.pendingLeave,
        status_is_null: 0,
        forbidden_before_pending_leave: wasForbidden ? 1 : null,
        update_time: validUpdateTime
      })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId);

    updateQuery =
      latest.status === null
        ? updateQuery
            .where('status', 'is', null)
            .where('status_is_null', '=', latest.status_is_null)
        : updateQuery.where('status', '=', latest.status);

    const res = await updateQuery.executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async batchUpdateStatusByIds({
    teamId,
    ids,
    expectedStatus,
    excludeStatuses,
    status,
    setForbiddenBeforePendingLeave = false,
    clearForbiddenBeforePendingLeave = false,
    updateTime,
    tx
  }: {
    teamId: string;
    ids: readonly string[];
    expectedStatus?: TeamMemberStatusEnum;
    excludeStatuses?: readonly TeamMemberStatusEnum[];
    status: TeamMemberStatusEnum;
    setForbiddenBeforePendingLeave?: boolean;
    clearForbiddenBeforePendingLeave?: boolean;
    updateTime: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validUpdateTime = PersistedDateSchema.parse(updateTime);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return 0;
    }

    const excluded =
      excludeStatuses !== undefined && excludeStatuses.length > 0
        ? Array.from(new Set(excludeStatuses))
        : undefined;

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .updateTable(TeamMemberTableName)
        .set({
          status,
          status_is_null: 0,
          update_time: validUpdateTime,
          ...(setForbiddenBeforePendingLeave ? { forbidden_before_pending_leave: 1 } : {}),
          ...(clearForbiddenBeforePendingLeave ? { forbidden_before_pending_leave: null } : {})
        })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk);

      if (expectedStatus !== undefined) {
        query = query.where('status', '=', expectedStatus);
      } else if (excluded !== undefined) {
        query = query.where((eb) =>
          eb.or([eb('status', 'is', null), eb('status', 'not in', excluded)])
        );
      }

      const res = await query.executeTakeFirst();
      modified += Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
    }

    return modified;
  }

  async transferOwnerRole({
    teamId,
    oldOwnerUserId,
    newOwnerUserId,
    updateTime,
    tx
  }: {
    teamId: string;
    oldOwnerUserId: string;
    newOwnerUserId: string;
    updateTime: Date;
  } & DbWriteOptions): Promise<{ newOwnerMatched: boolean; oldOwnerMatched: boolean }> {
    const executor = this.db(tx);
    const validUpdateTime = PersistedDateSchema.parse(updateTime);
    const normalizedTeamId = normalizeEntityId(EntityIdStringSchema.parse(teamId));
    const normalizedOldOwnerId = normalizeEntityId(EntityIdStringSchema.parse(oldOwnerUserId));
    const normalizedNewOwnerId = normalizeEntityId(EntityIdStringSchema.parse(newOwnerUserId));

    const newOwnerRes = await executor
      .updateTable(TeamMemberTableName)
      .set({ role: TeamMemberRoleEnum.owner, role_is_null: 0, update_time: validUpdateTime })
      .where('user_id', '=', normalizedNewOwnerId)
      .where('team_id', '=', normalizedTeamId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    if (Number(newOwnerRes.numUpdatedRows ?? 0n) !== 1) {
      return { newOwnerMatched: false, oldOwnerMatched: false };
    }

    const oldOwnerRes = await executor
      .updateTable(TeamMemberTableName)
      .set({ role: null, role_is_null: 0, update_time: validUpdateTime })
      .where('team_id', '=', normalizedTeamId)
      .where('user_id', '=', normalizedOldOwnerId)
      .where('status', '=', TeamMemberStatusEnum.active)
      .executeTakeFirst();

    return {
      newOwnerMatched: true,
      oldOwnerMatched: Number(oldOwnerRes.numUpdatedRows ?? 0n) === 1
    };
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = normalizeEntityId(EntityIdStringSchema.parse(teamId));

    const res = await executor
      .deleteFrom(TeamMemberTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
