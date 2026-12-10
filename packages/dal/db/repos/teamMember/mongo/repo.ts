import { Types, type FilterQuery, type ProjectionType } from 'mongoose';
import type z from 'zod';
import {
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum,
  effectiveTeamMemberStatuses
} from '@fastgpt/global/support/user/team/constant';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import { withLocalReplicaReadOpts, type MongoReadOpts } from '../../../mongo/session';
import { clampQueryLimit, clampQueryOffset, omitUndefinedFields } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import {
  CreateTeamMemberWriteSchema,
  ORDERED_TEAM_MEMBER_STATUSES,
  TeamMemberAdminTeamReadSchema,
  TeamMemberAuditDisplayReadSchema,
  TeamMemberAvatarReadSchema,
  TeamMemberDisplayReadSchema,
  TeamMemberDisplayWithUserReadSchema,
  TeamMemberIdReadSchema,
  TeamMemberIdentityNameReadSchema,
  TeamMemberIdentityReadSchema,
  TeamMemberListItemReadSchema,
  TeamMemberMembershipReadSchema,
  TeamMemberNameReadSchema,
  TeamMemberReadSchema,
  TeamMemberRoleSummaryReadSchema,
  TeamMemberSessionInfoReadSchema,
  TeamMemberStatusSummaryReadSchema,
  TeamMemberSwitchedTeamReadSchema,
  TeamMemberSyncStateReadSchema,
  TeamMemberTeamIdReadSchema,
  TeamMemberTeamNameReadSchema,
  TeamMemberTransferTargetReadSchema,
  TeamMemberUserAvatarReadSchema,
  TeamMemberUserIdReadSchema,
  type CreateTeamMemberWriteInput,
  type FindTeamMemberPageParams,
  type FindTeamMemberPageResult,
  type TeamMemberAdminTeamDTO,
  type TeamMemberAuditDisplayDTO,
  type TeamMemberAvatarDTO,
  type TeamMemberDTO,
  type TeamMemberDisplayDTO,
  type TeamMemberDisplayWithUserDTO,
  type TeamMemberIdDTO,
  type TeamMemberIdentityDTO,
  type TeamMemberIdentityNameDTO,
  type TeamMemberListItemDTO,
  type TeamMemberMembershipDTO,
  type TeamMemberNameDTO,
  type TeamMemberRepository,
  type TeamMemberRoleSummaryDTO,
  type TeamMemberSessionInfoDTO,
  type TeamMemberStatusSummaryDTO,
  type TeamMemberStoredStatus,
  type TeamMemberSwitchedTeamDTO,
  type TeamMemberSyncStateDTO,
  type TeamMemberTeamIdDTO,
  type TeamMemberTeamNameDTO,
  type TeamMemberTransferTargetDTO,
  type TeamMemberUserAvatarDTO,
  type TeamMemberUserIdDTO
} from '../repo.type';
import { teamMemberMongoCollection, type TeamMemberMongoDoc } from './schema';

const TEAM_MEMBER_FULL_PROJECTION = {
  _id: 1,
  teamId: 1,
  userId: 1,
  name: 1,
  avatar: 1,
  isSetMemberName: 1,
  role: 1,
  status: 1,
  forbiddenBeforePendingLeave: 1,
  createTime: 1,
  updateTime: 1,
  lastSwitchTime: 1
} as const;

const TEAM_MEMBER_ID_PROJECTION = { _id: 1 } as const;
const TEAM_MEMBER_USER_ID_PROJECTION = { _id: 1, userId: 1 } as const;
const TEAM_MEMBER_TEAM_ID_PROJECTION = { _id: 1, teamId: 1 } as const;
const TEAM_MEMBER_AVATAR_PROJECTION = { _id: 1, avatar: 1 } as const;
const TEAM_MEMBER_USER_AVATAR_PROJECTION = { _id: 1, userId: 1, avatar: 1 } as const;
const TEAM_MEMBER_ROLE_PROJECTION = { _id: 1, role: 1 } as const;
const TEAM_MEMBER_STATUS_PROJECTION = { _id: 1, status: 1 } as const;
const TEAM_MEMBER_IDENTITY_PROJECTION = { _id: 1, teamId: 1, userId: 1 } as const;
const TEAM_MEMBER_IDENTITY_NAME_PROJECTION = { _id: 1, teamId: 1, userId: 1, name: 1 } as const;
const TEAM_MEMBER_ADMIN_TEAM_PROJECTION = { _id: 1, teamId: 1, userId: 1, name: 1 } as const;
const TEAM_MEMBER_TEAM_NAME_PROJECTION = { _id: 1, teamId: 1, name: 1 } as const;
const TEAM_MEMBER_MEMBERSHIP_PROJECTION = {
  _id: 1,
  teamId: 1,
  userId: 1,
  role: 1,
  status: 1
} as const;
const TEAM_MEMBER_NAME_PROJECTION = { _id: 1, name: 1 } as const;
const TEAM_MEMBER_DISPLAY_PROJECTION = { _id: 1, name: 1, avatar: 1 } as const;
const TEAM_MEMBER_DISPLAY_WITH_USER_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1,
  userId: 1
} as const;
const TEAM_MEMBER_AUDIT_DISPLAY_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1,
  status: 1
} as const;
const TEAM_MEMBER_TRANSFER_TARGET_PROJECTION = {
  _id: 1,
  userId: 1,
  role: 1,
  name: 1
} as const;
const TEAM_MEMBER_SYNC_STATE_PROJECTION = {
  _id: 1,
  userId: 1,
  name: 1,
  avatar: 1,
  status: 1,
  forbiddenBeforePendingLeave: 1
} as const;
const TEAM_MEMBER_SESSION_INFO_PROJECTION = {
  _id: 1,
  teamId: 1,
  userId: 1,
  name: 1,
  isSetMemberName: 1,
  avatar: 1,
  role: 1,
  status: 1,
  lastSwitchTime: 1
} as const;
const TEAM_MEMBER_LIST_PROJECTION = {
  _id: 1,
  teamId: 1,
  userId: 1,
  name: 1,
  isSetMemberName: 1,
  role: 1,
  status: 1,
  avatar: 1,
  createTime: 1,
  updateTime: 1
} as const;

const ACTIVE_OR_PENDING_LEAVE_FILTER: FilterQuery<TeamMemberMongoDoc> = {
  $or: [
    { status: TeamMemberStatusEnum.active },
    {
      status: TeamMemberStatusEnum.pendingLeave,
      forbiddenBeforePendingLeave: { $ne: true }
    }
  ]
};

const MAX_ADMIN_TEAM_SELECTOR_LIMIT = 200;
const MAX_USAGE_FILTER_PAGE_SIZE = 1000;

const normalizeStatusesFilter = ({
  status,
  statuses
}: {
  status?: TeamMemberStoredStatus;
  statuses?: readonly TeamMemberStoredStatus[];
}): TeamMemberStoredStatus[] | undefined => {
  if (statuses !== undefined) {
    const unique = Array.from(new Set(statuses));
    const orderIndex = new Map<string, number>(
      ORDERED_TEAM_MEMBER_STATUSES.map((item, index) => [item, index])
    );
    return unique.sort((a, b) => (orderIndex.get(a) ?? 99) - (orderIndex.get(b) ?? 99));
  }
  return status !== undefined ? [status] : undefined;
};

const buildMemberIdRemainderFilter = ({
  matchedTmbIds,
  excludeTmbId
}: {
  matchedTmbIds?: readonly string[];
  excludeTmbId?: string;
}): { empty: true } | { empty: false; filter: FilterQuery<TeamMemberMongoDoc> } => {
  if (matchedTmbIds !== undefined && excludeTmbId !== undefined) {
    const remainingIds = matchedTmbIds.filter((id) => id !== excludeTmbId);
    if (remainingIds.length === 0) {
      return { empty: true };
    }
    return {
      empty: false,
      filter: { _id: buildEqOrInFilter(remainingIds.map((id) => new Types.ObjectId(id))) }
    };
  }
  if (matchedTmbIds !== undefined) {
    return {
      empty: false,
      filter: { _id: buildEqOrInFilter(matchedTmbIds.map((id) => new Types.ObjectId(id))) }
    };
  }
  if (excludeTmbId !== undefined) {
    return {
      empty: false,
      filter: { _id: { $ne: new Types.ObjectId(excludeTmbId) } }
    };
  }
  return { empty: false, filter: {} };
};

const isSwitchedTeamFacetDoc = (
  value: unknown
): value is {
  total?: Array<{ count?: unknown }>;
  list?: unknown[];
} => typeof value === 'object' && value !== null;

/** `team_members` 的 MongoDB 领域仓储实现（Phase 1A Mongo 先行收口）。 */
export class MongoTeamMemberRepository
  extends MongoRepositoryBase<TeamMemberMongoDoc, typeof TeamMemberReadSchema>
  implements TeamMemberRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamMemberMongoCollection,
      readSchema: TeamMemberReadSchema,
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

  /** 依据是否存在事务会话自动切换串行/并发执行一组独立只读任务，避免同一 `ClientSession` 并发命令竞态。 */
  private async runReadTasks<T>(
    readOpts: MongoReadOpts,
    tasks: readonly (() => Promise<T>)[]
  ): Promise<T[]> {
    if (readOpts.session !== undefined) {
      const results: T[] = [];
      for (const task of tasks) {
        results.push(await task());
      }
      return results;
    }
    return Promise.all(tasks.map((task) => task()));
  }

  private buildCreateDoc(input: CreateTeamMemberWriteInput): Record<string, unknown> {
    const parsed = CreateTeamMemberWriteSchema.parse(input);
    return omitUndefinedFields({
      _id: parsed._id !== undefined ? this.oid(parsed._id) : undefined,
      teamId: this.oid(parsed.teamId),
      userId: this.oid(parsed.userId),
      avatar: parsed.avatar,
      name: parsed.name,
      nameSortKey: parsed.nameSortKey,
      isSetMemberName: parsed.isSetMemberName,
      role: parsed.role,
      status: parsed.status,
      forbiddenBeforePendingLeave: parsed.forbiddenBeforePendingLeave,
      createTime: parsed.createTime,
      updateTime: parsed.updateTime,
      lastSwitchTime: parsed.lastSwitchTime
    });
  }

  private async findOneProjected<TSchema extends z.ZodTypeAny>({
    filter,
    projection,
    readSchema,
    readOpts
  }: {
    filter: FilterQuery<TeamMemberMongoDoc>;
    projection: ProjectionType<TeamMemberMongoDoc>;
    readSchema: TSchema;
    readOpts: MongoReadOpts;
  }): Promise<z.output<TSchema> | null> {
    const doc = await this.model.findOne(filter, projection, readOpts).lean();
    return this.parseNullable(doc, readSchema);
  }

  private async listProjectedByIds<TSchema extends z.ZodTypeAny>({
    ids,
    teamId,
    requireTeamId = false,
    projection,
    readSchema,
    readOpts
  }: {
    ids: readonly string[];
    teamId?: string;
    requireTeamId?: boolean;
    projection: ProjectionType<TeamMemberMongoDoc>;
    readSchema: TSchema;
    readOpts: MongoReadOpts;
  }): Promise<z.output<TSchema>[]> {
    const resolvedTeamOid =
      teamId !== undefined
        ? requireTeamId
          ? this.oid(EntityIdStringSchema.parse(teamId))
          : this.tryOid(teamId)
        : undefined;
    if (resolvedTeamOid === null) {
      return [];
    }
    const memberOids = this.validUniqueOids(ids);
    if (memberOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: memberOids,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(resolvedTeamOid !== undefined ? { teamId: resolvedTeamOid } : {})
      }),
      projection,
      readSchema,
      readOpts
    });
  }

  private async hasUnmigratedSortKey({
    teamOid,
    effectiveStatuses,
    readOpts
  }: {
    teamOid: Types.ObjectId;
    effectiveStatuses?: readonly TeamMemberStoredStatus[];
    readOpts: MongoReadOpts;
  }): Promise<boolean> {
    if (effectiveStatuses !== undefined) {
      if (effectiveStatuses.length === 0) {
        return false;
      }
      const probes = await this.runReadTasks(
        readOpts,
        effectiveStatuses.map(
          (statusItem) => () =>
            this.model
              .findOne(
                { teamId: teamOid, status: statusItem, nameSortKey: null },
                TEAM_MEMBER_ID_PROJECTION,
                readOpts
              )
              .lean()
        )
      );
      return probes.some((doc) => doc !== null);
    }

    const probes = await this.runReadTasks(readOpts, [
      ...ORDERED_TEAM_MEMBER_STATUSES.map(
        (statusItem) => () =>
          this.model
            .findOne(
              { teamId: teamOid, status: statusItem, nameSortKey: null },
              TEAM_MEMBER_ID_PROJECTION,
              readOpts
            )
            .lean()
      ),
      () =>
        this.model
          .findOne(
            {
              teamId: teamOid,
              status: { $nin: [...ORDERED_TEAM_MEMBER_STATUSES] },
              nameSortKey: null
            },
            TEAM_MEMBER_ID_PROJECTION,
            readOpts
          )
          .lean()
    ]);
    return probes.some((doc) => doc !== null);
  }

  async findActiveTeamMemberIdsByUserIds({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds: readonly string[] } & DbReadOptions): Promise<Map<string, string>> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const validUserOids = this.validUniqueOids(userIds);
    if (teamOid === null || validUserOids.length === 0) {
      return new Map();
    }

    const rows = await this.findManyByInChunks({
      values: validUserOids,
      buildFilter: (userIdFilter) => ({
        teamId: teamOid,
        userId: userIdFilter,
        status: TeamMemberStatusEnum.active
      }),
      projection: TEAM_MEMBER_USER_ID_PROJECTION,
      readSchema: TeamMemberUserIdReadSchema,
      readOpts
    });
    return new Map(rows.map((member) => [member.userId, member._id]));
  }

  async findActiveTeamMemberIds({
    teamId,
    tmbIds,
    tx,
    useReadReplica
  }: { teamId: string; tmbIds: readonly string[] } & DbReadOptions): Promise<Set<string>> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(tmbIds);
    if (teamOid === null || validObjectIds.length === 0) {
      return new Set();
    }

    const rows = await this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter,
        status: TeamMemberStatusEnum.active
      }),
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      readOpts
    });
    return new Set(rows.map((item) => item._id));
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_FULL_PROJECTION,
      readSchema: TeamMemberReadSchema,
      readOpts
    });
  }

  async findUserIdById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberUserIdDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_USER_ID_PROJECTION,
      readSchema: TeamMemberUserIdReadSchema,
      readOpts
    });
  }

  async findUserAndAvatarById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberUserAvatarDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_USER_AVATAR_PROJECTION,
      readSchema: TeamMemberUserAvatarReadSchema,
      readOpts
    });
  }

  async findTeamIdById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_TEAM_ID_PROJECTION,
      readSchema: TeamMemberTeamIdReadSchema,
      readOpts
    });
  }

  async findDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberDisplayDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_DISPLAY_PROJECTION,
      readSchema: TeamMemberDisplayReadSchema,
      readOpts
    });
  }

  async findTeamDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberTeamNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_TEAM_NAME_PROJECTION,
      readSchema: TeamMemberTeamNameReadSchema,
      readOpts
    });
  }

  async findIdentityAndNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberIdentityNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_IDENTITY_NAME_PROJECTION,
      readSchema: TeamMemberIdentityNameReadSchema,
      readOpts
    });
  }

  async findDisplayWithUserByTeamAndId({
    teamId,
    id,
    tx,
    useReadReplica
  }: { teamId: string; id: string } & DbReadOptions): Promise<TeamMemberDisplayWithUserDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOid = this.tryOid(id);
    if (teamOid === null || idOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, _id: idOid },
      projection: TEAM_MEMBER_DISPLAY_WITH_USER_PROJECTION,
      readSchema: TeamMemberDisplayWithUserReadSchema,
      readOpts
    });
  }

  async findSessionInfoById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamMemberSessionInfoDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid },
      projection: TEAM_MEMBER_SESSION_INFO_PROJECTION,
      readSchema: TeamMemberSessionInfoReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    return this.findOneProjected({
      filter: {
        _id: idOid,
        ...(allowPendingLeave
          ? ACTIVE_OR_PENDING_LEAVE_FILTER
          : { status: TeamMemberStatusEnum.active })
      },
      projection: TEAM_MEMBER_SESSION_INFO_PROJECTION,
      readSchema: TeamMemberSessionInfoReadSchema,
      readOpts
    });
  }

  async findFirstActiveSessionByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberSessionInfoDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return null;
    return this.findOneProjected({
      filter: { userId: userOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_SESSION_INFO_PROJECTION,
      readSchema: TeamMemberSessionInfoReadSchema,
      readOpts
    });
  }

  async findDefaultSessionByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberSessionInfoDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return null;
    return this.findOneProjected({
      filter: { userId: userOid },
      projection: TEAM_MEMBER_SESSION_INFO_PROJECTION,
      readSchema: TeamMemberSessionInfoReadSchema,
      readOpts
    });
  }

  async findFirstByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return null;
    return this.findOneProjected({
      filter: { userId: userOid },
      projection: TEAM_MEMBER_FULL_PROJECTION,
      readSchema: TeamMemberReadSchema,
      readOpts
    });
  }

  async findActiveSessionByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOid = this.tryOid(userId);
    if (teamOid === null || userOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, userId: userOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_TEAM_ID_PROJECTION,
      readSchema: TeamMemberTeamIdReadSchema,
      readOpts
    });
  }

  async findRoleByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberRoleSummaryDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid, teamId: teamOid },
      projection: TEAM_MEMBER_ROLE_PROJECTION,
      readSchema: TeamMemberRoleSummaryReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const userOid = this.tryOid(userId);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || userOid === null || teamOid === null) return null;
    return this.findOneProjected({
      filter: {
        _id: idOid,
        userId: userOid,
        teamId: teamOid,
        status: TeamMemberStatusEnum.active
      },
      projection: TEAM_MEMBER_AVATAR_PROJECTION,
      readSchema: TeamMemberAvatarReadSchema,
      readOpts
    });
  }

  async findIdByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOid = this.tryOid(userId);
    if (teamOid === null || userOid === null) return null;
    const row = await this.findOneProjected({
      filter: { teamId: teamOid, userId: userOid },
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      readOpts
    });
    return row?._id ?? null;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOid = this.tryOid(userId);
    if (teamOid === null || userOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, userId: userOid },
      projection: TEAM_MEMBER_STATUS_PROJECTION,
      readSchema: TeamMemberStatusSummaryReadSchema,
      readOpts
    });
  }

  async findStatusByTeamAndId({
    teamId,
    id,
    tx,
    useReadReplica
  }: { teamId: string; id: string } & DbReadOptions): Promise<TeamMemberStatusSummaryDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOid = this.tryOid(id);
    if (teamOid === null || idOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, _id: idOid },
      projection: TEAM_MEMBER_STATUS_PROJECTION,
      readSchema: TeamMemberStatusSummaryReadSchema,
      readOpts
    });
  }

  async findTeamIdByIdAndUser({
    id,
    userId,
    tx,
    useReadReplica
  }: { id: string; userId: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const userOid = this.tryOid(userId);
    if (idOid === null || userOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid, userId: userOid },
      projection: TEAM_MEMBER_TEAM_ID_PROJECTION,
      readSchema: TeamMemberTeamIdReadSchema,
      readOpts
    });
  }

  async findActiveIdentityByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberIdentityDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid, teamId: teamOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_IDENTITY_PROJECTION,
      readSchema: TeamMemberIdentityReadSchema,
      readOpts
    });
  }

  async findActiveIdentityByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<TeamMemberIdentityDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOid = this.tryOid(userId);
    if (teamOid === null || userOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, userId: userOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_IDENTITY_PROJECTION,
      readSchema: TeamMemberIdentityReadSchema,
      readOpts
    });
  }

  async findActiveIdByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return null;
    const row = await this.findOneProjected({
      filter: { _id: idOid, teamId: teamOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      readOpts
    });
    return row?._id ?? null;
  }

  async findActiveIdByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOid = this.tryOid(userId);
    if (teamOid === null || userOid === null) return null;
    const row = await this.findOneProjected({
      filter: { teamId: teamOid, userId: userOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      readOpts
    });
    return row?._id ?? null;
  }

  async findActiveNameByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return null;
    return this.findOneProjected({
      filter: { _id: idOid, teamId: teamOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_NAME_PROJECTION,
      readSchema: TeamMemberNameReadSchema,
      readOpts
    });
  }

  async findActiveOrPendingLeaveUserId({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<TeamMemberUserIdDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return null;
    return this.findOneProjected({
      filter: {
        _id: idOid,
        teamId: teamOid,
        ...ACTIVE_OR_PENDING_LEAVE_FILTER
      },
      projection: TEAM_MEMBER_USER_ID_PROJECTION,
      readSchema: TeamMemberUserIdReadSchema,
      readOpts
    });
  }

  async findActiveIdAndNameByTeamAndUser({
    teamId,
    userId,
    tx,
    useReadReplica
  }: { teamId: string; userId: string } & DbReadOptions): Promise<TeamMemberNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOid = this.tryOid(userId);
    if (teamOid === null || userOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, userId: userOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_NAME_PROJECTION,
      readSchema: TeamMemberNameReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return null;
    const tmbOid = tmbId !== undefined ? this.tryOid(tmbId) : undefined;
    if (tmbOid === null) return null;

    return this.findOneProjected({
      filter: {
        teamId: teamOid,
        status: TeamMemberStatusEnum.active,
        ...(tmbOid !== undefined ? { _id: tmbOid } : { role: TeamMemberRoleEnum.owner })
      },
      projection: TEAM_MEMBER_TRANSFER_TARGET_PROJECTION,
      readSchema: TeamMemberTransferTargetReadSchema,
      readOpts
    });
  }

  async findOwnerDisplayByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<TeamMemberDisplayDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, role: TeamMemberRoleEnum.owner },
      projection: TEAM_MEMBER_DISPLAY_PROJECTION,
      readSchema: TeamMemberDisplayReadSchema,
      readOpts
    });
  }

  async findFirstActiveTeamByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return null;
    return this.findOneProjected({
      filter: { userId: userOid, status: TeamMemberStatusEnum.active },
      projection: TEAM_MEMBER_TEAM_ID_PROJECTION,
      readSchema: TeamMemberTeamIdReadSchema,
      readOpts
    });
  }

  async findByTeamAndId({
    teamId,
    id,
    tx,
    useReadReplica
  }: { teamId: string; id: string } & DbReadOptions): Promise<TeamMemberListItemDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOid = this.tryOid(id);
    if (teamOid === null || idOid === null) return null;
    return this.findOneProjected({
      filter: { teamId: teamOid, _id: idOid },
      projection: TEAM_MEMBER_LIST_PROJECTION,
      readSchema: TeamMemberListItemReadSchema,
      readOpts
    });
  }

  async existsByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return false;
    const doc = await this.model
      .findOne({ userId: userOid }, TEAM_MEMBER_ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async existsByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return false;
    const doc = await this.model
      .findOne({ _id: idOid, teamId: teamOid }, TEAM_MEMBER_ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async existsActiveOrPendingLeaveByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return false;
    const doc = await this.model
      .findOne(
        {
          _id: idOid,
          teamId: teamOid,
          ...ACTIVE_OR_PENDING_LEAVE_FILTER
        },
        TEAM_MEMBER_ID_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async existsByIdsAndUser({
    ids,
    userId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; userId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    const validIds = this.validUniqueOids(ids);
    if (userOid === null || validIds.length === 0) return false;
    for (const chunk of this.chunkBatch(validIds)) {
      const doc = await this.model
        .findOne(
          { _id: buildEqOrInFilter(chunk), userId: userOid },
          TEAM_MEMBER_ID_PROJECTION,
          readOpts
        )
        .lean();
      if (doc !== null) {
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.listProjectedByIds({
      ids,
      projection: TEAM_MEMBER_USER_ID_PROJECTION,
      readSchema: TeamMemberUserIdReadSchema,
      readOpts
    });
  }

  async listNamesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<TeamMemberNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.listProjectedByIds({
      ids,
      teamId,
      projection: TEAM_MEMBER_NAME_PROJECTION,
      readSchema: TeamMemberNameReadSchema,
      readOpts
    });
  }

  async listDisplaysByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<TeamMemberDisplayDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.listProjectedByIds({
      ids,
      teamId,
      projection: TEAM_MEMBER_DISPLAY_PROJECTION,
      readSchema: TeamMemberDisplayReadSchema,
      readOpts
    });
  }

  async listAuditDisplaysByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<
    TeamMemberAuditDisplayDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.listProjectedByIds({
      ids,
      teamId,
      requireTeamId: teamId !== undefined,
      projection: TEAM_MEMBER_AUDIT_DISPLAY_PROJECTION,
      readSchema: TeamMemberAuditDisplayReadSchema,
      readOpts
    });
  }

  async listDisplaysWithUserByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    TeamMemberDisplayWithUserDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.listProjectedByIds({
      ids,
      teamId,
      projection: TEAM_MEMBER_DISPLAY_WITH_USER_PROJECTION,
      readSchema: TeamMemberDisplayWithUserReadSchema,
      readOpts
    });
  }

  async listByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<TeamMemberDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.listProjectedByIds({
      ids,
      teamId,
      projection: TEAM_MEMBER_FULL_PROJECTION,
      readSchema: TeamMemberReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) return [];
    if (statuses !== undefined && statuses.length === 0) return [];

    const rows = await this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter,
        ...(statuses !== undefined ? { status: buildEqOrInFilter([...statuses]) } : {})
      }),
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      readOpts
    });
    return rows.map((row) => row._id);
  }

  async listIdsByTeamAndUserIds({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOids = this.validUniqueOids(userIds);
    if (teamOid === null || userOids.length === 0) return [];
    const rows = await this.findManyByInChunks({
      values: userOids,
      buildFilter: (userIdFilter) => ({
        teamId: teamOid,
        userId: userIdFilter
      }),
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      readOpts
    });
    return rows.map((row) => row._id);
  }

  async listIdsByUserIds({
    userIds,
    tx,
    useReadReplica
  }: { userIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOids = this.validUniqueOids(userIds);
    if (userOids.length === 0) return [];
    const rows = await this.findManyByInChunks({
      values: userOids,
      buildFilter: (userIdFilter) => ({ userId: userIdFilter }),
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      readOpts
    });
    return rows.map((row) => row._id);
  }

  async listUserIdsByTeam({
    teamId,
    status,
    tx,
    useReadReplica
  }: { teamId: string; status?: TeamMemberStatusEnum } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          ...(status !== undefined ? { status } : {})
        },
        TEAM_MEMBER_USER_ID_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, TeamMemberUserIdReadSchema).map((item) => item.userId);
  }

  async listTeamIdsByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return [];
    const docs = await this.model
      .find({ userId: userOid }, TEAM_MEMBER_TEAM_ID_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, TeamMemberTeamIdReadSchema);
  }

  async listActiveTeamIdsByUser({
    userId,
    excludeTeamId,
    tx,
    useReadReplica
  }: { userId: string; excludeTeamId?: string } & DbReadOptions): Promise<TeamMemberTeamIdDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return [];
    const excludeTeamOid = excludeTeamId !== undefined ? this.tryOid(excludeTeamId) : null;
    const docs = await this.model
      .find(
        {
          userId: userOid,
          status: TeamMemberStatusEnum.active,
          ...(excludeTeamOid !== null ? { teamId: { $ne: excludeTeamOid } } : {})
        },
        TEAM_MEMBER_TEAM_ID_PROJECTION,
        {
          ...readOpts,
          sort: { createTime: 1 }
        }
      )
      .lean();
    return this.parseList(docs, TeamMemberTeamIdReadSchema);
  }

  async listMembershipsByUser({
    userId,
    tx,
    useReadReplica
  }: { userId: string } & DbReadOptions): Promise<TeamMemberMembershipDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return [];
    const docs = await this.model
      .find({ userId: userOid }, TEAM_MEMBER_MEMBERSHIP_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, TeamMemberMembershipReadSchema);
  }

  async listByUserIdsAndStatuses({
    userIds,
    statuses,
    tx,
    useReadReplica
  }: {
    userIds: readonly string[];
    statuses: readonly TeamMemberStatusEnum[];
  } & DbReadOptions): Promise<TeamMemberAdminTeamDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOids = this.validUniqueOids(userIds);
    if (userOids.length === 0 || statuses.length === 0) return [];
    return this.findManyByInChunks({
      values: userOids,
      buildFilter: (userIdFilter) => ({
        userId: userIdFilter,
        status: buildEqOrInFilter([...statuses])
      }),
      projection: TEAM_MEMBER_ADMIN_TEAM_PROJECTION,
      readSchema: TeamMemberAdminTeamReadSchema,
      readOpts
    });
  }

  async listMembershipsByTeamIds({
    teamIds,
    tx,
    useReadReplica
  }: { teamIds: readonly string[] } & DbReadOptions): Promise<TeamMemberMembershipDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOids = this.validUniqueOids(teamIds);
    if (teamOids.length === 0) return [];
    return this.findManyByInChunks({
      values: teamOids,
      buildFilter: (teamIdFilter) => ({
        teamId: teamIdFilter
      }),
      projection: TEAM_MEMBER_MEMBERSHIP_PROJECTION,
      readSchema: TeamMemberMembershipReadSchema,
      readOpts
    });
  }

  async listNonActiveUserIdsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          status: { $ne: TeamMemberStatusEnum.active }
        },
        TEAM_MEMBER_USER_ID_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, TeamMemberUserIdReadSchema).map((item) => item.userId);
  }

  async listSyncStatesByTeam({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds?: readonly string[] } & DbReadOptions): Promise<
    TeamMemberSyncStateDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];
    if (userIds !== undefined) {
      const userOids = this.validUniqueOids(userIds);
      if (userOids.length === 0) return [];
      return this.findManyByInChunks({
        values: userOids,
        buildFilter: (userIdFilter) => ({ teamId: teamOid, userId: userIdFilter }),
        projection: TEAM_MEMBER_SYNC_STATE_PROJECTION,
        readSchema: TeamMemberSyncStateReadSchema,
        readOpts
      });
    }
    const docs = await this.model
      .find({ teamId: teamOid }, TEAM_MEMBER_SYNC_STATE_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, TeamMemberSyncStateReadSchema);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) return [];
    return this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter,
        ...(excludeStatuses !== undefined && excludeStatuses.length > 0
          ? { status: { $nin: [...excludeStatuses] } }
          : {})
      }),
      projection: TEAM_MEMBER_AUDIT_DISPLAY_PROJECTION,
      readSchema: TeamMemberAuditDisplayReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];
    const excludeUserOid = excludeUserId !== undefined ? this.tryOid(excludeUserId) : null;
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          ...(excludeUserOid !== null ? { userId: { $ne: excludeUserOid } } : {})
        },
        TEAM_MEMBER_DISPLAY_PROJECTION,
        {
          ...readOpts,
          ...(limit !== undefined
            ? { limit: clampQueryLimit(limit, { defaultLimit: limit, maxLimit: 1000 }) }
            : {})
        }
      )
      .lean();
    return this.parseList(docs, TeamMemberDisplayReadSchema);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = userId !== undefined ? this.tryOid(userId) : undefined;
    const tmbOid = tmbId !== undefined ? this.tryOid(tmbId) : undefined;
    if (userOid === null || tmbOid === null) return [];
    if (userOid === undefined && tmbOid === undefined) return [];
    const docs = await this.model
      .find(
        {
          ...(userOid !== undefined ? { userId: userOid } : {}),
          ...(tmbOid !== undefined ? { _id: tmbOid } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(role !== undefined ? { role } : {})
        },
        TEAM_MEMBER_SESSION_INFO_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, TeamMemberSessionInfoReadSchema);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];
    const excludeUserOid = excludeUserId !== undefined ? this.tryOid(excludeUserId) : null;
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          ...(status !== undefined ? { status } : {}),
          ...(excludeUserOid !== null ? { userId: { $ne: excludeUserOid } } : {})
        },
        TEAM_MEMBER_LIST_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, TeamMemberListItemReadSchema);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];
    const userOids = this.validUniqueOids(userIds);
    const searchPattern = new RegExp(replaceRegChars(searchKey), 'i');
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          $or: [
            { name: searchPattern },
            ...(userOids.length > 0 ? [{ userId: buildEqOrInFilter(userOids) }] : [])
          ]
        },
        TEAM_MEMBER_ID_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, TeamMemberIdReadSchema).map((item) => item._id);
  }

  async listByTeamAndUserIds({
    teamId,
    userIds,
    tx,
    useReadReplica
  }: { teamId: string; userIds: readonly string[] } & DbReadOptions): Promise<
    TeamMemberUserIdDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const userOids = this.validUniqueOids(userIds);
    if (teamOid === null || userOids.length === 0) return [];
    return this.findManyByInChunks({
      values: userOids,
      buildFilter: (userIdFilter) => ({ teamId: teamOid, userId: userIdFilter }),
      projection: TEAM_MEMBER_USER_ID_PROJECTION,
      readSchema: TeamMemberUserIdReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return 0;
    if (statuses !== undefined && statuses.length === 0) return 0;
    const excludeUserOid = excludeUserId !== undefined ? this.tryOid(excludeUserId) : null;
    const statusFilter =
      statuses !== undefined
        ? { status: buildEqOrInFilter([...statuses]) }
        : status !== undefined
          ? { status }
          : {};
    return this.model.countDocuments(
      {
        teamId: teamOid,
        ...statusFilter,
        ...(excludeUserOid !== null ? { userId: { $ne: excludeUserOid } } : {})
      },
      readOpts
    );
  }

  async countByUserAndRole({
    userId,
    role,
    tx,
    useReadReplica
  }: { userId: string; role: TeamMemberRoleEnum } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) return 0;
    return this.model.countDocuments({ userId: userOid, role }, readOpts);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null || statuses.length === 0) return 0;
    return this.model.countDocuments(
      { userId: userOid, status: buildEqOrInFilter([...statuses]) },
      readOpts
    );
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const effectiveStatuses = normalizeStatusesFilter({ status, statuses });
    if (effectiveStatuses !== undefined && effectiveStatuses.length === 0) {
      return { members: [], total: 0 };
    }

    const normalizedMatchedIds =
      matchedTmbIds !== undefined ? toUniqueEntityIds(matchedTmbIds) : undefined;
    if (normalizedMatchedIds !== undefined && normalizedMatchedIds.length === 0) {
      return { members: [], total: 0 };
    }

    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const excludeUserOid =
      excludeUserId !== undefined ? this.oid(EntityIdStringSchema.parse(excludeUserId)) : undefined;

    const searchClause: FilterQuery<TeamMemberMongoDoc> = (() => {
      if (search === undefined) {
        return {};
      }
      const matchedUserOids = this.validUniqueOids(search.matchedUserIds);
      const searchBranches: FilterQuery<TeamMemberMongoDoc>[] = [];
      if (matchedUserOids.length > 0) {
        searchBranches.push({ userId: buildEqOrInFilter(matchedUserOids) });
      }
      if (search.searchKey !== undefined) {
        searchBranches.push({ name: new RegExp(replaceRegChars(search.searchKey), 'i') });
      }
      return searchBranches.length > 0 ? { $or: searchBranches } : {};
    })();

    const sharedFilter: FilterQuery<TeamMemberMongoDoc> = {
      teamId: teamOid,
      ...(excludeUserOid !== undefined ? { userId: { $ne: excludeUserOid } } : {}),
      ...searchClause
    };

    const normalizedPinnedId =
      pinnedTmbId !== undefined && isValidEntityId(pinnedTmbId)
        ? normalizeEntityId(pinnedTmbId)
        : undefined;
    const canMatchPinned =
      normalizedPinnedId !== undefined &&
      (normalizedMatchedIds === undefined || normalizedMatchedIds.includes(normalizedPinnedId));
    const pinnedStatusFilter: FilterQuery<TeamMemberMongoDoc> =
      effectiveStatuses !== undefined ? { status: buildEqOrInFilter(effectiveStatuses) } : {};

    const [unmigrated, rawPinnedMember] = await this.runReadPair({
      tx,
      runFirst: () =>
        this.hasUnmigratedSortKey({
          teamOid,
          effectiveStatuses,
          readOpts
        }),
      runSecond: () =>
        canMatchPinned && normalizedPinnedId !== undefined
          ? this.model
              .findOne(
                {
                  ...sharedFilter,
                  ...pinnedStatusFilter,
                  _id: this.oid(normalizedPinnedId)
                },
                TEAM_MEMBER_LIST_PROJECTION,
                readOpts
              )
              .lean()
          : Promise.resolve(null)
    });

    const pinnedMember = this.parseNullable(rawPinnedMember, TeamMemberListItemReadSchema);
    const pinnedIdHex = pinnedMember?._id;
    const sortSpec: Record<string, 1> = unmigrated ? { _id: 1 } : { nameSortKey: 1, _id: 1 };
    const safeOffset = clampQueryOffset(offset);
    const safePageSize = pageSize > 0 ? Math.trunc(pageSize) : 0;
    const pinnedPrefix =
      pinnedMember !== null && safeOffset === 0 && safePageSize > 0 ? [pinnedMember] : [];
    const remainingOffset = pinnedMember !== null ? Math.max(0, safeOffset - 1) : safeOffset;
    const remainingLimit = Math.max(0, safePageSize - pinnedPrefix.length);

    const remainingIdFilter = buildMemberIdRemainderFilter({
      matchedTmbIds: normalizedMatchedIds,
      excludeTmbId: pinnedIdHex
    });
    if (remainingIdFilter.empty) {
      return {
        members: pinnedPrefix,
        total: pinnedMember !== null ? 1 : 0
      };
    }

    const remainingBase: FilterQuery<TeamMemberMongoDoc> = {
      ...sharedFilter,
      ...remainingIdFilter.filter
    };

    if (effectiveStatuses !== undefined && effectiveStatuses.length === 1) {
      const match: FilterQuery<TeamMemberMongoDoc> = {
        ...remainingBase,
        status: effectiveStatuses[0]
      };
      const [remainingTotal, remainingDocs] = await this.runReadPair({
        tx,
        runFirst: () => this.model.countDocuments(match, readOpts),
        runSecond: () =>
          remainingLimit > 0
            ? this.model
                .find(match, TEAM_MEMBER_LIST_PROJECTION, {
                  ...readOpts,
                  sort: sortSpec,
                  skip: remainingOffset,
                  limit: remainingLimit
                })
                .lean()
            : Promise.resolve([])
      });
      return {
        members: [...pinnedPrefix, ...this.parseList(remainingDocs, TeamMemberListItemReadSchema)],
        total: remainingTotal + (pinnedMember !== null ? 1 : 0)
      };
    }

    const bucketMatches: FilterQuery<TeamMemberMongoDoc>[] =
      effectiveStatuses !== undefined
        ? effectiveStatuses.map((statusItem) => ({ ...remainingBase, status: statusItem }))
        : [
            ...ORDERED_TEAM_MEMBER_STATUSES.map((statusItem) => ({
              ...remainingBase,
              status: statusItem
            })),
            { ...remainingBase, status: { $nin: [...ORDERED_TEAM_MEMBER_STATUSES] } }
          ];

    const bucketCounts = await this.runReadTasks(
      readOpts,
      bucketMatches.map((match) => () => this.model.countDocuments(match, readOpts))
    );
    const remainingTotal = bucketCounts.reduce((sum, count) => sum + count, 0);

    const bucketTasks: Array<() => Promise<unknown[]>> = [];
    let cursor = 0;
    let needed = remainingLimit;
    for (let i = 0; i < bucketMatches.length; i += 1) {
      const count = bucketCounts[i];
      if (needed <= 0 || count === 0) {
        cursor += count;
        continue;
      }
      if (remainingOffset >= cursor + count) {
        cursor += count;
        continue;
      }

      const skipInBucket = Math.max(0, remainingOffset - cursor);
      const limitInBucket = Math.min(needed, count - skipInBucket);
      const bucketMatch = bucketMatches[i];
      bucketTasks.push(() =>
        this.model
          .find(bucketMatch, TEAM_MEMBER_LIST_PROJECTION, {
            ...readOpts,
            sort: sortSpec,
            skip: skipInBucket,
            limit: limitInBucket
          })
          .lean()
      );
      needed -= limitInBucket;
      cursor += count;
    }

    const bucketDocs =
      bucketTasks.length > 0 ? (await this.runReadTasks(readOpts, bucketTasks)).flat() : [];

    return {
      members: [...pinnedPrefix, ...this.parseList(bucketDocs, TeamMemberListItemReadSchema)],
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const safeOffset = clampQueryOffset(offset);
    const safePageSize = clampQueryLimit(pageSize, {
      defaultLimit: 20,
      maxLimit: MAX_USAGE_FILTER_PAGE_SIZE
    });

    const where: FilterQuery<TeamMemberMongoDoc> = {
      teamId: teamOid,
      ...(searchKey.length > 0 ? { name: new RegExp(replaceRegChars(searchKey), 'i') } : {})
    };

    const [docs, total] = await this.runReadPair({
      tx,
      runFirst: () =>
        this.model
          .aggregate([
            { $match: where },
            {
              $addFields: {
                statusOrder: {
                  $switch: {
                    branches: [
                      { case: { $eq: ['$status', TeamMemberStatusEnum.active] }, then: 1 },
                      { case: { $eq: ['$status', TeamMemberStatusEnum.pendingLeave] }, then: 2 },
                      { case: { $eq: ['$status', TeamMemberStatusEnum.leave] }, then: 3 },
                      { case: { $eq: ['$status', TeamMemberStatusEnum.forbidden] }, then: 4 }
                    ],
                    default: 5
                  }
                }
              }
            },
            { $sort: { statusOrder: 1, _id: 1 } },
            { $skip: safeOffset },
            { $limit: safePageSize },
            { $project: TEAM_MEMBER_AUDIT_DISPLAY_PROJECTION }
          ])
          .option(readOpts),
      runSecond: () => this.model.countDocuments(where, readOpts)
    });

    return {
      list: this.parseList(docs, TeamMemberAuditDisplayReadSchema),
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
  } & DbReadOptions): Promise<{ list: TeamMemberSwitchedTeamDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.oid(EntityIdStringSchema.parse(userId));
    const excludeTeamOid = excludeTeamId !== undefined ? this.tryOid(excludeTeamId) : null;
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: MAX_ADMIN_TEAM_SELECTOR_LIMIT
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
      list: this.parseList(rawList, TeamMemberSwitchedTeamReadSchema),
      total
    };
  }

  async create({
    data,
    tx
  }: { data: CreateTeamMemberWriteInput } & DbWriteOptions): Promise<TeamMemberDTO> {
    const txOpts = this.txOpts(tx);
    return this.createOne({
      doc: this.buildCreateDoc(data),
      txOpts
    });
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateTeamMemberWriteInput[] } & DbWriteOptions): Promise<TeamMemberDTO[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }
    const docs = items.map((item) => this.buildCreateDoc(item));
    return this.insertChunked({ docs, txOpts });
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const userOid = this.oid(EntityIdStringSchema.parse(userId));
    return this.upsertRow({
      uniqueKey: {
        userId: userOid,
        teamId: teamOid
      },
      set: {
        status: TeamMemberStatusEnum.active,
        lastSwitchTime,
        ...(isOwner ? { role: TeamMemberRoleEnum.owner } : {})
      },
      setOnInsert: {
        name: 'root',
        nameSortKey,
        avatar,
        isSetMemberName: true,
        createTime: new Date()
      },
      projection: TEAM_MEMBER_FULL_PROJECTION,
      txOpts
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const userOid = this.oid(EntityIdStringSchema.parse(userId));
    return this.upsertRow({
      uniqueKey: {
        userId: userOid,
        teamId: teamOid
      },
      set: {
        status: TeamMemberStatusEnum.active,
        name,
        nameSortKey,
        isSetMemberName
      },
      projection: TEAM_MEMBER_ID_PROJECTION,
      readSchema: TeamMemberIdReadSchema,
      txOpts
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
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return null;
    const doc = await this.model
      .findOneAndUpdate(
        { _id: idOid },
        { $set: { name, nameSortKey, isSetMemberName } },
        {
          ...txOpts,
          returnDocument: 'before',
          projection: TEAM_MEMBER_DISPLAY_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, TeamMemberDisplayReadSchema);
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const idOid = this.tryOid(id);
    if (teamOid === null || idOid === null) return false;
    const res = await this.model.updateOne(
      { teamId: teamOid, _id: idOid },
      { $set: { name, nameSortKey, isSetMemberName } },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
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
    const txOpts = this.txOpts(tx);
    const userOid = this.tryOid(userId);
    if (userOid === null) return 0;
    const res = await this.model.updateOne(
      { userId: userOid },
      { $set: { name, nameSortKey, isSetMemberName, updateTime } },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async updateAvatarById({
    id,
    avatar,
    tx
  }: { id: string; avatar: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return false;
    const res = await this.model.updateOne({ _id: idOid }, { $set: { avatar } }, txOpts);
    return (res.matchedCount ?? 0) > 0;
  }

  async updateLastSwitchTimeById({
    id,
    lastSwitchTime,
    tx
  }: { id: string; lastSwitchTime: Date } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return false;
    const res = await this.model.updateOne({ _id: idOid }, { $set: { lastSwitchTime } }, txOpts);
    return (res.matchedCount ?? 0) > 0;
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
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const userOid = this.tryOid(userId);
    if (idOid === null || userOid === null) return false;
    const res = await this.model.updateOne(
      { _id: idOid, userId: userOid },
      { $set: { status, updateTime } },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const idOid = this.tryOid(id);
    if (teamOid === null || idOid === null) return false;
    const res = await this.model.updateOne(
      { teamId: teamOid, _id: idOid },
      {
        $set: { status, updateTime },
        ...(clearForbiddenBeforePendingLeave ? { $unset: { forbiddenBeforePendingLeave: 1 } } : {})
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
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
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return null;
    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: idOid,
          teamId: teamOid,
          status: TeamMemberStatusEnum.forbidden
        },
        {
          $set: {
            status: TeamMemberStatusEnum.active,
            updateTime
          },
          $unset: { forbiddenBeforePendingLeave: 1 }
        },
        {
          ...txOpts,
          returnDocument: 'before',
          projection: TEAM_MEMBER_DISPLAY_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, TeamMemberDisplayReadSchema);
  }

  async markPendingLeaveIfStatusMatches({
    id,
    teamId,
    expectedStatus,
    forbiddenBeforePendingLeave,
    updateTime,
    tx
  }: {
    id: string;
    teamId: string;
    expectedStatus: TeamMemberStoredStatus;
    forbiddenBeforePendingLeave?: boolean;
    updateTime: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return false;
    const res = await this.model.updateOne(
      {
        _id: idOid,
        teamId: teamOid,
        status: expectedStatus
      },
      {
        $set: {
          status: TeamMemberStatusEnum.pendingLeave,
          ...(forbiddenBeforePendingLeave === true ? { forbiddenBeforePendingLeave: true } : {}),
          updateTime
        },
        ...(forbiddenBeforePendingLeave !== true
          ? { $unset: { forbiddenBeforePendingLeave: 1 } }
          : {})
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) return 0;

    const statusCondition: FilterQuery<TeamMemberMongoDoc> =
      expectedStatus !== undefined
        ? { status: expectedStatus }
        : excludeStatuses !== undefined && excludeStatuses.length > 0
          ? { status: { $nin: [...excludeStatuses] } }
          : {};

    let modified = 0;
    for (const chunk of this.chunkBatch(idOids)) {
      const res = await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk),
          ...statusCondition
        },
        {
          $set: {
            status,
            ...(setForbiddenBeforePendingLeave ? { forbiddenBeforePendingLeave: true } : {}),
            updateTime
          },
          ...(clearForbiddenBeforePendingLeave
            ? { $unset: { forbiddenBeforePendingLeave: 1 } }
            : {})
        },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const oldOid = this.oid(EntityIdStringSchema.parse(oldOwnerUserId));
    const newOid = this.oid(EntityIdStringSchema.parse(newOwnerUserId));

    const newOwnerRes = await this.model.updateOne(
      { userId: newOid, teamId: teamOid, status: TeamMemberStatusEnum.active },
      { $set: { role: TeamMemberRoleEnum.owner, updateTime } },
      txOpts
    );
    if (newOwnerRes.matchedCount !== 1) {
      return { newOwnerMatched: false, oldOwnerMatched: false };
    }

    const oldOwnerRes = await this.model.updateOne(
      { teamId: teamOid, userId: oldOid, status: TeamMemberStatusEnum.active },
      { $set: { updateTime }, $unset: { role: 1 } },
      txOpts
    );
    return {
      newOwnerMatched: true,
      oldOwnerMatched: oldOwnerRes.matchedCount === 1
    };
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
